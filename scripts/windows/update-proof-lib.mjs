// Shared logic for the Windows CI harnesses: the installer smoke, the update proof, and the registry contract test.
// Windows-only operations (UI Automation, registry, shell folders, processes, signatures) go through the PowerShell
// helper in ui-automation.ps1. Everything else (identity, version comparison, executable parsing, waits, sanitizing,
// SQLite checks, evidence, diagnostics) is plain Node. Runs only on the Windows runner, from the repository root.
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, normalize, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

export const UNINSTALL_PATH = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
// Timeouts in seconds. Every wait is condition-based and bounded by one of these.
export const TIMEOUTS = { window: 180, installer: 900, update_ready: 900, app_exit: 120, registration: 120 }
export const LOG_TAIL_CHARACTERS = 200_000
// Credentials must never reach the app or the harness environment.
export const SECRET_ENV_NAMES = ['GH_TOKEN', 'GITHUB_TOKEN']
export const KNOWN_FOLDER_IDS = {
  roaming: '3EB685DB-65F9-4CF6-A03A-E3EF65729F3D',
  local_appdata: 'F1B32785-6FBA-4FCF-9D55-7B8E7F157091',
  program_files: '905E63B6-C1BF-494E-B29C-65B732D3D21A',
  program_files_x86: '7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E',
}
export const MARKER = `UPDATE-PROOF-${process.env.GITHUB_RUN_ID ?? 'local'}`
const REDACTIONS = [
  [/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, '[REDACTED]'],
  [/\bbearer\s+[^\s"']+/gi, 'Bearer [REDACTED]'],
  [/((?:token|secret|password|passwd|authorization|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1[REDACTED]'],
]
// "<path>.exe", optionally followed by ",<index>" (DisplayIcon) or by arguments (UninstallString). Quotes are optional.
const EXE_IN_VALUE = /^\s*"?(?<path>[A-Za-z]:\\[^"]*?\.exe)"?(?:,\s*-?\d+)?(?:\s.*)?$/i
const SCRIPT_PATH = fileURLToPath(new URL('./ui-automation.ps1', import.meta.url))

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
export const nowIso = () => new Date().toISOString()
export const log = (message) => console.log(`[update-proof] ${message}`)

export function event(evidence, name, details = {}) {
  ;(evidence.timeline ??= []).push({ at: nowIso(), event: name, ...details })
  log(name)
}

export function sha256(path) {
  return crypto.createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function normalizeText(text) {
  return text.replace(/\s+/g, ' ').trim()
}

export function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !SECRET_ENV_NAMES.includes(key)))
}

export function sanitize(text) {
  let result = text
  if (process.env.USERPROFILE) result = result.split(process.env.USERPROFILE).join('%USERPROFILE%')
  for (const [pattern, replacement] of REDACTIONS) result = result.replace(pattern, replacement)
  return result
}

// Waits until the predicate returns a value that is not null or undefined, or fails at the deadline with the last error.
export async function waitFor(predicate, timeoutSeconds, description, intervalMs = 2000) {
  const deadline = Date.now() + timeoutSeconds * 1000
  let lastError = null
  for (;;) {
    try {
      const value = await predicate()
      if (value !== null && value !== undefined) return value
    } catch (error) {
      // Transient UI Automation errors are retried until the deadline.
      lastError = `${error.name}: ${error.message}`
    }
    if (Date.now() >= deadline) {
      const detail = lastError ? ` (last error: ${lastError})` : ''
      throw new Error(`Timed out after ${timeoutSeconds}s waiting for ${description}${detail}`)
    }
    await sleep(intervalMs)
  }
}

// ---- Windows helper (ui-automation.ps1) ----

// `timeoutSeconds` bounds one helper call. Waits inside the helper pass their own timeout plus a margin.
export function runWindows(request, timeoutSeconds = 120) {
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT_PATH], {
    input: JSON.stringify(request),
    encoding: 'utf8',
    timeout: timeoutSeconds * 1000,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`Windows helper ${request.op} failed with exit ${result.status}: ${sanitize((result.stderr ?? '').trim()).slice(0, 2000)}`)
  }
  return JSON.parse(result.stdout || 'null') ?? {}
}

export function knownFolder(name) {
  return runWindows({ op: 'known-folder', guid: KNOWN_FOLDER_IDS[name] }).path
}

export function safeFileVersion(path) {
  try {
    return runWindows({ op: 'file-version', path }).version ?? null
  } catch {
    return null
  }
}

// ---- Product identity (from the effective configuration) ----

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function productName() {
  const config = readJson('apps/desktop/electron-builder.json')
  if (!config.productName) throw new Error('apps/desktop/electron-builder.json must name productName')
  return config.productName
}

export function packageMetadata() {
  const pkg = readJson('apps/desktop/package.json')
  for (const key of ['name', 'version']) {
    if (!pkg[key]) throw new Error(`apps/desktop/package.json must declare ${key}`)
  }
  return { name: pkg.name, version: pkg.version }
}

export const PRODUCT = productName()

export function canonicalIdentity(version) {
  return { product_name: PRODUCT, version, display_names: [PRODUCT, `${PRODUCT} ${version}`] }
}

export function matchingRegistrations(entries, identity) {
  return entries.filter((entry) => identity.display_names.includes(entry.DisplayName) && entry.DisplayVersion === identity.version)
}

// Windows stores ProductVersion with four numeric parts (0.1.0 is read back as 0.1.0.0). Numeric versions compare with
// missing parts as zero. A prerelease keeps only its numeric core; anything else must match exactly.
export function sameVersion(fileVersion, version) {
  if (!fileVersion) return false
  if (fileVersion === version) return true
  const core = version.split('-')[0]
  const left = fileVersion.split('.')
  const right = core.split('.')
  if (![...left, ...right].every((part) => /^\d+$/.test(part)) || Math.max(left.length, right.length) > 4) return false
  const pad = (parts) => {
    const numbers = parts.map(Number)
    while (numbers.length < 4) numbers.push(0)
    return numbers
  }
  const a = pad(left)
  const b = pad(right)
  return a.every((value, index) => value === b[index])
}

export function executablePathFromValue(value) {
  if (!value) return null
  const match = EXE_IN_VALUE.exec(value)
  return match ? match.groups.path : null
}

function normalizedFolder(folder) {
  return normalize(String(folder)).toLowerCase()
}

// ---- Uninstall registrations: enumerated by the Windows helper in explicit views, parsed here ----

export function readUninstallEntries() {
  const { entries } = runWindows({ op: 'uninstall-entries' })
  return (entries ?? [])
    .filter((raw) => raw.DisplayName)
    .map((raw) => ({
      view: raw.view,
      key: raw.key,
      DisplayName: raw.DisplayName,
      DisplayVersion: raw.DisplayVersion,
      InstallLocation: raw.InstallLocation,
      DisplayIconExe: executablePathFromValue(raw.DisplayIcon),
      UninstallerExe: executablePathFromValue(raw.UninstallString),
    }))
}

export function snapshotKey(entry) {
  return `${entry.view}/${entry.key}`
}

export function uninstallSnapshot() {
  return new Map(readUninstallEntries().map((entry) => [snapshotKey(entry), entry]))
}

export function registrationSummary(entry) {
  const keys = ['view', 'key', 'DisplayName', 'DisplayVersion', 'InstallLocation', 'DisplayIconExe', 'UninstallerExe']
  return Object.fromEntries(keys.map((key) => [key, entry[key] ?? null]))
}

export function productRelatedSummary(entries) {
  const related = entries
    .filter((entry) => entry.DisplayName === PRODUCT || entry.DisplayName.startsWith(`${PRODUCT} `))
    .map(registrationSummary)
  return { total_entries: entries.length, unrelated_entries_not_listed: entries.length - related.length, related }
}

export function newEntriesSince(before) {
  return readUninstallEntries()
    .filter((entry) => !before.has(snapshotKey(entry)))
    .map(registrationSummary)
}

function trustedLocations(entry) {
  const locations = []
  if (entry.InstallLocation) locations.push(['InstallLocation', entry.InstallLocation])
  if (entry.DisplayIconExe) locations.push(['DisplayIcon', dirname(entry.DisplayIconExe)])
  if (entry.UninstallerExe) locations.push(['UninstallString', dirname(entry.UninstallerExe)])
  return locations
}

function isDirectory(path) {
  return existsSync(path) && statSync(path).isDirectory()
}

// Identifies the installed copy. Every source must agree; any ambiguity or missing source fails. Returns the executable path.
export function resolveInstallation(matching, identity, expectedFolder, evidence, requiredKey = null) {
  const candidates = requiredKey === null ? matching : matching.filter((entry) => entry.key === requiredKey)
  if (candidates.length !== 1) {
    throw new Error(`Expected exactly one matching registration for ${JSON.stringify(identity.display_names)} at ${identity.version}, found ${candidates.length}`)
  }
  const entry = candidates[0]
  if (entry.view !== 'current-user') throw new Error(`The per-user registration appeared in the ${entry.view} view`)
  const sources = trustedLocations(entry)
  if (sources.length === 0) throw new Error('The registration names no trusted location (InstallLocation, DisplayIcon, UninstallString)')
  const expected = normalizedFolder(expectedFolder)
  for (const [source, folder] of sources) {
    if (normalizedFolder(folder) !== expected) throw new Error(`The registration's ${source} points outside the expected folder`)
  }
  if (!isDirectory(expectedFolder)) throw new Error(`The expected install folder ${expectedFolder} does not exist`)
  const executables = readdirSync(expectedFolder).filter((name) => {
    const lower = name.toLowerCase()
    return lower.endsWith('.exe') && !lower.startsWith('uninstall')
  })
  if (executables.length !== 1) throw new Error(`Expected one application executable in the expected folder, found ${executables.length}`)
  const exeName = executables[0]
  if (entry.DisplayIconExe && basename(entry.DisplayIconExe).toLowerCase() !== exeName.toLowerCase()) {
    throw new Error("The registration's DisplayIcon does not name the installed application executable")
  }
  if (entry.UninstallerExe && !basename(entry.UninstallerExe).toLowerCase().startsWith('uninstall')) {
    throw new Error("The registration's UninstallString does not name an uninstaller")
  }
  const productVersion = safeFileVersion(join(expectedFolder, exeName))
  if (!sameVersion(productVersion, identity.version)) {
    throw new Error(`Executable ProductVersion ${JSON.stringify(productVersion)} is not ${identity.version}`)
  }
  evidence.identified_installation = {
    registration: registrationSummary(entry),
    sources_agreeing: sources.map(([source]) => source),
    executable_name: exeName,
    product_version: productVersion,
  }
  return join(expectedFolder, exeName)
}

export function verifySignature(exe, publisher) {
  const result = runWindows({ op: 'signature', path: exe })
  if (result.Status !== 'Valid' || !result.Subject || !result.Subject.includes(publisher)) {
    throw new Error(`Installed executable is not validly signed by ${publisher}: ${JSON.stringify(result)}`)
  }
  return result
}

// Waits for the registration, then resolves the installed copy. Only registrations created after `before` count when
// given. `requiredKey` keeps the update case on the same registration. `publisher` null records "not signature-checked".
export async function identifyInstalledCopy(identity, expectedFolder, evidence, label, { before = null, requiredKey = null, publisher = null } = {}) {
  const matches = await waitFor(() => {
    let entries = readUninstallEntries()
    if (before) entries = entries.filter((entry) => !before.has(snapshotKey(entry)))
    const found = matchingRegistrations(entries, identity)
    return found.length > 0 ? found : null
  }, TIMEOUTS.registration, `a registration named ${JSON.stringify(identity.display_names)} at version ${identity.version}`)
  const exe = resolveInstallation(matches, identity, expectedFolder, evidence, requiredKey)
  if (publisher === null) {
    evidence.identified_installation.signature_checked = false
  } else {
    const signature = verifySignature(exe, publisher)
    evidence.identified_installation.signature_checked = true
    evidence.identified_installation.signature_status = signature.Status
    evidence.identified_installation.signer_subject = signature.Subject
  }
  evidence[label] = { ...evidence.identified_installation }
  return exe
}

// ---- Harness context: per-run folders and state, never module globals ----

export function createContext({ appData, installDir, diagDir }) {
  return { appData, installDir, diagDir, stdioLogs: [] }
}

export function directoryNames(root) {
  if (!isDirectory(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
}

export function installerProcesses(stem, programsRoot) {
  return runWindows({ op: 'processes-installer', stem, programsRoot }).processes ?? []
}

// ---- Running app: launched with no debugging switch and no listener; driven only through UI Automation ----

export function appProcesses(ctx) {
  // An empty install folder matches every process path, so it must never reach the helper or the forced stop.
  if (!ctx.installDir) return []
  return runWindows({ op: 'processes-under', dir: ctx.installDir }).processes ?? []
}

export function assertNoAppRunning(ctx, context) {
  const running = appProcesses(ctx)
  if (running.length > 0) throw new Error(`Refusing ${context}: app processes are still running: ${JSON.stringify(running)}`)
}

export function appExe(ctx) {
  const candidates = readdirSync(ctx.installDir).filter((name) => {
    const lower = name.toLowerCase()
    return lower.endsWith('.exe') && !lower.startsWith('uninstall')
  })
  if (candidates.length !== 1) throw new Error(`Expected one application executable in the install directory, found ${candidates.length}`)
  return join(ctx.installDir, candidates[0])
}

export function launchApp(ctx, exe) {
  assertNoAppRunning(ctx, 'a launch')
  // Console output goes to a diagnostic file (not a product hook) so a stalled quit can be seen in the job log.
  mkdirSync(ctx.diagDir, { recursive: true })
  const path = join(ctx.diagDir, `app-stdio-${ctx.stdioLogs.length + 1}.log`)
  const fd = openSync(path, 'a')
  ctx.stdioLogs.push(path)
  const child = spawn(exe, [], { env: cleanEnv(), stdio: ['ignore', fd, fd] })
  child.on('error', () => {})
  return child
}

export function stdioTail(ctx, lines = 40, characters = 3000) {
  const tails = []
  for (const path of ctx.stdioLogs) {
    if (!existsSync(path)) continue
    const text = readFileSync(path).subarray(-20_000).toString('utf8')
    tails.push(sanitize(text.split(/\r?\n/).slice(-lines).join('\n')).slice(-characters))
  }
  return tails.length > 0 ? tails.join('\n---\n') : 'no app output captured'
}

// The top-level windows owned by this install's processes, read through UI Automation.
export function windowState(ctx) {
  const pids = appProcesses(ctx).map((process) => process.Id)
  if (pids.length === 0) return null
  const state = runWindows({ op: 'window-state', pids })
  return state.found ? state : null
}

export function topLevelWindows(ctx) {
  const pids = appProcesses(ctx).map((process) => process.Id)
  if (pids.length === 0) return []
  return runWindows({ op: 'window-state', pids }).windows ?? []
}

export function pageText(state) {
  return normalizeText((state.names ?? []).filter(Boolean).join(' '))
}

// Waits inside one helper process (see wait-text in ui-automation.ps1). match 'name' needs an element whose exact name
// is the text; match 'text' needs the text inside the window's visible text. Failure reports what was visible.
// Failure evidence: a screenshot of the app window and the UI Automation elements visible at that moment. Written into
// the diagnostics folder; never fails the harness itself.
export function captureObservation(ctx) {
  mkdirSync(ctx.diagDir, { recursive: true })
  const notes = {}
  try {
    notes.observation = runWindows({ op: 'observe', dir: ctx.installDir, path: join(ctx.diagDir, 'app-window.png') })
  } catch (error) {
    notes.observation = `unavailable: ${error.name}: ${error.message}`
  }
  writeFileSync(join(ctx.diagDir, 'observation.json'), JSON.stringify(notes, null, 2), 'utf8')
}

// Visual wait: a word with exactly this text is read from a screenshot of the app window (Windows OCR inside the helper).
// minX/maxX bound the word's position relative to the window's left edge. Returns a window-relative point for visualClick.
// mode 'line': the phrase is inside one line of text (a message). mode 'word': one word is exactly this text (a control label).
export function visualFind(ctx, text, timeoutSeconds, description, { minX = 0, maxX = 0, mode = 'word' } = {}) {
  mkdirSync(ctx.diagDir, { recursive: true })
  const result = runWindows({
    op: 'visual-find', dir: ctx.installDir, text, minX, maxX, mode, timeoutSeconds,
    path: join(ctx.diagDir, 'visual-find.png'),
  }, timeoutSeconds + 60)
  if (result.found) return result
  captureObservation(ctx)
  const words = sanitize(JSON.stringify(result.observed ?? [])).slice(0, 1200)
  throw new Error(`Timed out after ${timeoutSeconds}s waiting for ${description}` +
    `${result.lastError ? ` (last error: ${result.lastError})` : ''}; words read from the window at the timeout: ${words}`)
}

// Real mouse input at the point found by visualFind, relative to the window's current position.
export function visualClick(ctx, found) {
  return runWindows({ op: 'click-at', dir: ctx.installDir, relX: found.relX, relY: found.relY })
}

export function waitForText(ctx, text, timeoutSeconds, description, match = 'text') {
  const result = runWindows({ op: 'wait-text', dir: ctx.installDir, text, match, timeoutSeconds }, timeoutSeconds + 60)
  if (result.found) return true
  captureObservation(ctx)
  const shown = sanitize(normalizeText(result.observed ?? '')).slice(-600)
  throw new Error(`Timed out after ${timeoutSeconds}s waiting for ${description}` +
    `${result.lastError ? ` (last error: ${result.lastError})` : ''}; visible text at the timeout: ${JSON.stringify(shown)}; ` +
    `app output tail: ${JSON.stringify(stdioTail(ctx))}`)
}

export function clickButton(ctx, name, timeoutSeconds) {
  const result = runWindows({ op: 'wait-click', dir: ctx.installDir, name, timeoutSeconds }, timeoutSeconds + 60)
  if (!result.clicked) {
    throw new Error(`Timed out after ${timeoutSeconds}s waiting for the '${name}' button` +
      `${result.lastError ? ` (last error: ${result.lastError})` : ''}`)
  }
  return true
}

export async function closeAppInOrder(ctx, evidence, label) {
  const state = windowState(ctx)
  if (state === null) throw new Error(`${label}: no app window was found to close in order`)
  const hungBefore = state.hung
  const windowsBefore = state.windows
  const pids = appProcesses(ctx).map((process) => process.Id)
  const { method } = runWindows({ op: 'close-window', pids })
  event(evidence, `${label}: close requested`, { method, windows_before: windowsBefore.length, hung_before: hungBefore })
  try {
    await waitFor(() => (appProcesses(ctx).length === 0 ? true : null), TIMEOUTS.app_exit, `${label}: the app to exit after its Close control`)
  } catch (error) {
    // Observation only: what is still running, the window's state, and the app's own console output.
    const still = appProcesses(ctx).map((process) => ({ id: process.Id, name: process.ProcessName }))
    let windowsAfter
    let hungAfter
    try {
      windowsAfter = topLevelWindows(ctx)
      hungAfter = runWindows({ op: 'hung', handle: state.handle }).hung
    } catch (readError) {
      windowsAfter = `unavailable: ${readError.name}`
      hungAfter = null
    }
    throw new Error(`${error.message}; still running: ${JSON.stringify(still)}; windows before: ${JSON.stringify(windowsBefore)}; ` +
      `windows after: ${JSON.stringify(windowsAfter)}; hung before: ${hungBefore}; hung after: ${hungAfter}; ` +
      `app output tail: ${JSON.stringify(stdioTail(ctx))}`, { cause: error })
  }
  event(evidence, `${label}: app exited`)
}

// ---- Shared app database (discovered by diffing the app-data folder across the first launch) ----

export function appDatabases(ctx) {
  const found = new Set()
  if (!isDirectory(ctx.appData)) return found
  for (const entry of readdirSync(ctx.appData, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const database = join(ctx.appData, entry.name, 'data', 'database.sqlite')
    if (existsSync(database) && statSync(database).isFile()) found.add(database)
  }
  return found
}

export function sameSet(a, b) {
  return a.size === b.size && [...a].every((value) => b.has(value))
}

function openDatabase(path, readOnly) {
  return new DatabaseSync(path, { readOnly })
}

function firstValue(row) {
  return Object.values(row)[0]
}

export function seedSentinelRow(database) {
  const db = openDatabase(database, false)
  try {
    const result = db.prepare('INSERT INTO posts (title, content) VALUES (?, ?)').run(MARKER, 'recorded before the update')
    return Number(result.lastInsertRowid)
  } finally {
    db.close()
  }
}

export function rowsWithMarker(database) {
  const db = openDatabase(database, true)
  try {
    return db.prepare('SELECT id, title FROM posts WHERE title = ?').all(MARKER).map((row) => [Number(row.id), row.title])
  } finally {
    db.close()
  }
}

export function preMigrationBackup(database, version) {
  const backup = join(dirname(database), `database.sqlite.pre-migration-${version}.backup`)
  if (!existsSync(backup)) throw new Error(`The v${version} launch did not write its pre-migration backup`)
  const db = openDatabase(backup, true)
  let integrity
  let hasRow
  try {
    integrity = firstValue(db.prepare('PRAGMA integrity_check').get())
    if (integrity !== 'ok') throw new Error(`The pre-migration backup failed its integrity check: ${integrity}`)
    hasRow = Number(firstValue(db.prepare('SELECT COUNT(*) FROM posts WHERE title = ?').get(MARKER)))
  } finally {
    db.close()
  }
  return { file: basename(backup), integrity_check: integrity, recorded_row_present: hasRow === 1 }
}

export function databaseSummary(ctx, evidence) {
  if (!evidence.database) return 'not run: the app database was never located'
  if (appProcesses(ctx).length > 0) return 'not run: the app is still running and holds the database'
  const db = openDatabase(evidence.database, true)
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name)
    const counts = Object.fromEntries(tables.map((name) => [name, Number(firstValue(db.prepare(`SELECT COUNT(*) FROM "${name}"`).get()))]))
    const summary = {
      integrity_check: firstValue(db.prepare('PRAGMA integrity_check').get()),
      journal_mode: firstValue(db.prepare('PRAGMA journal_mode').get()),
      table_row_counts: counts,
    }
    if (tables.includes('posts')) {
      summary.recorded_row_present = Number(firstValue(db.prepare('SELECT COUNT(*) FROM posts WHERE title = ?').get(MARKER))) === 1
    }
    return summary
  } finally {
    db.close()
  }
}

// ---- Failure handling: diagnostics first, then the only forced stop ----

function appDataEntries(ctx) {
  const entries = {}
  if (!isDirectory(ctx.appData)) return entries
  for (const folder of readdirSync(ctx.appData, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue
    const data = join(ctx.appData, folder.name, 'data')
    if (isDirectory(data)) entries[relative(ctx.appData, data)] = readdirSync(data).sort()
  }
  return entries
}

function copySanitizedLogs(ctx, evidence) {
  if (!evidence.database) return
  const source = join(dirname(dirname(evidence.database)), 'logs')
  if (!isDirectory(source)) return
  const target = join(ctx.diagDir, 'app-logs')
  mkdirSync(target, { recursive: true })
  for (const name of readdirSync(source)) {
    const file = join(source, name)
    if (!statSync(file).isFile()) continue
    const bytes = readFileSync(file)
    const tail = bytes.subarray(Math.max(0, bytes.length - LOG_TAIL_CHARACTERS)).toString('utf8')
    writeFileSync(join(target, name), sanitize(tail), 'utf8')
  }
}

function capture(notes, name, action) {
  try {
    notes[name] = action()
  } catch (error) {
    // Diagnostics must never hide the original failure.
    notes[name] = `unavailable: ${error.name}: ${error.message}`
  }
}

export function collectDiagnostics(ctx, evidence) {
  mkdirSync(ctx.diagDir, { recursive: true })
  const notes = {}
  capture(notes, 'app_processes', () => appProcesses(ctx).map((process) => ({ id: process.Id, name: process.ProcessName })))
  capture(notes, 'top_level_windows', () => topLevelWindows(ctx))
  capture(notes, 'product_registrations', () => productRelatedSummary(readUninstallEntries()))
  capture(notes, 'install_dir_entries', () => (existsSync(ctx.installDir) ? readdirSync(ctx.installDir).sort() : 'missing'))
  capture(notes, 'installed_product_version', () => safeFileVersion(appExe(ctx)))
  capture(notes, 'app_data_entries', () => appDataEntries(ctx))
  capture(notes, 'updater_cache_entries', () =>
    readdirSync(process.env.LOCALAPPDATA).filter((name) => name.endsWith('-updater')).sort())
  capture(notes, 'database_summary', () => databaseSummary(ctx, evidence))
  writeFileSync(join(ctx.diagDir, 'notes.json'), JSON.stringify(notes, null, 2), 'utf8')
  capture(notes, 'app_logs', () => copySanitizedLogs(ctx, evidence))
  evidence.diagnostics_dir = ctx.diagDir
}

// The only forced stop in the Windows harnesses. It runs after diagnostics are captured and is recorded in the evidence.
export function stopAfterFailure(ctx) {
  const stopped = []
  for (const process of appProcesses(ctx)) {
    stopped.push({ id: process.Id, name: process.ProcessName })
    spawnSync('taskkill', ['/PID', String(process.Id), '/T', '/F'], { stdio: 'ignore' })
  }
  return stopped
}
