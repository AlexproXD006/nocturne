import type { StoreApi } from 'zustand'
import type { TogetherReport, TogetherState, Track } from '../api/types'
import type { PlayerState } from '../store/player'
import { append, currentItem, type QueueContext, type QueueState } from './queue'

/**
 * Listening together: what the host's player tells the group, and how the player of a guest stays with it.
 * Times are in ms of the server's clock, positions in seconds.
 */

type Player = Pick<StoreApi<PlayerState>, 'getState' | 'subscribe'>

const ACTIVE = new Set(['playing', 'buffering', 'loading'])

// ---- The server's clock ---------------------------------------------------------------------------

const SAMPLE_LIFE_MS = 5 * 60_000

export interface ServerClock {
  /** An answer that carried the server's time: when it was asked for and when it came (local ms). */
  sample(server: number, sent: number, received: number): void
  now(): number
}

/** Estimates how far the server's clock is from ours. The quickest recent answer tells it best. */
export function createServerClock(local: () => number = Date.now): ServerClock {
  let samples: { offset: number; trip: number; at: number }[] = []
  return {
    sample(server, sent, received) {
      samples = samples.filter((s) => received - s.at < SAMPLE_LIFE_MS)
      samples.push({ offset: server - (sent + received) / 2, trip: received - sent, at: received })
    },
    now() {
      const best = samples.reduce<(typeof samples)[number] | null>((a, b) => (a && a.trip <= b.trip ? a : b), null)
      return local() + (best?.offset ?? 0)
    }
  }
}

/** Where the song of the group is at `now`. */
export function positionAt(state: Pick<TogetherState, 'positionMs' | 'playing' | 'at'>, now: number): number {
  return (state.positionMs + (state.playing ? Math.max(0, now - state.at) : 0)) / 1000
}

// ---- Drift ------------------------------------------------------------------------------------------

/** Closer than this nobody notices. */
export const NUDGE_S = 0.05
/** Beyond this it jumps: with a speed that can be changed the rest is made up for little by little. */
export const JUMP_RATE_S = 0.5
export const JUMP_S = 0.3
const NUDGE_MAX = 0.04
/** After a jump the player needs a moment before its position means anything. */
export const SETTLE_MS = 1500
/** Between two jumps; it doubles while they don't help, so that a slow connection is not made worse. */
export const COOLDOWN_MS = 4000
const MAX_DOUBLINGS = 4
const MAX_LEAD_S = 1.5

export interface DriftMemory {
  /** How late this player comes back from a jump: the next one lands that much ahead. */
  lead: number
  jumpedAt: number | null
  /** Jumps in a row that did not get it in time. */
  misses: number
  /** The last jump has not been measured yet. */
  unmeasured: boolean
}

export const noDrift: DriftMemory = { lead: 0, jumpedAt: null, misses: 0, unmeasured: false }

export interface DriftStep {
  memory: DriftMemory
  seek: number | null
  rate: number
}

/** What to do with a guest that is at `position` when the group is at `target`. */
export function driftStep(memory: DriftMemory, at: { position: number; target: number; now: number; canRate: boolean }): DriftStep {
  const { position, target, now, canRate } = at
  const since = memory.jumpedAt === null ? Infinity : now - memory.jumpedAt
  if (since < SETTLE_MS) return { memory, seek: null, rate: 1 }
  const drift = position - target
  const off = Math.abs(drift)
  let next = memory
  if (memory.unmeasured) next = { ...next, unmeasured: false, lead: Math.min(MAX_LEAD_S, Math.max(0, memory.lead - drift)) }
  const rate = canRate && off > NUDGE_S ? 1 - Math.sign(drift) * Math.min(NUDGE_MAX, off / 4) : 1
  if (off < (canRate ? JUMP_RATE_S : JUMP_S)) return { memory: next.misses ? { ...next, misses: 0 } : next, seek: null, rate }
  if (since < COOLDOWN_MS * 2 ** Math.min(Math.max(0, next.misses - 1), MAX_DOUBLINGS)) return { memory: next, seek: null, rate }
  return { memory: { ...next, jumpedAt: now, misses: next.misses + 1, unmeasured: true }, seek: target + next.lead, rate: 1 }
}

// ---- Host -------------------------------------------------------------------------------------------

/** A position this far from where the group thinks it is was a jump. */
const MOVED_MS = 250
const HEARTBEAT_MS = 10_000
/** Loading for longer than this, the others wait too. */
const STALL_MS = 1500

export interface HostDeps {
  player: Player
  /** Exact position of what sounds. */
  position(): number
  now(): number
  send(report: TogetherReport): Promise<void>
}

/** Tells the group what this player does: changes at once, and every few seconds that all goes on. Returns how to stop. */
export function startHosting({ player, position, now, send }: HostDeps): () => void {
  let last: TogetherReport | null = null
  let sending = false
  let again = false
  let stopped = false
  let stalled = false
  let stallTimer: ReturnType<typeof setTimeout> | null = null

  const look = (): TogetherReport => {
    const s = player.getState()
    const item = currentItem(s.queue)
    const sounding = s.status === 'playing' || s.status === 'buffering'
    return {
      trackId: item?.track.id ?? null,
      positionMs: item ? Math.max(0, Math.round((sounding ? position() : s.position) * 1000)) : 0,
      playing: item !== null && ACTIVE.has(s.status) && !stalled,
      at: Math.round(now())
    }
  }

  /** One at a time, or an old report could arrive after a newer one. */
  const tell = async (): Promise<void> => {
    if (sending) {
      again = true
      return
    }
    sending = true
    do {
      again = false
      last = look()
      await send(last).catch(() => undefined) // the next one carries it all
    } while (again && !stopped)
    sending = false
  }

  const check = (): void => {
    const { status } = player.getState()
    const waiting = status === 'loading' || status === 'buffering'
    if (!waiting) {
      if (stallTimer) clearTimeout(stallTimer)
      stallTimer = null
      stalled = false
    } else stallTimer ??= setTimeout(() => ((stalled = true), check()), STALL_MS)
    const seen = look()
    if (last && seen.trackId === last.trackId && seen.playing === last.playing) {
      // It stands still while it loads: that is not a jump.
      if (waiting && !stalled) return
      if (Math.abs(seen.positionMs - positionAt(last, seen.at) * 1000) < MOVED_MS) return
    }
    void tell()
  }

  const unsubscribe = player.subscribe(check)
  const beat = setInterval(() => void tell(), HEARTBEAT_MS)
  check()
  return () => {
    stopped = true
    unsubscribe()
    clearInterval(beat)
    if (stallTimer) clearTimeout(stallTimer)
  }
}

// ---- Guest ------------------------------------------------------------------------------------------

const TICK_MS = 1000
/** This close to its end, a song that stops has ended: nobody paused it. */
const END_S = 1.5

export interface GuestDeps {
  player: Player
  position(): number
  now(): number
  /** Whether the speed of what sounds can be changed right now. */
  canRate(): boolean
  setRate(rate: number): void
  /** What the queue says it plays from. */
  context: QueueContext
  /** Finds a song the server only knows by its id. */
  find(trackId: string): Promise<Track>
  /** The guest paused it here, or goes on. */
  onHeld(held: boolean): void
  /** The song of the group can't play here, or can again. */
  onMissing(missing: boolean): void
  /** The guest put something else on. */
  onTaken(): void
}

export interface Guest {
  update(state: TogetherState | null): void
  /** `restore`: gives back the queue they had, paused. */
  stop(restore: boolean): void
}

export function startFollowing(deps: GuestDeps): Guest {
  const { player } = deps
  const p = (): PlayerState => player.getState()
  let own: { queue: QueueState; position: number } = { queue: p().queue, position: p().position }
  let state: TogetherState | null = null
  /** The song of the group asked for last, and its entry in the queue once it is there. */
  let wanted: string | null = null
  let uid: string | null = null
  let held = false
  let napping = false
  let atEnd = false
  let drift = noDrift
  let acting = false
  let stopped = false

  /** What this does to the player is not something the guest did. */
  const act = (fn: () => void): void => {
    acting = true
    try {
      fn()
    } finally {
      acting = false
    }
  }
  const hold = (on: boolean): void => {
    if (held === on) return
    held = on
    deps.onHeld(on)
  }
  const pause = (): void => {
    if (ACTIVE.has(p().status) || p().interrupted) act(() => p().pause())
  }

  function put(track: Track): void {
    // "Stop when this song ends" was for the one before.
    if (napping || p().sleepAfterTrack) {
      napping = false
      hold(true)
    }
    drift = { ...noDrift, lead: drift.lead }
    atEnd = false
    act(() => {
      p().setSleepAfterTrack(false)
      void p().playTracks([track], 0, deps.context, { startAt: positionAt(state!, deps.now()), autoplay: state!.playing && !held })
    })
    uid = currentItem(p().queue)?.uid ?? null
  }

  async function change(next: TogetherState): Promise<void> {
    wanted = next.trackId
    let { track } = next
    if (!track && next.trackId.startsWith('yt:')) track = await deps.find(next.trackId).catch(() => null)
    // It took a while: the group may be on another one.
    if (stopped || state?.trackId !== next.trackId || wanted !== next.trackId) return
    deps.onMissing(!track)
    if (track) return put(track)
    uid = null
    pause()
  }

  function follow(): void {
    if (stopped) return
    if (!state) {
      wanted = null
      uid = null
      pause()
      return
    }
    if (state.trackId !== wanted) return void change(state)
    if (!uid || held) return
    const { status, duration, interrupted } = p()
    const target = positionAt(state, deps.now())
    if (!state.playing) {
      if (ACTIVE.has(status)) act(() => p().pause())
      if (Math.abs(p().position - target) > JUMP_S) act(() => p().seek(target))
      return
    }
    if (!ACTIVE.has(status)) {
      // A song that failed waits for the next one or for the guest, one cut off for the connection; at its end there
      // is nothing left to play.
      if (status === 'error' || interrupted || (duration > 0 && target >= duration - END_S)) return
      act(() => {
        p().seek(target)
        p().play()
      })
      return
    }
    if (status !== 'playing' || (duration > 0 && target >= duration - END_S)) return
    const step = driftStep(drift, { position: deps.position(), target, now: deps.now(), canRate: deps.canRate() })
    drift = step.memory
    deps.setRate(step.rate)
    if (step.seek !== null) act(() => p().seek(step.seek!))
  }

  const unsubscribe = player.subscribe((s, prev) => {
    if (acting || stopped) return
    const started = !ACTIVE.has(prev.status) && ACTIVE.has(s.status)
    if (uid === null) {
      // Nothing of the group is on: whatever starts here, they started it.
      if (started) deps.onTaken()
      return
    }
    if (currentItem(s.queue)?.uid !== uid) return deps.onTaken()
    if (s.queue.items.length > 1) {
      // Songs they add are for later, for their own queue.
      own = { ...own, queue: append(own.queue, s.queue.items.filter((it) => it.uid !== uid).map((it) => it.track)) }
      act(() => p().clearUpcoming())
    }
    if (s.duration > 0 && s.position >= s.duration - END_S) atEnd = true
    // When it ends it goes back to the beginning, and only then stops.
    else if (s.status === 'playing' && s.position > END_S) atEnd = false
    if (prev.sleepAfterTrack && !s.sleepAfterTrack && atEnd) napping = true
    if (started && held) hold(false)
    else if (ACTIVE.has(prev.status) && s.status === 'paused' && !s.interrupted && (!atEnd || napping || s.sleepAfterTrack)) hold(true)
  })
  const timer = setInterval(follow, TICK_MS)

  pause()
  // Repeating one song of the group would keep the guest behind.
  act(() => p().setRepeat('off'))

  return {
    update(next) {
      // The host jumped: this one goes there at once, however recent its last jump is.
      const now = deps.now()
      if (state && next?.trackId === state.trackId && Math.abs(positionAt(next, now) - positionAt(state, now)) > JUMP_S) {
        drift = { ...noDrift, lead: drift.lead }
      }
      state = next
      follow()
    },
    stop(restore) {
      if (stopped) return
      stopped = true
      unsubscribe()
      clearInterval(timer)
      deps.setRate(1)
      if (restore) p().restoreQueue(own.queue, own.position)
      else p().setRepeat(own.queue.repeat)
    }
  }
}
