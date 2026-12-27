import { create, type StoreApi, type UseBoundStore } from 'zustand'
import type { ConnectStoreState } from './connect'
import type { PlayerState } from './player'
import type { ToastAction } from './ui'
import type { Person, TogetherEvent, TogetherOverview, TogetherReport, TogetherRoom, Track } from '../api/types'
import { t } from '../i18n'
import { createServerClock, startFollowing, startHosting, type Guest } from '../player/together'

/** Minimal API surface (keeps tests independent of ApiClient). */
export interface TogetherApi {
  together(): Promise<TogetherOverview>
  createTogether(): Promise<TogetherRoom>
  joinTogether(code: string): Promise<TogetherRoom>
  leaveTogether(code: string): Promise<void>
  reportTogether(code: string, state: TogetherReport): Promise<void>
  suggestTogether(code: string, trackId: string): Promise<void>
  togetherEventsUrl(code: string): Promise<string>
  track(id: string): Promise<Track>
}

export interface TogetherDeps {
  api: TogetherApi
  player: Pick<StoreApi<PlayerState>, 'getState' | 'subscribe'>
  connect: Pick<StoreApi<ConnectStoreState>, 'getState' | 'subscribe'>
  /** Exact position of what sounds here. */
  position(): number
  canRate(): boolean
  setRate(rate: number): void
  notify(message: string, tone?: 'info' | 'error', opts?: { action?: ToastAction }): void
  /** Injectable for tests; defaults to the global EventSource. */
  makeEventSource?: (url: string) => EventSource
  now?: () => number
}

export interface Suggestion {
  id: number
  track: Track
  person: Person
}

export interface TogetherStoreState {
  /** The group this device is in, null when none. */
  room: TogetherRoom | null
  /** Guest: paused here while the group goes on. */
  held: boolean
  /** Guest: the song that is on can't be played here. */
  missing: boolean
  /** Host: songs the guests asked for, the latest first. */
  suggestions: Suggestion[]
  /** The dialog is open. */
  open: boolean
  show(): void
  hide(): void
  /** Opens my group, or goes back to the one I have. Rejects when the server refuses. */
  host(): Promise<void>
  join(code: string): Promise<void>
  /** The host leaving ends it for everybody. */
  leave(): void
  /** Lets go without telling the server, which no longer knows this account. */
  drop(): void
  suggest(track: Track): Promise<void>
  /** Takes a song out of the suggestions, putting it next with `play`. */
  answer(id: number, play: boolean): void
}

const RETRY_MS = 3000
/** Without a word from the server for this long, the group is given up. */
const LOST_MS = 5 * 60_000
/** The clocks are compared a few times to begin with, and then now and then. */
const FIRST_PROBES = 3
const PROBE_MS = 60_000
/** A stream can die without a word. A guest hears of the host every few seconds; a host only when something happens. */
const SILENT_MS = { guest: 45_000, host: 10 * 60_000 }
const SUGGESTIONS_KEPT = 10

export function createTogetherStore(deps: TogetherDeps): UseBoundStore<StoreApi<TogetherStoreState>> {
  const now = deps.now ?? Date.now
  const makeES = deps.makeEventSource ?? ((url: string) => new EventSource(url))
  const { api } = deps

  let clock = createServerClock(now)
  /** Grows with each group entered or left: answers that come late belong to an earlier one. */
  let visit = 0
  let es: EventSource | null = null
  let retry: ReturnType<typeof setTimeout> | null = null
  let probe: ReturnType<typeof setInterval> | null = null
  let lostSince: number | null = null
  let heardAt = 0
  let stopHosting: (() => void) | null = null
  let guest: Guest | null = null
  let lastSuggestion = 0

  /** Asks for something that carries the server's clock, and learns from it. */
  async function timed<T extends { now: number }>(ask: () => Promise<T>): Promise<T> {
    const sent = now()
    const answer = await ask()
    clock.sample(answer.now, sent, now())
    return answer
  }

  const isGone = (err: unknown): boolean => (err as { status?: number }).status === 404

  /** Ends it on this device. */
  function quit(restore = true): void {
    visit++
    es?.close()
    es = null
    if (retry) clearTimeout(retry)
    retry = null
    if (probe) clearInterval(probe)
    probe = null
    lostSince = null
    stopHosting?.()
    stopHosting = null
    const g = guest
    guest = null
    // First: the queue that comes back is theirs, to be remembered between runs again.
    store.setState({ room: null, held: false, missing: false, suggestions: [] })
    g?.stop(restore)
  }

  function lose(message: string): void {
    quit()
    deps.notify(message)
  }

  /** Leaves on purpose, or for something they did. */
  function abandon(restore: boolean): void {
    const code = store.getState().room?.code
    if (!code) return
    quit(restore)
    void api.leaveTogether(code).catch(() => undefined) // without its stream the server lets go by itself
  }

  function onEvent(e: TogetherEvent): void {
    switch (e.type) {
      case 'room':
        store.setState({ room: e.room })
        guest?.update(e.room.state)
        return
      case 'state':
        guest?.update(e.state)
        return
      case 'suggest':
        void onSuggestion(e.trackId, e.track, e.person)
        return
      case 'end': {
        const name = store.getState().room?.host.name ?? ''
        const mine = stopHosting !== null
        lose(e.reason === 'moved' ? t('together.moved') : mine || e.reason !== 'host' ? t('together.over') : t('together.hostEnded', { name }))
      }
    }
  }

  async function onSuggestion(trackId: string, known: Track | null, person: Person): Promise<void> {
    const here = visit
    const track = known ?? (await api.track(trackId).catch(() => null))
    if (!track || here !== visit) return
    const id = ++lastSuggestion
    store.setState((s) => ({ suggestions: [{ id, track, person }, ...s.suggestions].slice(0, SUGGESTIONS_KEPT) }))
    deps.notify(t('together.suggested', { name: person.name, title: track.title }), 'info', {
      action: { label: t('tl.playNext'), run: () => store.getState().answer(id, true) }
    })
  }

  async function listen(code: string): Promise<void> {
    const here = visit
    let source: EventSource
    try {
      const url = await api.togetherEventsUrl(code)
      if (here !== visit) return
      source = es = makeES(url)
      heardAt = now()
    } catch {
      if (here === visit) comeBack(code)
      return
    }
    source.onmessage = (m: MessageEvent): void => {
      if (es !== source) return
      lostSince = null
      heardAt = now()
      let event: TogetherEvent
      try {
        event = JSON.parse(m.data as string) as TogetherEvent
      } catch {
        return
      }
      onEvent(event)
    }
    source.onerror = (): void => {
      // Always from the start: the server may have let us go meanwhile, and the address carries a key that expires.
      if (es !== source) return
      source.close()
      es = null
      comeBack(code)
    }
  }

  /** The stream was cut: asks to be let in again, for as long as it makes sense. */
  function comeBack(code: string): void {
    if (retry) return
    const here = visit
    lostSince ??= now()
    retry = setTimeout(async () => {
      retry = null
      try {
        const hosting = stopHosting !== null
        const found = hosting ? (await timed(() => api.together())).room : await timed(() => api.joinTogether(code))
        if (here !== visit) return
        if (found?.code !== code) return lose(t('together.over'))
        void listen(code)
      } catch (err) {
        if (here !== visit) return
        if (isGone(err)) lose(t('together.over'))
        else if (now() - (lostSince ?? now()) >= LOST_MS) lose(t('together.lost'))
        else comeBack(code)
      }
    }, RETRY_MS)
  }

  async function compareClocks(): Promise<void> {
    const here = visit
    for (let i = 0; i < FIRST_PROBES && here === visit; i++) await timed(() => api.together()).catch(() => undefined)
  }

  function enter(room: TogetherRoom): void {
    const { code } = room
    store.setState({ room, held: false, missing: false, suggestions: [] })
    if (room.me === 'host') {
      stopHosting = startHosting({
        player: deps.player,
        position: deps.position,
        now: clock.now,
        send: async (report) => {
          const here = visit
          const session = deps.connect.getState().selfId
          try {
            await api.reportTogether(code, session ? { ...report, session } : report)
          } catch (err) {
            // `track_not_found` is about the song.
            if (here === visit && isGone(err) && (err as { serverCode?: string }).serverCode === 'together_ended') lose(t('together.over'))
          }
        }
      })
    } else {
      guest = startFollowing({
        player: deps.player,
        position: deps.position,
        now: clock.now,
        canRate: deps.canRate,
        setRate: deps.setRate,
        context: { type: 'tracks', id: `together:${code}`, name: t('together.with', { name: room.host.name }) },
        find: (id) => api.track(id),
        onHeld: (held) => store.setState({ held }),
        onMissing: (missing) => store.setState({ missing }),
        onTaken: () => {
          abandon(false)
          deps.notify(t('together.youLeft'))
        }
      })
      guest.update(room.state)
    }
    void listen(code)
    void compareClocks()
    probe = setInterval(() => {
      void timed(() => api.together()).catch(() => undefined)
      if (!es || now() - heardAt < SILENT_MS[room.me]) return
      es.close()
      es = null
      void listen(code)
    }, PROBE_MS)
  }

  /** A device that controls another one has nothing of its own to share or to follow with. */
  async function go(ask: () => Promise<TogetherRoom>): Promise<void> {
    const other = deps.connect.getState().remote
    if (other) throw new Error(t('together.controlling', { name: other.name }))
    const here = visit
    const nextClock = createServerClock(now)
    const sent = now()
    const room = await ask()
    nextClock.sample(room.now, sent, now())
    // Left, joined another or signed out while it was asking.
    if (here !== visit) return
    quit()
    clock = nextClock
    enter(room)
  }

  const store = create<TogetherStoreState>((set, get) => ({
    room: null,
    held: false,
    missing: false,
    suggestions: [],
    open: false,

    show: () => set({ open: true }),
    hide: () => set({ open: false }),

    host: () => go(() => api.createTogether()),
    async join(code) {
      if (get().room?.code !== code) await go(() => api.joinTogether(code))
    },

    leave: () => abandon(true),
    drop() {
      quit()
      set({ open: false })
    },

    async suggest(track) {
      const { room } = get()
      if (!room) return
      await api.suggestTogether(room.code, track.id)
    },

    answer(id, play) {
      const found = get().suggestions.find((s) => s.id === id)
      if (!found) return
      set({ suggestions: get().suggestions.filter((s) => s.id !== id) })
      if (play) deps.player.getState().addNext([found.track])
    }
  }))

  deps.connect.subscribe((s, prev) => {
    if (!s.controlling || prev.controlling || !store.getState().room) return
    abandon(true)
    deps.notify(t('together.leftToControl'))
  })

  return store
}
