// Prepares one unsigned update-preview build in the CI checkout only. It never edits a committed default.
// It refuses to run unless the explicit opt-in is set, and it refuses to run if any signing configuration is present,
// so an unsigned preview can never be built next to a signing setup.
//
// Usage: UNSIGNED_PREVIEW_OPT_IN=1 node scripts/prepare-unsigned-update-preview.mjs <semver> <feed-url>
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

const [version, feedUrl] = process.argv.slice(2)
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('The version must be a plain x.y.z semver.')
const feed = new URL(feedUrl ?? '')
if (feed.protocol !== 'http:' || feed.hostname !== '127.0.0.1' || feed.username !== '' || feed.password !== '') {
  throw new Error('The unsigned preview feed must be an http loopback URL on 127.0.0.1 without credentials.')
}

const root = new URL('../', import.meta.url)
const packagePath = new URL('apps/desktop/package.json', root)
const packageJson = JSON.parse(await readFile(packagePath, 'utf8'))
packageJson.version = version
await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8')

// electron-builder writes the packaged app's resources/app-update.yml only when a publish target is configured. The
// updater reads that file, so the preview build names the same loopback feed as its publish target. Nothing is uploaded.
const builderPath = new URL('apps/desktop/electron-builder.json', root)
const builder = JSON.parse(await readFile(builderPath, 'utf8'))
builder.publish = [{ provider: 'generic', url: feed.href }]
await writeFile(builderPath, `${JSON.stringify(builder, null, 2)}\n`, 'utf8')

// Updates are enabled only for this CI build, and only against the loopback feed.
await writeFile(new URL('apps/desktop/src/main/update-target.ts', root), [
  '// Written by the unsigned update preview workflow only. The committed default keeps updates disabled.',
  'export const updateTarget: { enabled: boolean; owner: string; repo: string; feedUrl?: string } = {',
  '  enabled: true,',
  "  owner: '',",
  "  repo: '',",
  `  feedUrl: '${feed.href}'`,
  '}',
  ''
].join('\n'), 'utf8')

console.log(`Prepared an unsigned preview build at version ${version} against the loopback feed.`)
