import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repository = process.env.GITHUB_REPOSITORY
const sha = process.env.GITHUB_SHA
const tag = process.env.RELEASE_TAG
if (!process.env.GH_TOKEN || !repository || !sha || !/^v\d+\.\d+\.\d+$/.test(tag ?? '')) {
  throw new Error('Protected release credentials and validated repository, commit, and version tag are required.')
}

function gh(args) {
  try {
    return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    throw new Error(`GitHub release operation failed: gh ${args.slice(0, 3).join(' ')}.`)
  }
}

async function api(path, method, body) {
  const response = await fetch(`https://api.github.com${path.startsWith('/repos/') ? path : `/repos/${repository}${path}`}`, {
    method: method ?? 'GET',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${process.env.GH_TOKEN}`,
      'x-github-api-version': '2022-11-28',
      ...(body ? { 'content-type': 'application/json' } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`GitHub API release operation failed with HTTP ${response.status}.`)
  return response.status === 204 ? null : response.json()
}

async function getTagCommit() {
  const ref = await api(`/repos/${repository}/git/ref/tags/${tag}`)
  if (!ref) return null
  let object = ref.object
  for (let depth = 0; object.type === 'tag' && depth < 5; depth += 1) {
    const annotation = await api(`/repos/${repository}/git/tags/${object.sha}`)
    if (!annotation) return null
    object = annotation.object
  }
  return object.type === 'commit' ? object.sha : null
}

let tagCommit = await getTagCommit()
if (tagCommit && tagCommit !== sha) throw new Error(`Existing ${tag} points to a different commit; tags are never moved.`)
if (!tagCommit) {
  try {
    const created = await api(`/repos/${repository}/git/refs`, 'POST', { ref: `refs/tags/${tag}`, sha })
    if (!created) throw new Error('GitHub did not create the release tag.')
    tagCommit = sha
  } catch {
    tagCommit = await getTagCommit()
  }
}
if (tagCommit !== sha) throw new Error(`Tag ${tag} does not resolve to the validated main commit.`)

let release = await api(`/repos/${repository}/releases/tags/${tag}`)
if (!release) {
  const packageJson = JSON.parse(await readFile(new URL('../apps/desktop/package.json', import.meta.url), 'utf8'))
  const changelog = await readFile(new URL('../apps/desktop/CHANGELOG.md', import.meta.url), 'utf8')
  const heading = new RegExp(`^## ${packageJson.version.replaceAll('.', '\\.')}(?: .*)?$`, 'm').exec(changelog)
  let section = ''
  if (heading) {
    const start = heading.index + heading[0].length
    const nextHeading = /^## /gm
    nextHeading.lastIndex = start
    const next = nextHeading.exec(changelog)
    section = changelog.slice(start, next?.index ?? changelog.length).trim()
  }
  if (!section) throw new Error('The merged desktop version must have a nonempty Changesets changelog section.')
  const notesPath = join(tmpdir(), `desktop-release-notes-${process.pid}.md`)
  await writeFile(notesPath, `${section}\n`, 'utf8')
  try {
    gh(['release', 'create', tag, '--draft', '--verify-tag', '--target', sha, '--title', tag,
      '--notes-file', notesPath])
  } finally {
    await rm(notesPath, { force: true })
  }
  release = await api(`/repos/${repository}/releases/tags/${tag}`)
}

const releaseDir = fileURLToPath(new URL('../apps/desktop/release/', import.meta.url))
const names = await readdir(releaseDir)
const expected = names.filter((name) => name.toLowerCase().endsWith('.exe') ||
  name.toLowerCase().endsWith('.blockmap') || name === 'latest.yml')
if (expected.length !== 3) throw new Error('Expected exactly an installer, its blockmap, and latest.yml.')
const local = new Map()
for (const name of expected) {
  const digest = createHash('sha256').update(await readFile(new URL(encodeURIComponent(name), releaseDir))).digest('hex')
  local.set(name, `sha256:${digest}`)
}

if (release.tag_name !== tag || release.target_commitish !== sha) {
  throw new Error('An existing release must target this exact version tag and commit.')
}
if (!release.draft) {
  const publishedAssets = new Map((release.assets ?? []).map((asset) => [asset.name, asset]))
  if (release.prerelease || publishedAssets.size !== local.size ||
      [...local.keys()].some((name) => !/^sha256:[0-9a-f]{64}$/.test(publishedAssets.get(name)?.digest ?? ''))) {
    throw new Error('The published release is incomplete or has an unexpected asset set; published releases are never changed.')
  }
  console.log(`Release ${tag} is already published for this exact commit; no assets were changed.`)
  process.exit(0)
}

async function assertAssetState() {
  const current = await api(`/repos/${repository}/releases/${release.id}/assets`)
  const assets = new Map(current.map((asset) => [asset.name, asset]))
  for (const asset of current) {
    if (!local.has(asset.name) || asset.digest !== local.get(asset.name)) {
      throw new Error(`Draft release asset ${asset.name} is unexpected or differs from this signed build; no asset will be overwritten.`)
    }
  }
  return assets
}

let assets = await assertAssetState()
for (const name of expected) {
  if (!assets.has(name)) {
    gh(['release', 'upload', tag, `${releaseDir}/${name}`])
    assets = await assertAssetState()
  }
}
if (assets.size !== expected.length) throw new Error('The draft release asset set is incomplete.')
gh(['release', 'edit', tag, '--draft=false'])
