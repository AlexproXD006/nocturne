// Service worker of the hosted web player (/app/): keeps the app itself so it opens without a connection.
// Built by vite.web.config.ts into dist-hosted/sw.js. The API (/v1) is never touched.
import { CHANGED, chatAddress, isId, readNote, TAPPED, type PushNote } from './push'
import { CACHE_PREFIX, cachesToDelete, decide } from './strategy'

/** Files of this build, relative to the scope, and the hash of that list. */
declare const __APP_FILES__: string[]
declare const __APP_CACHE_ID__: string

// Only what is used here: the WebWorker lib clashes with the DOM one the app and its tests are checked with.
interface ExtendableEvent {
  waitUntil(promise: Promise<unknown>): void
}
interface FetchEvent extends ExtendableEvent {
  request: Request
  respondWith(response: Promise<Response>): void
}
interface PushMessageEvent extends ExtendableEvent {
  data: { text(): string } | null
}
interface NotificationEvent extends ExtendableEvent {
  notification: Notification
}
interface SubscriptionChangeEvent extends ExtendableEvent {
  oldSubscription?: PushSubscription | null
  newSubscription?: PushSubscription | null
}
interface WindowClient {
  url: string
  visibilityState: DocumentVisibilityState
  focused: boolean
  focus(): Promise<WindowClient>
  postMessage(data: unknown): void
}
interface WorkerScope {
  registration: Pick<ServiceWorkerRegistration, 'scope' | 'unregister' | 'pushManager' | 'showNotification' | 'getNotifications'>
  clients: {
    claim(): Promise<void>
    matchAll(options: { type: 'window'; includeUncontrolled: boolean }): Promise<WindowClient[]>
    openWindow(url: string): Promise<unknown>
  }
  skipWaiting(): Promise<void>
  addEventListener(type: 'install' | 'activate', listener: (event: ExtendableEvent) => void): void
  addEventListener(type: 'fetch', listener: (event: FetchEvent) => void): void
  addEventListener(type: 'push', listener: (event: PushMessageEvent) => void): void
  addEventListener(type: 'notificationclick', listener: (event: NotificationEvent) => void): void
  addEventListener(type: 'pushsubscriptionchange', listener: (event: SubscriptionChangeEvent) => void): void
  addEventListener(type: 'message', listener: (event: ExtendableEvent & { data: unknown }) => void): void
}

const sw = self as unknown as WorkerScope
const SCOPE = sw.registration.scope
const CACHE = CACHE_PREFIX + __APP_CACHE_ID__
const INDEX = new URL('index.html', SCOPE).href
const PAGE_TIMEOUT_MS = 3000

/** Set once asked to leave: open tabs stay controlled and must not fill the caches again. */
let retired = false

/** Only plain 200 answers of this origin, and never an HTML page where a file is expected. */
function storable(url: string, response: Response): boolean {
  const html = response.headers.get('content-type')?.includes('text/html') === true
  return response.status === 200 && !response.redirected && html === (url === INDEX)
}

const cached = (url: string | Request, cacheName: string): Promise<Response | undefined> =>
  // ignoreVary: the request that stored a file does not send the same headers as the page's.
  caches.match(url, { cacheName, ignoreVary: true })

/** All or nothing: if one file fails, nothing is stored and the previous version stays. */
async function install(): Promise<void> {
  const files = await Promise.all(
    __APP_FILES__.map(async (file) => {
      const url = new URL(file, SCOPE).href
      const response = await fetch(url, { cache: 'no-cache' })
      if (!storable(url, response)) throw new Error(`Cannot store ${file} (${response.status})`)
      // Read now: unread bodies hold their connections and can stall the remaining downloads.
      return [url, new Response(await response.blob(), response)] as const
    })
  )
  const existed = await caches.has(CACHE)
  try {
    const cache = await caches.open(CACHE)
    await Promise.all(files.map(([url, response]) => cache.put(url, response)))
  } catch (e) {
    if (!existed) await caches.delete(CACHE)
    throw e
  }
}

async function activate(): Promise<void> {
  await Promise.all(cachesToDelete(await caches.keys(), CACHE).map((k) => caches.delete(k)))
  await sw.clients.claim()
}

async function retire(): Promise<void> {
  retired = true
  const keys = (await caches.keys()).filter((k) => k.startsWith(CACHE_PREFIX))
  await Promise.all(keys.map((k) => caches.delete(k)))
  await sw.registration.unregister()
}

/**
 * Network first, without storing it: the stored page is the one that matches the stored files.
 * That one answers when the network fails, takes too long or returns a server error.
 */
async function page(request: Request): Promise<Response> {
  const network = fetch(request)
  const stored = await cached(INDEX, CACHE)
  if (!stored) return network
  const late = new Promise<null>((resolve) => setTimeout(resolve, PAGE_TIMEOUT_MS, null))
  const response = await Promise.race([network.catch(() => null), late])
  return response && response.status < 500 ? response : stored
}

/** Names carry a content hash, so any stored version of a file is the right one. */
async function asset(event: FetchEvent): Promise<Response> {
  const { request } = event
  for (const name of await caches.keys()) {
    if (!name.startsWith(CACHE_PREFIX)) continue
    const hit = await cached(request, name)
    if (hit) return hit
  }
  const response = await fetch(request)
  if (storable(request.url, response)) {
    const copy = response.clone()
    // A full disk only means this file is not kept.
    event.waitUntil(caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => undefined))
  }
  return response
}

async function fresh(request: Request): Promise<Response> {
  try {
    const response = await fetch(request)
    if (response.status < 500) return response
    return (await cached(request, CACHE)) ?? response
  } catch (e) {
    const stored = await cached(request, CACHE)
    if (stored) return stored
    throw e
  }
}

/** Safari takes the permission away from a page that gets a message and shows nothing. */
const MUST_SHOW = /AppleWebKit/.test(navigator.userAgent) && !/Chrom(e|ium)\//.test(navigator.userAgent)

/** The windows of the player, not those of other pages of this server. */
async function windows(): Promise<WindowClient[]> {
  return (await sw.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((c) => c.url.startsWith(SCOPE))
}

async function told(note: PushNote): Promise<void> {
  // In sight, the player says it by itself, or shows the message.
  const seen = (await windows()).some((c) => c.visibilityState === 'visible')
  if (seen && !MUST_SHOW) return
  const { title, body, tag, from } = note
  // `renotify` is not in every list of options: a second message of the same friend sounds too.
  const options = { body, tag, renotify: !seen, silent: seen, icon: new URL('icon-192.png', SCOPE).href, data: { from } }
  await sw.registration.showNotification(title, options)
  if (seen) (await sw.registration.getNotifications({ tag })).forEach((n) => n.close())
}

async function touched(from: string): Promise<void> {
  const open = await windows()
  const client = open.find((c) => c.focused) ?? open.find((c) => c.visibilityState === 'visible') ?? open[0]
  if (!client) return void (await sw.clients.openWindow(chatAddress(from, SCOPE)))
  // The message first: the window may refuse to come to the front, and it is where it has to go all the same.
  client.postMessage({ type: TAPPED, from })
  await client.focus()
}

/** The browser has changed the address. An open window tells the server; if there is none, the next one that opens. */
async function moved(event: SubscriptionChangeEvent): Promise<void> {
  if (!event.newSubscription && event.oldSubscription) {
    const { applicationServerKey } = event.oldSubscription.options
    await sw.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })
  }
  for (const client of await windows()) client.postMessage({ type: CHANGED })
}

sw.addEventListener('install', (event) => event.waitUntil(install().then(() => sw.skipWaiting())))

sw.addEventListener('activate', (event) => event.waitUntil(activate()))

sw.addEventListener('fetch', (event) => {
  if (retired) return
  const strategy = decide(event.request, SCOPE)
  if (strategy === 'page') event.respondWith(page(event.request))
  else if (strategy === 'asset') event.respondWith(asset(event))
  else if (strategy === 'fresh') event.respondWith(fresh(event.request))
})

sw.addEventListener('message', (event) => {
  if ((event.data as { type?: unknown } | null)?.type === 'nocturne:unregister') event.waitUntil(retire())
})

sw.addEventListener('push', (event) => {
  const note = readNote(event.data?.text())
  if (note) event.waitUntil(told(note))
})

sw.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const from = (event.notification.data as { from?: unknown } | null)?.from
  if (isId(from)) event.waitUntil(touched(from))
})

sw.addEventListener('pushsubscriptionchange', (event) => event.waitUntil(moved(event)))
