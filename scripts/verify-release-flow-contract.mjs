import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = new URL('../', import.meta.url)
const read = (path) => readFile(new URL(path, root), 'utf8')
const [publisher, releaseWorkflow, versionWorkflow, stage, commitGuard, defaults] = await Promise.all([
  read('scripts/publish-desktop.mjs'),
  read('.github/workflows/publish-desktop.yml'),
  read('.github/workflows/version-desktop.yml'),
  read('scripts/stage-desktop-release.mjs'),
  read('scripts/validate-release-commit.mjs'),
  read('scripts/check-generated-defaults.mjs')
])

assert.ok(publisher.indexOf("['--filter', 'web', 'build']") < publisher.indexOf("['--filter', 'desktop', 'build']") &&
  publisher.indexOf("['--filter', 'desktop', 'build']") < publisher.indexOf("'--publish', 'never'"), 'clean runner must build web and desktop before electron-builder')
assert.ok(publisher.includes('PUBLISH_WINDOWS_RELEASE') && publisher.includes('GITHUB_REPOSITORY'), 'publisher must require the protected workflow and exact repository')
assert.ok(releaseWorkflow.includes("github.repository != 'deessejs/complete-electron-template'"), 'template repo must never publish')
assert.ok(releaseWorkflow.includes('environment: windows-release'), 'publishing must wait for environment protection')
assert.ok(releaseWorkflow.includes('contents: read') && /permissions:\s*\n\s+contents: write/.test(releaseWorkflow), 'write permission must be job scoped')
assert.ok(releaseWorkflow.indexOf('scripts/verify-desktop-release.mjs') < releaseWorkflow.indexOf('scripts/stage-desktop-release.mjs'), 'signature and metadata verification must precede staging')
assert.ok(/name: Stage immutable assets[\s\S]*?GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}[\s\S]*?run: node scripts\/stage-desktop-release\.mjs/.test(releaseWorkflow), 'gh release commands need the token in their own step')
assert.ok(!releaseWorkflow.includes('pull_request') && !releaseWorkflow.includes('pull_request_target'), 'publisher must not run for pull requests')
assert.ok(!stage.includes('--clobber') && stage.includes('asset.digest !== local.get(asset.name)'), 'staging must reject changed assets and never overwrite')
assert.ok(stage.includes('release.tag_name !== tag || release.target_commitish !== sha') && stage.includes('if (!release.draft)'), 'existing releases must match this tag and commit; published releases only dedupe exact matches')
assert.ok(stage.includes("gh(['release', 'edit', tag, '--draft=false'])"), 'publishing the release must be the final stage operation')
assert.ok(commitGuard.includes("path === 'apps/desktop/package.json'") && commitGuard.includes('Only a Changesets version commit'), 'only version commits may trigger publishing')
assert.ok(commitGuard.includes("changed.includes('apps/desktop/CHANGELOG.md')") && stage.includes('apps/desktop/CHANGELOG.md'), 'release tag requires a desktop changelog and draft notes come from it')
assert.ok(!versionWorkflow.includes('publish:') && versionWorkflow.includes('statuses: write'), 'Changesets may version packages but must not publish packages')
assert.ok(defaults.includes('const updatesEnabled = false') || defaults.includes('unconfigured'), 'generated-project defaults must remain disabled')

const packageJson = JSON.parse(await read('apps/desktop/package.json'))
const version = packageJson.version
const fixtureDir = await mkdtemp(join(tmpdir(), 'desktop-release-fixture-'))
try {
  await mkdir(fixtureDir, { recursive: true })
  const installerName = `Fixture Setup ${version}.exe`
  const installerBytes = Buffer.from('synthetic unsigned metadata fixture; never uploaded')
  await writeFile(join(fixtureDir, installerName), installerBytes)
  await writeFile(join(fixtureDir, `${installerName}.blockmap`), 'fixture blockmap')
  const sha512 = createHash('sha512').update(installerBytes).digest('base64')
  const metadataPath = join(fixtureDir, 'latest.yml')
  const makeMetadata = (metadataVersion) => [
    `version: ${metadataVersion}`,
    'files:',
    `  - url: ${installerName}`,
    `    sha512: ${sha512}`,
    `    size: ${installerBytes.length}`,
    `path: ${installerName}`,
    `sha512: ${sha512}`,
    `size: ${installerBytes.length}`,
    'releaseDate: 2026-01-01T00:00:00.000Z',
    ''
  ].join('\n')
  await writeFile(metadataPath, makeMetadata(version))
  const verify = () => spawnSync(process.execPath, ['scripts/verify-desktop-release.mjs'], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, DESKTOP_RELEASE_DIR: fixtureDir },
    encoding: 'utf8',
    stdio: 'pipe'
  })
  const valid = verify()
  assert.equal(valid.status, 0, `valid metadata fixture should pass: ${valid.stderr}`)
  await writeFile(metadataPath, makeMetadata('999.0.0'))
  assert.notEqual(verify().status, 0, 'version-mismatched metadata fixture must fail')
} finally {
  await rm(fixtureDir, { recursive: true, force: true })
}

console.log('Release-flow contract, clean-runner build order, token scope, and metadata fixtures are valid.')
