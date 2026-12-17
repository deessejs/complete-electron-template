// CI-only: serves one directory on 127.0.0.1 for the loopback update proof and logs every request it receives.
// Only plain file names in that directory are served; there is no listing and no path traversal.

import { appendFileSync, createReadStream, existsSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'

function argument(name) {
  const index = process.argv.indexOf(name)
  const value = index === -1 ? undefined : process.argv[index + 1]
  if (!value) throw new Error(`${name} is required`)
  return value
}

const dir = argument('--dir')
const port = Number(argument('--port'))
const log = argument('--log')

const server = createServer((request, response) => {
  const url = request.url ?? '/'
  appendFileSync(log, `${new Date().toISOString()} ${request.method} ${url}\n`, 'utf8')
  const name = decodeURIComponent(url.split('?')[0]).replace(/^\/+/, '')
  const path = join(dir, name)
  if (!/^[A-Za-z0-9._-]+$/.test(name) || !existsSync(path) || !statSync(path).isFile()) {
    response.writeHead(404)
    response.end()
    return
  }
  response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': statSync(path).size })
  if (request.method === 'HEAD') {
    response.end()
    return
  }
  createReadStream(path).pipe(response)
})

server.listen(port, '127.0.0.1', () => {
  console.log(`serving ${dir} on http://127.0.0.1:${port}/`)
})
