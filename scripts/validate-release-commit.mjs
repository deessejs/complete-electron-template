import { execFileSync } from 'node:child_process'
import { readReleaseConfig } from './release-config.mjs'

const sha = process.env.GITHUB_SHA?.toLowerCase()
if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw new Error('A full GitHub commit SHA is required.')

const config = await readReleaseConfig()
const git = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

if (git(['rev-parse', 'HEAD']).toLowerCase() !== sha) {
  throw new Error('The checked-out HEAD must be the exact commit being validated.')
}

const parent = git(['rev-parse', `${sha}^1`]).toLowerCase()
// --no-renames keeps every path visible, so a moved file cannot hide an app-code change.
const changes = git(['diff', '--no-renames', '--name-status', parent, sha])
  .split(/\r?\n/).filter(Boolean).map((line) => line.split('\t'))
const changed = changes.map(([, path]) => path)
const allowed = (path) => path === 'apps/desktop/package.json' ||
  path === 'apps/desktop/CHANGELOG.md' ||
  /^\.changeset\/.*\.md$/.test(path) ||
  /^packages\/[^/]+\/(package\.json|CHANGELOG\.md)$/.test(path)
if (!changed.includes('apps/desktop/package.json') || !changed.includes('apps/desktop/CHANGELOG.md') ||
    changed.some((path) => !allowed(path)) ||
    !changes.some(([status, path]) => status === 'D' && /^\.changeset\/.*\.md$/.test(path ?? ''))) {
  throw new Error('Only a Changesets version commit can start a signed release; app code or workflow changes are rejected.')
}

const previous = JSON.parse(git(['show', `${parent}:apps/desktop/package.json`]))
const parts = (value) => value.split('.').map(Number)
const [oldMajor, oldMinor, oldPatch] = parts(previous.version)
const [newMajor, newMinor, newPatch] = parts(config.version)
const increases = newMajor > oldMajor ||
  (newMajor === oldMajor && newMinor > oldMinor) ||
  (newMajor === oldMajor && newMinor === oldMinor && newPatch > oldPatch)
if (!increases) throw new Error('Desktop version must increase in this Changesets version commit.')

console.log(`Validated desktop version ${config.version} for ${config.repository} at ${sha}.`)
