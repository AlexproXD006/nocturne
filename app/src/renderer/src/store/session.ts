import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { ApiClient, ServerApi, type StoredSession } from '../api/client'
import { ApiError } from '../api/errors'
import type { RegisterInput, ServerInfo } from '../api/types'
import { normalizeServerUrl } from '../lib/url'
import { readJson, writeJson } from '../lib/storage'
import type { SecureStorage } from '../platform'
import { getLanguage, t } from '../i18n'

export type SessionStatus = 'restoring' | 'signedOut' | 'signedIn'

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
  restore(): Promise<void>
  login(serverUrl: string, username: string, password: string): Promise<void>
  /** Creates an account and signs in. False when an admin has to approve it first. */
  register(serverUrl: string, input: RegisterInput): Promise<boolean>
  logout(): Promise<void>
  setSession(session: StoredSession | null): void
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

export function createSessionStore(deps: SessionDeps): { useSession: UseBoundStore<StoreApi<SessionState>>; api: ApiClient } {
  const fetchImpl = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a))
  const now = deps.now ?? Date.now
  const cookie = deps.cookieSession === true
  const hostedOrigin = deps.hostedOrigin ?? null
  let persistChain: Promise<unknown> = Promise.resolve()
  const persist = (s: StoredSession | null): void => {
    if (cookie) return // the refresh token is an HttpOnly cookie; the access token stays in memory
    const run = (): Promise<void> => (s ? deps.secure.set(SECURE_KEY, JSON.stringify(s)) : deps.secure.delete(SECURE_KEY))
    persistChain = persistChain.then(run, run).catch(() => undefined)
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

  function enter(serverUrl: string, server: ServerInfo, session: StoredSession): void {
    if (!hostedOrigin) writeJson(SERVER_KEY, serverUrl)
    useSession.setState({ server: serverFor(server, session.user.limited === true), lastServerUrl: serverUrl, restoreError: null })
    useSession.getState().setSession(session)
  }

  const useSession = create<SessionState>((set, get) => ({
    status: 'restoring',
    session: null,
    server: null,
    lastServerUrl: hostedOrigin ?? readJson<string>(SERVER_KEY, deps.defaultServer ?? '', (v): v is string => typeof v === 'string'),
    restoreError: null,

    setSession(session) {
      persist(session)
      if (!session) set({ session: null, status: 'signedOut' })
      else set({ session, status: 'signedIn' })
    },

    async restore() {
      if (cookie) {
        await restoreFromCookie()
        return
      }
      let stored: StoredSession | null = null
      try {
        const raw = await deps.secure.get(SECURE_KEY)
        const parsed = raw ? (JSON.parse(raw) as unknown) : null
        stored = isStoredSession(parsed) ? parsed : null
      } catch {
        stored = null
      }
      if (!stored) {
        set({ status: 'signedOut', session: null })
        return
      }
      set({ session: stored, status: 'signedIn' })
      // Validate in the background; a dead refresh token signs the user out.
      // Settle both independently: a failing /v1/me (e.g. an older server that 404s it)
      // must not discard the server info, or capability-gated UI such as the Admin
      // menu disappears until the next sign-in.
      const [info, me] = await Promise.allSettled([ServerApi.info(stored.serverUrl, fetchImpl), api.me()])
      const limited = me.status === 'fulfilled' ? me.value.limited === true : stored.user.limited === true
      if (info.status === 'fulfilled') set({ server: serverFor(info.value, limited) })
      if (me.status === 'fulfilled') {
        const cur = get().session
        const flag = me.value.mustChangePassword === true
        const avatar = me.value.avatar // links are signed and expire: always the ones from now
        if (cur && ((cur.user.mustChangePassword === true) !== flag || (cur.user.limited === true) !== limited || cur.user.avatar?.[0]?.url !== avatar?.[0]?.url || !cur.user.avatar !== !avatar))
          get().setSession({ ...cur, user: { ...cur.user, mustChangePassword: flag, limited, avatar } })
      }
      if (me.status === 'rejected' && me.reason instanceof ApiError && me.reason.code === 'unauthorized') get().setSession(null)
      // Offline etc.: keep the session, the UI will show errors where needed.
    },

    async login(rawUrl, username, password) {
      if (!username.trim() || !password) throw new Error(t('err.noCredentials'))
      const { serverUrl, server } = await reach(rawUrl)
      const session = await ServerApi.login(serverUrl, username.trim(), password, fetchImpl, now(), { cookieSession: cookie })
      enter(serverUrl, server, session)
    },

    async register(rawUrl, input) {
      const { serverUrl, server } = await reach(rawUrl)
      if (server.registration !== 'open' && server.registration !== 'approval') throw new Error(t('reg.closed'))
      const session = await ServerApi.register(serverUrl, { ...input, language: getLanguage() }, fetchImpl, now(), { cookieSession: cookie })
      if (!session) return false
      enter(serverUrl, server, session)
      return true
    },

    async changePassword(currentPassword, newPassword) {
      await api.changePassword(currentPassword, newPassword)
      const cur = get().session
      if (cur) get().setSession({ ...cur, user: { ...cur.user, mustChangePassword: false } })
    },

    async updateEmail(email, currentPassword) {
      const res = await api.updateMe({ email, currentPassword, language: getLanguage() })
      const cur = get().session
      if (cur) get().setSession({ ...cur, user: { ...cur.user, email: res.user.email ?? null } })
    },

    async updateAvatar(photo) {
      const res = await api.updateAvatar(photo)
      const cur = get().session
      if (cur) get().setSession({ ...cur, user: { ...cur.user, avatar: res.user.avatar ?? [] } })
    },

    requirePasswordChange() {
      const cur = get().session
      if (cur && cur.user.mustChangePassword !== true) get().setSession({ ...cur, user: { ...cur.user, mustChangePassword: true } })
    },

    async logout() {
      try {
        await api.logout()
      } catch {
        /* sign out locally regardless */
      }
      get().setSession(null)
      set({ server: null })
    }
  }))

  async function restoreFromCookie(): Promise<void> {
    const set = useSession.setState
    const origin = hostedOrigin ?? useSession.getState().lastServerUrl
    if (!origin) {
      set({ status: 'signedOut', session: null })
      return
    }
    let session: StoredSession
    try {
      session = await ServerApi.refreshCookie(origin, fetchImpl, now())
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'unauthorized' || err.code === 'forbidden' || err.code === 'bad_request')) {
        set({ status: 'signedOut', session: null, restoreError: null })
      } else {
        const message = err instanceof ApiError ? err.message : t('err.cantReach')
        set({ status: 'signedOut', session: null, restoreError: message, lastServerUrl: origin })
      }
      return
    }
    // The access token is in hand: signed in even if /v1/info hiccups (isAdmin is just false until it loads).
    let server: ServerInfo | null = null
    try {
      server = await ServerApi.info(origin, fetchImpl)
    } catch {
      server = null
    }
    set({ session, server: serverFor(server, session.user.limited === true), status: 'signedIn', restoreError: null, lastServerUrl: origin })
  }

  const api = new ApiClient({
    cookieSession: cookie,
    getSession: () => useSession.getState().session,
    setSession: (s) => useSession.getState().setSession(s),
    onPasswordChangeRequired: () => useSession.getState().requirePasswordChange(),
    fetch: fetchImpl,
    now,
    onResult: deps.onResult
  })

  return { useSession, api }
}
