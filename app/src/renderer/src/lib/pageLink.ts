import type { Route } from '../store/nav'

/** Pages with an address of their own in the web player: /app/?ir=tu-musica, and /app/?chat=<id> from a notification. */
const PAGES: Record<string, Route> = { 'tu-musica': { name: 'uploads' } }
const PARAM = 'ir'
const CHAT = 'chat'

let wanted: Route | null = null

/** The page the web player was opened at, kept until there is a session to show it with. */
export const openingPage = {
  /** Takes it out of the address too, so a reload does not go back there. */
  readAddress(loc: Location = window.location, history: History = window.history): void {
    const params = new URLSearchParams(loc.search)
    const name = params.get(PARAM)
    const friend = params.get(CHAT)
    if (name === null && friend === null) return
    if (friend !== null) wanted = /^[A-Za-z0-9_-]{1,64}$/.test(friend) ? { name: 'chat', id: friend } : null
    else wanted = Object.hasOwn(PAGES, name!) ? PAGES[name!]! : null
    params.delete(PARAM)
    params.delete(CHAT)
    const rest = params.toString()
    history.replaceState(history.state, '', loc.pathname + (rest ? `?${rest}` : '') + loc.hash)
  },
  /** Nobody is signed in: whoever does it now may not be who was written to. */
  forgetChat(): void {
    if (wanted?.name === 'chat') wanted = null
  },
  take(): Route | null {
    const page = wanted
    wanted = null
    return page
  }
}
