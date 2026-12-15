import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readReleaseConfig } from './release-config.mjs'

const repository = process.env.GITHUB_REPOSITORY
const sha = process.env.GITHUB_SHA?.toLowerCase()
const tag = process.env.RELEASE_TAG
const token = process.env.GH_TOKEN
if (!token || !repository || !/^[0-9a-f]{40}$/.test(sha ?? '') || !/^v\d+\.\d+\.\d+$/.test(tag ?? '')) {
  throw new Error('Protected release token, repository, full commit SHA, and vMAJOR.MINOR.PATCH tag are required.')
}

// Only a loopback test server may replace the GitHub endpoints, so the token can never reach another host.
function endpoint(name, fallback) {
  const value = process.env[name]
  if (value === undefined) return fallback
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(value)) throw new Error(`${name} may only name a local test server.`)
  return value
}
const apiBase = endpoint('DESKTOP_RELEASE_API_URL', 'https://api.github.com')
const uploadBase = endpoint('DESKTOP_RELEASE_UPLOAD_URL', 'https://uploads.github.com')
const repositoryPath = `/repos/${repository}`

async function github(path, { method = 'GET', json, raw, contentType, base = apiBase } = {}) {
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'x-github-api-version': '2022-11-28'
  }
  let body
  if (raw !== undefined) {
    headers['content-type'] = contentType
    body = raw
  } else if (json !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(json)
  }
  const response = await fetch(`${base}${path}`, { method, headers, body })
  if (response.status === 404 && method === 'GET') return null
  if (!response.ok) {
    throw new Error(`GitHub release operation failed: ${method} ${path.split('?')[0]} returned HTTP ${response.status}.`)
  }
  return response.status === 204 ? null : response.json()
}

// The release list includes drafts for pushers; get-release-by-tag does not, so it is never used.
async function listAll(path) {
  const items = []
  for (let page = 1; page <= 50; page += 1) {
    const batch = await github(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
    if (!Array.isArray(batch)) throw new Error(`GitHub list operation returned no data for ${path.split('?')[0]}.`)
    items.push(...batch)
    if (batch.length < 100) return items
  }
  throw new Error('GitHub list exceeded the page limit; no release will be changed.')
}

async function readTagCommit() {
  const ref = await github(`${repositoryPath}/git/ref/tags/${tag}`)
  if (!ref) return null
  let object = ref.object
  for (let depth = 0; object?.type === 'tag'; depth += 1) {
    if (depth === 5) throw new Error('The release tag chain is too deep; refusing to resolve it.')
    const annotated = await github(`${repositoryPath}/git/tags/${object.sha}`)
    if (!annotated) throw new Error('The annotated release tag object is missing.')
    object = annotated.object
  }
  if (object?.type !== 'commit') throw new Error(`Release tag ${tag} does not resolve to a commit.`)
  return object.sha.toLowerCase()
}

async function changelogSection(version) {
  const changelog = await readFile(new URL('../apps/desktop/CHANGELOG.md', import.meta.url), 'utf8')
  const heading = new RegExp(`^## ${version.replaceAll('.', '\\.')}(?: .*)?$`, 'm').exec(changelog)
  if (!heading) throw new Error(`CHANGELOG.md has no section for ${version}.`)
  const rest = changelog.slice(heading.index + heading[0].length)
  const nextIndex = rest.search(/^## /m)
  const section = (nextIndex === -1 ? rest : rest.slice(0, nextIndex)).trim()
  if (!section) throw new Error(`The CHANGELOG.md section for ${version} must not be empty.`)
  return section
}

async function localAssets() {
  const dir = fileURLToPath(new URL('../apps/desktop/release/', import.meta.url))
  const names = await readdir(dir)
  const installers = names.filter((name) => name.toLowerCase().endsWith('.exe'))
  if (installers.length !== 1) throw new Error('Expected exactly one NSIS installer.')
  const expected = [installers[0], `${installers[0]}.blockmap`, 'latest.yml']
  const files = new Map()
  for (const name of expected) {
    const bytes = await readFile(join(dir, name))
    files.set(name, { bytes, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` })
  }
  return files
}

// Any asset that is unknown or whose digest differs is refused; nothing is ever overwritten.
function assertKnownAssets(assets, files, { complete }) {
  const seen = new Set()
  for (const asset of assets) {
    const local = files.get(asset.name)
    if (!local || seen.has(asset.name) || asset.digest !== local.digest ||
        (asset.state !== undefined && asset.state !== 'uploaded')) {
      throw new Error(`Release asset ${asset.name} is unexpected or differs from this signed build; no asset will be overwritten.`)
    }
    seen.add(asset.name)
  }
  if (complete && seen.size !== files.size) throw new Error('The release asset set is incomplete.')
}

async function main() {
  // Every check that can fail runs before the first GitHub write.
  const config = await readReleaseConfig()
  if (config.tag !== tag) throw new Error(`RELEASE_TAG ${tag} must match apps/desktop/package.json version ${config.version}.`)
  const scripts = (name) => fileURLToPath(new URL(`./${name}`, import.meta.url))
  execFileSync(process.execPath, [scripts('validate-release-commit.mjs')], { stdio: 'inherit' })
  execFileSync(process.execPath, [scripts('verify-desktop-release.mjs')], { stdio: 'inherit' })
  const section = await changelogSection(config.version)
  const files = await localAssets()

  // Read-only remote state.
  const tagCommit = await readTagCommit()
  if (tagCommit !== null && tagCommit !== sha) throw new Error(`Existing ${tag} points to a different commit; tags are never moved.`)
  const matches = (await listAll(`${repositoryPath}/releases`)).filter((release) => release.tag_name === tag)
  if (matches.length > 1) throw new Error(`More than one GitHub release uses ${tag}; resolve the duplicates manually. No release was changed.`)
  const existing = matches[0] ?? null
  if (existing) {
    if (tagCommit !== sha) throw new Error(`Release ${tag} exists without its tag at this commit; refusing to move or create tags.`)
    if (String(existing.target_commitish).toLowerCase() !== sha) throw new Error('An existing release must target this exact commit.')
    const assets = await listAll(`${repositoryPath}/releases/${existing.id}/assets`)
    assertKnownAssets(assets, files, { complete: !existing.draft })
    if (!existing.draft) {
      console.log(`Release ${tag} (id ${existing.id}) is already published for this exact commit; no changes made.`)
      return
    }
  }

  // Idempotent persistent effects: a failed run is resumed by the next run without duplicates.
  if (tagCommit === null) {
    await github(`${repositoryPath}/git/refs`, { method: 'POST', json: { ref: `refs/tags/${tag}`, sha } })
    if ((await readTagCommit()) !== sha) throw new Error(`Tag ${tag} does not resolve to the validated commit.`)
    console.log(`Created tag ${tag} at ${sha}.`)
  }

  let release = existing
  if (!release) {
    release = await github(`${repositoryPath}/releases`, {
      method: 'POST',
      json: { tag_name: tag, target_commitish: sha, name: tag, body: section, draft: true, prerelease: false }
    })
    if (release?.tag_name !== tag || release.draft !== true || String(release.target_commitish).toLowerCase() !== sha) {
      throw new Error('GitHub did not create the expected draft release.')
    }
    console.log(`Created draft release ${tag} with id ${release.id}.`)
  }
  const releaseId = release.id

  let assets = await listAll(`${repositoryPath}/releases/${releaseId}/assets`)
  assertKnownAssets(assets, files, { complete: false })
  for (const name of files.keys()) {
    if (assets.some((asset) => asset.name === name)) continue
    await github(`${repositoryPath}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      base: uploadBase,
      raw: files.get(name).bytes,
      contentType: 'application/octet-stream'
    })
    assets = await listAll(`${repositoryPath}/releases/${releaseId}/assets`)
    assertKnownAssets(assets, files, { complete: false })
  }
  assertKnownAssets(assets, files, { complete: true })

  // Publishing is the last operation, after every asset has been verified by digest.
  await github(`${repositoryPath}/releases/${releaseId}`, { method: 'PATCH', json: { draft: false } })
  const published = await github(`${repositoryPath}/releases/${releaseId}`)
  if (published?.id !== releaseId || published.draft !== false || published.tag_name !== tag) {
    throw new Error('The release was not published as expected.')
  }
  assertKnownAssets(await listAll(`${repositoryPath}/releases/${releaseId}/assets`), files, { complete: true })
  console.log(`Published ${tag} from release id ${releaseId}.`)
}

await main()
