import { ApiError } from '../../api/errors'

/** A failure that means "cannot reach the server" (as opposed to the server answering with an error). */
export function isNetworkFailure(err: unknown): boolean {
  if (err instanceof ApiError) return err.code === 'network' || err.code === 'timeout'
  if (err instanceof TypeError) return /fetch|network|load failed/i.test(err.message)
  return false
}

/** What the outcome of a request says about reaching the server; `unknown` = nothing either way. */
export type Reach = 'reached' | 'unreached' | 'unknown'

/** Statuses that a proxy, gateway or filter in the middle answers with on its own. */
const NOT_FROM_SERVER = [400, 401, 403, 404, 407, 502, 503, 504, 511]

export function classify(err: unknown): Reach {
  if (err === null) return 'reached'
  if (!(err instanceof ApiError)) return isNetworkFailure(err) ? 'unreached' : 'unknown'
  if (err.genuine) return 'reached'
  if (isNetworkFailure(err) || err.code === 'bad_response') return 'unreached'
  const gateway = err.status >= 520 && err.status <= 530
  return gateway || NOT_FROM_SERVER.includes(err.status) ? 'unreached' : 'unknown'
}

export interface ConnectivityInput {
  /** `navigator.onLine`. */
  browser: boolean
  /** Native connectivity (Android ConnectivityManager); null when there is none. */
  native: boolean | null
  /** False after an API call failed with a network error, until one succeeds again. */
  apiReachable: boolean
  /** False once the server has ended the session: only what is downloaded can be used. */
  sessionUsable?: boolean
}

/** Online = the OS says there is a network AND the server answered the last time we asked. */
export function computeOnline(i: ConnectivityInput): boolean {
  return (i.native ?? i.browser) && i.apiReachable && i.sessionUsable !== false
}
