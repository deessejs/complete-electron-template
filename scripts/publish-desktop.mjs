import { spawnSync } from 'node:child_process'
import { readReleaseConfig } from './release-config.mjs'

// This script only builds and signs. It never receives a GitHub token and never publishes.
if (process.env.PUBLISH_WINDOWS_RELEASE !== '1' || process.env.CI !== 'true') {
  throw new Error('Signing is permitted only from the protected GitHub Actions release job.')
}
if (!process.env.CSC_LINK || !process.env.CSC_KEY_PASSWORD) {
  throw new Error('Signing credentials are required; refusing an unsigned release.')
}

const config = await readReleaseConfig()
if (process.env.RELEASE_TAG !== config.tag) throw new Error(`RELEASE_TAG must equal ${config.tag}.`)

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
