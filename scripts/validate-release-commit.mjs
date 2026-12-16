import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { readReleaseConfig } from './release-config.mjs'

// Release-base policy. A release is judged by the whole range of commits it adds, never by HEAD^1 alone:
// a rebase merge can land several commits, and checking only the last one would let an earlier app-code commit ship.
//   1. Push event (GITHUB_EVENT_BEFORE = GitHub's previous branch tip): the base is that tip. Every commit that
//      this push delivered is inside the range, so squash, merge, and rebase landings are all judged in full.
//   2. No push event (for example a manual dispatch): only a two-parent merge commit is bounded, by its first
//      parent (the base branch). A squash or rebase commit on its own cannot be bounded, so it is refused.
// No maintainer-supplied cutoff is accepted. Octopus merges and root commits are refused in every case.

const sha = process.env.GITHUB_SHA?.toLowerCase()
if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw new Error('A full GitHub commit SHA is required.')

const config = await readReleaseConfig()
const git = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const isAncestor = (ancestor, descendant) => {
  try {
    git(['merge-base', '--is-ancestor', ancestor, descendant])
    return true
  } catch {
    return false
  }
}

if (git(['rev-parse', 'HEAD']).toLowerCase() !== sha) {
  throw new Error('The checked-out HEAD must be the exact commit being validated.')
}

const parents = git(['rev-list', '--parents', '-n', '1', sha]).split(' ').slice(1).map((value) => value.toLowerCase())
if (parents.length < 1 || parents.length > 2) {
  throw new Error('A release commit must have one parent (a squash or rebase landing) or two (a merge into the base branch).')
}

const pushBefore = (process.env.GITHUB_EVENT_BEFORE ?? '').toLowerCase()
let base
if (pushBefore) {
  if (!/^[0-9a-f]{40}$/.test(pushBefore) || /^0+$/.test(pushBefore)) {
    throw new Error('The push event must name a real previous branch tip; a new or unknown branch cannot be bounded.')
  }
  if (!isAncestor(pushBefore, sha)) {
    throw new Error('The push event previous tip must be an ancestor of the release commit; the release range is ambiguous.')
  }
  base = pushBefore
} else {
  if (parents.length !== 2) {
    throw new Error('Without a push event, a release must be a two-parent merge commit. A squash or rebase commit cannot be bounded, so it is refused.')
  }
  base = parents[0]
}

// --no-renames keeps every path visible, so a moved file cannot hide an app-code change.
const changes = git(['diff', '--no-renames', '--name-status', base, sha])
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

const previous = JSON.parse(git(['show', `${base}:apps/desktop/package.json`]))
const parts = (value) => value.split('.').map(Number)
const [oldMajor, oldMinor, oldPatch] = parts(previous.version)
const [newMajor, newMinor, newPatch] = parts(config.version)
const increases = newMajor > oldMajor ||
  (newMajor === oldMajor && newMinor > oldMinor) ||
  (newMajor === oldMajor && newMinor === oldMinor && newPatch > oldPatch)
if (!increases) throw new Error('Desktop version must increase in this Changesets version commit.')

// The resolved base travels to the staging retry through a build artifact, so a manual retry is bounded by the same range.
if (process.env.RELEASE_BASE_OUTPUT) writeFileSync(process.env.RELEASE_BASE_OUTPUT, `${base}\n`)

console.log(`Validated desktop version ${config.version} for ${config.repository} at ${sha} against base ${base}.`)
