// Behavior coverage for the desktop release flow. Runs only in GitHub Actions:
// a loopback mock of the GitHub REST API and throwaway git fixtures. No real release, tag, or secret is used.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { readReleaseConfig } from './release-config.mjs'

const execFileAsync = promisify(execFile)
const repository = 'fixture-owner/fixture-app'
const repositoryPath = `/repos/${repository}`
const fixtureToken = 'fixture-token'
const copiedScripts = [
  'release-config.mjs',
  'validate-release-commit.mjs',
  'verify-desktop-release.mjs',
  'stage-desktop-release.mjs'
]
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const pkg = (version, extra = {}) => `${JSON.stringify({
  name: 'desktop',
  private: true,
  version,
  repository: { type: 'git', url: 'https://github.com/fixture-owner/fixture-app.git' },
  ...extra
}, null, 2)}\n`
const builderConfig = (overrides = {}) => ({
  appId: 'com.fixture.app',
  productName: 'Fixture App',
  publish: [{ provider: 'github', owner: 'fixture-owner', repo: 'fixture-app' }],
  directories: { output: 'release' },
  win: { target: [{ target: 'nsis', arch: ['x64'] }], publisherName: ['Fixture Publisher'] },
  // Plain single-quoted strings: electron-builder macros must not be interpolated by JavaScript.
  nsis: { artifactName: '${name}-setup-${version}-${arch}.${ext}' },
  ...overrides
})
const changelog = (...versions) => `# Changelog\n\n${versions.map((v) => `## ${v}\n\n- Fixture entry ${v}.\n`).join('\n')}`
const changeset = (text) => `---\n"desktop": patch\n---\n\n${text}\n`

function git(cwd, args) {
  return execFileAsync('git', [
    '-c', 'user.name=Release Fixture',
    '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false',
    ...args
  ], { cwd }).then(({ stdout }) => stdout.trim())
}

async function writeTree(root, files) {
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path)
    if (content === null) {
      await rm(target, { force: true })
    } else {
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content)
    }
  }
}

async function commitTree(root, message, files) {
  await writeTree(root, files)
  await git(root, ['add', '-A'])
  await git(root, ['commit', '-q', '-m', message])
  return git(root, ['rev-parse', 'HEAD'])
}

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), 'release-flow-fixture-'))
  await mkdir(join(root, 'scripts'), { recursive: true })
  for (const name of copiedScripts) {
    await copyFile(fileURLToPath(new URL(name, import.meta.url)), join(root, 'scripts', name))
  }
  await git(root, ['init', '-q', '-b', 'main'])
  const base = await commitTree(root, 'base', {
    'apps/desktop/package.json': pkg('1.0.0'),
    'apps/desktop/electron-builder.json': `${JSON.stringify(builderConfig(), null, 2)}\n`,
    'apps/desktop/CHANGELOG.md': changelog('1.0.0'),
    '.changeset/feature-one.md': changeset('First fixture change.'),
    '.changeset/feature-two.md': changeset('Second fixture change.')
  })
  // Valid Changesets version commit: bumps the version, writes the changelog, consumes one changeset.
  const valid = await commitTree(root, 'version 1.1.0', {
    'apps/desktop/package.json': pkg('1.1.0'),
    'apps/desktop/CHANGELOG.md': changelog('1.1.0', '1.0.0'),
    '.changeset/feature-one.md': null
  })
  // Wrong commit: app code riding along with a version commit.
  const appCode = await commitTree(root, 'app code', {
    'apps/desktop/src/main/index.ts': 'export {}\n'
  })
  // Downgrade: a version commit whose version does not increase.
  await git(root, ['checkout', '-q', '--detach', base])
  const downgrade = await commitTree(root, 'version 0.9.0', {
    'apps/desktop/package.json': pkg('0.9.0'),
    'apps/desktop/CHANGELOG.md': changelog('0.9.0', '1.0.0'),
    '.changeset/feature-one.md': null
  })
  // Merge commit (the repository's convention): a version-only branch merged into base with --no-ff.
  // The release commit is judged by its net change against its first parent, which is the base branch.
  await git(root, ['checkout', '-q', '--detach', base])
  const versionBranch = await commitTree(root, 'version branch', {
    'apps/desktop/package.json': pkg('1.1.0'),
    'apps/desktop/CHANGELOG.md': changelog('1.1.0', '1.0.0'),
    '.changeset/feature-one.md': null
  })
  await git(root, ['checkout', '-q', '--detach', base])
  await git(root, ['merge', '--no-ff', '-q', '-m', 'merge version 1.1.0', versionBranch])
  const mergedVersion = await git(root, ['rev-parse', 'HEAD'])
  // Merge commit carrying app code: the merged net change includes app code, so it must be refused.
  await git(root, ['checkout', '-q', '--detach', base])
  const mixedBranch = await commitTree(root, 'version and app code branch', {
    'apps/desktop/package.json': pkg('1.1.0'),
    'apps/desktop/CHANGELOG.md': changelog('1.1.0', '1.0.0'),
    '.changeset/feature-one.md': null,
    'apps/desktop/src/main/index.ts': 'export {}\n'
  })
  await git(root, ['checkout', '-q', '--detach', base])
  await git(root, ['merge', '--no-ff', '-q', '-m', 'merge version and app code', mixedBranch])
  const mergedAppCode = await git(root, ['rev-parse', 'HEAD'])
  // Multi-commit landing (a rebase of two commits): app code first, then a version-only commit.
  // The last commit alone looks valid against its parent; only the range from the previous tip exposes the app code.
  await git(root, ['checkout', '-q', '--detach', base])
  const appFirst = await commitTree(root, 'app code first', {
    'apps/desktop/src/main/index.ts': 'export {}\n'
  })
  const versionLast = await commitTree(root, 'version last', {
    'apps/desktop/package.json': pkg('1.1.0'),
    'apps/desktop/CHANGELOG.md': changelog('1.1.0', '1.0.0'),
    '.changeset/feature-one.md': null
  })
  return {
    root,
    shas: { base, valid, appCode, downgrade, mergedVersion, mergedAppCode, appFirst, versionLast }
  }
}

// Synthetic installer bytes only; never signed, never uploaded anywhere.
async function writeReleaseAssets(root, {
  version = '1.1.0',
  installerName = `desktop-setup-${version}-x64.exe`,
  latestPath = installerName
} = {}) {
  const dir = join(root, 'apps/desktop/release')
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const bytes = Buffer.from(`synthetic unsigned fixture ${version}`)
  const sha512 = createHash('sha512').update(bytes).digest('base64')
  await writeFile(join(dir, installerName), bytes)
  await writeFile(join(dir, `${installerName}.blockmap`), 'blockmap-fixture')
  await writeFile(join(dir, 'latest.yml'), [
    `version: ${version}`,
    'files:',
    `  - url: ${installerName}`,
    `    sha512: ${sha512}`,
    `    size: ${bytes.length}`,
    `path: ${latestPath}`,
    `sha512: ${sha512}`,
    "releaseDate: '2026-01-01T00:00:00.000Z'",
    ''
  ].join('\n'))
  const files = new Map()
  for (const name of await readdir(dir)) {
    files.set(name, `sha256:${sha256(await readFile(join(dir, name)))}`)
  }
  return { installerName, digests: files }
}

async function startMockGitHub() {
  const state = {
    tags: new Map(),
    releases: [],
    writes: [],
    requests: [],
    nextReleaseId: 100,
    nextAssetId: 1000,
    failCreateAfterPersist: false
  }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks)
    const url = new URL(request.url, 'http://127.0.0.1')
    const path = url.pathname
    const label = `${request.method} ${path}`
    state.requests.push(label)
    if (request.method !== 'GET') state.writes.push(label)

    const reply = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(value === undefined ? '' : JSON.stringify(value))
    }
    if (request.headers.authorization !== `Bearer ${fixtureToken}`) return reply(401, { message: 'Bad credentials' })

    const json = request.headers['content-type'] === 'application/json' ? JSON.parse(raw.toString('utf8')) : undefined
    const publicAsset = (asset) => ({ id: asset.id, name: asset.name, digest: asset.digest, size: asset.size, state: 'uploaded' })
    const publicRelease = (release) => ({
      id: release.id,
      tag_name: release.tag_name,
      target_commitish: release.target_commitish,
      name: release.name,
      body: release.body,
      draft: release.draft,
      prerelease: release.prerelease,
      assets: release.assets.map(publicAsset)
    })
    const match = {
      tagRef: path.match(new RegExp(`^${repositoryPath}/git/ref/tags/(.+)$`)),
      byTag: path.match(new RegExp(`^${repositoryPath}/releases/tags/(.+)$`)),
      byId: path.match(new RegExp(`^${repositoryPath}/releases/(\\d+)$`)),
      assets: path.match(new RegExp(`^${repositoryPath}/releases/(\\d+)/assets$`))
    }

    if (request.method === 'GET' && match.tagRef) {
      const commit = state.tags.get(decodeURIComponent(match.tagRef[1]))
      return commit
        ? reply(200, { ref: `refs/tags/${match.tagRef[1]}`, object: { type: 'commit', sha: commit } })
        : reply(404, { message: 'Not Found' })
    }
    if (request.method === 'POST' && path === `${repositoryPath}/git/refs`) {
      const name = json.ref.replace('refs/tags/', '')
      if (state.tags.has(name)) return reply(422, { message: 'Reference already exists' })
      state.tags.set(name, json.sha)
      return reply(201, { ref: json.ref, object: { type: 'commit', sha: json.sha } })
    }
    if (request.method === 'GET' && path === `${repositoryPath}/releases`) {
      const page = Number(url.searchParams.get('page') ?? 1)
      // Drafts are included in the list for pushers, as on the real API.
      return reply(200, state.releases.slice((page - 1) * 100, page * 100).map(publicRelease))
    }
    if (request.method === 'GET' && match.byTag) {
      // Mirrors the reported behavior: get-release-by-tag never returns drafts.
      const found = state.releases.find((release) => release.tag_name === decodeURIComponent(match.byTag[1]) && !release.draft)
      return found ? reply(200, publicRelease(found)) : reply(404, { message: 'Not Found' })
    }
    if (request.method === 'POST' && path === `${repositoryPath}/releases`) {
      const created = {
        id: state.nextReleaseId++,
        tag_name: json.tag_name,
        target_commitish: json.target_commitish,
        name: json.name,
        body: json.body,
        draft: json.draft === true,
        prerelease: json.prerelease === true,
        assets: []
      }
      state.releases.push(created)
      if (state.failCreateAfterPersist) {
        state.failCreateAfterPersist = false
        return reply(500, { message: 'Simulated failure after the draft was persisted' })
      }
      return reply(201, publicRelease(created))
    }
    if (match.byId) {
      const found = state.releases.find((release) => release.id === Number(match.byId[1]))
      if (!found) return reply(404, { message: 'Not Found' })
      if (request.method === 'GET') return reply(200, publicRelease(found))
      if (request.method === 'PATCH') {
        if (typeof json.draft === 'boolean') found.draft = json.draft
        return reply(200, publicRelease(found))
      }
    }
    if (match.assets) {
      const found = state.releases.find((release) => release.id === Number(match.assets[1]))
      if (!found) return reply(404, { message: 'Not Found' })
      if (request.method === 'GET') return reply(200, found.assets.map(publicAsset))
      if (request.method === 'POST') {
        const name = url.searchParams.get('name')
        if (!name || found.assets.some((asset) => asset.name === name)) {
          return reply(422, { message: 'Asset is missing a name or already exists' })
        }
        const asset = {
          id: state.nextAssetId++,
          name,
          size: raw.length,
          digest: `sha256:${sha256(raw)}`
        }
        found.assets.push(asset)
        return reply(201, publicAsset(asset))
      }
    }
    return reply(404, { message: 'Not Found' })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  return {
    state,
    base: `http://127.0.0.1:${port}`,
    reset({ tags = {}, releases = [], failCreateAfterPersist = false } = {}) {
      state.tags = new Map(Object.entries(tags))
      state.releases = releases
      state.writes = []
      state.requests = []
      state.failCreateAfterPersist = failCreateAfterPersist
    },
    close: () => new Promise((resolve) => server.close(resolve))
  }
}

// `before` is the push event's previous branch tip. By default each run is a push whose previous tip is the fixture base.
async function runStage(root, { sha, tag, base, before = pushBase, env = {} }) {
  try {
    const { stdout } = await execFileAsync(process.execPath, ['scripts/stage-desktop-release.mjs'], {
      cwd: root,
      // A clean environment: CI variables from this job never leak into the fixture run.
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GH_TOKEN: fixtureToken,
        GITHUB_REPOSITORY: repository,
        GITHUB_SHA: sha,
        GITHUB_EVENT_BEFORE: before,
        RELEASE_TAG: tag,
        DESKTOP_RELEASE_API_URL: base,
        DESKTOP_RELEASE_UPLOAD_URL: base,
        ...env
      },
      maxBuffer: 16 * 1024 * 1024
    })
    return { ok: true, stdout }
  } catch (error) {
    return { ok: false, message: String(error.stderr || error.message) }
  }
}

const countWrites = (state, pattern) => state.writes.filter((write) => pattern.test(write)).length
const releasesPath = new RegExp(`^POST ${repositoryPath}/releases$`)
const refsPath = new RegExp(`^POST ${repositoryPath}/git/refs$`)
const uploadPath = new RegExp(`^POST ${repositoryPath}/releases/\\d+/assets$`)
const patchPath = new RegExp(`^PATCH ${repositoryPath}/releases/\\d+$`)
const draft = (id, assets = [], target) => ({ id, tag_name: 'v1.1.0', target_commitish: target, name: 'v1.1.0', body: '', draft: true, prerelease: false, assets })
const published = (id, assets = [], target) => ({ ...draft(id, assets, target), draft: false })
const asset = (name, digest) => ({ id: 1, name, digest })

const mock = await startMockGitHub()
const fixture = await createFixture()
const { root, shas } = fixture
const pushBase = shas.base
const checkout = (sha) => git(root, ['checkout', '-q', '--detach', sha])
const failures = []

async function scenario(name, body) {
  try {
    await body()
    console.log(`ok - ${name}`)
  } catch (error) {
    failures.push(name)
    console.error(`not ok - ${name}\n${error.stack ?? error}`)
  }
}

try {
  await scenario('creates one draft, uploads verified assets, then publishes once', async () => {
    mock.reset()
    await checkout(shas.valid)
    const { installerName } = await writeReleaseAssets(root)
    const result = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base })
    assert.equal(result.ok, true, result.message)
    const { state } = mock
    assert.equal(countWrites(state, refsPath), 1, 'one tag creation')
    assert.equal(countWrites(state, releasesPath), 1, 'one draft release')
    assert.equal(countWrites(state, uploadPath), 3, 'installer, blockmap, and latest.yml')
    assert.equal(countWrites(state, patchPath), 1, 'one publish step, last')
    assert.equal(state.releases.length, 1)
    assert.equal(state.releases[0].draft, false)
    assert.deepEqual(state.releases[0].assets.map((item) => item.name).sort(), [installerName, `${installerName}.blockmap`, 'latest.yml'].sort())
    assert.equal(state.requests.some((request) => request.includes('/releases/tags/')), false, 'get-by-tag is never used')
  })

  await scenario('resumes a partially staged draft by its retained ID without duplicating it', async () => {
    await checkout(shas.valid)
    const { installerName, digests } = await writeReleaseAssets(root)
    mock.reset({
      tags: { 'v1.1.0': shas.valid },
      releases: [draft(7, [asset(installerName, digests.get(installerName))], shas.valid)]
    })
    const result = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base })
    assert.equal(result.ok, true, result.message)
    const { state } = mock
    assert.equal(countWrites(state, releasesPath), 0, 'no second release')
    assert.equal(countWrites(state, refsPath), 0, 'no tag movement')
    assert.equal(countWrites(state, uploadPath), 2, 'only missing assets are uploaded')
    assert.ok([...state.writes].every((write) => write.includes('/releases/7')), 'every write uses the retained release ID')
    assert.equal(state.releases.length, 1)
    assert.equal(state.releases[0].draft, false)
  })

  await scenario('retries after a crash that persisted the draft without creating duplicates', async () => {
    mock.reset({ failCreateAfterPersist: true })
    await checkout(shas.valid)
    await writeReleaseAssets(root)
    const first = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base })
    assert.equal(first.ok, false, 'the simulated crash must fail the run')
    assert.equal(mock.state.releases.length, 1)
    assert.equal(mock.state.releases[0].draft, true)
    const retry = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base })
    assert.equal(retry.ok, true, retry.message)
    assert.equal(countWrites(mock.state, releasesPath), 1, 'the draft was created exactly once across both runs')
    assert.equal(mock.state.releases.length, 1, 'the retry resumed the existing draft')
    assert.equal(mock.state.releases[0].draft, false)
  })

  await scenario('dedupes an already published exact release without any writes', async () => {
    await checkout(shas.valid)
    const { installerName, digests } = await writeReleaseAssets(root)
    const names = [installerName, `${installerName}.blockmap`, 'latest.yml']
    mock.reset({
      tags: { 'v1.1.0': shas.valid },
      releases: [published(9, names.map((name) => asset(name, digests.get(name))), shas.valid)]
    })
    const result = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base })
    assert.equal(result.ok, true, result.message)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('fails closed on duplicate releases for one tag', async () => {
    await checkout(shas.valid)
    await writeReleaseAssets(root)
    mock.reset({
      tags: { 'v1.1.0': shas.valid },
      releases: [draft(7, [], shas.valid), draft(8, [], shas.valid)]
    })
    const result = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base })
    assert.equal(result.ok, false)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('refuses a tag that points at another commit before any write', async () => {
    await checkout(shas.valid)
    await writeReleaseAssets(root)
    mock.reset({ tags: { 'v1.1.0': shas.base } })
    const result = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base })
    assert.equal(result.ok, false)
    assert.match(result.message, /never moved/)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('rejects an app-code commit before any write', async () => {
    await checkout(shas.appCode)
    await writeReleaseAssets(root)
    mock.reset()
    const result = await runStage(root, { sha: shas.appCode, tag: 'v1.1.0', base: mock.base })
    assert.equal(result.ok, false)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('accepts a two-parent merge whose net change is a version commit, judged against its base parent', async () => {
    mock.reset()
    await checkout(shas.mergedVersion)
    await writeReleaseAssets(root)
    // No push event (manual path): only the two-parent merge shape is bounded, by its first parent.
    const result = await runStage(root, { sha: shas.mergedVersion, tag: 'v1.1.0', base: mock.base, before: '' })
    assert.equal(result.ok, true, result.message)
    assert.equal(mock.state.releases.length, 1)
    assert.equal(mock.state.releases[0].draft, false)
  })

  await scenario('accepts a first release on a push whose whole range is version-only, with older tags and an unrelated draft present', async () => {
    mock.reset({
      tags: { 'v0.0.8': shas.base },
      releases: [{ ...draft(3, [], shas.base), tag_name: 'v0.0.8', name: 'v0.0.8' }]
    })
    await checkout(shas.valid)
    await writeReleaseAssets(root)
    const result = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base })
    assert.equal(result.ok, true, result.message)
    assert.equal(countWrites(mock.state, refsPath), 1, 'only the new tag is created')
    assert.equal(mock.state.tags.get('v0.0.8'), shas.base, 'older tags are never moved')
    assert.equal(mock.state.releases.find((release) => release.id === 3).draft, true, 'the unrelated older draft is left alone')
    assert.equal(mock.state.releases.filter((release) => release.tag_name === 'v1.1.0' && !release.draft).length, 1)
  })

  await scenario('rejects a multi-commit landing whose earlier commit carries app code, even when the last commit is version-only', async () => {
    await checkout(shas.versionLast)
    await writeReleaseAssets(root, { version: '1.1.0' })
    mock.reset()
    const result = await runStage(root, { sha: shas.versionLast, tag: 'v1.1.0', base: mock.base })
    assert.equal(result.ok, false)
    assert.match(result.message, /Changesets version commit/)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('rejects a squash or rebase commit on the manual path, where no push range bounds it', async () => {
    await checkout(shas.valid)
    await writeReleaseAssets(root)
    mock.reset()
    const result = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base, before: '' })
    assert.equal(result.ok, false)
    assert.match(result.message, /two-parent merge commit/)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('rejects a push whose previous tip is not an ancestor of the release commit before any write', async () => {
    await checkout(shas.valid)
    await writeReleaseAssets(root)
    mock.reset()
    const result = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base, before: shas.mergedAppCode })
    assert.equal(result.ok, false)
    assert.match(result.message, /ancestor/)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('rejects a push with no real previous tip (a new branch) before any write', async () => {
    await checkout(shas.valid)
    await writeReleaseAssets(root)
    mock.reset()
    const result = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base, before: '0'.repeat(40) })
    assert.equal(result.ok, false)
    assert.match(result.message, /real previous branch tip/)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('rejects a two-parent merge that carries app code before any write', async () => {
    await checkout(shas.mergedAppCode)
    await writeReleaseAssets(root)
    mock.reset()
    const result = await runStage(root, { sha: shas.mergedAppCode, tag: 'v1.1.0', base: mock.base })
    assert.equal(result.ok, false)
    assert.match(result.message, /Changesets version commit/)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('rejects a version commit whose version does not increase before any write', async () => {
    await checkout(shas.downgrade)
    await writeReleaseAssets(root, { version: '0.9.0' })
    mock.reset()
    const result = await runStage(root, { sha: shas.downgrade, tag: 'v0.9.0', base: mock.base })
    assert.equal(result.ok, false)
    assert.match(result.message, /must increase/)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('rejects an installer name containing spaces before any write', async () => {
    await checkout(shas.valid)
    await writeReleaseAssets(root, { installerName: 'Fixture App Setup 1.1.0.exe' })
    mock.reset()
    const result = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base })
    assert.equal(result.ok, false)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('rejects latest.yml that references another asset before any write', async () => {
    await checkout(shas.valid)
    await writeReleaseAssets(root, { latestPath: 'other-1.1.0.exe' })
    mock.reset()
    const result = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base })
    assert.equal(result.ok, false)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('never overwrites a draft asset whose digest differs from this build', async () => {
    await checkout(shas.valid)
    const { installerName } = await writeReleaseAssets(root)
    mock.reset({
      tags: { 'v1.1.0': shas.valid },
      releases: [draft(7, [asset(installerName, `sha256:${'0'.repeat(64)}`)], shas.valid)]
    })
    const result = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base })
    assert.equal(result.ok, false)
    assert.match(result.message, /no asset will be overwritten/)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('refuses an unexpected extra asset on a draft', async () => {
    await checkout(shas.valid)
    await writeReleaseAssets(root)
    mock.reset({
      tags: { 'v1.1.0': shas.valid },
      releases: [draft(7, [asset('extra.zip', `sha256:${'1'.repeat(64)}`)], shas.valid)]
    })
    const result = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base })
    assert.equal(result.ok, false)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('refuses a published release whose asset set is incomplete', async () => {
    await checkout(shas.valid)
    const { installerName, digests } = await writeReleaseAssets(root)
    mock.reset({
      tags: { 'v1.1.0': shas.valid },
      releases: [published(9, [asset(installerName, digests.get(installerName))], shas.valid)]
    })
    const result = await runStage(root, { sha: shas.valid, tag: 'v1.1.0', base: mock.base })
    assert.equal(result.ok, false)
    assert.equal(mock.state.writes.length, 0)
  })

  await scenario('gate: the release configuration fails closed for every unsafe setting', async () => {
    const makeRoot = async ({ packageOverride, builder }) => {
      const dir = await mkdtemp(join(tmpdir(), 'release-config-'))
      await mkdir(join(dir, 'apps/desktop'), { recursive: true })
      const packageJson = packageOverride ?? JSON.parse(pkg('1.1.0'))
      await writeFile(join(dir, 'apps/desktop/package.json'), `${JSON.stringify(packageJson)}\n`)
      await writeFile(join(dir, 'apps/desktop/electron-builder.json'), `${JSON.stringify(builder)}\n`)
      return new URL(`file://${dir}/`)
    }
    const configRoot = await makeRoot({ builder: builderConfig() })
    const accepted = await readReleaseConfig({ root: configRoot, repository })
    assert.equal(accepted.tag, 'v1.1.0')

    const cases = [
      ['template repository', { root: configRoot, repository: 'deessejs/complete-electron-template' }],
      ['another owner', { root: configRoot, repository: 'someone-else/fixture-app' }],
      ['unconfigured repository field', { root: await makeRoot({ packageOverride: { version: '1.1.0' }, builder: builderConfig() }), repository }],
      ['missing publisher', { root: await makeRoot({ builder: builderConfig({ win: { target: [{ target: 'nsis', arch: ['x64'] }] } }) }), repository }],
      ['empty publisher list', { root: await makeRoot({ builder: builderConfig({ win: { target: [{ target: 'nsis', arch: ['x64'] }], publisherName: [] } }) }), repository }],
      ['artifact name with spaces', { root: await makeRoot({ builder: builderConfig({ nsis: { artifactName: 'Fixture App Setup ${version}.${ext}' } }) }), repository }],
      ['missing artifact name', { root: await makeRoot({ builder: builderConfig({ nsis: undefined }) }), repository }],
      ['publisher owner mismatch', { root: await makeRoot({ builder: builderConfig({ publish: [{ provider: 'github', owner: 'other', repo: 'fixture-app' }] }) }), repository }],
      ['non-NSIS target', { root: await makeRoot({ builder: builderConfig({ win: { target: [{ target: 'portable', arch: ['x64'] }], publisherName: ['Fixture Publisher'] } }) }), repository }]
    ]
    for (const [label, options] of cases) {
      await assert.rejects(readReleaseConfig(options), `${label} must fail closed`)
    }
  })
  await scenario('template opt-in: the template repository is refused without the protected opt-in and accepted only with it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'release-config-template-'))
    await mkdir(join(dir, 'apps/desktop'), { recursive: true })
    const templateRepositoryUrl = 'https://github.com/deessejs/complete-electron-template.git'
    await writeFile(join(dir, 'apps/desktop/package.json'), `${JSON.stringify({ ...JSON.parse(pkg('1.1.0')), repository: { type: 'git', url: templateRepositoryUrl } })}\n`)
    await writeFile(join(dir, 'apps/desktop/electron-builder.json'), `${JSON.stringify(builderConfig({ publish: [{ provider: 'github', owner: 'deessejs', repo: 'complete-electron-template' }] }))}\n`)
    const root = new URL(`file://${dir}/`)
    const template = 'deessejs/complete-electron-template'
    await assert.rejects(readReleaseConfig({ root, repository: template, templateOptIn: false }), 'template must be refused without the opt-in')
    const accepted = await readReleaseConfig({ root, repository: template, templateOptIn: true })
    assert.equal(accepted.repository, template)
    assert.equal(accepted.tag, 'v1.1.0')
  })

  await scenario('template overlay: applies identity only for the opt-in and refuses blank or placeholder signer names', async () => {
    const overlayScript = fileURLToPath(new URL('./apply-template-release-overlay.mjs', import.meta.url))
    const makeOverlayRoot = async () => {
      const dir = await mkdtemp(join(tmpdir(), 'release-overlay-'))
      await mkdir(join(dir, 'scripts'), { recursive: true })
      await mkdir(join(dir, 'apps/desktop/src/main'), { recursive: true })
      await copyFile(overlayScript, join(dir, 'scripts/apply-template-release-overlay.mjs'))
      // The committed starting point has no repository identity; the overlay supplies it.
      await writeFile(join(dir, 'apps/desktop/package.json'), `${JSON.stringify({ name: 'desktop', version: '1.1.0' })}\n`)
      await writeFile(join(dir, 'apps/desktop/electron-builder.json'), `${JSON.stringify(builderConfig({ publish: undefined, win: { target: [{ target: 'nsis', arch: ['x64'] }] } }))}\n`)
      await writeFile(join(dir, 'apps/desktop/src/main/update-target.ts'), 'export const updateTarget = { enabled: false }\n')
      return dir
    }
    const runOverlay = (dir, env) => execFileAsync(process.execPath, [join(dir, 'scripts/apply-template-release-overlay.mjs')], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, ...env }
    })
    const good = { GITHUB_REPOSITORY: 'deessejs/complete-electron-template', DESKTOP_RELEASE_TEMPLATE_OPT_IN: '1', WINDOWS_PUBLISHER_NAME: 'Fixture Publisher' }

    const refused = await makeOverlayRoot()
    await assert.rejects(runOverlay(refused, { ...good, DESKTOP_RELEASE_TEMPLATE_OPT_IN: '' }), 'overlay must not run without the opt-in')
    await assert.rejects(runOverlay(refused, { ...good, GITHUB_REPOSITORY: 'someone/else' }), 'overlay must not run for another repository')
    await assert.rejects(runOverlay(refused, { ...good, WINDOWS_PUBLISHER_NAME: '   ' }), 'blank signer name must fail closed')
    await assert.rejects(runOverlay(refused, { ...good, WINDOWS_PUBLISHER_NAME: 'Your Publisher Name' }), 'placeholder signer name must fail closed')

    const applied = await makeOverlayRoot()
    await runOverlay(applied, good)
    const updated = JSON.parse(await readFile(join(applied, 'apps/desktop/electron-builder.json'), 'utf8'))
    assert.deepEqual(updated.publish, [{ provider: 'github', owner: 'deessejs', repo: 'complete-electron-template' }])
    assert.deepEqual(updated.win.publisherName, ['Fixture Publisher'])
    const packageJson = JSON.parse(await readFile(join(applied, 'apps/desktop/package.json'), 'utf8'))
    assert.equal(packageJson.repository.url, 'https://github.com/deessejs/complete-electron-template.git')
    const target = await readFile(join(applied, 'apps/desktop/src/main/update-target.ts'), 'utf8')
    assert.match(target, /enabled: true/)
    assert.match(target, /owner: 'deessejs'/)
  })

} finally {
  await mock.close()
  await rm(root, { recursive: true, force: true })
}

if (failures.length > 0) {
  throw new Error(`Release-flow behavior failures: ${failures.join('; ')}`)
}
console.log('All release-flow behavior scenarios passed.')
