// CI-only fixture test for the uninstall-registry contract used by the installer smoke and the update proof.
//
// It runs on the Windows runner only. It creates uniquely named fixture entries under the current user's Uninstall key,
// checks the contract (exact name and version matching, ambiguity visible as a count, entries without a DisplayName
// ignored, the current-user view labelled, executable parsing, and refusal without trusted evidence), and deletes only
// the keys it created. It never prints unrelated programs.
import { randomUUID } from 'node:crypto'
import {
  UNINSTALL_PATH,
  canonicalIdentity,
  executablePathFromValue,
  matchingRegistrations,
  readUninstallEntries,
  resolveInstallation,
  runWindows,
  sameVersion,
  PRODUCT,
} from './windows/update-proof-lib.mjs'

const RUN = randomUUID().replaceAll('-', '')
const FIXTURE = `CI registry fixture ${RUN}`
const FIXTURE_IDENTITY = { product_name: FIXTURE, version: '1.0.0', display_names: [FIXTURE, `${FIXTURE} 1.0.0`] }
const FIXTURES = {
  exact: { DisplayName: FIXTURE, DisplayVersion: '1.0.0' },
  spaced: { DisplayName: `${FIXTURE} 1.0.0`, DisplayVersion: '1.0.0' },
  'other-version': { DisplayName: `${FIXTURE} 1.0.1`, DisplayVersion: '1.0.1' },
  'extra-words': { DisplayName: `${FIXTURE} extra`, DisplayVersion: '1.0.0' },
  nameless: { DisplayVersion: '1.0.0', InstallLocation: 'C:\\ci-fixture-nameless' },
}
const created = []

function create(name, values) {
  const key = `${UNINSTALL_PATH}\\ci-fixture-${name}-${RUN}`
  runWindows({ op: 'fixture-create', key, values })
  created.push(key)
}

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function checkRaises(action, message) {
  try {
    action()
  } catch {
    return
  }
  throw new Error(message)
}

function checkParsing() {
  check(executablePathFromValue('"C:\\Programs\\App\\App.exe",0') === 'C:\\Programs\\App\\App.exe',
    'a quoted DisplayIcon with an index must yield the executable')
  check(executablePathFromValue('C:\\Program Files\\App\\App.exe') === 'C:\\Program Files\\App\\App.exe',
    'an unquoted path with spaces must yield the executable')
  check(executablePathFromValue('"C:\\App Dir\\Uninstall App.exe" /S') === 'C:\\App Dir\\Uninstall App.exe',
    'an uninstall command with arguments must yield the executable')
  check(executablePathFromValue('C:\\App\\readme.txt') === null, 'a non-executable value must yield null')
  check(executablePathFromValue(null) === null, 'a missing value must yield null')
}

function main() {
  for (const [name, values] of Object.entries(FIXTURES)) create(name, values)

  const entries = readUninstallEntries().filter((entry) => entry.key.endsWith(RUN))
  check(entries.every((entry) => entry.view === 'current-user'), 'fixtures in HKCU must be labelled current-user')
  check(!entries.some((entry) => entry.key.endsWith(`nameless-${RUN}`)), 'an entry without a DisplayName must be ignored')

  const matches = matchingRegistrations(entries, FIXTURE_IDENTITY)
  check(matches.length === 2, `exactly the exact and spaced forms must match, found ${matches.length}`)
  const matchedKeys = new Set(matches.map((entry) => entry.key))
  check(matchedKeys.size === 2 && matchedKeys.has(`ci-fixture-exact-${RUN}`) && matchedKeys.has(`ci-fixture-spaced-${RUN}`),
    'the matched keys must be the exact and spaced fixtures')

  const productIdentity = canonicalIdentity('1.2.3')
  check(JSON.stringify(productIdentity.display_names) === JSON.stringify([PRODUCT, `${PRODUCT} 1.2.3`]),
    'the canonical identity must be exactly the product name and the product name plus the version')

  checkParsing()
  check(sameVersion('0.1.0.0', '0.1.0'), 'a four-part ProductVersion must match its three-part version')
  check(!sameVersion('0.1.1.0', '0.1.0') && !sameVersion('0.1.0-beta.1', '0.1.0'),
    'a different or non-numeric version must not match')

  const evidence = {}
  checkRaises(() => resolveInstallation(matches, FIXTURE_IDENTITY, 'C:\\ci-fixture-missing', evidence),
    'two matches must be refused as ambiguous')
  const onlyNamelessLocation = [{
    view: 'current-user', key: 'x', DisplayName: FIXTURE, DisplayVersion: '1.0.0',
    InstallLocation: null, DisplayIconExe: null, UninstallerExe: null,
  }]
  checkRaises(() => resolveInstallation(onlyNamelessLocation, FIXTURE_IDENTITY, 'C:\\ci-fixture-missing', evidence),
    'a registration without trusted location evidence must be refused')

  console.log(`registry enumeration contract passed: ${entries.length} fixtures read in the current-user view`)
}

try {
  main()
} finally {
  // Delete only this run's keys, then confirm each one is gone.
  const failures = []
  for (const key of created) {
    try {
      runWindows({ op: 'fixture-delete', key })
    } catch (error) {
      failures.push(`${key}: ${error.message}`)
    }
  }
  if (failures.length > 0) throw new Error(`fixture cleanup failed: ${failures.join('; ')}`)
}
