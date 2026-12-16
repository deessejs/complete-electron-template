import { readFile } from 'node:fs/promises'

const templateRepository = 'deessejs/complete-electron-template'
const stableVersion = /^\d+\.\d+\.\d+$/

// Fails closed: every release gate reads its configuration through this single function.
// The template repository is hard-blocked unless the protected, manually dispatched template workflow
// sets DESKTOP_RELEASE_TEMPLATE_OPT_IN=1. Generated projects never set it and never match the template name.
export async function readReleaseConfig({
  root = new URL('../', import.meta.url),
  repository = process.env.GITHUB_REPOSITORY,
  templateOptIn = process.env.DESKTOP_RELEASE_TEMPLATE_OPT_IN === '1'
} = {}) {
  const repositoryName = String(repository ?? '').toLowerCase()
  if (!/^[^/\s]+\/[^/\s]+$/.test(repositoryName)) throw new Error('GITHUB_REPOSITORY must be owner/repo.')
  if (repositoryName === templateRepository && !templateOptIn) {
    throw new Error('The template repository is never a release target without the protected template opt-in.')
  }

  const packageJson = JSON.parse(await readFile(new URL('apps/desktop/package.json', root), 'utf8'))
  const builder = JSON.parse(await readFile(new URL('apps/desktop/electron-builder.json', root), 'utf8'))

  const match = packageJson.repository?.url?.match(/^https:\/\/github\.com\/([^/\s]+)\/([^/\s.]+?)(?:\.git)?$/i)
  if (!match) {
    throw new Error('apps/desktop/package.json repository.url must name this app\'s GitHub repository; unconfigured repositories fail closed.')
  }
  const appRepository = `${match[1]}/${match[2]}`.toLowerCase()
  if (appRepository !== repositoryName) throw new Error('apps/desktop/package.json repository.url must exactly match GITHUB_REPOSITORY.')

  const publishers = Array.isArray(builder.publish) ? builder.publish : [builder.publish]
  const githubPublishers = publishers.filter((item) => item?.provider === 'github')
  if (githubPublishers.length !== 1 ||
      `${githubPublishers[0].owner}/${githubPublishers[0].repo}`.toLowerCase() !== appRepository) {
    throw new Error('electron-builder must have exactly one GitHub publisher whose owner and repo match GITHUB_REPOSITORY.')
  }

  if (!stableVersion.test(packageJson.version ?? '')) throw new Error('Desktop version must be stable MAJOR.MINOR.PATCH.')

  const targets = builder.win?.target ?? []
  if (targets.length !== 1 || targets[0]?.target !== 'nsis' || !Array.isArray(targets[0].arch) ||
      targets[0].arch.length !== 1 || targets[0].arch[0] !== 'x64') {
    throw new Error('Configure exactly one NSIS x64 Windows target.')
  }

  const publisherNames = builder.win?.publisherName
  if (!Array.isArray(publisherNames) || publisherNames.length === 0 ||
      publisherNames.some((name) => typeof name !== 'string' || name.trim() === '')) {
    throw new Error('Configure win.publisherName as a nonempty array of expected Authenticode publisher names.')
  }

  const artifactName = builder.nsis?.artifactName
  if (typeof artifactName !== 'string' || artifactName.trim() === '' || /\s/.test(artifactName)) {
    throw new Error('Configure nsis.artifactName without whitespace so GitHub asset names match latest.yml.')
  }

  return {
    version: packageJson.version,
    tag: `v${packageJson.version}`,
    repository: appRepository,
    publisherNames,
    artifactName
  }
}
