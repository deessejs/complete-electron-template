import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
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
// GitHub rewrites spaces and other characters in asset names, which would break latest.yml URLs.
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.exe$/.test(installer)) {
  throw new Error(`Installer asset name ${installer} must use only letters, digits, dots, underscores, and hyphens.`)
}
if (blockmaps[0] !== `${installer}.blockmap`) throw new Error('The blockmap must belong to the NSIS installer.')

const unquote = (value) => value.replace(/^(['"])(.*)\1$/, '$2')
const metadata = await readFile(join(releaseDir, 'latest.yml'), 'utf8')
const topLevel = (name) => {
  const found = metadata.match(new RegExp(`^${name}:\\s*(.+?)\\s*$`, 'm'))
  return found ? unquote(found[1]) : undefined
}
const allMatches = (pattern) => [...metadata.matchAll(pattern)].map((match) => unquote(match[1]))

const bytes = await readFile(join(releaseDir, installer))
const digest = createHash('sha512').update(bytes).digest('base64')
const packageJson = JSON.parse(await readFile(new URL('../apps/desktop/package.json', import.meta.url), 'utf8'))
const fileUrls = allMatches(/^\s*-\s*url:\s*(.+?)\s*$/gm)
const fileHashes = allMatches(/^\s*sha512:\s*(.+?)\s*$/gm)
const fileSizes = allMatches(/^\s*size:\s*(\d+)\s*$/gm).map(Number)

const valid = topLevel('version') === packageJson.version &&
  topLevel('path') === installer &&
  topLevel('sha512') === digest &&
  fileUrls.length === 1 && fileUrls[0] === installer &&
  fileHashes.length >= 1 && fileHashes.every((hash) => hash === digest) &&
  fileSizes.length >= 1 && fileSizes.every((size) => size === bytes.length)
if (!valid) {
  throw new Error('latest.yml version, asset URL, path, SHA-512, or size does not match the built NSIS installer.')
}

console.log(`Validated latest.yml metadata for ${installer} version ${packageJson.version}.`)
