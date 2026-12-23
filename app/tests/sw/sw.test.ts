// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const SCOPE = 'https://music.test/app/'
const FILES = ['assets/index-new.js', 'icon.svg', 'index.html', 'manifest.json']
const CURRENT = 'nocturne-app-new'

const url = (path: string): string => new URL(path, SCOPE).href

function reply(body: string, status = 200, type = 'text/javascript'): Response {
  return new Response(body, { status, headers: { 'content-type': type } })
}
const html = (body: string, status = 200): Response => reply(body, status, 'text/html; charset=utf-8')

/** A server with one answer per file. */
async function server(input: string | { url: string }): Promise<Response> {
  const path = typeof input === 'string' ? input : input.url
  return path.endsWith('index.html') || path === SCOPE ? html(`net ${path}`) : reply(`net ${path}`)
}

type Store = Map<string, Response>

function fakeCaches() {
  const stores = new Map<string, Store>()
  const key = (r: string | { url: string }): string => (typeof r === 'string' ? r : r.url)
  return {
    stores,
    api: {
      open: async (name: string) => {
        const store = stores.get(name) ?? new Map<string, Response>()
        stores.set(name, store)
        return { put: async (r: string | { url: string }, response: Response) => void store.set(key(r), response) }
      },
      has: async (name: string) => stores.has(name),
      keys: async () => [...stores.keys()],
      delete: async (name: string) => stores.delete(name),
      match: async (r: string | { url: string }, opts: { cacheName: string }) => stores.get(opts.cacheName)?.get(key(r))?.clone()
    }
  }
}

let storage: ReturnType<typeof fakeCaches>
let fetchMock: ReturnType<typeof vi.fn<typeof server>>
let listeners: Record<string, (event: unknown) => void>
const skipWaiting = vi.fn(async () => undefined)
const claim = vi.fn(async () => undefined)
const unregister = vi.fn(async () => true)

/** Fires an event and waits for what the worker asked to wait for. */
async function fire(type: string, extra: object = {}): Promise<void> {
  const pending: Promise<unknown>[] = []
  listeners[type]!({ ...extra, waitUntil: (p: Promise<unknown>) => pending.push(p) })
  await Promise.all(pending)
}

/** Returns what the worker answered, or null if it let the request through. */
function request(path: string, mode = 'cors'): Promise<Response> | null {
  let answer: Promise<Response> | null = null
  listeners.fetch!({
    request: { method: 'GET', url: url(path), mode, headers: new Headers() },
    respondWith: (p: Promise<Response>) => (answer = p),
    waitUntil: () => undefined
  })
  return answer
}

const text = async (path: string, mode?: string): Promise<string> => (await request(path, mode)!).text()

function seed(name: string, entries: Record<string, Response>): void {
  storage.stores.set(name, new Map(Object.entries(entries).map(([path, r]) => [url(path), r])))
}

beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  storage = fakeCaches()
  fetchMock = vi.fn(server)
  listeners = {}
  vi.stubGlobal('__APP_FILES__', FILES)
  vi.stubGlobal('__APP_CACHE_ID__', 'new')
  vi.stubGlobal('caches', storage.api)
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('self', {
    registration: { scope: SCOPE, unregister },
    clients: { claim },
    skipWaiting,
    addEventListener: (type: string, fn: (event: unknown) => void) => (listeners[type] = fn)
  })
  await import('../../src/sw/sw')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('install', () => {
  it('stores every file of the build and takes over', async () => {
    await fire('install')
    expect([...storage.stores.get(CURRENT)!.keys()].sort()).toEqual(FILES.map(url).sort())
    expect(skipWaiting).toHaveBeenCalled()
  })

  it.each([
    ['a missing file', () => Promise.resolve(reply('gone', 404))],
    ['a page instead of a script', () => Promise.resolve(html('<html>'))],
    ['a network error', () => Promise.reject(new TypeError('offline'))]
  ])('fails as a whole on %s, leaving the previous version', async (_name, broken) => {
    seed('nocturne-app-old', { 'index.html': html('old') })
    fetchMock.mockImplementation((input) => (String(input).endsWith('.js') ? broken() : server(input)))
    await expect(fire('install')).rejects.toThrow()
    expect([...storage.stores.keys()]).toEqual(['nocturne-app-old'])
    expect(skipWaiting).not.toHaveBeenCalled()
  })
})

describe('activate', () => {
  it('drops old versions but keeps the previous one and the downloads', async () => {
    for (const name of ['nocturne-offline', 'nocturne-app-older', 'nocturne-app-old', CURRENT]) seed(name, {})
    await fire('activate')
    expect([...storage.stores.keys()]).toEqual(['nocturne-offline', 'nocturne-app-old', CURRENT])
    expect(claim).toHaveBeenCalled()
  })
})

describe('page', () => {
  beforeEach(() => fire('install').then(() => undefined))

  it('comes from the network and is not stored', async () => {
    fetchMock.mockImplementation(async () => html('new page'))
    expect(await text('', 'navigate')).toBe('new page')
    expect(await storage.stores.get(CURRENT)!.get(url('index.html'))!.clone().text()).toBe(`net ${url('index.html')}`)
    expect(storage.stores.get(CURRENT)!.has(SCOPE)).toBe(false)
  })

  it('is the stored one without network', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'))
    expect(await text('', 'navigate')).toBe(`net ${url('index.html')}`)
  })

  it('is the stored one on a 502', async () => {
    fetchMock.mockImplementation(async () => html('bad gateway', 502))
    expect(await text('', 'navigate')).toBe(`net ${url('index.html')}`)
  })

  it('is the stored one when the network takes more than 3 s', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation(() => new Promise<Response>(() => undefined))
    const answer = request('', 'navigate')!
    await vi.advanceTimersByTimeAsync(3000)
    expect(await (await answer).text()).toBe(`net ${url('index.html')}`)
  })

  it('waits for the network when nothing is stored', async () => {
    storage.stores.clear()
    fetchMock.mockImplementation(async () => html('bad gateway', 502))
    expect((await request('', 'navigate')!).status).toBe(502)
    expect(storage.stores.size).toBe(0)
  })
})

describe('files', () => {
  it('serves a hashed file of the previous version from its cache', async () => {
    seed('nocturne-app-old', { 'assets/chunk-old.js': reply('old chunk') })
    expect(await text('assets/chunk-old.js')).toBe('old chunk')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('downloads and keeps a hashed file that is not stored', async () => {
    expect(await text('assets/late.js')).toBe(`net ${url('assets/late.js')}`)
    await vi.waitFor(() => expect(storage.stores.get(CURRENT)?.has(url('assets/late.js'))).toBe(true))
  })

  it.each([
    ['an error', reply('gone', 404)],
    ['an HTML page', html('<html>')]
  ])('does not keep %s in the place of a script', async (_name, response) => {
    fetchMock.mockResolvedValue(response)
    await request('assets/late.js')
    expect(storage.stores.size).toBe(0)
  })

  it('takes icons from the network first and from the cache without it', async () => {
    seed(CURRENT, { 'icon.svg': reply('stored icon') })
    expect(await text('icon.svg')).toBe(`net ${url('icon.svg')}`)
    fetchMock.mockRejectedValue(new TypeError('offline'))
    expect(await text('icon.svg')).toBe('stored icon')
    await expect(request('manifest.json')).rejects.toThrow('offline')
  })

  it('leaves the API alone', () => {
    expect(request('/v1/info')).toBeNull()
  })
})

describe('unregister message', () => {
  it('removes its caches and itself, and stays out from then on', async () => {
    for (const name of ['nocturne-offline', 'nocturne-app-old', CURRENT]) seed(name, {})
    await fire('message', { data: { type: 'nocturne:unregister' } })
    expect([...storage.stores.keys()]).toEqual(['nocturne-offline'])
    expect(unregister).toHaveBeenCalled()
    expect(request('assets/x.js')).toBeNull()
  })

  it('ignores other messages', async () => {
    seed(CURRENT, {})
    await fire('message', { data: null })
    expect(unregister).not.toHaveBeenCalled()
    expect(storage.stores.size).toBe(1)
  })
})
