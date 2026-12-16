import { readFile } from 'node:fs/promises'

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'))
const desktop = await readJson('apps/desktop/package.json')
const builder = await readJson('apps/desktop/electron-builder.json')
const main = await readFile('apps/desktop/src/main/index.ts', 'utf8')
const updateTarget = await readFile('apps/desktop/src/main/update-target.ts', 'utf8')
const publishWorkflow = await readFile('.github/workflows/publish-desktop.yml', 'utf8')
const changesetConfig = await readJson('.changeset/config.json')

if (desktop.repository || builder.publish ||
    !main.includes('const updatesEnabled = updateTarget.enabled') ||
    !main.includes("import { updateTarget } from './update-target.js'") ||
    !/enabled: false,/.test(updateTarget) ||
    !/owner: '',/.test(updateTarget) ||
    !/repo: ''/.test(updateTarget)) {
  throw new Error('Generated starter must keep its repository identity, releases, and installed updates unconfigured.')
}
if (!publishWorkflow.includes("deessejs/complete-electron-template") ||
    !publishWorkflow.includes("vars.WINDOWS_RELEASE_ENABLED == 'true'") ||
    !publishWorkflow.includes('environment: windows-release') ||
    !publishWorkflow.includes('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}')) {
  throw new Error('Generated publisher must exclude the template and require protected release authorization.')
}
if (changesetConfig.baseBranch !== 'main' || changesetConfig.privatePackages?.version !== true ||
    changesetConfig.privatePackages?.tag !== false ||
    !publishWorkflow.includes('workflow_dispatch') ||
    !publishWorkflow.includes('scripts/stage-desktop-release.mjs')) {
  throw new Error('Generated project must version private desktop packages without npm publishing and retain a guarded retry path.')
}

console.log('Generated project release defaults are disabled and fail closed.')
