import { ApiError, isSessionEnd, sessionEndFor } from './errors'
import { t as tl } from '../i18n'
import { buildUrl } from '../lib/url'
import type { SessionEnd } from '../store/session'
import type { NativeAuth } from '../platform/nativePlayerTypes'
import type { PushTarget } from '../platform/push'
import type {
  ActivityItem,
  AddedSong,
  LibraryPrefs,
  Feedback,
  MyUploads,
  Upload,
  UploadReviews,
  UploadStatus,
  SongLogAction,
  SongLogEntry,
  SongScope,
  FriendsOverview,
  Person,
  Profile,
  SocialSettings,
  SongMessage,
  SnippetRequest,
  SongSort,
  TrackDownloadInfo,
  TrackSnippet,
  EqPresetInput,
  EqPresetWire,
  EqStateWire,
  StatsHistory,
  StatsRange,
  StatsSummary,
  AlbumDetail,
  Album,
  AlbumSort,
  Artist,
  ArtistDetail,
  LibraryGenre,
  Home,
  Page,
  Playlist,
  PlaylistDetail,
  PlaylistEditors,
  OpenPlaylist,
  AddToPlaylistResult,
  AddToPlaylistOptions,
  PlaylistTrack,
  CreatePlaylistInput,
  UpdatePlaylistInput,
  SmartPreview,
  SmartRules,
  AdminJob,
  AdminSettings,
  YoutubeResult,
  YoutubeSaveResponse,
  AdminSource,
  AdminStats,
  AdminTrack,
  AdminUser,
  AdminUserResult,
  Backup,
  BackupPart,
  HiddenTrack,
  Chat,
  ChatMessage,
  ChatPage,
  Cleanup,
  CleanupApplyItem,
  CleanupApplyResult,
  CleanupChange,
  CleanupUndoResult,
  EditedTrack,
  TrackFields,
  DiagnosticReport,
  ConnectCommandKind,
  ConnectPlaybackState,
  ConnectSession,
  ConnectSessionList,
  CreateUserInput,
  SearchResults,
  SearchType,
  SetLyricsInput,
  LyricsCoverage,
  LyricsSearchResult,
  SaveUserLyricsInput,
  LyricsReport,
  LyricsReportReason,
  LyricsTextHit,
  LyricsTranslation,
  StemsInfo,
  LyricsTranslationLanguages,
  LyricsRetryStatus,
  LyricsVersion,
  SoundStatus,
  SourceResult,
  ShareLink,
  SpotifyImport,
  ListenBrainzStatus,
  AppPasswordList,
  CreatedAppPassword,
  SpotifyPlaylist,
  SpotifyStatus,
  StartSpotifyImportInput,
  UpdateUserInput,
  ServerInfo,
  ServerLyrics,
  OfflineManifest,
  RegisterInput,
  Session,
  StreamInfo,
  ClipRequest,
  TrackClip,
  TrackPulse,
  TrackVideo,
  TogetherInvite,
  TogetherOverview,
  TogetherReport,
  TogetherRoom,
  Track,
  User
} from './types'

/** Session as kept by the app: server it belongs to + absolute expiry. */
export interface StoredSession extends Session {
  serverUrl: string
  /** Epoch ms when the access token expires. */
  expiresAt: number
}

type Query = Record<string, string | number | boolean | undefined>

const CLEANUP_TIMEOUT_MS = 180_000

interface UploadOptions {
  /** 0..1 */
  onProgress?: (fraction: number) => void
  signal?: AbortSignal
}

interface RequestOptions {
  query?: Query
  /** Sent as JSON, or as it is when it is a Blob. */
  body?: unknown
  signal?: AbortSignal
  auth?: boolean
  /** For requests the server takes long to answer. */
  timeoutMs?: number
}

export interface ApiClientOptions {
  /** Reports every request outcome: `null` on success, the error otherwise (feeds the offline detection). */
  onResult?: (err: unknown | null) => void
  getSession: () => StoredSession | null
  /** May resolve once the session is on disk: a new key is not used before that. */
  setSession: (session: StoredSession | null) => void | Promise<void>
  /** True once the server has ended the session: authenticated requests then fail without using the network. */
  isEnded?: () => boolean
  onSessionEnd?: (end: SessionEnd) => void
  /** Android: the native side owns the refresh token and is the only one that refreshes. */
  nativeAuth?: NativeAuth
  /** Called when any request is refused with 403 `password_change_required` (route to the mandatory screen). */
  onPasswordChangeRequired?: () => void
  fetch?: typeof fetch
  timeoutMs?: number
  now?: () => number
  /**
   * Hosted web: the refresh token lives in an HttpOnly cookie. Every request carries
   * `X-Nocturne-Session: cookie` and `credentials: 'same-origin'`; refresh/logout post `{}`.
   */
  cookieSession?: boolean
}

/** Marks a request as cookie-session mode (see docs/HOSTED_AND_ADMIN.md §2). */
export const COOKIE_SESSION_HEADER = 'X-Nocturne-Session'
export const COOKIE_SESSION_VALUE = 'cookie'

const EXPIRY_SKEW_MS = 30_000
/** How long a refresh waits for the new session to be stored before using it anyway. */
const SAVE_WAIT_MS = 3000

/** Combines an optional caller signal with a timeout. */
function withTimeout(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; done: () => void; timedOut: () => boolean } {
  const ctrl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ctrl.abort()
  }, ms)
  const onAbort = (): void => ctrl.abort()
  if (signal) {
    if (signal.aborted) ctrl.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: ctrl.signal,
    timedOut: () => timedOut,
    done: () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

function retryAfterSeconds(res: Response): number | undefined {
  const raw = res.headers.get('Retry-After')
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

async function readError(res: Response): Promise<{ message?: string; code?: string; detected?: string; reason?: string }> {
  try {
    const body = (await res.json()) as { message?: unknown; error?: unknown; code?: unknown; detected?: unknown; reason?: unknown }
    const msg = body.message ?? body.error
    return {
      message: typeof msg === 'string' ? msg : undefined,
      code: typeof body.code === 'string' ? body.code : undefined,
      detected: typeof body.detected === 'string' ? body.detected : undefined,
      reason: typeof body.reason === 'string' ? body.reason : undefined
    }
  } catch {
    return {}
  }
}

/** Refusals that a filter, router or proxy also answers with on its own. */
const REFUSALS = [400, 401, 403, 407, 511]

async function rawRequest<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  outerSignal?: AbortSignal,
  credentials: RequestCredentials = 'omit'
): Promise<T> {
  const t = withTimeout(outerSignal, timeoutMs)
  let res: Response
  try {
    res = await fetchImpl(url, { ...init, signal: t.signal, credentials, cache: 'no-store' })
  } catch (err) {
    t.done()
    if (t.timedOut()) throw new ApiError('timeout', tl('err.timeout'))
    if (outerSignal?.aborted) throw new ApiError('aborted', tl('err.cancelled'))
    throw new ApiError('network', tl('err.network'), 0)
  }
  t.done()
  if (!res.ok) {
    const e = await readError(res)
    // Someone else's refusal says nothing about the session or the account.
    const foreign = e.code === undefined && REFUSALS.includes(res.status)
    const err = ApiError.fromStatus(res.status, foreign ? tl('err.notFromServer') : e.message, retryAfterSeconds(res), e.code)
    err.serverCode = e.code
    err.detected = e.detected
    err.reason = e.reason
    err.genuine = e.code !== undefined
    throw err
  }
  if (res.status === 204) return undefined as T
  const type = res.headers.get('Content-Type') ?? ''
  if (!type.includes('json')) throw new ApiError('bad_response', tl('err.badResponse'), res.status)
  try {
    return (await res.json()) as T
  } catch {
    throw new ApiError('bad_response', tl('err.badResponse'), res.status)
  }
}

export function toStoredSession(serverUrl: string, session: Session, now: number, opts: { cookieSession?: boolean } = {}): StoredSession {
  // In cookie mode the refresh token travels in an HttpOnly cookie, so the body carries "".
  const refreshOk = typeof session?.refreshToken === 'string' && (opts.cookieSession === true || session.refreshToken !== '')
  if (!session || typeof session.accessToken !== 'string' || !refreshOk || !session.user) {
    throw new ApiError('bad_response', tl('err.badSignin'))
  }
  const expiresIn = Number.isFinite(session.expiresIn) && session.expiresIn > 0 ? session.expiresIn : 3600
  return { ...session, serverUrl, expiresAt: now + expiresIn * 1000 }
}

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' }
const COOKIE_HEADERS = { ...JSON_HEADERS, [COOKIE_SESSION_HEADER]: COOKIE_SESSION_VALUE }

/** Unauthenticated helpers used before a session exists. */
export const ServerApi = {
  info(serverUrl: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<ServerInfo> {
    return rawRequest<ServerInfo>(fetchImpl, buildUrl(serverUrl, '/v1/info'), { headers: { Accept: 'application/json' } }, 8000, signal)
  },

  async login(
    serverUrl: string,
    username: string,
    password: string,
    fetchImpl: typeof fetch = fetch,
    now = Date.now(),
    opts: { cookieSession?: boolean } = {}
  ): Promise<StoredSession> {
    const cookieSession = opts.cookieSession === true
    try {
      const session = await rawRequest<Session>(
        fetchImpl,
        buildUrl(serverUrl, '/v1/auth/login'),
        { method: 'POST', headers: cookieSession ? COOKIE_HEADERS : JSON_HEADERS, body: JSON.stringify({ username, password }) },
        15000,
        undefined,
        cookieSession ? 'same-origin' : 'omit'
      )
      return toStoredSession(serverUrl, session, now, { cookieSession })
    } catch (err) {
      if (err instanceof ApiError && err.code === 'unauthorized') {
        throw new ApiError('unauthorized', tl('err.wrongCredentials'), 401)
      }
      throw err
    }
  },

  /** Creates an account. The new session, or null when an admin has to approve it first. */
  async register(
    serverUrl: string,
    input: RegisterInput,
    fetchImpl: typeof fetch = fetch,
    now = Date.now(),
    opts: { cookieSession?: boolean } = {}
  ): Promise<StoredSession | null> {
    const cookieSession = opts.cookieSession === true
    const res = await rawRequest<Session | { status: 'pending' }>(
      fetchImpl,
      buildUrl(serverUrl, '/v1/auth/register'),
      { method: 'POST', headers: cookieSession ? COOKIE_HEADERS : JSON_HEADERS, body: JSON.stringify(input) },
      15000,
      undefined,
      cookieSession ? 'same-origin' : 'omit'
    )
    return 'status' in res ? null : toStoredSession(serverUrl, res, now, { cookieSession })
  },

  /** Asks the server to e-mail a reset link. Always resolves the same way (no account enumeration). */
  async forgotPassword(serverUrl: string, login: string, fetchImpl: typeof fetch = fetch): Promise<void> {
    await rawRequest<unknown>(fetchImpl, buildUrl(serverUrl, '/v1/auth/forgot-password'), { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ login: login.trim() }) }, 15000, undefined, 'omit')
  },

  /**
   * Cookie mode: exchanges the HttpOnly `nocturne_rt` cookie for a fresh session (used on startup).
   * A missing/invalid cookie rejects with code `unauthorized`.
   */
  async refreshCookie(serverUrl: string, fetchImpl: typeof fetch = fetch, now = Date.now(), signal?: AbortSignal): Promise<StoredSession> {
    const session = await rawRequest<Session>(
      fetchImpl,
      buildUrl(serverUrl, '/v1/auth/refresh'),
      { method: 'POST', headers: COOKIE_HEADERS, body: '{}' },
      15000,
      signal,
      'same-origin'
    )
    return toStoredSession(serverUrl, session, now, { cookieSession: true })
  }
}

async function waitForSave(saved: void | Promise<void>): Promise<void> {
  if (!saved) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SAVE_WAIT_MS)
  })
  await Promise.race([saved.catch(() => undefined), limit])
  clearTimeout(timer)
}

/** Accepts either a bare array or a `Page`-like `{ items }` body. */
function listOf<T>(body: T[] | { items?: T[] } | null | undefined): T[] {
  if (Array.isArray(body)) return body
  return Array.isArray(body?.items) ? body.items : []
}

export class ApiClient {
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly now: () => number
  private readonly cookie: boolean
  private refreshing: Promise<StoredSession> | null = null

  constructor(private readonly opts: ApiClientOptions) {
    this.fetchImpl = opts.fetch ?? ((...args) => fetch(...args))
    this.timeoutMs = opts.timeoutMs ?? 15000
    this.now = opts.now ?? Date.now
    this.cookie = opts.cookieSession === true
  }

  private session(): StoredSession {
    if (this.opts.isEnded?.()) throw new ApiError('unauthorized', tl('session.ended'))
    const s = this.opts.getSession()
    if (!s) throw new ApiError('unauthorized', tl('err.signedOut'))
    return s
  }

  /** Refreshes the access token. Concurrent callers share one in-flight refresh. */
  refresh(): Promise<StoredSession> {
    if (this.refreshing) return this.refreshing
    let current: StoredSession
    try {
      current = this.session()
    } catch (err) {
      return Promise.reject(err)
    }
    const native = this.opts.nativeAuth
    this.refreshing = (native ? this.refreshNative(current, native) : this.refreshHttp(current)).finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  private async refreshHttp(current: StoredSession): Promise<StoredSession> {
    let session: Session
    try {
      session = await rawRequest<Session>(
        this.fetchImpl,
        buildUrl(current.serverUrl, '/v1/auth/refresh'),
        {
          method: 'POST',
          headers: this.cookie ? COOKIE_HEADERS : JSON_HEADERS,
          body: JSON.stringify(this.cookie ? {} : { refreshToken: current.refreshToken })
        },
        this.timeoutMs,
        undefined,
        this.cookie ? 'same-origin' : 'omit'
      )
    } catch (err) {
      if (!(err instanceof ApiError)) throw err
      // A 400 in cookie mode: there is no cookie left to refresh with.
      if (isSessionEnd(err) || (this.cookie && err.genuine && err.status === 400)) return this.endSession(current, sessionEndFor(err.reason ?? (err.serverCode === 'account_disabled' ? 'disabled' : undefined)))
      if (!err.genuine && [400, 401, 403].includes(err.status)) throw new ApiError('bad_response', tl('err.notFromServer'), err.status)
      throw err
    }
    return this.adopt(current, toStoredSession(current.serverUrl, session, this.now(), { cookieSession: this.cookie }))
  }

  private async refreshNative(current: StoredSession, native: NativeAuth): Promise<StoredSession> {
    const result = await native.refresh()
    if ('ended' in result) return this.endSession(current, sessionEndFor(result.ended))
    const { userId, serverUrl, accessToken, refreshToken, expiresAt } = result.tokens
    // Another account's keys (a sign-in still on its way to the native side): never mix them.
    if (userId !== current.user.id || serverUrl !== current.serverUrl) throw new ApiError('aborted', tl('err.cancelled'))
    const expiresIn = Math.max(0, Math.round((expiresAt - this.now()) / 1000))
    return this.adopt(current, { ...current, accessToken, refreshToken, expiresAt, expiresIn })
  }

  /** False when the user signed out, or in again, while the refresh was on its way. */
  private stillCurrent(before: StoredSession): boolean {
    const s = this.opts.getSession()
    return s !== null && s.serverUrl === before.serverUrl && s.user.id === before.user.id && s.accessToken === before.accessToken
  }

  private async adopt(before: StoredSession, next: StoredSession): Promise<StoredSession> {
    if (!this.stillCurrent(before)) return this.session()
    await waitForSave(this.opts.setSession(next))
    return next
  }

  private endSession(before: StoredSession, end: SessionEnd): never {
    if (this.stillCurrent(before)) this.opts.onSessionEnd?.(end)
    const err = new ApiError('unauthorized', tl('err.sessionExpired'), 401)
    err.genuine = true
    throw err
  }

  /** Reachability probe: /v1/info, outside request() so that it never reports on itself. */
  async ping(): Promise<void> {
    const base = this.opts.getSession()?.serverUrl
    if (!base) throw new ApiError('unauthorized', tl('err.signedOut'))
    const info = await ServerApi.info(base, this.fetchImpl)
    if (typeof info?.apiVersion !== 'number') throw new ApiError('bad_response', tl('err.badResponse'))
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    try {
      const res = await this.requestInner<T>(method, path, options)
      this.opts.onResult?.(null)
      return res
    } catch (err) {
      if (err instanceof ApiError && err.code === 'password_change_required') this.opts.onPasswordChangeRequired?.()
      if (!(err instanceof ApiError && err.code === 'aborted')) this.opts.onResult?.(err)
      throw err
    }
  }

  private async requestInner<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const auth = options.auth !== false
    let session = auth ? this.session() : this.opts.getSession()
    if (auth && session && session.expiresAt - EXPIRY_SKEW_MS <= this.now()) session = await this.refresh()
    const base = session?.serverUrl
    if (!base) throw new ApiError('unauthorized', tl('err.signedOut'))

    const send = (token: string | undefined): Promise<T> => {
      const headers: Record<string, string> = { Accept: 'application/json' }
      const blob = options.body instanceof Blob ? options.body : null
      if (options.body !== undefined) headers['Content-Type'] = blob ? blob.type || 'application/octet-stream' : 'application/json'
      if (token) headers['Authorization'] = `Bearer ${token}`
      if (this.cookie) headers[COOKIE_SESSION_HEADER] = COOKIE_SESSION_VALUE
      return rawRequest<T>(
        this.fetchImpl,
        buildUrl(base, path, options.query),
        { method, headers, body: blob ?? (options.body === undefined ? undefined : JSON.stringify(options.body)) },
        options.timeoutMs ?? this.timeoutMs,
        options.signal,
        this.cookie ? 'same-origin' : 'omit'
      )
    }

    try {
      return await send(auth ? session!.accessToken : undefined)
    } catch (err) {
      if (!(err instanceof ApiError)) throw err
      // A 401 that is not Nocturne's says nothing about the token: someone else is answering.
      if (auth && err.code === 'unauthorized' && err.genuine) {
        const fresh = await this.refresh()
        return send(fresh.accessToken)
      }
      if (method === 'GET' && (err.code === 'network' || err.code === 'server') && !options.signal?.aborted) {
        await new Promise((r) => setTimeout(r, 400))
        return send(auth ? this.session().accessToken : undefined)
      }
      throw err
    }
  }

  // ---- Endpoints -------------------------------------------------------

  me(signal?: AbortSignal): Promise<User> {
    return this.request('GET', '/v1/me', { signal })
  }

  /** Self-service password change. The server keeps this session alive and revokes the others. */
  changePassword(currentPassword: string, newPassword: string): Promise<{ ok: boolean; user?: User }> {
    return this.request('POST', '/v1/me/password', { body: { currentPassword, newPassword } })
  }

  /** Edit own e-mail (needs the current password) and/or the language of e-mails. */
  updateMe(input: { email?: string | null; currentPassword?: string; language?: 'es' | 'en' }): Promise<{ ok: boolean; user: User }> {
    return this.request('PATCH', '/v1/me', { body: input })
  }

  /** Sets the profile photo; null removes it. */
  updateAvatar(photo: Blob | null): Promise<{ ok: boolean; user: User }> {
    return photo ? this.request('PUT', '/v1/me/avatar', { body: photo }) : this.request('DELETE', '/v1/me/avatar')
  }

  async logout(): Promise<void> {
    const s = this.opts.getSession()
    if (!s) return
    try {
      await this.request('POST', '/v1/auth/logout', { body: this.cookie ? {} : { refreshToken: s.refreshToken } })
    } finally {
      this.opts.setSession(null)
    }
  }

  serverInfo(signal?: AbortSignal): Promise<ServerInfo> {
    return this.request('GET', '/v1/info', { signal, auth: false })
  }

  /**
   * Public in-app update feed for a build target (android / windows / desktop).
   * Returns a server-relative `url`; the caller joins it with the session serverUrl.
   */
  checkUpdate(platform: string, signal?: AbortSignal): Promise<{ version: string; url: string; sha256?: string; notes?: string }> {
    return this.request('GET', `/v1/updates/${encodeURIComponent(platform)}`, { signal, auth: false })
  }

  home(signal?: AbortSignal): Promise<Home> {
    return this.request('GET', '/v1/home', { signal })
  }

  search(q: string, opts: { types?: SearchType[]; limit?: number; signal?: AbortSignal } = {}): Promise<SearchResults> {
    return this.request('GET', '/v1/search', {
      signal: opts.signal,
      query: { q, types: opts.types?.join(','), limit: opts.limit }
    })
  }

  libraryTracks(offset = 0, limit = 50, signal?: AbortSignal): Promise<Page<Track>> {
    return this.request('GET', '/v1/library/tracks', { signal, query: { offset, limit } })
  }

  /** `genre` needs capabilities.catalog. */
  /** `sort` needs capabilities.songSort. */
  librarySongs(offset = 0, limit = 50, signal?: AbortSignal, genre?: string, sort?: SongSort): Promise<Page<Track>> {
    return this.request('GET', '/v1/library/songs', { signal, query: { offset, limit, genre, sort } })
  }

  /** `filter` needs capabilities.catalog; `type` is a comma-separated list of album types. */
  libraryAlbums(offset = 0, limit = 50, signal?: AbortSignal, filter: { sort?: AlbumSort; type?: string } = {}): Promise<Page<Album>> {
    return this.request('GET', '/v1/library/albums', { signal, query: { offset, limit, ...filter } })
  }

  libraryArtists(offset = 0, limit = 50, signal?: AbortSignal): Promise<Page<Artist>> {
    return this.request('GET', '/v1/library/artists', { signal, query: { offset, limit } })
  }

  libraryPlaylists(offset = 0, limit = 50, signal?: AbortSignal): Promise<Page<Playlist>> {
    return this.request('GET', '/v1/library/playlists', { signal, query: { offset, limit } })
  }

  libraryGenres(signal?: AbortSignal): Promise<{ items: LibraryGenre[] }> {
    return this.request('GET', '/v1/library/genres', { signal })
  }

  /** A single track by id (GET /v1/library/tracks/{id}). */
  track(id: string, signal?: AbortSignal): Promise<Track> {
    return this.request('GET', `/v1/library/tracks/${encodeURIComponent(id)}`, { signal })
  }

  /** Whose library a song is in and what I may do about it (capabilities.songScope, like the ones below). */
  songScope(id: string, signal?: AbortSignal): Promise<SongScope> {
    return this.request('GET', `/v1/library/songs/${encodeURIComponent(id)}/scope`, { signal })
  }

  /** Puts a song in everybody's library, or back only in those of the accounts that have it. */
  setSongShared(id: string, shared: boolean): Promise<SongScope> {
    return this.request('PUT', `/v1/library/songs/${encodeURIComponent(id)}/scope`, { body: { shared } })
  }

  addSongToLibrary(id: string): Promise<void> {
    return this.request('PUT', `/v1/library/songs/${encodeURIComponent(id)}`)
  }

  /** Takes it out of my library, and its like. The file stays. */
  removeSongFromLibrary(id: string): Promise<void> {
    return this.request('DELETE', `/v1/library/songs/${encodeURIComponent(id)}`)
  }

  /** What I added, newest first. */
  addedSongs(offset = 0, limit = 50, signal?: AbortSignal): Promise<Page<AddedSong>> {
    return this.request('GET', '/v1/library/added', { signal, query: { offset, limit } })
  }

  /** The songs I have uploaded and the room they take (capabilities.userUploads, like the ones below). */
  myUploads(signal?: AbortSignal): Promise<MyUploads> {
    return this.request('GET', '/v1/library/uploads', { signal })
  }

  editUpload(id: string, fields: Partial<TrackFields>): Promise<Upload> {
    return this.request('PATCH', `/v1/library/uploads/${encodeURIComponent(id)}`, { body: fields })
  }

  /** The song, its file and everything made from it. */
  deleteUpload(id: string): Promise<void> {
    return this.request('DELETE', `/v1/library/uploads/${encodeURIComponent(id)}`)
  }

  /** Asks for everybody to have it; one of an administrator is public at once. */
  publishUpload(id: string): Promise<Upload> {
    return this.request('POST', `/v1/library/uploads/${encodeURIComponent(id)}/publish`)
  }

  /** Only mine again. */
  unpublishUpload(id: string): Promise<Upload> {
    return this.request('POST', `/v1/library/uploads/${encodeURIComponent(id)}/unpublish`)
  }

  libraryPrefs(signal?: AbortSignal): Promise<LibraryPrefs> {
    return this.request('GET', '/v1/me/library', { signal })
  }

  saveLibraryPrefs(input: LibraryPrefs): Promise<LibraryPrefs> {
    return this.request('PATCH', '/v1/me/library', { body: input })
  }

  /** Up-to-date data of up to 500 library songs, in the order asked; the ones that are gone are left out. */
  lookupTracks(trackIds: string[], signal?: AbortSignal): Promise<{ items: Track[] }> {
    return this.request('POST', '/v1/library/tracks/lookup', { body: { trackIds }, signal })
  }

  album(id: string, signal?: AbortSignal): Promise<AlbumDetail> {
    return this.request('GET', `/v1/albums/${encodeURIComponent(id)}`, { signal })
  }

  artist(id: string, signal?: AbortSignal): Promise<ArtistDetail> {
    return this.request('GET', `/v1/artists/${encodeURIComponent(id)}`, { signal })
  }

  /** Every song of an artist, most played first (capabilities.catalog). */
  artistTracks(id: string, offset = 0, limit = 50, signal?: AbortSignal): Promise<Page<Track>> {
    return this.request('GET', `/v1/artists/${encodeURIComponent(id)}/tracks`, { signal, query: { offset, limit } })
  }

  /** Listening stats for a period; `offset` counts periods back (0 = current). */
  statsSummary(range: StatsRange, offset = 0, limit = 10, signal?: AbortSignal): Promise<StatsSummary> {
    return this.request('GET', '/v1/stats/summary', { signal, query: { range, offset, limit } })
  }

  /** Minutes per week/month, oldest first, ending with the current period. */
  statsHistory(period: 'week' | 'month' = 'week', count = 26, signal?: AbortSignal): Promise<StatsHistory> {
    return this.request('GET', '/v1/stats/history', { signal, query: { period, count } })
  }

  /** The user's "Hecho para ti" daily mixes (server regenerates them when older than 24 h). */
  mixes(signal?: AbortSignal): Promise<{ items: Playlist[] }> {
    return this.request('GET', '/v1/mixes', { signal })
  }

  /** One mix with its tracks. */
  mix(id: string, signal?: AbortSignal): Promise<PlaylistDetail> {
    return this.request('GET', `/v1/mixes/${encodeURIComponent(id)}`, { signal })
  }

  /** Regenerates the mixes now. */
  refreshMixes(): Promise<{ items: Playlist[] }> {
    return this.request('POST', '/v1/mixes/refresh')
  }

  // ---- equalizer (per user, synced across devices) ----

  eqState(signal?: AbortSignal): Promise<EqStateWire> {
    return this.request('GET', '/v1/me/eq', { signal })
  }

  putEqState(state: { enabled: boolean; preamp: number; gains: number[]; presetId: string | null }): Promise<EqStateWire> {
    return this.request('PUT', '/v1/me/eq', { body: state })
  }

  eqPresets(signal?: AbortSignal): Promise<{ items: EqPresetWire[] }> {
    return this.request('GET', '/v1/me/eq/presets', { signal })
  }

  createEqPreset(input: EqPresetInput): Promise<EqPresetWire> {
    return this.request('POST', '/v1/me/eq/presets', { body: input })
  }

  updateEqPreset(id: string, patch: Partial<EqPresetInput>): Promise<EqPresetWire> {
    return this.request('PUT', `/v1/me/eq/presets/${encodeURIComponent(id)}`, { body: patch })
  }

  deleteEqPreset(id: string): Promise<void> {
    return this.request('DELETE', `/v1/me/eq/presets/${encodeURIComponent(id)}`)
  }

  playlist(id: string, signal?: AbortSignal): Promise<PlaylistDetail> {
    return this.request('GET', `/v1/playlists/${encodeURIComponent(id)}`, { signal })
  }

  // ---- Playlist editing (capabilities.playlists) ------------------------

  /** Creates a playlist owned by the current user (201 → the new playlist with its tracks). */
  createPlaylist(input: CreatePlaylistInput): Promise<PlaylistDetail> {
    return this.request('POST', '/v1/playlists', { body: input })
  }

  updatePlaylist(id: string, input: UpdatePlaylistInput): Promise<Playlist> {
    return this.request('PATCH', `/v1/playlists/${encodeURIComponent(id)}`, { body: input })
  }

  /** What a set of rules would give (capabilities.smartPlaylists). `id`: the playlist being edited, to keep its random order. */
  previewSmartPlaylist(input: { rules: SmartRules; id?: string }, signal?: AbortSignal): Promise<SmartPreview> {
    return this.request('POST', '/v1/smart-playlists/preview', { body: input, signal })
  }

  /** Makes a playlist public (returns it with its `shareUrl`) or private again (the old link dies). */
  sharePlaylist(id: string, isPublic: boolean): Promise<Playlist> {
    return this.request('PUT', `/v1/playlists/${encodeURIComponent(id)}/share`, { body: { public: isPublic } })
  }

  /** The playlist behind a public link. */
  sharedPlaylist(token: string): Promise<{ id: string; name: string }> {
    return this.request('GET', `/v1/shared/${encodeURIComponent(token)}`)
  }

  deletePlaylist(id: string): Promise<void> {
    return this.request('DELETE', `/v1/playlists/${encodeURIComponent(id)}`)
  }

  /**
   * Appends songs. Ones already in the playlist come back in `skipped`, unless `allowDuplicates` is
   * set (servers that support duplicates then append them again; older ones ignore the flag).
   */
  async addToPlaylist(id: string, trackIds: string[], opts: AddToPlaylistOptions = {}): Promise<AddToPlaylistResult> {
    const r = await this.request<Omit<AddToPlaylistResult, 'added'> & { added: number | string[] }>(
      'POST',
      `/v1/playlists/${encodeURIComponent(id)}/tracks`,
      { body: opts.allowDuplicates ? { trackIds, allowDuplicates: true } : { trackIds } }
    )
    // Servers report `added` either as a count or as the list of added ids.
    return { ...r, added: Array.isArray(r.added) ? r.added.length : r.added }
  }

  /** Removes every occurrence of a song (works on servers without entry ids). */
  removeFromPlaylist(id: string, trackId: string): Promise<void> {
    return this.request('DELETE', `/v1/playlists/${encodeURIComponent(id)}/tracks/${encodeURIComponent(trackId)}`)
  }

  /** Removes one occurrence of a song, by its `entryId`. */
  removePlaylistEntry(id: string, entryId: string): Promise<void> {
    return this.request('DELETE', `/v1/playlists/${encodeURIComponent(id)}/entries/${encodeURIComponent(entryId)}`)
  }

  /**
   * Replaces the order. Given the playlist's tracks in their new order, sends `{entryIds}` when every
   * track has an `entryId`, else the legacy `{trackIds}`. A plain id list is always sent as `trackIds`.
   * Either way it must be a permutation of the playlist's current contents.
   */
  reorderPlaylist(id: string, order: ReadonlyArray<string | Pick<PlaylistTrack, 'id' | 'entryId'>>): Promise<PlaylistDetail> {
    const items = order.map((x) => (typeof x === 'string' ? { id: x, entryId: undefined } : x))
    const byEntry = items.length > 0 && items.every((t) => typeof t.entryId === 'string' && t.entryId !== '')
    const body = byEntry ? { entryIds: items.map((t) => t.entryId as string) } : { trackIds: items.map((t) => t.id) }
    return this.request('PUT', `/v1/playlists/${encodeURIComponent(id)}/tracks`, { body })
  }

  stream(trackId: string, signal?: AbortSignal): Promise<StreamInfo> {
    return this.request('GET', `/v1/tracks/${encodeURIComponent(trackId)}/stream`, { signal })
  }

  /** The official video of a library song (capabilities.trackClips); 404 `no_video` when it has none. */
  trackClip(trackId: string, signal?: AbortSignal): Promise<TrackClip> {
    return this.request('GET', `/v1/tracks/${encodeURIComponent(trackId)}/clip`, { signal })
  }

  // ---- Friends (capabilities.social) ----

  friends(signal?: AbortSignal): Promise<FriendsOverview> {
    return this.request('GET', '/v1/friends', { signal })
  }

  async friendsActivity(limit = 30, signal?: AbortSignal): Promise<ActivityItem[]> {
    return (await this.request<{ items: ActivityItem[] }>('GET', '/v1/friends/activity', { query: { limit }, signal })).items
  }

  /** By user name or with the token of an invitation. Answers the same whether or not there is anybody by that name. */
  askFriend(who: { username: string } | { invite: string }): Promise<{ ok: boolean }> {
    return this.request('POST', '/v1/friends/requests', { body: who })
  }

  takeBackRequest(id: string): Promise<void> {
    return this.request('DELETE', `/v1/friends/requests/${encodeURIComponent(id)}`)
  }

  friendInvite(token: string, signal?: AbortSignal): Promise<Person & { me: boolean; friend: boolean }> {
    return this.request('GET', `/v1/friends/invites/${encodeURIComponent(token)}`, { signal })
  }

  acceptFriend(id: string): Promise<void> {
    return this.request('POST', `/v1/friends/${encodeURIComponent(id)}/accept`)
  }

  /** Ends a friendship or turns a request down. */
  removeFriend(id: string): Promise<void> {
    return this.request('DELETE', `/v1/friends/${encodeURIComponent(id)}`)
  }

  blockPerson(id: string, on: boolean): Promise<void> {
    return this.request(on ? 'PUT' : 'DELETE', `/v1/friends/${encodeURIComponent(id)}/block`)
  }

  async friendBlend(id: string): Promise<Track[]> {
    return (await this.request<{ items: Track[] }>('GET', `/v1/friends/${encodeURIComponent(id)}/blend`)).items
  }

  sendSong(id: string, trackId: string, note: string): Promise<{ id: string }> {
    return this.request('POST', `/v1/friends/${encodeURIComponent(id)}/songs`, { body: { trackId, note } })
  }

  async receivedSongs(signal?: AbortSignal): Promise<SongMessage[]> {
    return (await this.request<{ items: SongMessage[] }>('GET', '/v1/me/songs', { signal })).items
  }

  markSongsRead(): Promise<void> {
    return this.request('POST', '/v1/me/songs/read')
  }

  deleteReceivedSong(id: string): Promise<void> {
    return this.request('DELETE', `/v1/me/songs/${encodeURIComponent(id)}`)
  }

  // ---- Chat (capabilities.chat) ----

  async chats(signal?: AbortSignal): Promise<Chat[]> {
    return (await this.request<{ items: Chat[] }>('GET', '/v1/friends/chats', { signal })).items
  }

  /** The latest messages, or those before the message `before`. */
  chatMessages(id: string, opts: { before?: string; limit?: number; signal?: AbortSignal } = {}): Promise<ChatPage> {
    return this.request('GET', `/v1/friends/${encodeURIComponent(id)}/messages`, { signal: opts.signal, query: { before: opts.before, limit: opts.limit } })
  }

  sendMessage(id: string, message: { text?: string; trackId?: string }): Promise<ChatMessage> {
    return this.request('POST', `/v1/friends/${encodeURIComponent(id)}/messages`, { body: message })
  }

  markChatRead(id: string): Promise<void> {
    return this.request('POST', `/v1/friends/${encodeURIComponent(id)}/messages/read`)
  }

  /** One of mine, for both. */
  deleteMessage(messageId: string): Promise<void> {
    return this.request('DELETE', `/v1/friends/messages/${encodeURIComponent(messageId)}`)
  }

  // ---- Messages with the app closed (capabilities.push) ----

  pushKey(): Promise<{ key: string }> {
    return this.request('GET', '/v1/push/key')
  }

  /** Again for the one there is, to say that it is still good. */
  subscribePush(target: PushTarget): Promise<void> {
    return this.request('POST', '/v1/push/subscriptions', { body: target })
  }

  unsubscribePush(endpoint: string): Promise<void> {
    return this.request('DELETE', '/v1/push/subscriptions', { body: { endpoint } })
  }

  profile(id: string, signal?: AbortSignal): Promise<Profile> {
    return this.request('GET', `/v1/profiles/${encodeURIComponent(id)}`, { signal })
  }

  socialSettings(signal?: AbortSignal): Promise<SocialSettings> {
    return this.request('GET', '/v1/me/social', { signal })
  }

  saveSocialSettings(patch: Partial<Omit<SocialSettings, 'privateUntil'>>): Promise<SocialSettings> {
    return this.request('PATCH', '/v1/me/social', { body: patch })
  }

  setPrivateSession(on: boolean): Promise<SocialSettings> {
    return this.request('PUT', '/v1/me/social/private', { body: { on } })
  }

  /** The link that others open to ask me; `renew` makes the old one stop working. */
  myInvite(renew = false): Promise<{ token: string; url: string }> {
    return this.request('POST', '/v1/me/social/invite', { body: { renew } })
  }

  publishPlaylist(id: string, on: boolean): Promise<Playlist> {
    return this.request('PUT', `/v1/playlists/${encodeURIComponent(id)}/profile`, { body: { on } })
  }

  followPlaylist(id: string, on: boolean): Promise<void> {
    return this.request('PUT', `/v1/playlists/${encodeURIComponent(id)}/follow`, { body: { on } })
  }

  /** Lets every account of this server find a playlist (capabilities.openPlaylists), or no longer. */
  setPlaylistOpen(id: string, on: boolean): Promise<Playlist> {
    return this.request('PUT', `/v1/playlists/${encodeURIComponent(id)}/open`, { body: { on } })
  }

  /** The playlists open to everybody here, the latest first; mine are among them. */
  openPlaylists(offset = 0, limit = 50, signal?: AbortSignal): Promise<Page<OpenPlaylist>> {
    return this.request('GET', '/v1/playlists/open', { query: { offset, limit }, signal })
  }

  /** Who may change the songs of a playlist (capabilities.playlistEditors); only they and its owner may ask. */
  playlistEditors(id: string, signal?: AbortSignal): Promise<PlaylistEditors> {
    return this.request('GET', `/v1/playlists/${encodeURIComponent(id)}/editors`, { signal })
  }

  /** Lets a friend change the songs of my playlist. */
  addPlaylistEditor(id: string, userId: string): Promise<void> {
    return this.request('PUT', `/v1/playlists/${encodeURIComponent(id)}/editors/${encodeURIComponent(userId)}`)
  }

  /** Takes somebody out of my playlist, or me out of somebody else's. */
  removePlaylistEditor(id: string, userId: string): Promise<void> {
    return this.request('DELETE', `/v1/playlists/${encodeURIComponent(id)}/editors/${encodeURIComponent(userId)}`)
  }

  /** Beat and bass map of a track (capabilities.trackPulse). */
  trackPulse(trackId: string, signal?: AbortSignal): Promise<TrackPulse> {
    return this.request('GET', `/v1/tracks/${encodeURIComponent(trackId)}/pulse`, { signal })
  }

  /** The YouTube clip of a track (capabilities.youtubeVideo); 404 `no_video` when it has none. */
  trackVideo(trackId: string, signal?: AbortSignal): Promise<TrackVideo> {
    return this.request('GET', `/v1/tracks/${encodeURIComponent(trackId)}/video`, { signal })
  }

  /** Universal public link for sharing a song; `{found:false}` when no catalogue match exists. */
  trackShareLink(trackId: string, signal?: AbortSignal): Promise<ShareLink> {
    return this.request('GET', `/v1/tracks/${encodeURIComponent(trackId)}/share-link`, { signal })
  }

  offlineManifest(trackId: string, signal?: AbortSignal): Promise<OfflineManifest> {
    return this.request('GET', `/v1/tracks/${encodeURIComponent(trackId)}/offline-manifest`, { signal })
  }

  /** Up to 50 manifests at once; unknown tracks are listed in `missing`. */
  offlineManifests(trackIds: string[], signal?: AbortSignal): Promise<{ items: OfflineManifest[]; missing: string[] }> {
    return this.request('POST', '/v1/offline/manifest', { body: { trackIds }, signal })
  }

  /** Multi-source online lyrics search (LRCLIB, Genius, LyricsMania), done by the server. */
  searchLyrics(query: string, signal?: AbortSignal): Promise<{ results: LyricsSearchResult[] }> {
    return this.request('POST', '/v1/lyrics/search', { body: { query }, signal })
  }

  /** Saves lyrics for a track as the signed-in user (top priority; the previous version is kept in the server history). */
  saveUserLyrics(trackId: string, input: SaveUserLyricsInput): Promise<unknown> {
    return this.request('PUT', `/v1/tracks/${encodeURIComponent(trackId)}/lyrics`, { body: input })
  }

  /** Reports wrong lyrics (capability lyricsReports). */
  reportLyrics(trackId: string, input: { reason: LyricsReportReason; comment?: string }): Promise<unknown> {
    return this.request('POST', `/v1/tracks/${encodeURIComponent(trackId)}/lyrics/report`, { body: input })
  }

  /** Search inside the lyrics text (capability lyricsSearchByText). */
  searchLyricsText(q: string, opts: { limit?: number; signal?: AbortSignal } = {}): Promise<LyricsTextHit[]> {
    return this.request('GET', '/v1/search/lyrics', { signal: opts.signal, query: { q, limit: opts.limit ?? 20 } })
  }

  /** Translated lines aligned with the original lyrics (capability lyricsTranslation). */
  lyricsTranslation(trackId: string, to: string, signal?: AbortSignal): Promise<LyricsTranslation> {
    return this.request('GET', `/v1/tracks/${encodeURIComponent(trackId)}/lyrics/translation`, { signal, query: { to } })
  }

  /** Languages the server can translate lyrics into (capability lyricsTranslationTargets). */
  lyricsTranslationLanguages(signal?: AbortSignal): Promise<LyricsTranslationLanguages> {
    return this.request('GET', '/v1/lyrics/translation/languages', { signal })
  }

  /** A few seconds of a song: alone, or under `picture` (raw video). Capability trackSnippets. */
  trackSnippet(trackId: string, query: SnippetRequest, picture?: Blob, signal?: AbortSignal): Promise<TrackSnippet> {
    return this.request('POST', `/v1/tracks/${encodeURIComponent(trackId)}/snippets`, { query: { ...query }, body: picture, signal, timeoutMs: 300_000 })
  }

  /** The lyric video of a clip, drawn by the server. Capability clipRender. */
  renderClip(trackId: string, clip: ClipRequest, signal?: AbortSignal): Promise<TrackSnippet> {
    return this.request('POST', `/v1/tracks/${encodeURIComponent(trackId)}/snippets/video`, { body: clip, signal, timeoutMs: 120_000 })
  }

  /** Signed link to save the whole song on this device (capability trackDownload). */
  trackDownload(trackId: string, format: 'mp3' | 'original' = 'mp3'): Promise<TrackDownloadInfo> {
    return this.request('GET', `/v1/tracks/${encodeURIComponent(trackId)}/download`, { query: { format } })
  }

  /**
   * Stem separation status of a track (capability stems). With mode 'karaoke' a server that has
   * `stemsKaraoke` also answers with its faster vocals + instrumental separation; others ignore it.
   */
  stemsInfo(trackId: string, signal?: AbortSignal, mode?: 'karaoke'): Promise<StemsInfo> {
    return this.request('GET', `/v1/tracks/${encodeURIComponent(trackId)}/stems`, { signal, query: { mode } })
  }

  /** Starts (or reuses) the separation job; returns the current status (capability stems). */
  createStems(trackId: string, mode?: 'karaoke'): Promise<StemsInfo> {
    return this.request('POST', `/v1/tracks/${encodeURIComponent(trackId)}/stems`, { query: { mode } })
  }

  /** Publishes the stored synced lyrics to LRCLIB (capability lyricsPublish). Public. */
  publishLyricsToLrclib(trackId: string): Promise<{ ok: boolean }> {
    return this.request('POST', `/v1/tracks/${encodeURIComponent(trackId)}/lyrics/publish-lrclib`)
  }

  /** Open (or other status) lyrics reports. */
  adminLyricsReports(status: 'open' | 'resolved' | 'dismissed' = 'open', signal?: AbortSignal): Promise<LyricsReport[]> {
    return this.request('GET', '/v1/admin/lyrics/reports', { signal, query: { status } })
  }

  adminResolveLyricsReport(id: string, action: 'resolved' | 'dismissed', note?: string): Promise<unknown> {
    return this.request('POST', `/v1/admin/lyrics/reports/${encodeURIComponent(id)}/resolve`, { body: { action, note } })
  }

  adminLyricsRetryStatus(signal?: AbortSignal): Promise<LyricsRetryStatus> {
    return this.request('GET', '/v1/admin/lyrics/retry-status', { signal })
  }

  adminLyricsHistory(trackId: string, signal?: AbortSignal): Promise<LyricsVersion[]> {
    return this.request('GET', `/v1/admin/tracks/${encodeURIComponent(trackId)}/lyrics/history`, { signal })
  }

  adminRevertLyrics(trackId: string, versionId: string): Promise<unknown> {
    return this.request('POST', `/v1/admin/tracks/${encodeURIComponent(trackId)}/lyrics/history/${encodeURIComponent(versionId)}/revert`)
  }

  /** Removes stored lyrics (author or admin). */
  deleteUserLyrics(trackId: string): Promise<void> {
    return this.request('DELETE', `/v1/tracks/${encodeURIComponent(trackId)}/lyrics`)
  }

  lyrics(trackId: string, signal?: AbortSignal): Promise<ServerLyrics> {
    return this.request('GET', `/v1/tracks/${encodeURIComponent(trackId)}/lyrics`, { signal })
  }

  setLiked(trackId: string, liked: boolean): Promise<void> {
    return this.request(liked ? 'PUT' : 'DELETE', `/v1/library/tracks/${encodeURIComponent(trackId)}`)
  }

  /** `playId` (client generated) lets the server ignore a report that is sent twice; `at` is when the listen began. */
  reportPlayed(trackId: string, playedSeconds: number, opts?: { playId?: string; at?: string }): Promise<void> {
    return this.request('POST', `/v1/tracks/${encodeURIComponent(trackId)}/played`, {
      body: {
        playedSeconds: Math.round(playedSeconds),
        at: opts?.at ?? new Date(this.now()).toISOString(),
        ...(opts?.playId ? { playId: opts.playId } : {})
      }
    })
  }

  /** Autoplay: library songs similar to `seed`, skipping `exclude`. */
  async radio(seed: string, exclude: readonly string[] = [], limit = 20, signal?: AbortSignal): Promise<Track[]> {
    const res = await this.request<Track[] | { items?: Track[] }>('GET', '/v1/radio', {
      signal,
      query: { seed, limit, exclude: exclude.join(',') }
    })
    return listOf(res)
  }

  // ---- ListenBrainz (capabilities.listenbrainz) ------------------------

  listenBrainzStatus(signal?: AbortSignal): Promise<ListenBrainzStatus> {
    return this.request('GET', '/v1/listenbrainz/status', { signal })
  }

  /** Checks a token (the pasted one, or the saved one when omitted) without saving it. */
  listenBrainzTest(token?: string): Promise<{ valid: boolean; userName: string | null }> {
    return this.request('POST', '/v1/listenbrainz/test', { body: token ? { token } : {} })
  }

  /** Validates and stores the token (encrypted on the server). */
  listenBrainzConnect(token: string): Promise<ListenBrainzStatus> {
    return this.request('PUT', '/v1/listenbrainz/connection', { body: { token } })
  }

  listenBrainzSettings(patch: { enabled?: boolean; nowPlaying?: boolean }): Promise<ListenBrainzStatus> {
    return this.request('PATCH', '/v1/listenbrainz/settings', { body: patch })
  }

  listenBrainzDisconnect(): Promise<void> {
    return this.request('DELETE', '/v1/listenbrainz/connection')
  }

  listenBrainzNowPlaying(trackId: string): Promise<void> {
    return this.request('POST', '/v1/listenbrainz/now-playing', { body: { trackId } })
  }

  // ---- App passwords for Subsonic apps (capabilities.openSubsonic) -----

  appPasswords(signal?: AbortSignal): Promise<AppPasswordList> {
    return this.request('GET', '/v1/me/app-passwords', { signal })
  }

  /** The password comes back this once only: callers must not store it. */
  createAppPassword(name: string): Promise<CreatedAppPassword> {
    return this.request('POST', '/v1/me/app-passwords', { body: { name } })
  }

  revokeAppPassword(id: string): Promise<void> {
    return this.request('DELETE', `/v1/me/app-passwords/${encodeURIComponent(id)}`)
  }

  // ---- Connect (remote playback control) --------------------------------

  connectRegister(name: string, platform: string, controllable: boolean): Promise<ConnectSession> {
    return this.request('POST', '/v1/connect/sessions', { body: { name, platform, controllable } })
  }

  connectSessions(signal?: AbortSignal): Promise<ConnectSessionList> {
    return this.request('GET', '/v1/connect/sessions', { signal })
  }

  connectUnregister(id: string): Promise<void> {
    return this.request('DELETE', `/v1/connect/sessions/${encodeURIComponent(id)}`)
  }

  /** Renames a session (PATCH; servers without it answer 404/405, which callers ignore). */
  connectRename(id: string, name: string): Promise<void> {
    return this.request('PATCH', `/v1/connect/sessions/${encodeURIComponent(id)}`, { body: { name } })
  }

  connectPutState(id: string, state: ConnectPlaybackState): Promise<void> {
    return this.request('PUT', `/v1/connect/sessions/${encodeURIComponent(id)}/state`, { body: { state } })
  }

  connectHeartbeat(id: string): Promise<void> {
    return this.request('POST', `/v1/connect/sessions/${encodeURIComponent(id)}/heartbeat`)
  }

  connectCommand(id: string, kind: ConnectCommandKind, payload?: Record<string, unknown>): Promise<void> {
    return this.request('POST', `/v1/connect/sessions/${encodeURIComponent(id)}/commands`, { body: { kind, payload } })
  }

  /** Absolute SSE URL for a session's event stream, with a fresh access token in the
   *  query (EventSource cannot send an Authorization header). */
  /** `lastEventId`: the last event received, to be sent the commands that came after it. */
  connectEventsUrl(id: string, lastEventId?: string): Promise<string> {
    return this.eventsUrl(`/v1/connect/sessions/${encodeURIComponent(id)}/events`, { last_event_id: lastEventId || undefined })
  }

  private async eventsUrl(path: string, query: Record<string, string | undefined> = {}): Promise<string> {
    let session = this.session()
    if (session.expiresAt - EXPIRY_SKEW_MS <= this.now()) session = await this.refresh()
    return buildUrl(session.serverUrl, path, { access_token: session.accessToken, ...query })
  }

  // ---- Listening together (capabilities.listenTogether) -----------------

  /** The group I am in and those that wait for me. */
  together(signal?: AbortSignal): Promise<TogetherOverview> {
    return this.request('GET', '/v1/together', { signal })
  }

  /** My own group; the one I have, if there is one. */
  createTogether(): Promise<TogetherRoom> {
    return this.request('POST', '/v1/together')
  }

  /** Whose group a link is of. */
  togetherInvite(code: string, signal?: AbortSignal): Promise<TogetherInvite> {
    return this.request('GET', `/v1/together/${encodeURIComponent(code)}`, { signal })
  }

  joinTogether(code: string): Promise<TogetherRoom> {
    return this.request('POST', `/v1/together/${encodeURIComponent(code)}/join`)
  }

  leaveTogether(code: string): Promise<void> {
    return this.request('POST', `/v1/together/${encodeURIComponent(code)}/leave`)
  }

  inviteTogether(code: string, userId: string): Promise<void> {
    return this.request('POST', `/v1/together/${encodeURIComponent(code)}/invite`, { body: { userId } })
  }

  reportTogether(code: string, state: TogetherReport): Promise<void> {
    return this.request('PUT', `/v1/together/${encodeURIComponent(code)}/state`, { body: state })
  }

  suggestTogether(code: string, trackId: string): Promise<void> {
    return this.request('PUT', `/v1/together/${encodeURIComponent(code)}/suggest`, { body: { trackId } })
  }

  togetherEventsUrl(code: string): Promise<string> {
    return this.eventsUrl(`/v1/together/${encodeURIComponent(code)}/events`)
  }

  // ---- Spotify import (capabilities.spotifyImport) ----------------------

  spotifyStatus(signal?: AbortSignal): Promise<SpotifyStatus> {
    return this.request('GET', '/v1/spotify/status', { signal })
  }

  /** What a public playlist's link points at (capabilities.spotifyLinks). */
  spotifyPublicPlaylist(link: string, signal?: AbortSignal): Promise<SpotifyPlaylist> {
    return this.request('GET', '/v1/spotify/public', { signal, query: { link } })
  }

  /** Starts the Spotify login; open the returned `url` in the system browser. */
  async spotifyAuthorize(): Promise<{ url: string }> {
    const res = await this.request<{ url?: unknown }>('POST', '/v1/spotify/authorize')
    const url = typeof res?.url === 'string' ? res.url : ''
    let ok = false
    try {
      const parsed = new URL(url)
      ok = parsed.protocol === 'https:' || parsed.protocol === 'http:'
    } catch {
      ok = false
    }
    if (!ok) throw new ApiError('bad_response', tl('err.badSpotifyLink'))
    return { url }
  }

  spotifyDisconnect(): Promise<void> {
    return this.request('DELETE', '/v1/spotify/connection')
  }

  async spotifyPlaylists(signal?: AbortSignal): Promise<SpotifyPlaylist[]> {
    return listOf(await this.request<SpotifyPlaylist[] | { items?: SpotifyPlaylist[] }>('GET', '/v1/spotify/playlists', { signal }))
  }

  /** 202 → the queued import. */
  spotifyStartImport(input: StartSpotifyImportInput): Promise<SpotifyImport> {
    return this.request('POST', '/v1/spotify/imports', { body: input })
  }

  /** Newest first. */
  async spotifyImports(signal?: AbortSignal): Promise<SpotifyImport[]> {
    return listOf(await this.request<SpotifyImport[] | { items?: SpotifyImport[] }>('GET', '/v1/spotify/imports', { signal }))
  }

  spotifyImport(id: string, signal?: AbortSignal): Promise<SpotifyImport> {
    return this.request('GET', `/v1/spotify/imports/${encodeURIComponent(id)}`, { signal })
  }

  spotifyCancelImport(id: string): Promise<void> {
    return this.request('DELETE', `/v1/spotify/imports/${encodeURIComponent(id)}`)
  }

  // ---- Admin ------------------------------------------------------------

  adminStats(signal?: AbortSignal): Promise<AdminStats> {
    return this.request('GET', '/v1/admin/stats', { signal })
  }

  /** capabilities.sound */
  adminSound(signal?: AbortSignal): Promise<SoundStatus> {
    return this.request('GET', '/v1/admin/sound', { signal })
  }

  adminSearchSource(source: AdminSource, q: string, signal?: AbortSignal): Promise<{ results: SourceResult[] }> {
    return this.request('GET', '/v1/admin/sources/search', { signal, query: { source, q } })
  }

  /** Start downloading a search result (`id`) or a pasted link (`url`). */
  adminStartDownload(input: { source: AdminSource; id?: string; url?: string }): Promise<AdminJob> {
    return this.request('POST', '/v1/admin/downloads', { body: input })
  }

  /** Import a whole playlist (Spotify/YouTube link) into the library and as a playlist. */
  adminImportPlaylist(url: string): Promise<AdminJob> {
    return this.request('POST', '/v1/admin/imports', { body: { url } })
  }

  adminJobs(signal?: AbortSignal): Promise<{ jobs: AdminJob[] }> {
    return this.request('GET', '/v1/admin/jobs', { signal })
  }

  adminJob(id: string, signal?: AbortSignal): Promise<AdminJob> {
    return this.request('GET', `/v1/admin/jobs/${encodeURIComponent(id)}`, { signal })
  }

  adminCancelJob(id: string): Promise<void> {
    return this.request('DELETE', `/v1/admin/jobs/${encodeURIComponent(id)}`)
  }

  adminRescan(): Promise<AdminJob> {
    return this.request('POST', '/v1/admin/library/rescan')
  }

  /** Downloads the Android signing keystore backup (zip) as an authenticated blob. */
  async adminDownloadKeystore(): Promise<Blob> {
    let session = this.session()
    if (session && session.expiresAt - EXPIRY_SKEW_MS <= this.now()) session = await this.refresh()
    const base = session?.serverUrl
    if (!base) throw new ApiError('unauthorized', tl('err.signedOut'))
    const headers: Record<string, string> = { Accept: 'application/zip' }
    if (this.cookie) headers[COOKIE_SESSION_HEADER] = COOKIE_SESSION_VALUE
    else headers['Authorization'] = `Bearer ${session.accessToken}`
    const res = await this.fetchImpl(buildUrl(base, '/v1/admin/signing/keystore'), {
      method: 'GET',
      headers,
      credentials: this.cookie ? 'same-origin' : 'omit',
      cache: 'no-store'
    })
    if (!res.ok) throw new ApiError('server', tl('err.keystore', { status: res.status }), res.status)
    return res.blob()
  }

  /** Lyrics coverage across every source the player serves (stored, .lrc files, LRCLIB / Genius ...). */
  adminLyricsCoverage(signal?: AbortSignal): Promise<LyricsCoverage> {
    return this.request('GET', '/v1/admin/lyrics/coverage', { signal })
  }

  adminTracks(
    opts: { q?: string; offset?: number; limit?: number; lyrics?: 'missing' | 'present' | 'unsynced' | 'instrumental'; signal?: AbortSignal } = {}
  ): Promise<Page<AdminTrack>> {
    return this.request('GET', '/v1/admin/tracks', {
      signal: opts.signal,
      query: { q: opts.q || undefined, offset: opts.offset ?? 0, limit: opts.limit ?? 50, lyrics: opts.lyrics }
    })
  }

  /** Saves the shared lyrics timing offset of a track (clamped to ±30 s by the server). */
  setLyricsOffset(trackId: string, offsetMs: number): Promise<{ offsetMs: number }> {
    return this.request('PUT', `/v1/tracks/${encodeURIComponent(trackId)}/lyrics/offset`, { body: { offsetMs } })
  }

  /** Stores (replaces) the TTML, LRC or plain-text lyrics of a track. */
  adminSetLyrics(trackId: string, input: SetLyricsInput): Promise<void> {
    return this.request('PUT', `/v1/admin/tracks/${encodeURIComponent(trackId)}/lyrics`, { body: input })
  }

  adminDeleteLyrics(trackId: string): Promise<void> {
    return this.request('DELETE', `/v1/admin/tracks/${encodeURIComponent(trackId)}/lyrics`)
  }

  adminDeleteTrack(id: string): Promise<void> {
    return this.request('DELETE', `/v1/admin/tracks/${encodeURIComponent(id)}`)
  }

  adminHiddenTracks({ offset = 0, limit = 50, signal }: { offset?: number; limit?: number; signal?: AbortSignal } = {}): Promise<Page<HiddenTrack>> {
    return this.request('GET', '/v1/admin/library/hidden', { signal, query: { offset, limit } })
  }

  adminRestoreTrack(id: string): Promise<AdminTrack> {
    return this.request('POST', `/v1/admin/library/hidden/${encodeURIComponent(id)}/restore`)
  }

  /** Changes the data of a song in the database only; it goes to the clean-up history. */
  adminEditTrack(id: string, input: TrackFields): Promise<EditedTrack> {
    return this.request('PATCH', `/v1/admin/tracks/${encodeURIComponent(id)}`, { body: input })
  }

  adminCleanup(signal?: AbortSignal): Promise<Cleanup> {
    return this.request('GET', '/v1/admin/cleanup', { signal })
  }

  adminCleanupScan(): Promise<{ jobId: string }> {
    return this.request('POST', '/v1/admin/cleanup/scan')
  }

  /**
   * Up to 50 proposals. The server backs up and fetches covers first, hence the longer wait.
   * Later chunks of one batch pass the `batchId` the first one returned, so the batch stays one undo.
   */
  adminCleanupApply(items: CleanupApplyItem[], batchId?: string): Promise<CleanupApplyResult> {
    return this.request('POST', '/v1/admin/cleanup/apply', { body: { items, batchId }, timeoutMs: CLEANUP_TIMEOUT_MS })
  }

  adminCleanupIgnore(ids: string[]): Promise<void> {
    return this.request('POST', '/v1/admin/cleanup/ignore', { body: { ids } })
  }

  adminCleanupHistory({ offset = 0, limit = 50, signal }: { offset?: number; limit?: number; signal?: AbortSignal } = {}): Promise<Page<CleanupChange>> {
    return this.request('GET', '/v1/admin/cleanup/history', { signal, query: { offset, limit } })
  }

  adminCleanupUndo(target: { ids: string[] } | { batchId: string }): Promise<CleanupUndoResult> {
    return this.request('POST', '/v1/admin/cleanup/undo', { body: target, timeoutMs: CLEANUP_TIMEOUT_MS })
  }

  /** Who added, shared or took out each song, newest first (capabilities.songScope). */
  adminSongLog(
    opts: { q?: string; user?: string; action?: SongLogAction; offset?: number; limit?: number; signal?: AbortSignal } = {}
  ): Promise<Page<SongLogEntry>> {
    return this.request('GET', '/v1/admin/song-log', {
      signal: opts.signal,
      query: { offset: opts.offset ?? 0, limit: opts.limit ?? 50, user: opts.user, action: opts.action, q: opts.q }
    })
  }

  adminUploads(signal?: AbortSignal): Promise<UploadReviews> {
    return this.request('GET', '/v1/admin/uploads', { signal })
  }

  adminReviewUpload(id: string, approve: boolean): Promise<{ status: UploadStatus }> {
    return this.request('POST', `/v1/admin/uploads/${encodeURIComponent(id)}/${approve ? 'approve' : 'reject'}`)
  }

  adminUsers(signal?: AbortSignal): Promise<{ users: AdminUser[] }> {
    return this.request('GET', '/v1/admin/users', { signal })
  }

  adminSettings(signal?: AbortSignal): Promise<AdminSettings> {
    return this.request('GET', '/v1/admin/settings', { signal })
  }

  adminUpdateSettings(input: Partial<AdminSettings>): Promise<AdminSettings> {
    return this.request('PUT', '/v1/admin/settings', { body: input })
  }

  youtubeSearch(q: string, opts: { limit?: number; signal?: AbortSignal } = {}): Promise<{ results: YoutubeResult[] }> {
    return this.request('GET', '/v1/youtube/search', { query: { q, limit: opts.limit ?? 20 }, signal: opts.signal })
  }

  /** Adds a streamed item to the library (download pipeline); optionally into a playlist once it is there. */
  youtubeSave(videoId: string, playlistId?: string): Promise<YoutubeSaveResponse> {
    return this.request('POST', `/v1/youtube/${encodeURIComponent(videoId)}/save`, { body: playlistId ? { playlistId } : {} })
  }

  youtubeJob(jobId: string, signal?: AbortSignal): Promise<YoutubeSaveResponse> {
    return this.request('GET', `/v1/youtube/jobs/${encodeURIComponent(jobId)}`, { signal })
  }

  adminCreateUser(input: CreateUserInput): Promise<AdminUserResult> {
    return this.request('POST', '/v1/admin/users', { body: input })
  }

  adminUpdateUser(id: string, input: UpdateUserInput): Promise<AdminUserResult> {
    return this.request('PATCH', `/v1/admin/users/${encodeURIComponent(id)}`, { body: input })
  }

  adminDeleteUser(id: string): Promise<void> {
    return this.request('DELETE', `/v1/admin/users/${encodeURIComponent(id)}`)
  }

  sendDiagnostic(report: Record<string, unknown>): Promise<{ id: string }> {
    return this.request('POST', '/v1/diagnostics/crash', { body: report })
  }

  adminDiagnostics(signal?: AbortSignal): Promise<{ reports: DiagnosticReport[] }> {
    return this.request('GET', '/v1/admin/diagnostics', { signal })
  }

  adminDeleteDiagnostic(id?: string): Promise<void> {
    return this.request('DELETE', id ? `/v1/admin/diagnostics/${encodeURIComponent(id)}` : '/v1/admin/diagnostics')
  }

  /** Like the ones below, capabilities.feedback. */
  sendFeedback(feedback: Feedback): Promise<{ id: string }> {
    return this.request('POST', '/v1/feedback', { body: feedback })
  }

  adminMailboxCount(signal?: AbortSignal): Promise<{ open: number }> {
    return this.request('GET', '/v1/admin/diagnostics/count', { signal })
  }

  adminMarkDiagnostic(id: string, done: boolean): Promise<void> {
    return this.request('PATCH', `/v1/admin/diagnostics/${encodeURIComponent(id)}`, { body: { done } })
  }

  adminDeleteDoneDiagnostics(): Promise<void> {
    return this.request('DELETE', '/v1/admin/diagnostics', { query: { done: true } })
  }

  adminBackups(signal?: AbortSignal): Promise<{ backups: Backup[] }> {
    return this.request('GET', '/v1/admin/backups', { signal })
  }

  adminCreateBackup(): Promise<AdminJob> {
    return this.request('POST', '/v1/admin/backups')
  }

  /** Without `parts`, restores everything the backup holds. */
  adminRestoreBackup(id: string, parts?: BackupPart[]): Promise<AdminJob> {
    return this.request('POST', `/v1/admin/backups/${encodeURIComponent(id)}/restore`, { body: { confirm: true, parts } })
  }

  adminDeleteBackup(id: string): Promise<void> {
    return this.request('DELETE', `/v1/admin/backups/${encodeURIComponent(id)}`, { body: { confirm: true } })
  }

  /** Uploads one audio file for everybody (administrators). */
  adminUpload(file: Blob, filename: string, opts: UploadOptions = {}): Promise<AdminTrack> {
    const form = new FormData()
    form.append('file', file, filename)
    return this.sendFile<AdminTrack>('/v1/admin/uploads', form, opts)
  }

  /** Uploads one song of my own (capabilities.userUploads). The file goes as it is, not in a form. */
  uploadSong(file: Blob, filename: string, opts: UploadOptions = {}): Promise<Upload> {
    return this.sendFile<Upload>(`/v1/library/uploads?${new URLSearchParams({ name: filename })}`, file, opts, 'application/octet-stream')
  }

  /** Uses XHR so the UI can show upload progress, which fetch can't report. */
  private async sendFile<T>(path: string, content: Blob | FormData, opts: UploadOptions, type?: string): Promise<T> {
    let session = this.session()
    if (session.expiresAt - EXPIRY_SKEW_MS <= this.now()) session = await this.refresh()
    const send = (token: string): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open('POST', buildUrl(session.serverUrl, path))
        xhr.setRequestHeader('Authorization', `Bearer ${token}`)
        xhr.setRequestHeader('Accept', 'application/json')
        if (type) xhr.setRequestHeader('Content-Type', type)
        if (this.cookie) xhr.setRequestHeader(COOKIE_SESSION_HEADER, COOKIE_SESSION_VALUE)
        xhr.withCredentials = this.cookie
        xhr.responseType = 'text'
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) opts.onProgress?.(e.loaded / e.total)
        }
        xhr.onload = () => {
          let body: unknown = null
          try {
            body = xhr.responseText ? JSON.parse(xhr.responseText) : null
          } catch {
            body = null
          }
          if (xhr.status >= 200 && xhr.status < 300 && body) {
            opts.onProgress?.(1)
            resolve(body as T)
            return
          }
          const msg = body && typeof (body as { message?: unknown }).message === 'string' ? (body as { message: string }).message : undefined
          const failed = xhr.status >= 300 || (xhr.status > 0 && xhr.status < 200)
          const err = failed ? ApiError.fromStatus(xhr.status, msg) : new ApiError('bad_response', tl('err.badResponse'))
          const code = (body as { code?: unknown } | null)?.code
          err.genuine = typeof code === 'string'
          if (typeof code === 'string') err.serverCode = code
          reject(err)
        }
        xhr.onerror = () => reject(new ApiError('network', tl('err.network')))
        xhr.onabort = () => reject(new ApiError('aborted', tl('err.uploadCancelled')))
        if (opts.signal?.aborted) {
          reject(new ApiError('aborted', tl('err.uploadCancelled')))
          return
        }
        opts.signal?.addEventListener('abort', () => xhr.abort(), { once: true })
        xhr.send(content)
      })
    try {
      return await send(session.accessToken)
    } catch (err) {
      if (err instanceof ApiError && err.code === 'unauthorized' && err.genuine) {
        session = await this.refresh()
        return send(session.accessToken)
      }
      throw err
    }
  }
}
