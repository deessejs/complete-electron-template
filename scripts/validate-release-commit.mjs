import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'

const sha = process.env.GITHUB_SHA
const repository = process.env.GITHUB_REPOSITORY?.toLowerCase()
if (!sha || !/^[0-9a-f]{40}$/i.test(sha)) throw new Error('A full GitHub commit SHA is required.')
if (!repository || repository === 'deessejs/complete-electron-template') {
  throw new Error('The template repository is never a release target.')
}

const packageJson = JSON.parse(await readFile(new URL('../apps/desktop/package.json', import.meta.url), 'utf8'))
const builder = JSON.parse(await readFile(new URL('../apps/desktop/electron-builder.json', import.meta.url), 'utf8'))
const match = packageJson.repository?.url?.match(/^https:\/\/github\.com\/([^/]+)\/([^/.]+?)(?:\.git)?$/i)
const publishers = Array.isArray(builder.publish) ? builder.publish : [builder.publish]
const github = publishers.find((item) => item?.provider === 'github')
if (!match || `${match[1]}/${match[2]}`.toLowerCase() !== repository ||
    github?.owner?.toLowerCase() !== match[1].toLowerCase() || github?.repo?.toLowerCase() !== match[2].toLowerCase()) {
  throw new Error('App repository and electron-builder publisher must exactly match GITHUB_REPOSITORY.')
}
if (!/^\d+\.\d+\.\d+$/.test(packageJson.version)) throw new Error('Desktop version must be stable MAJOR.MINOR.PATCH.')
if (!Array.isArray(builder.win?.publisherName) || builder.win.publisherName.length === 0 ||
    builder.win.target?.[0]?.target !== 'nsis' || !builder.win.target[0].arch?.includes('x64')) {
  throw new Error('Configure an expected Authenticode publisher and the NSIS x64 target.')
}

const parent = execFileSync('git', ['rev-parse', `${sha}^1`], { encoding: 'utf8' }).trim()
const diff = execFileSync('git', ['diff', '--name-status', `${parent}`, sha], { encoding: 'utf8' })
  .split(/\r?\n/).filter(Boolean).map((line) => line.split('\t'))
const changed = diff.map(([, path]) => path).filter(Boolean)
const allowed = (path) => path === 'apps/desktop/package.json' ||
  path === 'apps/desktop/CHANGELOG.md' ||
  /^\.changeset\/.*\.md$/.test(path) ||
  /^packages\/[^/]+\/(package\.json|CHANGELOG\.md)$/.test(path)
if (!changed.includes('apps/desktop/package.json') || !changed.includes('apps/desktop/CHANGELOG.md') ||
    changed.some((path) => !allowed(path)) ||
    !diff.some(([status, path]) => status === 'D' && /^\.changeset\/.*\.md$/.test(path ?? ''))) {
  throw new Error('Only a Changesets version commit can start a signed release; app code or workflow changes are rejected.')
}

const previous = JSON.parse(execFileSync('git', ['show', `${parent}:apps/desktop/package.json`], { encoding: 'utf8' }))
const parts = (value) => value.split('.').map(Number)
const oldVersion = parts(previous.version)
const newVersion = parts(packageJson.version)
const increases = newVersion[0] > oldVersion[0] ||
  (newVersion[0] === oldVersion[0] && newVersion[1] > oldVersion[1]) ||
  (newVersion[0] === oldVersion[0] && newVersion[1] === oldVersion[1] && newVersion[2] > oldVersion[2])
if (!increases) throw new Error('Desktop version must increase in this Changesets version commit.')

console.log(`Validated desktop version ${packageJson.version} for ${repository} at ${sha}.`)
