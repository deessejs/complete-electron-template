import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'

if (process.env.PUBLISH_WINDOWS_RELEASE !== '1' || process.env.CI !== 'true') {
  throw new Error('Publishing is permitted only from the protected GitHub Actions release job.')
}
if (!process.env.CSC_LINK || !process.env.CSC_KEY_PASSWORD || !process.env.GH_TOKEN) {
  throw new Error('Signing credentials and the GitHub Actions release token are required.')
}

const tag = process.env.RELEASE_TAG
if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('RELEASE_TAG must use vMAJOR.MINOR.PATCH form.')
const packageJson = JSON.parse(await readFile(new URL('../apps/desktop/package.json', import.meta.url), 'utf8'))
const builder = JSON.parse(await readFile(new URL('../apps/desktop/electron-builder.json', import.meta.url), 'utf8'))
const repository = packageJson.repository?.url ?? ''
const match = repository.match(/github\.com[:/]([^/]+)\/([^/.]+)(?:\.git)?$/)
const publish = Array.isArray(builder.publish) ? builder.publish : [builder.publish]
const github = publish.find(item => item?.provider === 'github')
if (packageJson.version !== tag.slice(1)) throw new Error(`Tag ${tag} must match apps/desktop/package.json version ${packageJson.version}.`)
if (!match || !github || github.owner?.toLowerCase() !== match[1].toLowerCase() || github.repo?.toLowerCase() !== match[2].toLowerCase()) {
  throw new Error('Configure this app\'s own GitHub repository and matching electron-builder GitHub publish owner/repo first.')
}
if (!builder.win?.publisherName) throw new Error('Configure win.publisherName to the expected Authenticode publisher.')

const githubRepository = process.env.GITHUB_REPOSITORY?.toLowerCase()
if (githubRepository === 'deessejs/complete-electron-template' || githubRepository !== `${match[1]}/${match[2]}`.toLowerCase()) {
  throw new Error('Publishing is restricted to this app\'s own GitHub repository; template publishing is disabled.')
}

const root = new URL('../', import.meta.url)
const desktop = new URL('../apps/desktop', import.meta.url)
for (const [args, cwd] of [
  [['--filter', '@electron-template/sdk', 'build'], root],
  [['--filter', 'web', 'build'], root],
  [['--filter', 'desktop', 'build'], root],
  [['exec', 'electron-builder', '--win', 'nsis', '--x64', '--publish', 'never'], desktop]
]) {
  const build = spawnSync('pnpm', args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  })
  if (build.status !== 0) process.exit(build.status ?? 1)
}
