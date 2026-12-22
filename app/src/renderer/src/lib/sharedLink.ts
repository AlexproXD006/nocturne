/** A public playlist's page opens the web player as /app/?lista=<token>. */
const TOKEN = /^[A-Za-z0-9_-]{16,64}$/

/** The token in a location's query string, or null. */
export function sharedTokenOf(search: string): string | null {
  const token = new URLSearchParams(search).get('lista')
  return token && TOKEN.test(token) ? token : null
}

/** Reads the token once and removes it from the address bar, so a reload does not reopen the playlist. */
export function takeSharedToken(loc: Location = window.location, history: History = window.history): string | null {
  const token = sharedTokenOf(loc.search)
  if (!token) return null
  const params = new URLSearchParams(loc.search)
  params.delete('lista')
  const rest = params.toString()
  history.replaceState(history.state, '', loc.pathname + (rest ? `?${rest}` : '') + loc.hash)
  return token
}
