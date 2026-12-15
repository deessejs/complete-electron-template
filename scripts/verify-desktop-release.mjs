import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const releaseDir = process.env.DESKTOP_RELEASE_DIR ?? fileURLToPath(new URL('../apps/desktop/release/', import.meta.url))
const names = await readdir(releaseDir)
const installers = names.filter((name) => name.toLowerCase().endsWith('.exe'))
const blockmaps = names.filter((name) => name.toLowerCase().endsWith('.blockmap'))
if (installers.length !== 1 || blockmaps.length !== 1 || !names.includes('latest.yml')) {
  throw new Error('Expected exactly one NSIS installer, one blockmap, and latest.yml.')
}
const installer = installers[0]
if (!blockmaps.includes(`${installer}.blockmap`)) throw new Error('The blockmap must belong to the NSIS installer.')

const metadata = await readFile(join(releaseDir, 'latest.yml'), 'utf8')
const field = (name) => metadata.match(new RegExp(`^${name}:\\s*(.+?)\\s*$`, 'm'))?.[1]
const packageJson = JSON.parse(await readFile(new URL('../apps/desktop/package.json', import.meta.url), 'utf8'))
const version = field('version')
const path = field('path')
const sha512 = field('sha512')
const size = Number(field('size'))
const installerPath = join(releaseDir, installer)
const installerBytes = await readFile(installerPath)
if (version !== packageJson.version || path !== installer ||
    sha512 !== createHash('sha512').update(installerBytes).digest('base64') ||
    size !== (await stat(installerPath)).size) {
  throw new Error('latest.yml version, installer path, SHA-512, or size does not match the built NSIS installer.')
}

console.log(`Validated latest.yml metadata for ${installer} version ${version}.`)
