import { create } from 'zustand'

export type Route =
  | { name: 'home' }
  | { name: 'search'; q?: string }
  | { name: 'library'; tab?: LibraryTab }
  | { name: 'album'; id: string }
  | { name: 'artist'; id: string }
  | { name: 'artistSongs'; id: string }
  | { name: 'genre'; id: string }
  | { name: 'playlist'; id: string }
  | { name: 'openPlaylists' }
  | { name: 'mix'; id: string }
  | { name: 'liked' }
  | { name: 'added' }
  | { name: 'uploads' }
  | { name: 'downloads' }
  | { name: 'settings'; tab?: SettingsTab }
  | { name: 'equalizer' }
  | { name: 'stats' }
  | { name: 'friends' }
  | { name: 'profile'; id: string }
  | { name: 'chat'; id: string }
  | { name: 'privacy' }
  | { name: 'admin'; tab?: AdminTab }

/** The sections of the menu: what has no page above it to go back to. */
export function isRoot(route: Route): boolean {
  return route.name === 'home' || route.name === 'search' || route.name === 'library' || route.name === 'friends'
}

export type LibraryTab = 'playlists' | 'albums' | 'artists' | 'songs' | 'genres'
export type SettingsTab = 'playback' | 'look' | 'offline' | 'account' | 'connect' | 'help'
export type AdminTab = 'overview' | 'add' | 'jobs' | 'library' | 'uploads' | 'activity' | 'cleanup' | 'lyrics' | 'users' | 'backups' | 'diagnostics'

interface NavState {
  stack: Route[]
  index: number
  route: Route
  /** Identifier of each history entry, parallel to `stack`. */
  ids: number[]
  /** Identifier of the current entry: new on `go`, kept by back / forward / replace. */
  entryId: number
  go(route: Route): void
  replace(route: Route): void
  back(): void
  forward(): void
  canBack: boolean
  canForward: boolean
  reset(): void
}

const MAX = 50
const HOME: Route = { name: 'home' }

function sameRoute(a: Route, b: Route): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

let lastId = 0
const newId = (): number => ++lastId

function derive(stack: Route[], ids: number[], index: number): Pick<NavState, 'stack' | 'ids' | 'index' | 'route' | 'entryId' | 'canBack' | 'canForward'> {
  return { stack, ids, index, route: stack[index]!, entryId: ids[index]!, canBack: index > 0, canForward: index < stack.length - 1 }
}

export const useNav = create<NavState>((set, get) => ({
  ...derive([HOME], [newId()], 0),
  go(route) {
    const { stack, ids, index } = get()
    if (sameRoute(stack[index]!, route)) return
    const next = [...stack.slice(0, index + 1), route].slice(-MAX)
    set(derive(next, [...ids.slice(0, index + 1), newId()].slice(-MAX), next.length - 1))
  },
  replace(route) {
    const { stack, ids, index } = get()
    const next = [...stack]
    next[index] = route
    set(derive(next, ids, index))
  },
  back() {
    const { stack, ids, index } = get()
    if (index > 0) set(derive(stack, ids, index - 1))
  },
  forward() {
    const { stack, ids, index } = get()
    if (index < stack.length - 1) set(derive(stack, ids, index + 1))
  },
  reset() {
    set(derive([HOME], [newId()], 0))
  }
}))
