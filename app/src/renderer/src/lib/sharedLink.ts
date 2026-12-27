import type { AppLinkKind } from './appLinks'

const TOKEN = /^[A-Za-z0-9_-]{8,64}$/

/**
 * What the web player is opened with: /app/?lista=<token> from a public playlist's page, /app/?amigo=<token> from
 * somebody who wants to be asked, /app/?juntos=<code> to listen together.
 */
export type SharedKind = AppLinkKind

/** The token in a location's query string, or null. */
export function sharedTokenOf(search: string, kind: SharedKind = 'lista'): string | null {
  const token = new URLSearchParams(search).get(kind)
  return token && TOKEN.test(token) ? token : null
}

/** Reads the token once and removes it from the address bar, so a reload does not open it again. */
export function takeSharedToken(kind: SharedKind = 'lista', loc: Location = window.location, history: History = window.history): string | null {
  const token = sharedTokenOf(loc.search, kind)
  if (!token) return null
  const params = new URLSearchParams(loc.search)
  params.delete(kind)
  const rest = params.toString()
  history.replaceState(history.state, '', loc.pathname + (rest ? `?${rest}` : '') + loc.hash)
  return token
}
