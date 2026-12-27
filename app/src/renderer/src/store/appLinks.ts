import { create } from 'zustand'
import { APP_LINK_KINDS, parseAppLink, type AppLinkKind } from '../lib/appLinks'
import { takeSharedToken } from '../lib/sharedLink'

/** A link that has been opened and is still to be dealt with. */
export interface OpenedLink {
  /** Tells two openings of the same link apart. */
  id: number
  kind: AppLinkKind
  token: string
  /** The server it says it is of. Null in the web player: it came in the page's own address. */
  server: string | null
  /** In a browser: whether to go on here or in the installed app is still to be asked. */
  ask: boolean
}

interface AppLinksState {
  /** Kept in memory only, until there is a session to open it with. A newer one takes its place. */
  link: OpenedLink | null
  /** What the system handed to the app. False when it is not one of our links. */
  receive(url: unknown): boolean
  /** Web player: takes the link out of the page's address. `offerApp`: this is an ordinary browser tab. */
  takeFromAddress(offerApp: boolean): void
  goOnHere(): void
  /** Dealt with, unless another one has come meanwhile. */
  close(id: number): void
}

let last = 0

export const useAppLinks = create<AppLinksState>((set) => ({
  link: null,
  receive(url) {
    const link = parseAppLink(url)
    if (link) set({ link: { ...link, id: ++last, ask: false } })
    return link !== null
  },
  takeFromAddress(offerApp) {
    for (const kind of APP_LINK_KINDS) {
      const token = takeSharedToken(kind)
      // A playlist's own page has already offered the app: who comes from it chose the web.
      if (token) return set({ link: { id: ++last, kind, token, server: null, ask: offerApp && kind !== 'lista' } })
    }
  },
  goOnHere: () => set((s) => ({ link: s.link && { ...s.link, ask: false } })),
  close: (id) => set((s) => (s.link?.id === id ? { link: null } : s))
}))
