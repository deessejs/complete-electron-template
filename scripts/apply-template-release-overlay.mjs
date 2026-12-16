// Applies the template's own release identity inside the protected, manually dispatched template workflow only.
// It edits the CI checkout, never a committed default. Generated projects never run it.
import { readFile, writeFile } from 'node:fs/promises'

const templateRepository = 'deessejs/complete-electron-template'
const repository = String(process.env.GITHUB_REPOSITORY ?? '').toLowerCase()
if (process.env.DESKTOP_RELEASE_TEMPLATE_OPT_IN !== '1' || repository !== templateRepository) {
  throw new Error('The template release overlay runs only for the explicit template opt-in.')
}

// The signer identity is supplied by the owner as an environment variable. Blank or placeholder values fail closed.
const publisherName = (process.env.WINDOWS_PUBLISHER_NAME ?? '').trim()
if (publisherName === '' || /placeholder|your |example/i.test(publisherName)) {
  throw new Error('WINDOWS_PUBLISHER_NAME is not supplied. Signer identity is required; refusing to guess one.')
}

const [owner, repo] = templateRepository.split('/')
const root = new URL('../', import.meta.url)
const read = async (path) => JSON.parse(await readFile(new URL(path, root), 'utf8'))
const write = (path, text) => writeFile(new URL(path, root), text, 'utf8')

const packageJson = await read('apps/desktop/package.json')
const repositoryUrl = `https://github.com/${templateRepository}.git`
if (packageJson.repository?.url && packageJson.repository.url !== repositoryUrl) {
  throw new Error('apps/desktop/package.json already names a different repository; refusing to overwrite it.')
}
packageJson.repository = { type: 'git', url: repositoryUrl }
await write('apps/desktop/package.json', `${JSON.stringify(packageJson, null, 2)}\n`)

const builder = await read('apps/desktop/electron-builder.json')
builder.publish = [{ provider: 'github', owner, repo }]
builder.win = { ...builder.win, publisherName: [publisherName] }
await write('apps/desktop/electron-builder.json', `${JSON.stringify(builder, null, 2)}\n`)

// Updates are enabled only in this opt-in build; the committed default stays off.
await write('apps/desktop/src/main/update-target.ts', [
  '// Written by the protected template release workflow only. The committed default keeps updates disabled.',
  'export const updateTarget: { enabled: boolean; owner: string; repo: string } = {',
  '  enabled: true,',
  `  owner: '${owner}',`,
  `  repo: '${repo}'`,
  '}',
  ''
].join('\n'))

console.log(`Applied the template release overlay for ${templateRepository}; signer identity was supplied by the environment.`)
