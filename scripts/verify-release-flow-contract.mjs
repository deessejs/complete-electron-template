import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const root = new URL('../', import.meta.url)
const read = (path) => readFile(new URL(path, root), 'utf8')
const [publisher, releaseWorkflow, versionWorkflow, stage, validate, behaviorWorkflow, defaults] = await Promise.all([
  read('scripts/publish-desktop.mjs'),
  read('.github/workflows/publish-desktop.yml'),
  read('.github/workflows/version-desktop.yml'),
  read('scripts/stage-desktop-release.mjs'),
  read('scripts/validate-release-commit.mjs'),
  read('.github/workflows/release-flow-behavior.yml'),
  read('scripts/check-generated-defaults.mjs')
])
const [templateRelease, updateProof, updateTarget, updateHarness, behaviorTests] = await Promise.all([
  read('.github/workflows/template-windows-release.yml'),
  read('.github/workflows/template-windows-update-proof.yml'),
  read('apps/desktop/src/main/update-target.ts'),
  read('scripts/windows-update-proof.py'),
  read('scripts/test-release-flow.mjs')
])

// Token and secret scope: the signing job reads secrets but never holds a write token; the staging job holds the write token but never reads secrets.
const topLevelPermissions = releaseWorkflow.slice(0, releaseWorkflow.indexOf('\nconcurrency:'))
const buildJob = releaseWorkflow.slice(releaseWorkflow.indexOf('  build-signed-windows:'), releaseWorkflow.indexOf('  stage-release:'))
const stageJob = releaseWorkflow.slice(releaseWorkflow.indexOf('  stage-release:'))
assert.ok(topLevelPermissions.includes('permissions: {}'), 'the workflow must grant no token scope at the top level')
assert.ok(buildJob.includes('contents: read') && !buildJob.includes('contents: write'), 'the signing job must hold read-only contents')
assert.ok(!buildJob.includes('GITHUB_TOKEN') && !buildJob.includes('GH_TOKEN'), 'the signing job must not receive a GitHub token')
assert.equal((releaseWorkflow.match(/secrets\.WINDOWS_CERTIFICATE_\w+/g) ?? []).length, 2, 'exactly two signing secrets are referenced')
assert.ok(releaseWorkflow.match(/secrets\.WINDOWS_CERTIFICATE_\w+/g).every((ref) => buildJob.includes(ref)), 'signing secrets are referenced only by the signing job')
assert.ok(!stageJob.includes('WINDOWS_CERTIFICATE'), 'the staging job must not receive signing secrets')
assert.ok(stageJob.includes('contents: write') && stageJob.includes('actions: read'), 'write scope is granted only to the staging job')

// Default-off gate: both jobs require the repository variable, so an unset variable skips every job.
assert.equal(releaseWorkflow.split("vars.WINDOWS_RELEASE_ENABLED == 'true'").length - 1, 2, 'both jobs must be gated by WINDOWS_RELEASE_ENABLED')
assert.equal(releaseWorkflow.split('environment: windows-release').length - 1, 2, 'both jobs must wait for windows-release protection')
assert.ok(!releaseWorkflow.includes('pull_request') && !releaseWorkflow.includes('pull_request_target'), 'publisher must not run for pull requests')
assert.ok(releaseWorkflow.includes("github.repository != 'deessejs/complete-electron-template'"), 'template repository must never publish')
assert.ok(stageJob.indexOf('scripts/verify-desktop-signature.ps1') < stageJob.indexOf('scripts/stage-desktop-release.mjs'), 'signature and metadata verification must precede staging')
assert.ok(buildJob.indexOf('scripts/validate-release-commit.mjs') < buildJob.indexOf('pnpm install') &&
  buildJob.indexOf('scripts/validate-release-commit.mjs') < buildJob.indexOf('WINDOWS_CERTIFICATE_BASE64'), 'commit validation must precede dependency install and signing')
assert.ok(/name: Stage immutable assets[\s\S]*?GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}[\s\S]*?run: node scripts\/stage-desktop-release\.mjs/.test(stageJob),
  'the write token must be scoped to the staging step')

// Publisher: signs and never publishes or receives a token.
assert.ok(publisher.includes('readReleaseConfig') && publisher.includes('PUBLISH_WINDOWS_RELEASE'), 'publisher must require the protected workflow and shared config gate')
assert.ok(!publisher.includes('GH_TOKEN') && !publisher.includes('gh '), 'the build script must never receive a GitHub token')

// Staging: validates before any write, uses list-based draft lookup, and publishes last.
assert.ok(!stage.includes('--clobber') && !stage.includes("'gh'") && !stage.includes('gh release'), 'staging must not overwrite or shell out to gh')
assert.ok(!stage.includes('releases/tags/'), 'staging must not rely on get-release-by-tag, which does not return drafts')
assert.ok(stage.includes('draft: true') && stage.includes('draft: false'), 'staging must create a draft and publish it')
assert.ok(stage.indexOf('readReleaseConfig()') < stage.indexOf("method: 'POST'"), 'every validation must run before the first write')
assert.ok(stage.indexOf("'validate-release-commit.mjs'") < stage.indexOf("method: 'POST'") &&
  stage.indexOf("'verify-desktop-release.mjs'") < stage.indexOf("method: 'POST'"), 'commit and asset validation must run before the first write')
assert.ok(stage.indexOf("method: 'PATCH'") > stage.lastIndexOf('assertKnownAssets(assets, files, { complete: true })'), 'publishing must follow full asset verification')

// Commit guard.
assert.ok(validate.includes('readReleaseConfig') && validate.includes('Only a Changesets version commit'), 'only version commits may start a signed release')

// Version workflow: no token scope at the top level; write only in the Changesets job.
assert.ok(!versionWorkflow.slice(0, versionWorkflow.indexOf('\nconcurrency:')).includes('write'), 'version workflow top level must be read-only')
assert.ok(!versionWorkflow.includes('publish:') && versionWorkflow.includes('statuses: write'), 'Changesets may version packages but must not publish')

// Behavior coverage runs as its own single-purpose workflow.
assert.ok(behaviorWorkflow.includes('node scripts/test-release-flow.mjs') && !behaviorWorkflow.includes('secrets.'), 'behavior tests must run without secrets')

assert.ok(defaults.includes('const updatesEnabled = false') || defaults.includes('unconfigured'), 'generated-project defaults must remain disabled')

// The generic publish path keeps the template hard block and never sets the template opt-in.
assert.ok(!releaseWorkflow.includes('DESKTOP_RELEASE_TEMPLATE_OPT_IN'), 'the generic publish workflow must never set the template opt-in')

// Template release: manual only, template-only, default-off, environment-gated, opt-in overlay before validation.
const templateBuild = templateRelease.slice(templateRelease.indexOf('  build-signed-windows:'), templateRelease.indexOf('  stage-release:'))
const templateStage = templateRelease.slice(templateRelease.indexOf('  stage-release:'))
assert.ok(templateRelease.includes('on:\n  workflow_dispatch:') && !/\n  push:/.test(templateRelease), 'template release must be manual only')
assert.equal(templateRelease.split("vars.WINDOWS_TEMPLATE_RELEASE_ENABLED == 'true'").length - 1, 2, 'both template jobs must require the separate opt-in variable')
assert.equal(templateRelease.split('environment: windows-release').length - 1, 2, 'both template jobs must wait for windows-release protection')
assert.ok(templateRelease.includes("github.repository == 'deessejs/complete-electron-template'") && templateRelease.includes("github.ref == 'refs/heads/main'"), 'template release must be scoped to the template repository and main')
assert.ok(templateBuild.indexOf('apply-template-release-overlay.mjs') < templateBuild.indexOf('validate-release-commit.mjs'), 'the template overlay must precede validation')
assert.ok(!templateStage.includes('WINDOWS_CERTIFICATE'), 'the template staging job must not receive signing secrets')
assert.ok(!templateBuild.includes('GH_TOKEN') && !templateBuild.includes('GITHUB_TOKEN'), 'the template signing job must not receive a GitHub token')

// Update proof: manual, default-off, environment-gated, read-only, no secrets.
assert.ok(updateProof.includes('on:\n  workflow_dispatch:') && !/\n  push:/.test(updateProof), 'update proof must be manual only')
assert.ok(updateProof.includes("vars.WINDOWS_UPDATE_PROOF_ENABLED == 'true'") && updateProof.includes('environment: windows-release'), 'update proof must be default-off and environment-gated')
assert.ok(updateProof.includes('contents: read') && !updateProof.includes('contents: write') && !updateProof.includes('secrets.'), 'update proof must hold read-only scope and no secrets')
assert.ok(updateProof.includes('python scripts/windows-update-proof.py') && updateProof.includes('verify-desktop-signature.ps1'), 'update proof must verify signatures before running the harness')

// Updates stay disabled in committed code; only the opt-in overlay enables them.
assert.ok(updateTarget.includes('enabled: false') && updateTarget.includes("owner: ''") && updateTarget.includes("repo: ''"), 'committed update target must default to disabled')

// Proof credentials: none in the workflow; the public download needs no token and the harness strips any credential from the app environment.
assert.ok(!updateProof.includes('GH_TOKEN') && !updateProof.includes('github.token') && !updateProof.includes('secrets.'), 'update proof must not expose any credential')
assert.ok(updateProof.includes('https://api.github.com/repos/') && updateProof.includes('-Headers $headers') && !updateProof.includes('gh release download'), 'update proof must download published assets unauthenticated')
assert.ok(updateHarness.includes('SECRET_ENV_NAMES = ("GH_TOKEN", "GITHUB_TOKEN")') && updateHarness.includes('def clean_env'), 'harness must strip credentials from the app environment')

// Proof determinism: no fixed sleep decides relaunch handling; waits are condition-based with timeouts.
assert.ok(!updateHarness.includes('time.sleep(30)') && !updateHarness.includes('relaunched copies to sleep'), 'relaunch handling must not depend on a fixed sleep')
assert.ok(updateHarness.includes('def wait_for_relaunched_update') && updateHarness.includes('def identify_installed_copy') && updateHarness.includes('def pre_migration_backup'), 'harness must verify installed sources, applied update, and the v2 backup')

// UI driver: Windows UI Automation only. No debugging switch, no listener, and the driver is pinned.
assert.ok(!updateHarness.includes('--remote-debugging') && !updateHarness.includes('connect_over_cdp') && !updateHarness.includes('playwright'), 'the proof must not use a debugging switch, a debugging listener, or a browser driver')
assert.ok(updateHarness.includes('from pywinauto import Desktop') && updateProof.includes('python -m pip install pywinauto==0.6.9'), 'the UI driver must be pywinauto, pinned in the workflow')
assert.ok(!updateProof.includes('playwright'), 'the proof workflow must not install a browser driver')

// Database location: discovered from the app's own first launch, never assumed from the product name.
assert.ok(updateHarness.includes('def app_databases') && updateHarness.includes('exactly one app database'), 'the database must be located by diffing the app-data folder across the first launch')
assert.ok(updateHarness.includes('"*/data/database.sqlite"') && updateHarness.includes('pre-migration-{version}.backup'), 'the database and backup names must match packages/db and the desktop userData layout')

// Shutdown: orderly by default. The only forced stop is the failure cleanup, which runs after diagnostics are captured.
assert.ok(updateHarness.includes('def close_app_in_order') && !updateHarness.includes('def stop_relaunched_copies'), 'the app must be closed in order; relaunched copies are observed, not killed')
assert.equal((updateHarness.match(/"\/F"/g) ?? []).length, 1, 'only the failure cleanup may force-stop a process')
assert.ok(updateHarness.indexOf('def stop_after_failure') < updateHarness.indexOf('"/F"') && updateHarness.indexOf('"/F"') < updateHarness.indexOf('def run_proof'), 'the forced stop must live in the failure cleanup')
assert.ok(!/\btime\.sleep\(\s*\d{2,}/.test(updateHarness), 'no long fixed sleep may decide any step')

// Diagnostics: sanitized. The database file is never copied and logs pass through redaction.
assert.ok(!updateHarness.includes('shutil.copy') && !updateHarness.includes('copy2('), 'diagnostics must never copy the app database')
assert.ok(updateHarness.includes('def sanitize') && updateHarness.includes('REDACTIONS') && updateHarness.includes('LOG_TAIL_CHARACTERS'), 'diagnostic logs must be redacted and capped')
assert.ok(updateProof.includes('update-proof-diagnostics') && updateProof.includes('update-proof-evidence.json'), 'the proof workflow must retain the evidence and the sanitized diagnostics')

// Merge strategy: the validator accepts one-parent or two-parent commits, and the behavior tests cover both merge shapes.
assert.ok(validate.includes("'rev-list', '--parents'") && validate.includes('parents.length > 2'), 'the validator must refuse octopus merges and root commits explicitly')
assert.ok(behaviorTests.includes('two-parent merge whose net change is a version commit') && behaviorTests.includes('two-parent merge that carries app code'), 'behavior tests must cover accepted and refused merge commits')

// Release base policy: bounded by the push event's previous tip, never by HEAD^1 alone; manual path accepts only two-parent merges.
assert.ok(!validate.includes('${sha}^1'), 'the validator must not judge a release by HEAD^1 alone')
assert.ok(validate.includes('GITHUB_EVENT_BEFORE') && validate.includes("'merge-base', '--is-ancestor'") && validate.includes('RELEASE_BASE_OUTPUT'), 'the validator must bound releases by the push event and retain the base')
assert.ok(validate.includes('two-parent merge commit') && validate.includes('real previous branch tip'), 'the validator must refuse unbounded manual squash or rebase commits and fake base tips')
assert.equal((releaseWorkflow.match(/GITHUB_EVENT_BEFORE: \$\{\{ github\.event\.before \}\}/g) ?? []).length, 1, 'the build job must bound its validation by the push event')
assert.ok(releaseWorkflow.includes('EVENT_BEFORE: ${{ github.event.before }}') && releaseWorkflow.includes('echo "GITHUB_EVENT_BEFORE=$EVENT_BEFORE"'), 'the staging job must bound its validation by the same push event')
assert.ok(releaseWorkflow.includes('name: windows-release-base') && releaseWorkflow.includes('run-id: ${{ inputs.source_run_id }}'), 'a manual retry must use the base the source run validated')
assert.ok(behaviorTests.includes('multi-commit landing whose earlier commit carries app code') && behaviorTests.includes('previous tip is not an ancestor') && behaviorTests.includes('squash or rebase commit on the manual path'), 'behavior tests must cover multi-commit, ambiguous-base, and manual squash cases')
assert.ok(behaviorTests.includes('older tags and an unrelated draft present'), 'behavior tests must cover the first release with older tags and drafts present')

// Installer preview smoke: an unsigned disposable artifact, no debugging switch, no listener, no credentials, read-only.
const [releaseDesktop, smoke] = await Promise.all([
  read('.github/workflows/release-desktop.yml'),
  read('scripts/windows-installer-smoke.py')
])
assert.ok(releaseDesktop.includes('permissions:\n  contents: read') && !releaseDesktop.includes('secrets.') && !releaseDesktop.includes('GH_TOKEN'), 'the installer preview must hold read-only scope and no credentials')
assert.ok(releaseDesktop.includes('python -m pip install pywinauto==0.6.9') && releaseDesktop.includes('python scripts/windows-installer-smoke.py'), 'the preview job must run the pinned UI Automation smoke test')
assert.ok(!releaseDesktop.includes('--remote-debugging') && !smoke.includes('--remote-debugging') && !smoke.includes('playwright') && !smoke.includes('connect_over_cdp'), 'the installer smoke must use no debugging switch or browser driver')
assert.ok(smoke.includes('"Settings"') && smoke.includes('sentinel_survived_relaunch') && smoke.includes('publisher=None') && updateHarness.includes('signature_checked'), 'the smoke must check Settings, the sentinel after relaunch, and must not claim a signature')
assert.ok(smoke.includes('proof.canonical_identity(') && smoke.includes('proof.identify_installed_copy(') && smoke.includes('before=before') && !smoke.includes('"/D='), 'the smoke must identify the install from a fresh registration matched to the canonical identity, with no requested directory')
assert.ok(updateHarness.includes('def canonical_identity') && updateHarness.includes('def matching_registrations') && updateHarness.includes('def resolve_installation') && updateHarness.includes('def identify_installed_copy') && updateHarness.includes('KNOWN_FOLDER_IDS'), 'the identity, registration matching, and shell-folder logic must live in the shared harness')
assert.ok(smoke.includes('use_shell_app_data') && smoke.includes('"roaming"') && smoke.includes('stop_after_failure') && !smoke.includes('os.environ["APPDATA"]'), 'the smoke must read the shell app-data folder the app uses, never redirect APPDATA, and stop only after diagnostics')
assert.ok(!smoke.includes('except Exception:\n        pass') && !smoke.includes('skip'), 'the smoke must never pass by skipping or swallowing a failure')

// Uninstall-registry contract: enumerated in Python winreg over explicit views, never through PowerShell output parsing.
const [registryTest] = await Promise.all([read('scripts/test-windows-registry-enumeration.py')])
assert.ok(updateHarness.includes('import winreg') && updateHarness.includes('REGISTRY_VIEWS') && updateHarness.includes('KEY_WOW64_32KEY') && updateHarness.includes('KEY_WOW64_64KEY'), 'registry enumeration must use explicit winreg views')
assert.ok(!updateHarness.includes('Get-ItemProperty') && !smoke.includes('Get-ItemProperty'), 'registry enumeration must not depend on PowerShell output parsing')
assert.ok(updateHarness.includes('ERROR_NO_MORE_ITEMS') && updateHarness.includes('raise RuntimeError(f"Cannot enumerate'), 'only a genuinely absent key is tolerated; other registry errors are raised')
assert.ok(updateHarness.includes('if entry["view"] != "current-user"'), 'the proof must require the per-user registration view')
assert.ok(registryTest.includes('CreateKeyEx') && registryTest.includes('DeleteKey') && registryTest.includes('FIXTURE') && !registryTest.includes('print(entry'), 'the registry contract test must create and delete only its own fixtures and list no unrelated entries')
assert.ok(releaseDesktop.indexOf('scripts/test-windows-registry-enumeration.py') < releaseDesktop.indexOf('scripts/windows-installer-smoke.py'), 'the registry contract must be checked before the smoke runs')

// Unsigned update preview: explicit opt-in, read-only, no secrets or environment, never publishes, and separate from the signed path.
const [unsignedPreview, unsignedScript, mainProcess] = await Promise.all([
  read('.github/workflows/unsigned-update-preview.yml'),
  read('scripts/prepare-unsigned-update-preview.mjs'),
  read('apps/desktop/src/main/index.ts')
])
assert.ok(unsignedPreview.includes('permissions:\n  contents: read') && !unsignedPreview.includes('secrets.') && !unsignedPreview.includes('environment:'), 'the unsigned preview must hold read-only scope, no secrets, and no environment')
assert.ok(!unsignedPreview.includes('gh release') && !unsignedPreview.includes('--publish always') && !unsignedPreview.includes('WINDOWS_CERTIFICATE') && !unsignedPreview.includes('WINDOWS_PUBLISHER_NAME:'), 'the unsigned preview must never publish or receive signing configuration')
assert.ok(unsignedScript.includes("UNSIGNED_PREVIEW_OPT_IN !== '1'") && unsignedScript.includes('Signing configuration must be absent') && unsignedScript.includes("feed.hostname !== '127.0.0.1'"), 'the unsigned preparation must require the opt-in, refuse signing configuration, and accept only a loopback feed')
assert.ok(updateHarness.includes('Set exactly one mode') && updateHarness.includes('http://127.0.0.1:') && updateHarness.includes('"unsigned-preview"'), 'the proof harness must fail closed unless exactly one mode is chosen, and record the unsigned mode')
assert.ok(mainProcess.includes("url.hostname === '127.0.0.1'") && mainProcess.includes("provider: 'github', owner: updateOwner, repo: updateRepo") && mainProcess.includes('if (previewFeedUrl !== \'\') {'), 'the main process must use the GitHub feed unless a loopback preview feed is set, and never replace the signed feed otherwise')
assert.ok(updateProof.includes('WINDOWS_PUBLISHER_NAME') && updateProof.includes('verify-desktop-signature.ps1') && !unsignedPreview.includes('WINDOWS_PUBLISHER_NAME:'), 'the signed proof keeps its publisher requirement and signature check; the unsigned preview never sets one')

// Unsigned test prereleases: explicit test versions only, never Latest, no secrets, and the proof selects only its own tags.
const unsignedTest = await read('.github/workflows/unsigned-test-prerelease.yml')
assert.ok(unsignedTest.includes('make_latest=false') && !unsignedTest.includes('make_latest=true') && unsignedTest.includes('-F prerelease=true'), 'the test prereleases must never be marked Latest')
assert.ok(!unsignedTest.includes('secrets.') && !unsignedTest.includes('WINDOWS_CERTIFICATE') && !unsignedTest.includes('WINDOWS_PUBLISHER_NAME:'), 'the test prerelease workflow must use no secrets and no signing configuration')
assert.ok(unsignedTest.includes("-test\\.\\d+$'") && unsignedTest.includes("git/ref/tags/v$version") && unsignedTest.includes('refusing to overwrite'), 'the test versions must be explicit and existing tags must never be overwritten')

console.log('Release-flow contract, token scope, default-off gate, and validation ordering are valid.')
