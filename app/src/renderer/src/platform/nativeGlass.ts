/**
 * JS side of the app-local Capacitor plugin `NocturneGlass` (iOS: App/NocturneGlass.swift): the tab bar and the small
 * player drawn by the system with its own Liquid Glass, over the page. Only from iOS 26; before it the page draws them.
 */
export interface GlassTab {
  label: string
  /** Name of an SF Symbol. */
  symbol: string
  badge: number
}

export interface GlassPlayer {
  title: string
  subtitle: string
  cover?: string
  playing: boolean
  toggleLabel: string
  nextLabel: string
}

export interface GlassState {
  visible: boolean
  dark: boolean
  accent: number[]
  tabs: GlassTab[]
  /** -1: none of them. */
  selected: number
  player: GlassPlayer | null
}

export interface NocturneGlassPlugin {
  available(): Promise<{ available: boolean }>
  update(state: GlassState): Promise<void>
  addListener(event: 'tab', fn: (e: { index: number }) => void): Promise<unknown>
  addListener(event: 'player', fn: (e: { action: 'open' | 'toggle' | 'next' }) => void): Promise<unknown>
  addListener(event: 'height', fn: (e: { height: number }) => void): Promise<unknown>
}

export interface GlassEvents {
  onTab(index: number): void
  onPlayer(action: 'open' | 'toggle' | 'next'): void
  /** What the bars take at the bottom of the screen, safe area included (px). */
  onHeight(height: number): void
}

export interface NativeGlass {
  /** Null where the system has no Liquid Glass. */
  connect(events: GlassEvents): Promise<((state: GlassState) => void) | null>
}

export function createNativeGlass(box: Promise<{ plugin: NocturneGlassPlugin }>): NativeGlass {
  let events: GlassEvents | null = null
  // Asked as soon as the page loads, signed in or not: it also clears the bars that a previous load left there.
  // It stays in its box: a Capacitor plugin answers to any name, so a promise would take it for another promise.
  const found = box.then(async (it) => ((await it.plugin.available()).available ? it : null)).catch(() => null)
  // Once per page: signing in again only changes who hears them.
  let listening: Promise<unknown> | null = null
  const listen = (plugin: NocturneGlassPlugin): Promise<unknown> =>
    Promise.all([
      plugin.addListener('tab', (e) => events?.onTab(e.index)),
      plugin.addListener('player', (e) => events?.onPlayer(e.action)),
      plugin.addListener('height', (e) => events?.onHeight(e.height))
    ])
  return {
    async connect(to) {
      events = to
      try {
        const it = await found
        if (!it) return null
        const { plugin } = it
        await (listening ??= listen(plugin))
        return (state) => void plugin.update(state).catch(() => undefined)
      } catch {
        listening = null
        return null
      }
    }
  }
}
