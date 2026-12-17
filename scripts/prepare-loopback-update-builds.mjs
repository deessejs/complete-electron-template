// CI-only: builds the two unsigned preview installers for the loopback update proof (0.1.0 installed, 0.1.1 offered).
// Nothing here is committed or published. The build inputs (package version and the update target) are rewritten in
// the CI checkout only, for the duration of each build, and restored afterwards. The committed update target stays
// disabled. The feed for the newer build is written beside it as latest.yml, the file electron-updater reads.

import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const DESKTOP = join(ROOT, 'apps', 'desktop')
const PACKAGE_JSON = join(DESKTOP, 'package.json')
const UPDATE_TARGET = join(DESKTOP, 'src', 'main', 'update-target.ts')
const RELEASE_DIR = join(DESKTOP, 'release')

const FEED_URL = process.env.FEED_URL ?? ''
const OUT_DIR = process.env.OUT_DIR ?? ''
if (!FEED_URL.startsWith('http://127.0.0.1:')) throw new Error('FEED_URL must be an http loopback URL on 127.0.0.1')
if (OUT_DIR === '') throw new Error('OUT_DIR must be set')

// Same shape as the committed file; only the values differ. Owner and repo are unused when a loopback feed is set.
function targetSource() {
  return [
    '// CI-only loopback update build. Written by scripts/prepare-loopback-update-builds.mjs and restored afterwards.',
    'export const updateTarget: { enabled: boolean; owner: string; repo: string; feedUrl?: string; allowPrerelease?: boolean } = {',
    '  enabled: true,',
    "  owner: 'loopback',",
    "  repo: 'loopback',",
    `  feedUrl: '${FEED_URL}',`,
    '}',
    '',
  ].join('\n')
}

function buildInstaller(version) {
  const packageOriginal = readFileSync(PACKAGE_JSON, 'utf8')
  const targetOriginal = readFileSync(UPDATE_TARGET, 'utf8')
  try {
    const pkg = JSON.parse(packageOriginal)
    pkg.version = version
    writeFileSync(PACKAGE_JSON, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
    writeFileSync(UPDATE_TARGET, targetSource(), 'utf8')
    rmSync(RELEASE_DIR, { recursive: true, force: true })
    // The same two steps as the desktop release script, run directly so the generic publish target is a real option
    // (passing it through `pnpm run release --` reached electron-builder as a literal "--" and was ignored). The target
    // makes electron-builder write app-update.yml into the packaged app, which the updater reads when it downloads
    // (without it the download fails with ENOENT). --publish never: nothing is uploaded.
    execSync('pnpm run build', { cwd: DESKTOP, stdio: 'inherit' })
    execSync(
      `pnpm exec electron-builder --win nsis --x64 --publish never --config.publish.provider=generic --config.publish.url=${FEED_URL}`,
      { cwd: DESKTOP, stdio: 'inherit' },
    )
    const installers = readdirSync(RELEASE_DIR).filter((name) => name.endsWith('.exe'))
    if (installers.length !== 1) throw new Error(`Expected one installer for ${version}, found ${installers.length}`)
    return join(RELEASE_DIR, installers[0])
  } finally {
    writeFileSync(PACKAGE_JSON, packageOriginal, 'utf8')
    writeFileSync(UPDATE_TARGET, targetOriginal, 'utf8')
  }
}

function sha512Base64(path) {
  return createHash('sha512').update(readFileSync(path)).digest('base64')
}

// latest.yml in the shape electron-updater reads for a generic feed (no blockmap: full downloads only).
function writeLatestYml(dir, version, installerName, installerPath) {
  const sha512 = sha512Base64(installerPath)
  const size = statSync(installerPath).size
  const yaml = [
    `version: ${version}`,
    'files:',
    `  - url: ${installerName}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    `path: ${installerName}`,
    `sha512: ${sha512}`,
    `releaseDate: '${new Date().toISOString()}'`,
    '',
  ].join('\n')
  writeFileSync(join(dir, 'latest.yml'), yaml, 'utf8')
}

const v1Dir = join(OUT_DIR, 'v1')
const v2Dir = join(OUT_DIR, 'v2')
mkdirSync(v1Dir, { recursive: true })
mkdirSync(v2Dir, { recursive: true })

const v1Source = buildInstaller('0.1.0')
const v1Name = v1Source.split(/[\\/]/).pop()
copyFileSync(v1Source, join(v1Dir, v1Name))

const v2Source = buildInstaller('0.1.1')
const v2Name = v2Source.split(/[\\/]/).pop()
copyFileSync(v2Source, join(v2Dir, v2Name))
writeLatestYml(v2Dir, '0.1.1', v2Name, join(v2Dir, v2Name))

console.log(`built ${v1Name} (v0.1.0) and ${v2Name} (v0.1.1) with the loopback feed ${FEED_URL}`)
