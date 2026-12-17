// Exercise the real renderer through Chromium's loopback-only test transport.
//
// Dev path (no arguments, run in a generated workspace):
//   1. Port 5173 is held by a distinct-content fixture this script owns. The app
//      must start on another loopback port and show its own UI, never the fixture.
//   2. With 5173 free, the app must start on 5173 and keep the persisted setting.
//   3. If PEER_WORKSPACE is set, a second generated workspace starts at the same
//      time. Both must bind different loopback origins and show their own app.
//
// Packaged path (one argument, the packaged executable): first-launch persistence
// only. It never uses the dev server and never checks port 5173.
//
// Driver: playwright-core, connected over CDP to the Electron process. No browser download is needed.
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright-core'

const DEV_PORT = 5173
const CDP_PORT = 9222
const PEER_CDP_PORT = 9223
const FIXTURE_MARKER = 'SMOKE-FIXTURE-NOT-THE-APP'

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

function childDone(child) {
  return child.exitCode !== null || child.signalCode !== null
}

// A live listener makes the port busy. Lingering TIME_WAIT sockets from a stopped server do not.
function portIsFree(port) {
  return new Promise((resolvePromise) => {
    const probe = net.createServer()
    probe.once('error', () => resolvePromise(false))
    probe.listen({ port, host: '127.0.0.1', exclusive: true }, () => probe.close(() => resolvePromise(true)))
  })
}

async function busyPorts(ports) {
  const busy = []
  for (const port of ports) {
    if (!(await portIsFree(port))) busy.push(port)
  }
  return busy
}

async function assertPortsFree(ports, context) {
  const busy = await busyPorts(ports)
  if (busy.length > 0) throw new Error(`Ports ${JSON.stringify(busy)} are already in use ${context}`)
}

async function waitForPortsFree(ports, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000
  while ((await busyPorts(ports)).length > 0) {
    if (Date.now() >= deadline) {
      throw new Error(`Ports ${JSON.stringify(await busyPorts(ports))} stayed in use after stopping the owned process group`)
    }
    await sleep(200)
  }
}

function signalGroup(child, signal) {
  // The launcher's pid is also the process-group id. Children (Vite, Electron) stay in that group after the launcher exits.
  try {
    process.kill(-child.pid, signal)
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

function waitForExit(child, timeoutSeconds) {
  if (childDone(child)) return Promise.resolve()
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error('The app process did not exit')), timeoutSeconds * 1000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolvePromise()
    })
  })
}

// Signal the group before the leader is reaped, so the pgid cannot be reused in the meantime.
async function stopOwnedGroup(child, ports) {
  signalGroup(child, 'SIGTERM')
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline && (!childDone(child) || (await busyPorts(ports)).length > 0)) await sleep(200)
  if (!childDone(child) || (await busyPorts(ports)).length > 0) signalGroup(child, 'SIGKILL')
  await waitForPortsFree(ports, 15)
  await waitForExit(child, 15)
}

// The occupying server runs inside this script, so only this script can hold port 5173.
async function startFixture() {
  await assertPortsFree([DEV_PORT], 'before starting the port fixture')
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end(`<!doctype html><title>${FIXTURE_MARKER}</title><p>${FIXTURE_MARKER}</p>`)
  })
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(DEV_PORT, '127.0.0.1', resolvePromise)
  })
  const body = await (await fetch(`http://127.0.0.1:${DEV_PORT}/`)).text()
  if (!body.includes(FIXTURE_MARKER)) {
    server.close()
    throw new Error('Port 5173 is not served by the fixture this script started')
  }
  return server
}

async function stopFixture(server) {
  server.closeAllConnections()
  await new Promise((resolvePromise) => server.close(resolvePromise))
  await waitForPortsFree([DEV_PORT], 15)
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

// Per-launch environment: its own user-data dir and its own CDP port.
function makeLaunch(profile, name, cdpPort, workspace) {
  const configHome = join(profile, name)
  mkdirSync(configHome, { recursive: true })
  const env = { ...process.env, XDG_CONFIG_HOME: configHome }
  // electron-vite honors ELECTRON_EXEC_PATH when launching Electron. The wrapper carries this launch's debugging flags,
  // so nothing leaks into other launches.
  const binary = execFileSync('node', ['-p', "require('electron')"], { cwd: workspace, encoding: 'utf8' }).trim()
  const flags = [`--remote-debugging-port=${cdpPort}`, '--remote-debugging-address=127.0.0.1']
  const wrapper = join(configHome, 'electron-ci')
  writeFileSync(wrapper, `#!/bin/sh\nexec ${[binary, ...flags].map(shellQuote).join(' ')} "$@"\n`)
  chmodSync(wrapper, 0o700)
  env.ELECTRON_EXEC_PATH = wrapper
  return env
}

async function connectCdp(app, cdpPort) {
  const deadline = Date.now() + 120_000
  for (;;) {
    if (childDone(app)) throw new Error(`App exited with ${app.exitCode ?? app.signalCode}`)
    try {
      return await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, { timeout: 2000 })
    } catch (error) {
      if (Date.now() >= deadline) throw error
      await sleep(1000)
    }
  }
}

async function firstPage(browser) {
  const context = browser.contexts()[0]
  const pages = context.pages()
  return pages[0] ?? context.waitForEvent('page')
}

async function waitUntil(predicate, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  for (;;) {
    try {
      if (await predicate()) return
    } catch (error) {
      lastError = error.message
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs / 1000}s waiting for ${description}${lastError ? ` (last error: ${lastError})` : ''}`)
    }
    await sleep(250)
  }
}

// Returns the loopback port the renderer loaded from, after checking it is the app.
async function checkRenderer(page, expectedPort = null) {
  await page.getByRole('link', { name: 'Settings' }).waitFor({ state: 'visible', timeout: 60_000 })
  if ((await page.content()).includes(FIXTURE_MARKER)) throw new Error('Renderer displayed the port fixture instead of the app')
  const url = new URL(page.url())
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port === '') {
    throw new Error(`Renderer loaded ${page.url()}; expected a loopback dev origin`)
  }
  const port = Number(url.port)
  if (expectedPort !== null && port !== expectedPort) throw new Error(`Renderer loaded port ${port}; expected ${expectedPort}`)
  return port
}

async function exerciseSettings(page, clickDark) {
  await page.getByRole('link', { name: 'Settings' }).click()
  await page.getByRole('link', { name: 'Appearance' }).click()
  const dark = page.getByRole('radio', { name: 'Dark' })
  if (clickDark) {
    await dark.click()
    await page.reload()
  }
  await waitUntil(() => dark.isChecked(), 15_000, 'the Dark appearance option to be checked')
}

async function runDevApp(workspace, env, cdpPort, { clickDark, expectedPort = null, forbiddenPort = null }) {
  await assertPortsFree([cdpPort], 'before launching the dev app')
  const app = spawn('pnpm', ['run', 'dev'], { cwd: workspace, env, detached: true, stdio: 'inherit' })
  let bound = null
  try {
    const browser = await connectCdp(app, cdpPort)
    const page = await firstPage(browser)
    bound = await checkRenderer(page, expectedPort)
    if (bound === forbiddenPort) throw new Error(`Dev app bound the port ${forbiddenPort} that was supposed to be occupied`)
    await exerciseSettings(page, clickDark)
    return bound
  } finally {
    await stopOwnedGroup(app, bound === null ? [cdpPort] : [cdpPort, bound])
  }
}

// Start two independent workspaces together; each must bind its own origin.
async function runCoexist(workspace, peer, profile) {
  await assertPortsFree([DEV_PORT, CDP_PORT, PEER_CDP_PORT], 'before starting two dev sessions')
  const envA = makeLaunch(profile, 'coexist-a', CDP_PORT, workspace)
  const envB = makeLaunch(profile, 'coexist-b', PEER_CDP_PORT, peer)
  const appA = spawn('pnpm', ['run', 'dev'], { cwd: workspace, env: envA, detached: true, stdio: 'inherit' })
  const appB = spawn('pnpm', ['run', 'dev'], { cwd: peer, env: envB, detached: true, stdio: 'inherit' })
  let boundA = null
  let boundB = null
  try {
    const pageA = await firstPage(await connectCdp(appA, CDP_PORT))
    boundA = await checkRenderer(pageA)
    const pageB = await firstPage(await connectCdp(appB, PEER_CDP_PORT))
    boundB = await checkRenderer(pageB)
    if (boundA === boundB) throw new Error(`Both workspaces loaded the same origin port ${boundA}`)
    if (boundA !== DEV_PORT && boundB !== DEV_PORT) throw new Error(`Neither workspace bound the default port ${DEV_PORT}`)
    console.log(`coexist: main workspace loaded port ${boundA}, peer workspace loaded port ${boundB}`)
  } finally {
    await stopOwnedGroup(appA, boundA === null ? [CDP_PORT] : [CDP_PORT, boundA])
    await stopOwnedGroup(appB, boundB === null ? [PEER_CDP_PORT] : [PEER_CDP_PORT, boundB])
  }
}

async function runDevPath(workspace, profile) {
  // 1. Port 5173 is occupied by a server this script owns; the app must bind elsewhere.
  const fixture = await startFixture()
  try {
    const env = makeLaunch(profile, 'dev', CDP_PORT, workspace)
    const bound = await runDevApp(workspace, env, CDP_PORT, { clickDark: true, forbiddenPort: DEV_PORT })
    console.log(`occupied 5173: app loaded its own origin on port ${bound}`)
  } finally {
    await stopFixture(fixture)
  }

  // 2. Default port free: the app binds 5173 and shows the setting it saved above.
  const env = makeLaunch(profile, 'dev', CDP_PORT, workspace)
  const bound = await runDevApp(workspace, env, CDP_PORT, { clickDark: false, expectedPort: DEV_PORT })
  console.log(`free 5173: app loaded port ${bound} and the persisted setting`)

  // 3. Two independent workspaces at the same time.
  const peer = process.env.PEER_WORKSPACE
  if (peer) await runCoexist(workspace, resolve(peer), profile)
}

async function runPackagedPath(command, profile) {
  const configHome = join(profile, 'packaged')
  mkdirSync(configHome, { recursive: true })
  const env = { ...process.env, XDG_CONFIG_HOME: configHome }
  const flags = [`--remote-debugging-port=${CDP_PORT}`, '--remote-debugging-address=127.0.0.1']
  for (const firstLaunch of [true, false]) {
    await assertPortsFree([CDP_PORT], 'before launching the packaged app')
    const app = spawn(command[0], [...command.slice(1), ...flags], { env, detached: true, stdio: 'inherit' })
    try {
      const browser = await connectCdp(app, CDP_PORT)
      const page = await firstPage(browser)
      await page.getByRole('link', { name: 'Settings' }).waitFor({ state: 'visible', timeout: 60_000 })
      await exerciseSettings(page, firstLaunch)
    } finally {
      await stopOwnedGroup(app, [CDP_PORT])
    }
  }
}

async function main(args) {
  const runnerTemp = process.env.RUNNER_TEMP
  if (!runnerTemp) throw new Error('RUNNER_TEMP must be set')
  const profile = join(runnerTemp, 'electron-profile')
  mkdirSync(profile, { recursive: true })
  if (args.length > 0) await runPackagedPath(args, profile)
  else await runDevPath(process.cwd(), profile)
}

main(process.argv.slice(2)).then(
  () => process.exit(0),
  (error) => {
    console.error(error)
    process.exit(1)
  },
)
