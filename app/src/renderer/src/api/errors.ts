import { t, type MessageKey } from '../i18n'
import type { SessionEnd } from '../store/session'

export type ApiErrorCode =
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'server'
  | 'bad_response'
  | 'bad_request'
  | 'password_change_required'
  | 'invalid_current_password'
  | 'weak_password'
  | 'same_password'
  | 'invalid_email'
  | 'email_taken'

export class ApiError extends Error {
  /** Raw `code` of the error body and, for translation `same_language`, the lyrics' detected language. */
  serverCode?: string
  detected?: string
  /** True when the error body is Nocturne's own (JSON with a `code`): a proxy, filter or router answers otherwise. */
  genuine = false
  /** Why the server ended the session (on a refused refresh). */
  reason?: string

  constructor(
    readonly code: ApiErrorCode,
    message: string,
    readonly status = 0,
    readonly retryAfter?: number
  ) {
    super(message)
    this.name = 'ApiError'
  }

  /** Machine codes the server may put in an error body that the UI reacts to specifically. */
  static readonly SERVER_CODES: readonly ApiErrorCode[] = ['password_change_required', 'invalid_current_password', 'weak_password', 'same_password', 'invalid_email', 'email_taken']

  static fromStatus(status: number, message?: string, retryAfter?: number, serverCode?: string): ApiError {
    const known = ApiError.SERVER_CODES.find((c) => c === serverCode)
    const code: ApiErrorCode =
      known ? known
      : status === 401 ? 'unauthorized'
      : status === 403 ? 'forbidden'
      : status === 404 ? 'not_found'
      : status === 429 ? 'rate_limited'
      : status >= 500 ? 'server'
      : 'bad_request'
    return new ApiError(code, message || defaultMessage(code), status, retryAfter)
  }
}

function defaultMessage(code: ApiErrorCode): string {
  switch (code) {
    case 'unauthorized': return t('err.sessionExpired')
    case 'forbidden': return t('err.forbidden')
    case 'not_found': return t('err.notFound')
    case 'rate_limited': return t('err.rateLimited')
    case 'server': return t('err.server')
    default: return t('err.generic')
  }
}

const SESSION_END_CODES = ['token_expired', 'session_revoked', 'account_disabled', 'unauthorized']

/** Nocturne itself says the session is over. Only meaningful for the answer to a session refresh. */
export function isSessionEnd(err: unknown): boolean {
  return err instanceof ApiError && err.genuine && err.status === 401 && SESSION_END_CODES.includes(err.serverCode ?? '')
}

/** The server's reason for ending a session, as the app words it. */
export function sessionEndFor(reason: string | undefined): SessionEnd {
  switch (reason) {
    case 'reuse':
    case 'superseded': return 'security'
    case 'password_change':
    case 'password_reset': return 'password'
    case 'logout': return 'signedOutElsewhere'
    case 'disabled': return 'disabled'
    default: return 'expired'
  }
}

export function isAbort(err: unknown): boolean {
  return err instanceof ApiError ? err.code === 'aborted' : err instanceof DOMException && err.name === 'AbortError'
}

/** Refusals about uploaded songs, in the language of the app: the server only knows the one of the account. */
const UPLOAD_CODES: Record<string, MessageKey> = {
  unsupported_media_type: 'err.notASong',
  payload_too_large: 'err.tooLarge',
  quota_exceeded: 'up.noRoom',
  disk_full: 'err.diskFull',
  upload_in_progress: 'err.uploadBusy',
  upload_interrupted: 'err.uploadCut',
  uploads_disabled: 'upl.off',
  private_upload: 'err.privateSong',
  is_upload: 'err.isUpload',
  not_pending: 'err.notPending'
}

/** Human friendly message for any thrown value. */
export function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.serverCode === 'yt_age') return t('err.ytAge')
    if (err.serverCode === 'yt_blocked') return t('err.ytBlocked')
    if (err.serverCode === 'unresolvable') return t('err.ytGone')
    if (err.serverCode === 'together_ended') return t('together.over')
    if (err.serverCode === 'together_full') return t('together.full')
    const upload = err.serverCode && Object.hasOwn(UPLOAD_CODES, err.serverCode) ? UPLOAD_CODES[err.serverCode] : undefined
    return upload ? t(upload) : err.message
  }
  if (err instanceof Error && err.message) return err.message
  return t('err.generic')
}
