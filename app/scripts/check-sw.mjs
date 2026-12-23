// Real-browser check: the hosted web player opens again with its server gone, takes a new version
// and lets go of its service worker with ?sw=off.
//   npm run build:hosted && PUPPETEER_FROM=<dir with puppeteer-core> CHROME_PATH=<chromium> node scripts/check-sw.mjs
import { createServer } from 'node:http'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const dist = fileURLToPath(new URL('../dist-hosted', import.meta.url))
/** What the server serves: the build, or a later "version" made from a copy of it. */
let root = dist
const from = process.env.PUPPETEER_FROM ? join(resolve(process.env.PUPPETEER_FROM), 'package.json') : import.meta.url
const { default: puppeteer } = await import(pathToFileURL(createRequire(from).resolve('puppeteer-core')).href)

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2'
}

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost')
  if (pathname === '/v1/info') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ name: 'Test Server', version: '1.0.0', registration: 'closed' }))
    return
  }
  const file = join(root, pathname.startsWith('/app/') ? pathname.slice(5) || 'index.html' : '..')
  try {
    if (!file.startsWith(root + sep)) throw new Error('outside')
    const body = await readFile(file)
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' })
    res.end(body)
  } catch {
    res.writeHead(404).end()
  }
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const { port } = server.address()
const url = `http://127.0.0.1:${port}/app/`
const startServer = () => new Promise((done) => server.listen(port, '127.0.0.1', done))
const stopServer = () =>
  new Promise((done) => {
    server.close(done)
    server.closeAllConnections()
  })

const temp = await mkdtemp(join(tmpdir(), 'nocturne-sw-'))

/** A copy of the build with another title and another cache id, as a new release would have. */
async function release(version, builtId) {
  const dir = join(temp, `v${version}`)
  await cp(dist, dir, { recursive: true })
  const edit = async (file, from, to) => {
    const text = await readFile(join(dir, file), 'utf8')
    assert.ok(text.includes(from), `${file} must contain ${from}`)
    await writeFile(join(dir, file), text.replaceAll(from, to))
  }
  const id = `check-v${version}`
  await edit('index.html', '<title>Nocturne</title>', `<title>Nocturne v${version}</title>`)
  await edit('sw.js', builtId, id)
  return { dir, id }
}

const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox'] })
try {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const painted = () => page.waitForSelector('#root input[type=password]', { visible: true, timeout: 10_000 })

  await page.goto(url, { waitUntil: 'load' })
  await painted()
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', { timeout: 30_000 })
  const stored = await page.evaluate(async () => {
    const [name] = await caches.keys()
    return { name, files: (await (await caches.open(name)).keys()).length }
  })
  console.log(`ok  service worker active, ${stored.files} files in ${stored.name}`)

  await stopServer()
  await assert.rejects(fetch(url), 'the server must be down')
  console.log('ok  server stopped')

  errors.length = 0
  const response = await page.reload({ waitUntil: 'load' })
  await painted()
  assert.equal(response.fromServiceWorker(), true)
  assert.deepEqual(errors, [])
  console.log(`ok  reload without server: the app is painted (${response.status()} from the service worker)`)

  const names = () => page.evaluate(() => caches.keys())
  let [current] = await names()
  const built = current.slice('nocturne-app-'.length)
  for (const version of [2, 3]) {
    const next = await release(version, built)
    root = next.dir
    const stored = `nocturne-app-${next.id}`
    await startServer()
    await page.reload({ waitUntil: 'load' })
    await painted()
    // Activated once the older caches are gone and only the previous one is left beside the new one.
    await page.waitForFunction(
      async (expected) => JSON.stringify(await caches.keys()) === expected && navigator.serviceWorker.controller?.state === 'activated',
      { timeout: 30_000, polling: 100 },
      JSON.stringify([current, stored])
    )
    await stopServer()
    errors.length = 0
    const offline = await page.reload({ waitUntil: 'load' })
    await painted()
    assert.equal(offline.fromServiceWorker(), true)
    assert.equal(await page.title(), `Nocturne v${version}`)
    assert.deepEqual(errors, [])
    assert.deepEqual(await names(), [current, stored])
    console.log(`ok  update to v${version}: painted without server, caches ${current} + ${stored}`)
    current = stored
  }

  await startServer()
  await page.goto(`${url}?sw=off`, { waitUntil: 'load' })
  await painted()
  await page.waitForFunction(
    async () => (await navigator.serviceWorker.getRegistrations()).length === 0 && !(await caches.keys()).some((k) => k.startsWith('nocturne-app-')),
    { timeout: 30_000, polling: 100 }
  )
  errors.length = 0
  const plain = await page.reload({ waitUntil: 'load' })
  await painted()
  assert.equal(plain.fromServiceWorker(), false)
  assert.equal(await page.evaluate(() => navigator.serviceWorker.controller), null)
  assert.deepEqual(await names(), [])
  assert.deepEqual(errors, [])
  console.log('ok  ?sw=off: no worker, no caches, and the app is painted from the server')
} finally {
  await browser.close()
  if (server.listening) await stopServer()
  await rm(temp, { recursive: true, force: true })
}
