// Windows installer smoke test for the unsigned preview installer. Disposable CI rehearsal only.
//
// It is not a signing check, not an update proof, and not a data-preservation proof of any real release.
//
// It installs the NSIS preview artifact the job just built, starts the app exactly as a user would (no debugging
// switch, no listener, no product hook), and drives it only through Windows UI Automation. Steps:
//
// 1. Derives the expected identity from the effective configuration: the electron-builder productName and the
//    version in apps/desktop/package.json. Nothing is assumed about which name NSIS writes.
// 2. Requires a clean runner: no uninstall registration with an expected name exists before the install.
// 3. Snapshots every uninstall entry (all explicit registry views) and the real shell folders.
// 4. Runs the installer silently with /S only and records its exit code. It waits, bounded, for the installer's own
//    processes and any process running from the per-user Programs folder to finish.
// 5. Identifies the installation through the shared harness: a registration that did not exist in the snapshot, named
//    exactly as the product or the product plus the version, carrying the built version, whose recorded locations
//    agree with the expected per-user folder. That folder must hold exactly one application executable whose
//    ProductVersion is the built version. Anything else fails; there is no loose name fallback.
// 6. Starts the app with no extra arguments. UI Automation must see a control named "Settings" (no silent fallback).
// 7. Discovers the database by diffing the Roaming app-data folder (the shell folder Electron uses) across the first
//    launch. Closes in order, writes a sentinel row while no app runs, relaunches, waits for "Settings", closes in
//    order, and checks the sentinel row.
//
// The signature is recorded as not checked. Failures record only the new uninstall entries (sanitized), then capture
// diagnostics, before anything is forcibly stopped. The shared harness module is reused, not copied.
import { readdirSync, writeFileSync } from 'node:fs'
import { join, parse, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  MARKER,
  TIMEOUTS,
  appDatabases,
  assertNoAppRunning,
  canonicalIdentity,
  closeAppInOrder,
  collectDiagnostics,
  createContext,
  directoryNames,
  event,
  identifyInstalledCopy,
  installerProcesses,
  knownFolder,
  launchApp,
  log,
  nowIso,
  newEntriesSince,
  packageMetadata,
  rowsWithMarker,
  seedSentinelRow,
  sameSet,
  sha256,
  stopAfterFailure,
  uninstallSnapshot,
  waitFor,
  visualFind,
  visualClick,
  cleanEnv,
} from './windows/update-proof-lib.mjs'

const SETTINGS_NAME = 'Settings'
const RUNNER_TEMP = process.env.RUNNER_TEMP
if (!RUNNER_TEMP) throw new Error('RUNNER_TEMP must be set by the runner')

// Settings is checked visually, from screenshots of the app window (see visualFind in the shared library):
// 1. the sidebar entry is visible (a word "Settings" left of the content area);
// 2. a real mouse click on that entry opens the Settings page;
// 3. the page title "Settings" then appears in the content area, to the right of the sidebar.
const SIDEBAR_WIDTH = 256
function openSettingsPage(ctx, description) {
  const entry = visualFind(ctx, SETTINGS_NAME, TIMEOUTS.window, `the Settings entry in the sidebar (${description})`, {
    maxX: SIDEBAR_WIDTH - 1,
  })
  visualClick(ctx, entry)
  visualFind(ctx, SETTINGS_NAME, TIMEOUTS.window, `the Settings page to open (${description})`, { minX: SIDEBAR_WIDTH })
}

async function installPreview(installer, identity, evidence, state, ctx) {
  const roots = {
    local_appdata: knownFolder('local_appdata'),
    program_files: knownFolder('program_files'),
    program_files_x86: knownFolder('program_files_x86'),
  }
  evidence.known_folders = roots
  evidence.environment_local_appdata = process.env.LOCALAPPDATA ?? null
  const programsRoot = join(roots.local_appdata, 'Programs')
  // The per-user install folder is named from the package name (the electron-builder app name), not productName.
  // Every trusted source must still agree with this folder.
  const expectedFolder = join(programsRoot, packageMetadata().name)
  evidence.expected_install_folder = expectedFolder

  const before = uninstallSnapshot()
  state.before = before
  for (const entry of before.values()) {
    if (identity.display_names.includes(entry.DisplayName)) {
      throw new Error('A registration for the product already exists on this runner; the smoke requires a clean runner')
    }
  }
  const dirsBefore = Object.fromEntries(Object.entries(roots).map(([name, path]) => [name, new Set(directoryNames(path))]))

  const started = nowIso()
  // Silent install with /S only: no requested directory.
  const completed = spawnSync(installer, ['/S'], { timeout: TIMEOUTS.installer * 1000, env: cleanEnv(), stdio: 'inherit' })
  evidence.installer = {
    file: parse(installer).base,
    arguments: ['/S'],
    exit_code: completed.status,
    started_at: started,
    finished_at: nowIso(),
  }
  if (completed.error) throw completed.error
  if (completed.status !== 0) throw new Error(`The preview installer exited with code ${completed.status}`)

  const stem = parse(installer).name
  let lastRunning = []
  await waitFor(() => {
    const running = installerProcesses(stem, programsRoot)
    if (running.length > 0) {
      lastRunning = running
      return null
    }
    return true
  }, TIMEOUTS.app_exit, "the installer's processes to finish")
  evidence.installer_children = {
    matched_by: ['installer file name', `Programs folder under ${programsRoot}`],
    still_running_at_last_observation: lastRunning.map((process) => ({ id: process.Id, name: process.ProcessName })),
  }

  const dirsAfter = Object.fromEntries(Object.entries(roots).map(([name, path]) => [name, new Set(directoryNames(path))]))
  evidence.new_directories = Object.fromEntries(
    Object.keys(roots).map((name) => [name, [...dirsAfter[name]].filter((dir) => !dirsBefore[name].has(dir)).sort()]),
  )

  let exe
  try {
    exe = await identifyInstalledCopy(identity, expectedFolder, evidence, 'identified', { before, publisher: null })
  } catch (error) {
    const listing = JSON.stringify(newEntriesSince(before))
    throw new Error(`${error.message}; new uninstall entries since the snapshot: ${listing}`, { cause: error })
  }
  ctx.installDir = parse(exe).dir
  event(evidence, 'identified exactly one new registration for the built version', { location: ctx.installDir, executable: parse(exe).base })
  return exe
}

async function runSmoke(installer, identity, evidence, state, ctx) {
  const exe = await installPreview(installer, identity, evidence, state, ctx)

  const databasesBefore = appDatabases(ctx)
  launchApp(ctx, exe)
  openSettingsPage(ctx, 'first launch')
  event(evidence, 'Settings entry visible in the window, opened by a real click, and its page title shown (first launch)')
  const created = [...appDatabases(ctx)].filter((path) => !databasesBefore.has(path))
  if (created.length !== 1) throw new Error(`Expected the first launch to create exactly one app database, found ${created.length}`)
  const database = created[0]
  evidence.database = database
  evidence.database_location = relative(ctx.appData, database)
  await closeAppInOrder(ctx, evidence, 'first launch')

  assertNoAppRunning(ctx, 'writing the sentinel row')
  evidence.sentinel_row_id = seedSentinelRow(database)
  event(evidence, 'wrote the sentinel row while no app process was running')

  launchApp(ctx, exe)
  openSettingsPage(ctx, 'after relaunch')
  event(evidence, 'Settings entry visible in the window, opened by a real click, and its page title shown (after relaunch)')
  if (!sameSet(appDatabases(ctx), new Set([database]))) {
    throw new Error(`Expected the same single database after relaunch, found ${JSON.stringify([...appDatabases(ctx)].sort())}`)
  }
  await closeAppInOrder(ctx, evidence, 'relaunch')

  assertNoAppRunning(ctx, 'checking the sentinel row')
  const rows = rowsWithMarker(database)
  const expected = [[evidence.sentinel_row_id, MARKER]]
  if (JSON.stringify(rows) !== JSON.stringify(expected)) {
    throw new Error(`Sentinel row missing or changed after relaunch: ${JSON.stringify(rows)}`)
  }
  evidence.sentinel_survived_relaunch = true
}

async function main() {
  const installers = readdirSync('apps/desktop/release')
    .filter((name) => name.endsWith('.exe') && name.includes('-setup-'))
    .map((name) => join('apps/desktop/release', name))
    .sort()
  if (installers.length !== 1) throw new Error(`Expected one preview installer in apps/desktop/release, found ${installers.length}`)
  const installer = installers[0]
  const evidencePath = process.env.EVIDENCE_PATH
  if (!evidencePath) throw new Error('EVIDENCE_PATH must be set')

  const identity = canonicalIdentity(packageMetadata().version)
  // Electron resolves userData from the Roaming shell folder, not from the APPDATA variable. The runner is disposable and
  // the profile is not redirected; the evidence says so.
  const ctx = createContext({
    appData: knownFolder('roaming'),
    installDir: '',
    diagDir: join(RUNNER_TEMP, 'installer-smoke-diagnostics'),
  })
  const evidence = {
    status: 'failed',
    started_at: nowIso(),
    installer: parse(installer).base,
    installer_sha256: sha256(installer),
    identity_derived_from: ['apps/desktop/electron-builder.json productName', 'apps/desktop/package.json version and name'],
    identity,
    isolated_profile: false,
    app_data_root: 'roaming shell folder (disposable runner, not redirected)',
    credentials_in_app_environment: false,
  }
  const state = {}
  try {
    await runSmoke(installer, identity, evidence, state, ctx)
    evidence.status = 'passed'
    log('installer smoke passed')
  } catch (error) {
    evidence.error = `${error.name}: ${error.message}`
    if (state.before) {
      try {
        evidence.new_uninstall_entries = newEntriesSince(state.before)
      } catch (readError) {
        evidence.new_uninstall_entries_error = `${readError.name}: ${readError.message}`
      }
      log(`new uninstall entries since snapshot: ${JSON.stringify(evidence.new_uninstall_entries ?? null)}`)
    }
    collectDiagnostics(ctx, evidence)
    try {
      evidence.stopped_after_diagnostics = stopAfterFailure(ctx)
    } catch (cleanupError) {
      evidence.cleanup_error = `${cleanupError.name}: ${cleanupError.message}`
    }
    log(`installer smoke failed: ${evidence.error}`)
    throw error
  } finally {
    evidence.finished_at = nowIso()
    writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
