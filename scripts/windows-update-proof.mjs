// Windows update proof for the template app. Runs only from the manually dispatched proof workflow.
//
// Steps (every wait is condition-based with a fixed timeout; nothing sleeps for a guessed interval):
//
// 1. Silently installs the real v1 installer (NSIS /S /D=) and identifies the installed copy from the uninstall
//    registration created by that install. The registration must be new, in the current-user view, carry the exact
//    product name or the product name plus the version, and carry the version. Its location must agree with every
//    location the registration names, and the folder must hold exactly one application executable whose ProductVersion
//    is the version. The executable's Authenticode signature is checked against the owner-supplied publisher.
// 2. Drives the app only through Windows UI Automation (scripts/windows/ui-automation.ps1). The app is started with no
//    extra switches: no remote-debugging port and no new listener.
// 3. Starts v1. Readiness is the app's own visible page, which the app shows only after its migrations.
//    The database location is discovered by diffing the app-data folder across that first launch: exactly one
//    new "<app>/data/database.sqlite" must appear. The app's name is not assumed.
// 4. Records a distinct row while no app process is running.
// 5. Starts v1 again, uses the app's own "Download" and "Restart to update" controls, and waits for it to quit.
// 6. Waits for the NSIS updater to finish and the app to be relaunched by its own updater. The v2 identification
//    requires the same registration key as v1, the v2 version, and the same signature checks. Nothing is killed.
// 7. Waits for the v2 page, then checks the v2 pre-migration backup (integrity ok and containing the recorded row),
//    the same database file, and the same row.
// 8. Closes the app in order: UI Automation's Close control, or Alt+F4 on the focused window, then a wait for exit.
//
// Failures: diagnostics are captured first. They never include the database file, credentials, or row contents,
// and logs are redacted and capped. Only after that is anything forcibly stopped, and the stop is recorded.
import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join, parse, relative } from 'node:path'
import {
  MARKER,
  TIMEOUTS,
  appDatabases,
  appProcesses,
  assertNoAppRunning,
  canonicalIdentity,
  clickButton,
  closeAppInOrder,
  collectDiagnostics,
  createContext,
  enableScreenReaderFlag,
  restoreScreenReaderFlag,
  event,
  identifyInstalledCopy,
  knownFolder,
  launchApp,
  log,
  nowIso,
  preMigrationBackup,
  rowsWithMarker,
  runWindows,
  safeFileVersion,
  sameSet,
  sameVersion,
  seedSentinelRow,
  sha256,
  stopAfterFailure,
  uninstallSnapshot,
  waitFor,
  waitForText,
} from './windows/update-proof-lib.mjs'

const RUNNER_TEMP = process.env.RUNNER_TEMP
if (!RUNNER_TEMP) throw new Error('RUNNER_TEMP must be set by the runner')
const requireEnv = (name) => {
  const value = process.env[name]
  if (value === undefined) throw new Error(`${name} must be set`)
  return value
}

function installV1(ctx, installer) {
  if (existsSync(ctx.installDir)) throw new Error('The proof requires a clean install directory; refusing to reuse one.')
  // NSIS silent install into a fixed directory; /D= must be the last argument.
  const result = spawnSync(installer, ['/S', `/D=${ctx.installDir}`], { timeout: TIMEOUTS.installer * 1000, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`The v1 installer exited with code ${result.status}`)
}

async function waitForRelaunchedUpdate(ctx, exe, installerStem, version, evidence) {
  // The installer has finished, the installed executable reports the new version, and the app is running again.
  const relaunched = await waitFor(() => {
    const installerRunning = runWindows({ op: 'processes-named', name: installerStem }).processes ?? []
    if (installerRunning.length > 0 || !sameVersion(safeFileVersion(exe), version)) return null
    const processes = appProcesses(ctx)
    return processes.length > 0 ? processes : null
  }, TIMEOUTS.installer, `the installer to finish and the updater to relaunch v${version}`, 5000)
  event(evidence, `updater installed and relaunched v${version}`, { relaunched_processes: relaunched.length })
}

async function runProof(ctx, evidence, state) {
  ctx.appData = knownFolder('roaming')
  evidence.app_data_root = 'roaming shell folder'
  const v1Version = requireEnv('V1_TAG').replace(/^v+/, '')
  const v2Version = requireEnv('V2_TAG').replace(/^v+/, '')
  // Exactly one mode. The signed proof needs the owner's publisher and verifies signatures. The unsigned preview is
  // an explicit opt-in: it never verifies a publisher, is recorded as unsigned, and must use a loopback feed.
  const publisher = process.env.WINDOWS_PUBLISHER_NAME || null
  const unsigned = process.env.UNSIGNED_PREVIEW === '1'
  if (unsigned === (publisher !== null)) {
    throw new Error('Set exactly one mode: WINDOWS_PUBLISHER_NAME for the signed proof, or UNSIGNED_PREVIEW=1 for the unsigned preview')
  }
  if (unsigned) {
    // Two explicit feeds only: the disposable loopback feed, or the template's GitHub Releases for test prereleases.
    const feedMode = process.env.UPDATE_FEED ?? 'loopback'
    let feed
    if (feedMode === 'loopback') {
      feed = process.env.FEED_URL ?? ''
      if (!feed.startsWith('http://127.0.0.1:')) throw new Error('The unsigned preview requires a loopback feed URL on 127.0.0.1')
    } else if (feedMode === 'github-test-prerelease') {
      for (const tag of [requireEnv('V1_TAG'), requireEnv('V2_TAG')]) {
        if (!/^v\d+\.\d+\.\d+-test\.\d+$/.test(tag)) throw new Error(`${tag} is not an explicit test prerelease tag`)
      }
      feed = 'https://github.com/deessejs/complete-electron-template/releases'
    } else {
      throw new Error(`Unknown UPDATE_FEED mode: ${feedMode}`)
    }
    evidence.build_kind = 'unsigned-preview'
    evidence.update_feed = feedMode
    evidence.feed_url = feed
  } else {
    evidence.build_kind = 'signed'
  }
  const expectedV2Text = requireEnv('EXPECTED_V2_TEXT')
  const installerV2 = requireEnv('V2_INSTALLER')
  const installerV1 = requireEnv('V1_INSTALLER')

  const identityV1 = canonicalIdentity(v1Version)
  const identityV2 = canonicalIdentity(v2Version)
  const beforeV1 = uninstallSnapshot()
  installV1(ctx, installerV1)
  event(evidence, `installed v${v1Version} silently`)
  const exe = await identifyInstalledCopy(identityV1, ctx.installDir, evidence, 'installed_v1', { before: beforeV1, publisher })
  const v1Key = evidence.installed_v1.registration.key

  // 1. First launch: the app creates its own database through its own migrations.
  // Expose the app's web content to UI Automation the way an assistive technology would; restored in main().
  state.screenReaderBefore = enableScreenReaderFlag()
  evidence.screen_reader_flag = { enabled_for_run: true, restored_after_run: false }
  const databasesBefore = appDatabases(ctx)
  launchApp(ctx, exe)
  await waitForText(ctx, 'Settings', TIMEOUTS.window, 'the first page, which the app shows after its migrations')
  const created = [...appDatabases(ctx)].filter((path) => !databasesBefore.has(path))
  if (created.length !== 1) throw new Error(`Expected the first launch to create exactly one app database, found ${created.length}`)
  const database = created[0]
  evidence.database = database
  evidence.database_location = relative(ctx.appData, database)
  event(evidence, 'first launch created the app database', { location: evidence.database_location })
  await closeAppInOrder(ctx, evidence, 'first launch')

  // 2. Record a distinct row while no app process is running.
  assertNoAppRunning(ctx, 'seeding the recorded row')
  evidence.seeded_row_id = seedSentinelRow(database)
  event(evidence, 'seeded the recorded row', { row_id: evidence.seeded_row_id })

  // 3. v1 uses its own update controls to fetch and apply v2.
  launchApp(ctx, exe)
  await waitForText(ctx, 'Settings', TIMEOUTS.window, 'the v1 page')
  await waitForText(ctx, `Version ${v2Version} is available`, TIMEOUTS.update_ready, `the app to offer v${v2Version}`)
  await clickButton(ctx, 'Download', TIMEOUTS.window)
  await waitForText(ctx, `Version ${v2Version} is ready`, TIMEOUTS.update_ready, `the app to finish downloading v${v2Version}`)
  event(evidence, `app downloaded v${v2Version} through its own control`)
  await clickButton(ctx, 'Restart to update', TIMEOUTS.window)
  await waitFor(() => (appProcesses(ctx).length === 0 ? true : null), TIMEOUTS.app_exit, 'the v1 app to quit for the update')
  event(evidence, 'v1 quit for the update')

  // 4. The updater installs v2 and relaunches the app. Nothing is killed; the relaunch is observed.
  await waitForRelaunchedUpdate(ctx, exe, parse(installerV2).name, v2Version, evidence)
  await identifyInstalledCopy(identityV2, ctx.installDir, evidence, 'installed_v2', { before: null, requiredKey: v1Key, publisher })

  // 5. The relaunched v2 must show its own page (after its migrations) and use the same database.
  await waitForText(ctx, expectedV2Text, TIMEOUTS.window, 'the v2 page with its visible text')
  evidence.visible_v2_text = expectedV2Text
  event(evidence, `observed v${v2Version} page`)
  if (!sameSet(appDatabases(ctx), new Set([database]))) {
    throw new Error(`Expected the same single database after the update, found ${JSON.stringify([...appDatabases(ctx)].sort())}`)
  }
  await closeAppInOrder(ctx, evidence, 'updated launch')

  // 6. Check the database only after the app has exited cleanly.
  assertNoAppRunning(ctx, 'checking the database after the update')
  const rows = rowsWithMarker(database)
  if (JSON.stringify(rows) !== JSON.stringify([[evidence.seeded_row_id, MARKER]])) {
    throw new Error(`Recorded row changed or disappeared after the update: ${JSON.stringify(rows)}`)
  }
  evidence.row_after_update = { id: rows[0][0] }
  evidence.pre_migration_backup_v2 = preMigrationBackup(database, v2Version)
  if (!evidence.pre_migration_backup_v2.recorded_row_present) {
    throw new Error('The v2 pre-migration backup does not contain the recorded row')
  }
}

async function main() {
  const v1Tag = requireEnv('V1_TAG')
  const v2Tag = requireEnv('V2_TAG')
  if (v1Tag === v2Tag) throw new Error('v1 and v2 must be different versions')
  const evidencePath = requireEnv('EVIDENCE_PATH')
  const evidence = {
    status: 'failed',
    started_at: nowIso(),
    v1_tag: v1Tag,
    v2_tag: v2Tag,
    v1_installer_sha256: sha256(requireEnv('V1_INSTALLER')),
    v2_installer_sha256: sha256(requireEnv('V2_INSTALLER')),
  }
  const ctx = createContext({
    appData: '',
    installDir: join(RUNNER_TEMP, 'update-proof-app'),
    diagDir: join(RUNNER_TEMP, 'update-proof-diagnostics'),
  })
  const state = {}
  try {
    await runProof(ctx, evidence, state)
    evidence.status = 'passed'
    log('proof passed')
  } catch (error) {
    evidence.error = `${error.name}: ${error.message}`
    collectDiagnostics(ctx, evidence)
    try {
      evidence.stopped_after_diagnostics = stopAfterFailure(ctx)
    } catch (cleanupError) {
      evidence.cleanup_error = `${cleanupError.name}: ${cleanupError.message}`
    }
    log(`proof failed: ${evidence.error}`)
    throw error
  } finally {
    if (state.screenReaderBefore !== undefined) {
      restoreScreenReaderFlag(state.screenReaderBefore)
      evidence.screen_reader_flag.restored_after_run = true
    }
    evidence.finished_at = nowIso()
    writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
