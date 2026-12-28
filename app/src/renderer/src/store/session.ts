import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { ApiClient, ServerApi, type StoredSession } from '../api/client'
import { ApiError, isSessionEnd, sessionEndFor } from '../api/errors'
import type { RegisterInput, ServerInfo } from '../api/types'
import { normalizeServerUrl } from '../lib/url'
import { classify } from '../lib/offline/connectivity'
import { readJson, removeKey, writeJson } from '../lib/storage'
import type { SecureStorage } from '../platform'
import { getLanguage, t } from '../i18n'
import type { NativeAuth, NativeTokens } from '../platform/nativePlayerTypes'

export type SessionStatus = 'restoring' | 'signedOut' | 'signedIn'

/** Why the server ended the session. The profile stays, so downloads keep working until the user signs in again. */
export type SessionEnd = 'expired' | 'security' | 'password' | 'signedOutElsewhere' | 'disabled'

export interface SessionState {
  status: SessionStatus
  session: StoredSession | null
  server: ServerInfo | null
  lastServerUrl: string
  /**
   * Hosted mode only: set when restore() could not reach the server (as opposed to the user simply being
   * signed out), so the UI can show "Can't reach the server". Cleared by a successful restore/login.
   */
  restoreError: string | null
  /** Set when the server ended the session: still signed in, with no keys. */
  ended: SessionEnd | null
  /** The sign-in form is open over the app (only while `ended`). */
  loginOpen: boolean
  openLogin(): void
  closeLogin(): void
  endSession(end: SessionEnd): void
  restore(): Promise<void>
  /** Asks the server about itself and the user again, if the last check did not complete or is old. */
  revalidate(): Promise<void>
  login(serverUrl: string, username: string, password: string): Promise<void>
  /** Creates an account and signs in. False when an admin has to approve it first. */
  register(serverUrl: string, input: RegisterInput): Promise<boolean>
  logout(): Promise<void>
  /** Resolves once the change is stored (or storing it has failed for good). */
  setSession(session: StoredSession | null): Promise<void>
  /** Self-service change (mandatory or voluntary). Keeps the session; clears the "must change" flag. */
  changePassword(currentPassword: string, newPassword: string): Promise<void>
  /** Sets (or clears with null) the account e-mail; needs the current password. */
  updateEmail(email: string | null, currentPassword: string): Promise<void>
  /** Sets the profile photo; null removes it. */
  updateAvatar(photo: Blob | null): Promise<void>
  /** Marks the signed-in user as needing a new password (a 403 `password_change_required` was seen). */
  requirePasswordChange(): void
}

/** True when the signed-in user must pick a new password before using the app. */
export function mustChangePassword(state: Pick<SessionState, 'session'>): boolean {
  return state.session?.user.mustChangePassword === true
}

const SECURE_KEY = 'session'
const SERVER_KEY = 'nocturne.server'
const SERVER_INFO_KEY = 'nocturne.serverInfo'
/** Who is signed in, without any key or the e-mail: opens the app when the keys cannot be read. */
const PROFILE_KEY = 'nocturne.profile'
const SAVE_RETRY_MS = [200, 1000]
const NATIVE_WAIT_MS = 1500
const RECHECK_AFTER_MS = 30 * 60_000

export interface SessionDeps {
  secure: SecureStorage
  fetch?: typeof fetch
  now?: () => number
  defaultServer?: string
  /** Hosted web: refresh token lives in an HttpOnly cookie; nothing secret is persisted. */
  cookieSession?: boolean
  /** Hosted web: the only server there is (`location.origin`). Login ignores the address argument. */
  hostedOrigin?: string | null
  /** Outcome of every API request (null = success): feeds the offline detection. */
  onResult?: (err: unknown | null) => void
  /** Android: the native side owns the refresh token. */
  nativeAuth?: NativeAuth
  /** Signing out: what still needs the session. It is not waited for long, and may fail. */
  beforeLogout?: () => Promise<void>
}

/** What a limited account may not use: the server refuses it, so the interface does not offer it. */
const NOT_WHEN_LIMITED = ['stems', 'trackDownload', 'lyricsEditor', 'lyricsTranslation', 'lyricsPublish', 'playlistSharing'] as const

/** The server's description as this user should see it. */
export function serverFor(info: ServerInfo | null, limited: boolean): ServerInfo | null {
  if (!info?.capabilities || !limited) return info
  const capabilities = { ...info.capabilities }
  for (const c of NOT_WHEN_LIMITED) capabilities[c] = false
  return { ...info, capabilities }
}

/** True when the signed-in user is an admin AND the connected server implements the admin API. */
export function isAdmin(state: Pick<SessionState, 'session' | 'server'>): boolean {
  return state.session?.user.role === 'admin' && state.server?.capabilities?.admin === true
}

function isStoredSession(v: unknown): v is StoredSession {
  const s = v as StoredSession
  return Boolean(
    s && typeof s.accessToken === 'string' && typeof s.refreshToken === 'string' &&
    typeof s.serverUrl === 'string' && typeof s.expiresAt === 'number' && s.user && typeof s.user.id === 'string'
  )
}

interface SavedSession {
  session: StoredSession
  ended: SessionEnd | null
}

const ENDS: readonly SessionEnd[] = ['expired', 'security', 'password', 'signedOutElsewhere', 'disabled']

/** Splits what was stored into the session and why it ended, if it did. */
function parseSaved(value: unknown): SavedSession | null {
  if (!isStoredSession(value)) return null
  const { ended, ...session } = value as StoredSession & { ended?: unknown }
  return { session, ended: ENDS.find((e) => e === ended) ?? null }
}

function savedProfile(serverUrl: string): SavedSession | null {
  const p = readJson<{ serverUrl?: unknown; user?: unknown; ended?: unknown } | null>(PROFILE_KEY, null)
  if (!p || p.serverUrl !== serverUrl) return null
  return parseSaved({ accessToken: '', refreshToken: '', expiresIn: 0, expiresAt: 0, serverUrl, user: p.user, ended: p.ended })
}

function saveProfile(s: StoredSession, ended: SessionEnd | null): void {
  writeJson(PROFILE_KEY, { serverUrl: s.serverUrl, user: { ...s.user, email: undefined }, ended: ended ?? undefined })
}

function cachedServer(serverUrl: string): ServerInfo | null {
  const c = readJson<{ serverUrl?: string; info?: ServerInfo } | null>(SERVER_INFO_KEY, null)
  return c?.serverUrl === serverUrl ? (c.info ?? null) : null
}

function rememberServer(serverUrl: string, info: ServerInfo): void {
  writeJson(SERVER_INFO_KEY, { serverUrl, info })
}

function nativeTokens(s: StoredSession): NativeTokens {
  const { serverUrl, accessToken, refreshToken, expiresAt, user } = s
  return { serverUrl, accessToken, refreshToken, expiresAt, userId: user.id, profile: JSON.stringify(user) }
}

export function createSessionStore(deps: SessionDeps): { useSession: UseBoundStore<StoreApi<SessionState>>; api: ApiClient } {
  const fetchImpl = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a))
  const now = deps.now ?? Date.now
  const cookie = deps.cookieSession === true
  const hostedOrigin = deps.hostedOrigin ?? null
  const nativeAuth = deps.nativeAuth
  let persistChain: Promise<void> = Promise.resolve()
  let writes = 0
  /** Cuts short the wait before a retry: a newer value makes the old one pointless. */
  let wake: (() => void) | null = null
  /** When the server last answered about itself and the user; null = that check did not complete. */
  let checkedAt: number | null = null
  let checking: Promise<void> | null = null

  async function write(op: () => Promise<void>, mine: number): Promise<void> {
    for (let attempt = 0; mine === writes || attempt === 0; attempt++) {
      try {
        await op()
        return
      } catch {
        const wait = SAVE_RETRY_MS[attempt]
        if (wait === undefined || mine !== writes) return
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, wait)
          wake = () => {
            clearTimeout(timer)
            resolve()
          }
        })
        wake = null
      }
    }
  }

  /** Waits for this write and for any that replaces it meanwhile. */
  async function written(): Promise<void> {
    let last: Promise<void>
    do {
      last = persistChain
      await last
    } while (last !== persistChain)
  }

  function persist(s: StoredSession | null, ended: SessionEnd | null): Promise<void> {
    if (s) saveProfile(s, ended)
    else removeKey(PROFILE_KEY)
    // Hosted web: the refresh token is an HttpOnly cookie and the access token stays in memory: only the profile is kept.
    if (cookie) return Promise.resolve()
    const value = s ? JSON.stringify(ended ? { ...s, ended } : s) : null
    const op = (): Promise<void> => (value === null ? deps.secure.delete(SECURE_KEY) : deps.secure.set(SECURE_KEY, value))
    const mine = ++writes
    wake?.()
    persistChain = persistChain.then(() => write(op, mine))
    return written()
  }

  /** Checks that there is a Nocturne server at the address before talking about accounts. */
  async function reach(rawUrl: string): Promise<{ serverUrl: string; server: ServerInfo }> {
    const serverUrl = hostedOrigin ? hostedOrigin.replace(/\/+$/, '') : normalizeServerUrl(rawUrl)
    let server: ServerInfo
    try {
      server = await ServerApi.info(serverUrl, fetchImpl)
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'network' || err.code === 'timeout')) {
        throw new ApiError(err.code, t('err.serverUnreachable'))
      }
      if (err instanceof ApiError && (err.code === 'not_found' || err.code === 'bad_response')) {
        throw new ApiError(err.code, t('err.notNocturne'))
      }
      throw err
    }
    if (server.apiVersion !== 1) throw new Error(t('err.apiVersion', { version: String(server.apiVersion) }))
    return { serverUrl, server }
  }

  async function enter(serverUrl: string, server: ServerInfo, session: StoredSession): Promise<void> {
    if (!hostedOrigin) writeJson(SERVER_KEY, serverUrl)
    rememberServer(serverUrl, server)
    // Before the state changes: whoever reacts to it finds the native side already told.
    const handedOver = nativeAuth?.set(nativeTokens(session)).catch(() => undefined)
    checkedAt = now()
    // One step: the app must never look signed in while it still holds the empty keys of an ended session.
    useSession.setState({
      session,
      status: 'signedIn',
      ended: null,
      loginOpen: false,
      server: serverFor(server, session.user.limited === true),
      lastServerUrl: serverUrl,
      restoreError: null
    })
    await Promise.all([persist(session, null), handedOver])
  }

  /** What the native side holds; undefined when it does not answer in time. */
  async function heldByNative(native: NativeAuth): Promise<NativeTokens | null | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), NATIVE_WAIT_MS)
    })
    const held = await Promise.race([native.get().catch(() => undefined), limit])
    clearTimeout(timer)
    return held
  }

  /** The native side rotates the key while the WebView sleeps: for the same account, its keys win. */
  async function reconcile(native: NativeAuth, saved: SavedSession | null): Promise<SavedSession | null> {
    const held = await heldByNative(native)
    if (held === undefined) return saved
    if (!saved) return held ? recovered(held) : null
    const { session } = saved
    if (held && held.refreshToken && held.userId === session.user.id && held.serverUrl === session.serverUrl) {
      const { accessToken, refreshToken, expiresAt } = held
      return { session: { ...session, accessToken, refreshToken, expiresAt }, ended: null }
    }
    if (!saved.ended) await native.set(nativeTokens(session)).catch(() => undefined)
    return saved
  }

  /** Rebuilds a lost session from the profile the native side keeps next to its keys. */
  function recovered(held: NativeTokens): SavedSession | null {
    let user: unknown
    try {
      user = JSON.parse(held.profile ?? 'null')
    } catch {
      return null
    }
    const { serverUrl, accessToken, refreshToken, expiresAt } = held
    const expiresIn = Math.max(0, Math.round((expiresAt - now()) / 1000))
    return parseSaved({ serverUrl, accessToken, refreshToken, expiresAt, expiresIn, user })
  }

  async function savedSecure(): Promise<SavedSession | null> {
    try {
      const raw = await deps.secure.get(SECURE_KEY)
      return raw ? parseSaved(JSON.parse(raw)) : null
    } catch {
      return null
    }
  }

  /** Refreshes what the server says about itself and the user. Nothing here ever signs the user out. */
  async function validate(before: StoredSession): Promise<void> {
    const get = useSession.getState
    // Settle both independently: a failing /v1/me (e.g. an older server that 404s it)
    // must not discard the server info, or capability-gated UI such as the Admin
    // menu disappears until the next sign-in.
    const [info, me] = await Promise.allSettled([ServerApi.info(before.serverUrl, fetchImpl), api.me()])
    const cur = get().session
    if (!cur || cur.serverUrl !== before.serverUrl) return
    const limited = me.status === 'fulfilled' ? me.value.limited === true : cur.user.limited === true
    const fresh = info.status === 'fulfilled' && typeof info.value?.apiVersion === 'number' ? info.value : null
    if (fresh) rememberServer(before.serverUrl, fresh)
    // A refusal from Nocturne is an answer too.
    checkedAt = fresh && (me.status === 'fulfilled' || classify(me.reason) === 'reached') ? now() : null
    // What just arrived, even when it could not be stored.
    useSession.setState({ server: serverFor(fresh ?? cachedServer(before.serverUrl) ?? get().server, limited) })
    if (me.status !== 'fulfilled' || cur.user.id !== before.user.id) return
    const flag = me.value.mustChangePassword === true
    const avatar = me.value.avatar // links are signed and expire: always the ones from now
    if ((cur.user.mustChangePassword === true) !== flag || (cur.user.limited === true) !== limited || cur.user.avatar?.[0]?.url !== avatar?.[0]?.url || !cur.user.avatar !== !avatar)
      await get().setSession({ ...cur, user: { ...cur.user, mustChangePassword: flag, limited, avatar } })
  }

  /** One check at a time. */
  function check(session: StoredSession): Promise<void> {
    checking ??= validate(session).finally(() => {
      checking = null
    })
    return checking
  }

  /** Hosted web with nobody known on this browser: the cookie may still hold a session. */
  async function signInWithCookie(origin: string): Promise<void> {
    const set = useSession.setState
    let session: StoredSession
    try {
      session = await ServerApi.refreshCookie(origin, fetchImpl, now())
    } catch (err) {
      const api = err instanceof ApiError ? err : null
      // No cookie (400) or a dead one: simply signed out.
      if (isSessionEnd(err) || (api?.genuine && api.status === 400)) {
        set({ status: 'signedOut', session: null, restoreError: null })
        return
      }
      const foreign = api !== null && !api.genuine && [400, 401, 403].includes(api.status)
      const message = foreign ? t('err.notFromServer') : (api?.message ?? t('err.cantReach'))
      set({ status: 'signedOut', session: null, restoreError: message, lastServerUrl: origin })
      return
    }
    // The access token is in hand: signed in even if /v1/info hiccups (isAdmin is just false until it loads).
    let fresh: ServerInfo | null = null
    try {
      const info = await ServerApi.info(origin, fetchImpl)
      if (typeof info?.apiVersion === 'number') fresh = info
    } catch {
      /* the cached description, if any, still applies */
    }
    if (fresh) rememberServer(origin, fresh)
    checkedAt = fresh ? now() : null
    const server = serverFor(fresh ?? cachedServer(origin), session.user.limited === true)
    set({ session, status: 'signedIn', ended: null, server, restoreError: null, lastServerUrl: origin })
    await persist(session, null)
  }

  const useSession = create<SessionState>((set, get) => ({
    status: 'restoring',
    session: null,
    server: null,
    lastServerUrl: hostedOrigin ?? readJson<string>(SERVER_KEY, deps.defaultServer ?? '', (v): v is string => typeof v === 'string'),
    restoreError: null,

    ended: null,
    loginOpen: false,

    openLogin: () => set({ loginOpen: true }),
    closeLogin: () => set({ loginOpen: false }),

    setSession(session) {
      if (!session) set({ session: null, status: 'signedOut', ended: null, loginOpen: false })
      else set({ session, status: 'signedIn' })
      return persist(session, get().ended)
    },

    endSession(end) {
      const cur = get().session
      if (!cur) return
      const session = { ...cur, accessToken: '', refreshToken: '', expiresIn: 0, expiresAt: 0 }
      set({ session, ended: end, status: 'signedIn' })
      void persist(session, end)
    },

    async restore() {
      const origin = hostedOrigin ?? get().lastServerUrl
      let saved = cookie ? savedProfile(origin) : await savedSecure()
      if (!cookie && nativeAuth) saved = await reconcile(nativeAuth, saved)
      // The secure store cannot be read (locked keychain, broken file) but the account is known: open on the
      // profile and leave the store alone, so a later start can still recover the session.
      const profile = !cookie && !saved ? savedProfile(origin) : null
      if (profile) saved = { session: profile.session, ended: 'expired' }
      if (!saved) {
        if (cookie && origin) await signInWithCookie(origin)
        else set({ status: 'signedOut', session: null })
        return
      }
      const { session, ended } = saved
      const server = serverFor(cachedServer(session.serverUrl), session.user.limited === true)
      set({ session, ended, server, status: 'signedIn', restoreError: null, lastServerUrl: session.serverUrl })
      // What came from the native side may differ from what is stored. Otherwise only the profile is
      // written, for whoever updates from a version that did not keep it.
      if (!profile) {
        if (nativeAuth) void persist(session, ended)
        else saveProfile(session, ended)
      }
      // In the background: offline, or with something else answering, the app is already open.
      if (!ended) await check(session)
    },

    revalidate() {
      const { status, session, ended } = get()
      if (status !== 'signedIn' || !session || ended) return Promise.resolve()
      if (checkedAt !== null && now() - checkedAt < RECHECK_AFTER_MS) return Promise.resolve()
      return check(session)
    },

    async login(rawUrl, username, password) {
      if (!username.trim() || !password) throw new Error(t('err.noCredentials'))
      const { serverUrl, server } = await reach(rawUrl)
      const session = await ServerApi.login(serverUrl, username.trim(), password, fetchImpl, now(), { cookieSession: cookie })
      await enter(serverUrl, server, session)
    },

    async register(rawUrl, input) {
      const { serverUrl, server } = await reach(rawUrl)
      if (server.registration !== 'open' && server.registration !== 'approval') throw new Error(t('reg.closed'))
      const session = await ServerApi.register(serverUrl, { ...input, language: getLanguage() }, fetchImpl, now(), { cookieSession: cookie })
      if (!session) return false
      await enter(serverUrl, server, session)
      return true
    },

    async changePassword(currentPassword, newPassword) {
      await api.changePassword(currentPassword, newPassword)
      const cur = get().session
      if (cur) void get().setSession({ ...cur, user: { ...cur.user, mustChangePassword: false } })
    },

    async updateEmail(email, currentPassword) {
      const res = await api.updateMe({ email, currentPassword, language: getLanguage() })
      const cur = get().session
      if (cur) void get().setSession({ ...cur, user: { ...cur.user, email: res.user.email ?? null } })
    },

    async updateAvatar(photo) {
      const res = await api.updateAvatar(photo)
      const cur = get().session
      if (cur) void get().setSession({ ...cur, user: { ...cur.user, avatar: res.user.avatar ?? [] } })
    },

    requirePasswordChange() {
      const cur = get().session
      if (cur && cur.user.mustChangePassword !== true) void get().setSession({ ...cur, user: { ...cur.user, mustChangePassword: true } })
    },

    async logout() {
      await deps.beforeLogout?.().catch(() => undefined)
      try {
        await api.logout()
      } catch {
        /* sign out locally regardless */
      }
      const forgotten = nativeAuth?.set(null).catch(() => undefined)
      removeKey(SERVER_INFO_KEY)
      removeKey(PROFILE_KEY)
      set({ server: null })
      await Promise.all([get().setSession(null), forgotten])
    }
  }))

  const api = new ApiClient({
    cookieSession: cookie,
    getSession: () => useSession.getState().session,
    setSession: (s) => useSession.getState().setSession(s),
    isEnded: () => useSession.getState().ended !== null,
    onSessionEnd: (end) => useSession.getState().endSession(end),
    nativeAuth,
    onPasswordChangeRequired: () => useSession.getState().requirePasswordChange(),
    fetch: fetchImpl,
    now,
    onResult: deps.onResult
  })

  nativeAuth?.on((e) => {
    const { session, ended, setSession, endSession } = useSession.getState()
    if (!session || ended) return
    if (e.type === 'ended') {
      endSession(sessionEndFor(e.reason))
      return
    }
    const { userId, serverUrl, accessToken, refreshToken, expiresAt } = e.tokens
    if (userId === session.user.id && serverUrl === session.serverUrl) void setSession({ ...session, accessToken, refreshToken, expiresAt })
  })

  return { useSession, api }
}
