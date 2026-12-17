// Prepares one unsigned update-preview build in the CI checkout only. It never edits a committed default.
// It refuses to run unless the explicit opt-in is set, and it refuses to run if any signing configuration is present,
// so an unsigned preview can never be built next to a signing setup.
//
// Modes (the second argument):
//   <http://127.0.0.1:port/>  loopback feed for the disposable proof; the publish target names the same loopback feed.
//   github-test-prerelease    the template repository's GitHub Releases, for explicitly marked TEST PRERELEASES only.
//                             The version must be x.y.z-test.n, and prerelease updates are enabled for this build only.
//
// Usage: UNSIGNED_PREVIEW_OPT_IN=1 node scripts/prepare-unsigned-update-preview.mjs <version> <mode>
import { readFile, writeFile } from 'node:fs/promises'

if (process.env.UNSIGNED_PREVIEW_OPT_IN !== '1') {
  throw new Error('The unsigned update preview runs only for the explicit UNSIGNED_PREVIEW_OPT_IN=1 opt-in.')
}

const signingNames = [
  'CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD',
  'WINDOWS_CERTIFICATE_BASE64', 'WINDOWS_CERTIFICATE_PASSWORD', 'WINDOWS_PUBLISHER_NAME'
]
const present = signingNames.filter((name) => (process.env[name] ?? '') !== '')
if (present.length > 0) {
  throw new Error(`Signing configuration must be absent for an unsigned preview; found: ${present.join(', ')}`)
}

const templateRepository = 'deessejs/complete-electron-template'
const [version, mode] = process.argv.slice(2)
const root = new URL('../', import.meta.url)
const packagePath = new URL('apps/desktop/package.json', root)
const builderPath = new URL('apps/desktop/electron-builder.json', root)
const targetPath = new URL('apps/desktop/src/main/update-target.ts', root)

let publish
let target
if (mode === 'github-test-prerelease') {
  if (!/^\d+\.\d+\.\d+-test\.\d+$/.test(version ?? '')) {
    throw new Error('A GitHub test prerelease version must be x.y.z-test.n, so it can never be mistaken for a stable release.')
  }
  if (process.env.GITHUB_REPOSITORY !== templateRepository) {
    throw new Error(`The GitHub test prerelease mode runs only for ${templateRepository}.`)
  }
  const [owner, repo] = templateRepository.split('/')
  publish = [{ provider: 'github', owner, repo }]
  target = [
    '  enabled: true,',
    `  owner: '${owner}',`,
    `  repo: '${repo}',`,
    '  allowPrerelease: true'
  ]
} else {
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('The loopback version must be a plain x.y.z semver.')
  const feed = new URL(mode ?? '')
  if (feed.protocol !== 'http:' || feed.hostname !== '127.0.0.1' || feed.username !== '' || feed.password !== '') {
    throw new Error('The unsigned preview feed must be an http loopback URL on 127.0.0.1 without credentials.')
  }
  publish = [{ provider: 'generic', url: feed.href }]
  target = [
    '  enabled: true,',
    "  owner: '',",
    "  repo: '',",
    `  feedUrl: '${feed.href}'`
  ]
}

const packageJson = JSON.parse(await readFile(packagePath, 'utf8'))
packageJson.version = version
await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8')

// electron-builder writes the packaged app's resources/app-update.yml only when a publish target is configured.
// The updater reads that file, so the preview build names its feed as the publish target. Nothing is uploaded here.
const builder = JSON.parse(await readFile(builderPath, 'utf8'))
builder.publish = publish
await writeFile(builderPath, `${JSON.stringify(builder, null, 2)}\n`, 'utf8')

// Updates are enabled only for this CI build.
await writeFile(targetPath, [
  '// Written by the unsigned update preview workflow only. The committed default keeps updates disabled.',
  'export const updateTarget: { enabled: boolean; owner: string; repo: string; feedUrl?: string; allowPrerelease?: boolean } = {',
  ...target,
  '}',
  ''
].join('\n'), 'utf8')

console.log(`Prepared an unsigned preview build at version ${version} in mode ${mode}.`)
