import { create, type StoreApi, type UseBoundStore } from 'zustand'
import type { StreamInfo, Track, TrackSound } from '../api/types'
import { describeError } from '../api/errors'
import { planMix, type MixPlan } from '../player/automix'
import * as Q from '../player/queue'
import { newPlayId, PERSIST_EVERY_S } from '../lib/playQueue'
import type { NativePlayer, NativePlayerEvent, NativeQueueItem, NativeSnapshot } from '../platform/nativePlayerTypes'
import { artistNames } from '../lib/format'
import { pickImage } from '../lib/url'
import { queueFromSaved, serializeSession, type SavedSession } from '../lib/playerSession'

/** The subset of AudioEngine the store relies on (lets tests use a fake). */
export interface PlaybackEngine {
  load(key: string, url: string, opts?: { autoplay?: boolean; startAt?: number; gain?: number }): void
  preload(key: string, url: string): void
  hasPreloaded(key: string): boolean
  crossfadeTo(key: string, url: string, seconds: number, opts?: { gain?: number; plan?: MixPlan }): void
  /** Level (dB) of the song that is sounding; the native player does its own. */
  setGain?(gainDb: number): void
  play(): Promise<void>
  pause(): Promise<void>
  seek(seconds: number): void
  setVolume(v: number): void
  stop(): void
  /** Key of the loaded track; engines that cannot tell leave it out (Android keeps its own queue). */
  readonly currentKey?: string | null
  readonly currentTime: number
  readonly duration: number
  readonly isTransitioning: boolean
  readonly reactive: boolean
}

export type PlayerStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'error'

export interface PlayerState {
  queue: Q.QueueState
  status: PlayerStatus
  position: number
  duration: number
  volume: number
  muted: boolean
  error: string | null
  reactive: boolean
  /** Sleep timer "End of track": playback pauses (instead of advancing) when the current track ends. */
  sleepAfterTrack: boolean
  /** What was playing when the connection cut it off; `at` is when. Never saved between runs. */
  interrupted: { uid: string; position: number; at: number } | null

  /** `startAt` (seconds) and `autoplay: false` are for the first song. */
  playTracks(tracks: Track[], startIndex?: number, context?: Q.QueueContext | null, opts?: { shuffle?: boolean; startAt?: number; autoplay?: boolean }): Promise<void>
  /** Puts back a queue that was set aside, paused where it was. */
  restoreQueue(queue: Q.QueueState, position: number): void
  playItem(uid: string): Promise<void>
  toggle(): void
  play(): void
  pause(): void
  next(): Promise<void>
  previous(): Promise<void>
  seek(seconds: number): void
  setVolume(v: number): void
  toggleMute(): void
  setShuffle(on: boolean): void
  cycleRepeat(): void
  setRepeat(mode: Q.RepeatMode): void
  addNext(tracks: Track[]): void
  addToQueue(tracks: Track[]): void
  /** Completes the current context with the songs of `tracks` it lacks (see `extendContext` in the queue). */
  extendContext(tracks: Track[], context: Q.QueueContext): void
  removeFromQueue(uid: string): void
  moveInQueue(from: number, to: number): void
  clearUpcoming(): void
  /** Empties "Next in queue" (the user queue). */
  clearUserQueue(): void
  /** Empties "Next from <context>", keeping the user queue. */
  clearContextUpcoming(): void
  /** Reorders within one upcoming section (indices inside that section). */
  moveInSection(section: Q.QueueSection, from: number, to: number): void
  /** Newer data of songs already in the queue (cover links expire). Order, position and playback stay as they are. */
  refreshTracks(fresh: Track[]): void
  /** Arms/disarms "pause when the current track ends" (sleep timer). */
  setSleepAfterTrack(on: boolean): void
  /** Empties the Autoplay section of the queue. */
  clearAutoplay(): void
  stop(): void
  /** The "same volume" setting changed. */
  relevel(): void
  /** Decibels that level the song that is sounding (0 with levelling off). */
  levelDb(): number
  /** Intent to play (hover / press): resolve the stream and start buffering its first bytes. Best effort. */
  warm(trackId: string): void
  /** The connection is back: carries on with what it cut off, unless that was too long ago. */
  resumeInterrupted(): void
}

export interface PlayerDeps {
  createEngine(events: {
    onTime(c: number, d: number): void
    onPlaying(): void
    onPause(): void
    onWaiting(): void
    onEnded(): void
    onError(message: string): void
    onReactiveChange(reactive: boolean): void
  }): PlaybackEngine
  /** `force`: bypass local copies and caches (a retry after a playback error). */
  resolveStream(trackId: string, force?: boolean): Promise<StreamInfo>
  /** False when the track cannot play right now (offline and not stored): the queue skips it. */
  isPlayable?(trackId: string): boolean
  /** A track started playing (offline cache bookkeeping). */
  onTrackStarted?(track: Track): void
  /** Called when nothing in the queue can play offline. */
  onNothingPlayable?(): void
  /** True when an error from `resolveStream` means the server cannot be reached. */
  isConnectionError?(err: unknown): boolean
  online?(): boolean
  /** The connection cut playback off; called once per cut. */
  onInterrupted?(): void
  reportPlayed?(trackId: string, seconds: number, meta?: { playId: string; at: string; dur: number }): void
  /** Persists the listen in progress (~every 15 s) so it survives the app being killed. */
  persistListen?(listen: { playId: string; trackId: string; seconds: number; at: string; dur: number }): void
  /** The listen ended without counting as a play: forget its persisted entry. */
  dropListen?(playId: string): void
  getCrossfade(): number
  /** "Same volume for every song" setting. */
  getLevelling?(): boolean
  /** "Automatic mix" setting; it takes over from the crossfade when it's known how both songs sound. */
  getAutomix?(): boolean
  /** Android: warm a track natively (first bytes into the Media3 cache) when the user shows intent to play it. */
  prefetchNative?(trackId: string): void
  /**
   * Android: the Media3 service plays the queue (and reports plays itself). The store keeps the queue
   * model and mirrors the service's state; crossfade is not applied on this path.
   */
  native?: NativePlayer
  /** Called with every position/duration the native service reports (keeps the engine facade in sync). */
  onNativeTime?(position: number, duration: number): void
  /** Called when the service starts/stops actually playing (drives the local interpolated clock). */
  onNativePlaying?(playing: boolean): void
  /** The store has just taken what the service was doing: at start-up and every time the app comes back to the screen. */
  onNativeSynced?(): void
  /** "Autoplay similar songs" setting. Autoplay is off when this is missing. */
  getAutoplay?(): boolean
  /** Library songs similar to `seedId`, skipping `exclude`. Rejections are ignored (Autoplay is best effort). */
  fetchAutoplay?(seedId: string, exclude: string[]): Promise<Track[]>
  /** The session remembered from the previous run (queue, index, position); restored paused, never auto-played. */
  loadSession?(): SavedSession | null
  /** Persists the session (null forgets it). Called on queue/state changes and about every 5 s while playing. */
  saveSession?(session: SavedSession | null): void
  initialVolume?: number
  initialMuted?: boolean
  onVolumeChange?(volume: number, muted: boolean): void
  onError?(message: string): void
  now?: () => number
  rng?: Q.Rng
}

const PRELOAD_WINDOW = 45
const URL_SAFETY_MS = 60_000
/** The start of a mix is timed from this long before it. */
const MIX_AHEAD_S = 1.5
/** Later than this it is no longer in time. */
const MIX_LATE_S = 0.4
const RESTART_THRESHOLD = 3
/** Ids sent as `exclude` to the radio endpoint (most recent queue entries). */
const AUTOPLAY_EXCLUDE = 100
/** How often the session (queue position) is written while playing. */
const PERSIST_SESSION_MS = 5000
/** A song cut off longer ago than this does not start again by itself. */
const RESUME_WINDOW_MS = 10 * 60_000
/** Songs given up on in a row before the queue stops. */
const MAX_FAILURES = 5

/** The queue as sent to the native service. */
export function toNativeItems(q: Q.QueueState): NativeQueueItem[] {
  const places = q.ordered && new Map(q.ordered.map((it, i) => [it.uid, i]))
  return q.items.map((it) => ({
    uid: it.uid,
    trackId: it.track.id,
    title: it.track.title,
    artist: artistNames(it.track.artists),
    album: it.track.album?.title ?? '',
    artworkUrl: pickImage(it.track.artwork, 512) ?? '',
    duration: it.track.duration,
    ...(it.track.sound && {
      mix: { sound: it.track.sound, albumId: it.track.album?.id, trackNumber: it.track.trackNumber, discNumber: it.track.discNumber }
    }),
    ...(it.queued && { queued: true }),
    ...(it.autoplay && { autoplay: true }),
    ...(places?.has(it.uid) && { place: places.get(it.uid) })
  }))
}

/** Rebuilds a Track from a native queue entry (the full JSON when native has it, else the basics). */
export function trackFromNative(it: NativeSnapshot['items'][number]): Track {
  const raw = it.track as Partial<Track> | undefined
  if (raw && typeof raw === 'object' && typeof raw.id === 'string' && Array.isArray(raw.artists)) return raw as Track
  return {
    id: it.trackId,
    title: it.title,
    artists: it.artist ? it.artist.split(', ').map((name) => ({ id: '', name })) : [],
    album: it.album ? { id: '', title: it.album } : null,
    duration: it.duration,
    artwork: it.artworkUrl ? [{ url: it.artworkUrl }] : []
  }
}

/** Structural sharing: a track the queue already holds keeps its object (and artwork array) so views don't re-render or reload covers. */
export function keepTrack(q: Q.QueueState, next: Track): Track {
  const old = q.items.find((it) => it.track.id === next.id)?.track
  if (!old) return next
  const oa = old.artwork ?? []
  const na = next.artwork ?? []
  if (oa.length > na.length) return old // native only knew the basics
  const same = oa.length === na.length && oa.every((im, i) => im.url === na[i]!.url)
  return same ? { ...next, artwork: oa } : next
}

/**
 * The native queue as the app understands it. What it still has of `cur` (WebView recreated, songs added or
 * shuffled from another device) keeps its data; the parts of the queue come from native.
 */
export function queueFromNative(cur: Q.QueueState, snap: NativeSnapshot): Q.QueueState {
  const mine = new Map(cur.items.map((it) => [it.uid, it]))
  const known = snap.items.some((it) => mine.has(it.uid))
  const items = snap.items.map((it): Q.QueueItem => {
    const old = mine.get(it.uid)
    const queued = it.queued ?? (old?.queued === true)
    const autoplay = it.autoplay ?? (old?.autoplay === true)
    return { uid: it.uid, track: old?.track ?? keepTrack(cur, trackFromNative(it)), ...(queued && { queued }), ...(autoplay && { autoplay }) }
  })
  const context = items.filter((it) => !it.queued && !it.autoplay)
  const places = new Map(snap.items.map((it) => [it.uid, it.place]))
  const placed = context.length > 0 && context.every((it) => places.get(it.uid) !== undefined)
  return {
    items,
    index: Math.min(Math.max(0, snap.index), items.length - 1),
    repeat: snap.repeat,
    shuffle: snap.shuffle,
    ordered: !snap.shuffle ? null : placed ? [...context].sort((a, b) => places.get(a.uid)! - places.get(b.uid)!) : known ? (cur.ordered ?? context) : context,
    context: (snap.context as Q.QueueContext | undefined) ?? (snap.contextName ? { type: 'tracks', name: snap.contextName } : known ? cur.context : null)
  }
}

const uidSig = (q: Q.QueueState): string => q.items.map((it) => it.uid).join(',')

export function createPlayerStore(deps: PlayerDeps): UseBoundStore<StoreApi<PlayerState>> {
  const now = deps.now ?? Date.now
  const streams = new Map<string, { url: string; expiresAt: number }>()
  const retried = new Set<string>()
  /** How songs sound, fresher than what the queue remembers. */
  const sounds = new Map<string, TrackSound>()
  let failures = 0
  /** The current cut has already been told to the user. */
  let announced = false
  let played = { uid: '', trackId: '', seconds: 0, last: 0, reported: false, dur: 0, playId: '', at: '', persisted: 0 }
  const newListen = (uid: string, trackId: string, last: number, dur: number): typeof played => ({
    uid, trackId, seconds: 0, last, reported: false, dur, playId: newPlayId(), at: new Date(now()).toISOString(), persisted: 0
  })

  async function resolveUrl(trackId: string, force = false): Promise<string> {
    const cached = streams.get(trackId)
    if (!force && cached && cached.expiresAt - URL_SAFETY_MS > now()) return cached.url
    const info = force ? await deps.resolveStream(trackId, true) : await deps.resolveStream(trackId)
    if (info.sound) sounds.set(trackId, info.sound)
    const parsed = Date.parse(info.expiresAt)
    streams.set(trackId, { url: info.url, expiresAt: Number.isFinite(parsed) ? parsed : now() + 5 * 60_000 })
    if (streams.size > 64) streams.delete(streams.keys().next().value as string)
    return info.url
  }

  const soundOf = (track: Track): TrackSound | undefined => sounds.get(track.id) ?? track.sound
  const gainOf = (track: Track): number | undefined => (deps.getLevelling?.() ? soundOf(track)?.gain : undefined)

  /** The listen being left did not count (or already went out): its persisted entry is not needed. */
  function forgetListen(): void {
    if (played.playId && !played.reported) {
      try {
        deps.dropListen?.(played.playId)
      } catch {
        /* best effort */
      }
    }
  }

  /**
   * Reports the play once, with the real listened seconds. Called when a track is left (skip, end,
   * crossfade, repeat-one loop, stop, page close), never mid-track, so minutes are not undercounted.
   * A play counts after 30 s or half the track.
   */
  function reportIfListened(): void {
    const p = played
    if (deps.native || !p.trackId || p.reported || !deps.reportPlayed) return
    const dur = p.dur
    if (p.seconds >= 30 || (dur > 0 && p.seconds >= dur * 0.5)) {
      p.reported = true
      try {
        deps.reportPlayed(p.trackId, p.seconds, { playId: p.playId, at: p.at, dur })
      } catch {
        /* best effort */
      }
    }
  }

  function trackPlayback(c: number): void {
    const item = Q.currentItem(store.getState().queue)
    if (!item) return
    if (played.uid !== item.uid) {
      forgetListen()
      played = newListen(item.uid, item.track.id, c, item.track.duration)
    }
    const delta = c - played.last
    if (delta > 0 && delta < 2) played.seconds += delta
    played.last = c
    if (played.seconds - played.persisted >= PERSIST_EVERY_S && !played.reported) {
      played.persisted = played.seconds
      try {
        deps.persistListen?.({ playId: played.playId, trackId: played.trackId, seconds: Math.round(played.seconds), at: played.at, dur: played.dur })
      } catch {
        /* best effort */
      }
    }
  }

  let preloadingKey: string | null = null
  let warmingId: string | null = null

  async function maybePreload(c: number, d: number): Promise<void> {
    const { queue } = store.getState()
    const next = Q.peekNext(queue)
    if (!next || d <= 0 || d - c > PRELOAD_WINDOW) return
    if (engine.hasPreloaded(next.uid) || preloadingKey === next.uid) return
    preloadingKey = next.uid
    try {
      engine.preload(next.uid, await resolveUrl(next.track.id))
    } catch {
      /* it will be resolved again when it starts */
    } finally {
      preloadingKey = null
    }
  }

  /** The mix into the next song, or null when it isn't wanted or possible. */
  function automixPlan(): MixPlan | null {
    const { queue } = store.getState()
    const from = Q.currentItem(queue)?.track
    const to = Q.peekNext(queue)?.track
    if (!from || !to || !deps.getAutomix?.()) return null
    // An album played in order already flows as its author wanted.
    const { album, trackNumber, discNumber } = from
    if (album && album.id === to.album?.id && trackNumber && to.trackNumber === trackNumber + 1 && discNumber === to.discNumber) return null
    return planMix(soundOf(from), soundOf(to))
  }

  let mixTimer: ReturnType<typeof setTimeout> | null = null
  /** Starts the mix at its exact moment: the time updates are too far apart for it. */
  function scheduleMix(plan: MixPlan, c: number, d: number): void {
    if (mixTimer || c < plan.at - MIX_AHEAD_S || c > plan.at + MIX_LATE_S) return
    const uid = Q.currentItem(store.getState().queue)?.uid
    mixTimer = setTimeout(() => {
      mixTimer = null
      // Skipped, paused or moved in the meantime.
      if (Q.currentItem(store.getState().queue)?.uid !== uid || Math.abs(engine.currentTime - plan.at) > MIX_LATE_S) return
      void crossfade(plan.seconds, d, plan)
    }, Math.max(0, plan.at - engine.currentTime) * 1000)
  }

  async function maybeCrossfade(c: number, d: number): Promise<void> {
    const plan = automixPlan()
    if (plan) return scheduleMix(plan, c, d)
    const fade = deps.getCrossfade()
    if (fade > 0 && d - c <= fade) await crossfade(fade, d)
  }

  let crossfading = false
  async function crossfade(fade: number, d: number, plan?: MixPlan): Promise<void> {
    const { queue, status } = store.getState()
    if (crossfading || engine.isTransitioning || status !== 'playing' || store.getState().sleepAfterTrack) return
    if (queue.repeat === 'one' || d <= fade * 2) return
    const nextQ = Q.advance(queue, true)
    const item = nextQ && Q.currentItem(nextQ)
    if (!nextQ || !item) return
    crossfading = true
    try {
      const url = await resolveUrl(item.track.id)
      reportIfListened()
      store.setState({ queue: nextQ, position: 0, duration: item.track.duration, error: null })
      engine.crossfadeTo(item.uid, url, fade, { gain: gainOf(item.track), plan })
    } catch (err) {
      deps.onError?.(describeError(err))
    } finally {
      crossfading = false
    }
  }

  const native = deps.native ?? null
  /** Signature of the queue last sent to (or received from) the native service. */
  let nativeSig = ''
  let lastTimeSet = 0
  const engine = deps.createEngine({
    onTime(c, d) {
      trackPlayback(c)
      const s = store.getState()
      if (Math.abs(c - s.position) >= 0.25 || d !== s.duration || now() - lastTimeSet > 500) {
        lastTimeSet = now()
        store.setState({ position: c, duration: d || s.duration })
      }
      void maybePreload(c, d)
      void maybeCrossfade(c, d)
    },
    onPlaying() {
      const item = Q.currentItem(store.getState().queue)
      if (item) retried.delete(item.uid)
      failures = 0
      store.setState({ status: 'playing', error: null, interrupted: null })
    },
    onPause() {
      if (store.getState().status !== 'loading') store.setState({ status: 'paused' })
    },
    onWaiting() {
      store.setState({ status: 'buffering' })
    },
    onEnded() {
      void handleEnded()
    },
    onError(message) {
      void handleError(message)
    },
    onReactiveChange(reactive) {
      store.setState({ reactive })
    }
  })

  let autoplayBusy = false
  /**
   * Autoplay: when the context and the user queue are exhausted (current is the last item, repeat off),
   * appends similar songs from the library to the queue. Resolves true when songs were added.
   */
  async function ensureAutoplay(): Promise<boolean> {
    const s0 = store.getState()
    const cur = Q.currentItem(s0.queue)
    if (!deps.fetchAutoplay || !deps.getAutoplay?.() || autoplayBusy || !cur) return false
    if (s0.queue.repeat !== 'off' || !Q.isAtEnd(s0.queue)) return false
    autoplayBusy = true
    try {
      const exclude = s0.queue.items.slice(-AUTOPLAY_EXCLUDE).map((it) => it.track.id)
      const tracks = await deps.fetchAutoplay(cur.track.id, exclude)
      const q = store.getState().queue
      // The queue changed while we were asking (new context, skip, user added songs): drop the result.
      if (Q.currentItem(q)?.uid !== cur.uid || q.repeat !== 'off' || !Q.isAtEnd(q)) return false
      const next = Q.appendAutoplay(q, tracks)
      if (next === q) return false
      store.setState({ queue: next })
      return true
    } catch {
      return false
    } finally {
      autoplayBusy = false
    }
  }

  /** The first track from the current one onwards that can play now, as a queue; null when none can. */
  function firstPlayable(q: Q.QueueState): Q.QueueState | null {
    let cur: Q.QueueState = q
    for (let i = 0; i < q.items.length; i++) {
      const it = Q.currentItem(cur)
      if (!it) return null
      if (!deps.isPlayable || deps.isPlayable(it.track.id)) return cur
      const next = Q.advance(cur, true)
      if (!next || next.index === cur.index) return null
      cur = next
    }
    return null
  }

  /** Keeps the song and position, to be picked up when the connection is back. */
  function interrupt(uid: string, position: number, resume: boolean): void {
    const prev = store.getState().interrupted
    // An automatic attempt that fails again does not stretch the resume window.
    const at = resume && prev?.uid === uid ? prev.at : now()
    retried.delete(uid)
    store.setState({ status: 'paused', position, error: null, interrupted: { uid, position, at } })
  }

  function announceInterrupted(): void {
    if (announced) return
    announced = true
    deps.onInterrupted?.()
  }

  /** Times playback was started in this run (a late answer from native must not override it). */
  let starts = 0
  async function startCurrent(opts: { autoplay?: boolean; startAt?: number; forceUrl?: boolean; resume?: boolean } = {}): Promise<void> {
    starts++
    const item = Q.currentItem(store.getState().queue)
    if (!item) {
      engine.stop()
      store.setState({ status: 'idle', position: 0, duration: 0 })
      return
    }
    reportIfListened()
    // Offline: skip what is not stored and keep going with what is.
    if (deps.isPlayable && !deps.isPlayable(item.track.id)) {
      const q = firstPlayable(store.getState().queue)
      if (!q) {
        const { status } = store.getState()
        const sounding = announced || status === 'playing' || status === 'buffering' || status === 'loading'
        const wanted = opts.autoplay !== false
        engine.stop()
        if (wanted) interrupt(item.uid, opts.startAt ?? 0, opts.resume === true)
        else store.setState({ status: 'paused', position: opts.startAt ?? 0, error: null, interrupted: null })
        if (wanted && sounding) announceInterrupted()
        else deps.onNothingPlayable?.()
        return
      }
      store.setState({ queue: q })
      // Another song: from its start, and its stored copy is good.
      return startCurrent({ ...opts, startAt: undefined, forceUrl: false })
    }
    deps.onTrackStarted?.(item.track)
    store.setState({ status: 'loading', position: opts.startAt ?? 0, duration: item.track.duration, error: null })
    if (native) {
      const q = store.getState().queue
      nativeSig = uidSig(q)
      native.setQueue(toNativeItems(q), q.index, { play: opts.autoplay !== false, startAt: opts.startAt ?? 0, reset: true, context: q.context })
      if (opts.autoplay === false) store.setState({ status: 'paused', interrupted: null })
      void ensureAutoplay()
      return
    }
    try {
      const url = await resolveUrl(item.track.id, opts.forceUrl)
      // The user may have skipped again while we were resolving.
      if (Q.currentItem(store.getState().queue)?.uid !== item.uid) return
      // Paused while we were asking: load it, but stay paused.
      const autoplay = opts.autoplay !== false && store.getState().status !== 'paused'
      engine.load(item.uid, url, { autoplay, startAt: opts.startAt, gain: gainOf(item.track) })
      if (!autoplay) store.setState({ status: 'paused', interrupted: null })
      void ensureAutoplay()
    } catch (err) {
      if (Q.currentItem(store.getState().queue)?.uid !== item.uid) return
      if (deps.isConnectionError?.(err) || deps.online?.() === false) {
        // Paused while we were asking: the user no longer wants it to carry on by itself.
        const wanted = opts.autoplay !== false && store.getState().status !== 'paused'
        engine.stop()
        if (!wanted) {
          store.setState({ status: 'paused', error: null, interrupted: null })
          return
        }
        interrupt(item.uid, opts.startAt ?? 0, opts.resume === true)
        announceInterrupted()
        return
      }
      const message = describeError(err)
      store.setState({ status: 'error', error: message })
      deps.onError?.(message)
    }
  }

  async function handleEnded(): Promise<void> {
    if (engine.isTransitioning) return
    const s = store.getState()
    if (s.sleepAfterTrack) {
      // Sleep timer: stop here; the next song (if any) is loaded paused.
      reportIfListened()
      store.setState({ sleepAfterTrack: false })
      const after = Q.advance(s.queue, true)
      if (after && after.index !== s.queue.index) {
        store.setState({ queue: after })
        await startCurrent({ autoplay: false })
      } else {
        engine.seek(0)
        store.setState({ status: 'paused', position: 0 })
      }
      return
    }
    let nextQ = Q.advance(s.queue, true)
    if (!nextQ && (await ensureAutoplay())) nextQ = Q.advance(store.getState().queue, true)
    if (!nextQ) {
      reportIfListened()
      engine.seek(0)
      store.setState({ status: 'paused', position: 0 })
      return
    }
    store.setState({ queue: nextQ })
    if (nextQ.index === s.queue.index) {
      // repeat one
      reportIfListened()
      engine.seek(0)
      forgetListen()
      played = newListen(played.uid, played.trackId, played.last, played.dur)
      void engine.play()
      return
    }
    await startCurrent()
  }

  async function handleError(message: string): Promise<void> {
    const s = store.getState()
    const item = Q.currentItem(s.queue)
    if (!item) return
    const position = engine.currentTime || s.position
    // Offline and not stored is not the song's fault: startCurrent keeps it for later.
    const unreachable = deps.isPlayable?.(item.track.id) === false
    if (unreachable || !retried.has(item.uid)) {
      // Signed URLs expire: fetch a fresh one once and resume where we were.
      retried.add(item.uid)
      await startCurrent({ startAt: position, forceUrl: true, autoplay: s.status !== 'paused' })
      return
    }
    failures += 1
    store.setState({ status: 'error', error: message, position })
    deps.onError?.(message)
    if (failures >= MAX_FAILURES) return
    const nextQ = Q.advance(s.queue, false)
    if (nextQ && nextQ.index !== s.queue.index) {
      store.setState({ queue: nextQ })
      await startCurrent()
    }
  }

  const initialVolume = deps.initialVolume ?? 0.8
  const initialMuted = deps.initialMuted ?? false
  engine.setVolume(initialMuted ? 0 : initialVolume)

  const store = create<PlayerState>((set, get) => ({
    queue: Q.emptyQueue,
    status: 'idle',
    position: 0,
    duration: 0,
    volume: initialVolume,
    muted: initialMuted,
    error: null,
    reactive: engine.reactive,
    sleepAfterTrack: false,
    interrupted: null,

    async playTracks(tracks, startIndex = 0, context = null, opts = {}) {
      if (tracks.length === 0) return
      const { queue } = get()
      const shuffle = opts.shuffle ?? queue.shuffle
      retried.clear()
      failures = 0
      set({ queue: Q.createQueue(tracks, startIndex, { shuffle, repeat: queue.repeat, context, rng: deps.rng }), interrupted: null })
      await startCurrent(opts)
    },

    restoreQueue(queue, position) {
      const item = Q.currentItem(queue)
      // The native player takes the new queue in place of the old one: emptied first, it would say that it ended.
      if (!native || !item) get().stop()
      if (!item) {
        set({ queue })
        return
      }
      set({ queue, status: native ? 'paused' : 'idle', position, duration: item.track.duration, error: null, sleepAfterTrack: false, interrupted: null })
      if (!native) return
      starts++
      nativeSig = uidSig(queue)
      native.setQueue(toNativeItems(queue), queue.index, { play: false, startAt: position, reset: true, context: queue.context })
    },

    refreshTracks(fresh) {
      const byId = new Map(fresh.map((track) => [track.id, track]))
      const { queue } = get()
      if (!queue.items.some((it) => byId.has(it.track.id))) return
      const renew = (it: Q.QueueItem): Q.QueueItem => {
        const track = byId.get(it.track.id)
        return track ? { ...it, track: { ...it.track, ...track } } : it
      }
      const items = queue.items.map(renew)
      const byUid = new Map(items.map((it) => [it.uid, it]))
      set({ queue: { ...queue, items, ordered: queue.ordered && queue.ordered.map((it) => byUid.get(it.uid) ?? renew(it)) } })
      native?.setQueue(toNativeItems(get().queue), queue.index, { context: queue.context })
    },

    async playItem(uid) {
      const q = Q.jumpTo(get().queue, uid)
      if (q === get().queue && Q.currentItem(q)?.uid !== uid) return
      set({ queue: q, interrupted: null })
      await startCurrent()
    },

    toggle() {
      const { status } = get()
      if (status === 'playing' || status === 'buffering' || status === 'loading') get().pause()
      else get().play()
    },

    play() {
      const { status, queue, position, interrupted } = get()
      const item = Q.currentItem(queue)
      if (!item) return
      const loaded = native ? status !== 'error' && status !== 'idle' : engine.currentKey === item.uid
      if (!loaded || interrupted || status === 'error' || status === 'idle') {
        void startCurrent({ startAt: position, forceUrl: interrupted !== null || status === 'error' })
        return
      }
      void engine.play()
    },

    pause() {
      void engine.pause()
      set({ status: 'paused', interrupted: null })
    },

    async next() {
      set({ interrupted: null })
      let nextQ = Q.advance(get().queue, false)
      if (!nextQ && (await ensureAutoplay())) nextQ = Q.advance(get().queue, false)
      if (!nextQ) return
      set({ queue: nextQ })
      await startCurrent()
    },

    async previous() {
      set({ interrupted: null })
      if (engine.currentTime > RESTART_THRESHOLD || get().queue.index === 0 && get().queue.repeat !== 'all') {
        get().seek(0)
        return
      }
      set({ queue: Q.previous(get().queue) })
      await startCurrent()
    },

    seek(seconds) {
      if (!Number.isFinite(seconds)) return
      engine.seek(seconds)
      const position = Math.max(0, seconds)
      const { interrupted } = get()
      set({ position, interrupted: interrupted && { ...interrupted, position } })
      if (played.uid) played.last = seconds
    },

    setVolume(v) {
      const volume = Math.min(1, Math.max(0, v))
      engine.setVolume(volume)
      set({ volume, muted: volume === 0 ? get().muted : false })
      deps.onVolumeChange?.(volume, volume === 0 ? get().muted : false)
    },

    toggleMute() {
      const muted = !get().muted
      engine.setVolume(muted ? 0 : get().volume)
      set({ muted })
      deps.onVolumeChange?.(get().volume, muted)
    },

    setShuffle(on) {
      set({ queue: Q.setShuffle(get().queue, on, deps.rng) })
    },

    cycleRepeat() {
      const q = get().queue
      set({ queue: { ...q, repeat: Q.cycleRepeat(q.repeat) } })
    },

    setRepeat(mode) {
      const q = get().queue
      if (q.repeat !== mode) set({ queue: { ...q, repeat: mode } })
    },

    addNext(tracks) {
      const wasEmpty = get().queue.items.length === 0
      set({ queue: Q.insertNext(get().queue, tracks) })
      if (wasEmpty) void startCurrent()
    },

    addToQueue(tracks) {
      const wasEmpty = get().queue.items.length === 0
      set({ queue: Q.append(get().queue, tracks) })
      if (wasEmpty) void startCurrent()
    },

    extendContext(tracks, context) {
      const queue = Q.extendContext(get().queue, context, tracks, deps.rng)
      if (queue !== get().queue) set({ queue })
    },

    removeFromQueue(uid) {
      const { queue, removedCurrent } = Q.remove(get().queue, uid)
      set({ queue })
      if (removedCurrent) void startCurrent({ autoplay: get().status === 'playing' })
    },

    moveInQueue(from, to) {
      set({ queue: Q.move(get().queue, from, to) })
    },

    clearUpcoming() {
      set({ queue: Q.clearUpcoming(get().queue) })
    },

    clearUserQueue() {
      set({ queue: Q.clearUserQueue(get().queue) })
    },

    clearContextUpcoming() {
      set({ queue: Q.clearContextUpcoming(get().queue) })
    },

    moveInSection(section, from, to) {
      set({ queue: Q.moveInSection(get().queue, section, from, to) })
    },

    setSleepAfterTrack(on) {
      if (get().sleepAfterTrack !== on) {
        set({ sleepAfterTrack: on })
        native?.setPauseAtEnd(on)
      }
    },

    clearAutoplay() {
      set({ queue: Q.clearAutoplay(get().queue) })
    },

    stop() {
      reportIfListened()
      forgetListen()
      played = newListen('', '', 0, 0)
      engine.stop()
      nativeSig = ''
      retried.clear()
      failures = 0
      set({ queue: { ...Q.emptyQueue, repeat: get().queue.repeat, shuffle: get().queue.shuffle }, status: 'idle', position: 0, duration: 0, error: null, sleepAfterTrack: false, interrupted: null })
    },

    relevel() {
      engine.setGain?.(get().levelDb())
    },

    levelDb() {
      const item = Q.currentItem(get().queue)
      return (item && gainOf(item.track)) ?? 0
    },

    resumeInterrupted() {
      const { interrupted, queue } = get()
      if (!interrupted || Q.currentItem(queue)?.uid !== interrupted.uid || now() - interrupted.at >= RESUME_WINDOW_MS) return
      void startCurrent({ startAt: interrupted.position, forceUrl: true, resume: true })
    },

    warm(trackId) {
      if (!trackId || Q.currentItem(get().queue)?.track.id === trackId) return
      if (deps.isPlayable && !deps.isPlayable(trackId)) return
      if (native) {
        deps.prefetchNative?.(trackId)
        return
      }
      if (warmingId === trackId) return
      // Keep the standby deck for the upcoming track once it is close to starting (gapless / crossfade).
      const { position, duration, status } = get()
      if (status === 'playing' && duration > 0 && duration - position <= PRELOAD_WINDOW) return
      warmingId = trackId
      void resolveUrl(trackId)
        .then((url) => {
          if (warmingId === trackId) engine.preload(`warm:${trackId}`, url)
        })
        .catch(() => undefined)
        .finally(() => {
          if (warmingId === trackId) warmingId = null
        })
    }
  }))

  store.subscribe((s, prev) => {
    if (!s.interrupted && prev.interrupted) announced = false
  })

  // Restore the last session paused (the user presses play to continue from where they were).
  const saved = deps.loadSession?.() ?? null
  if (saved) {
    const queue = queueFromSaved(saved)
    const item = Q.currentItem(queue)
    if (item) {
      store.setState({
        queue,
        status: native ? 'paused' : 'idle',
        position: Math.min(saved.position, item.track.duration > 0 ? item.track.duration : saved.position),
        duration: item.track.duration
      })
    }
  }

  if (native) wireNative(native, saved && Q.currentItem(store.getState().queue) ? store.getState().queue : null)
  if (deps.saveSession) wirePersistence(deps.saveSession)

  /** Remembers the session so the next run restores it. */
  function wirePersistence(save: (s: SavedSession | null) => void): void {
    let lastSave = 0
    let scheduled = false
    const persist = (): void => {
      lastSave = now()
      const s = store.getState()
      try {
        save(serializeSession(s.queue, s.position, now()))
      } catch {
        /* best effort */
      }
    }
    store.subscribe((s, prev) => {
      const changed = s.queue !== prev.queue || s.status !== prev.status
      if (changed && !scheduled) {
        scheduled = true
        // Deferred a microtask so an action's follow-up state (position reset, status) is included.
        queueMicrotask(() => {
          scheduled = false
          persist()
        })
      } else if (!changed && s.status === 'playing' && now() - lastSave >= PERSIST_SESSION_MS) {
        persist()
      }
    })
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') persist()
      })
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', persist)
    }
  }

  /** Mirrors the Media3 service into the store and keeps the native queue in step with the store's. */
  function wireNative(n: NativePlayer, restored: Q.QueueState | null): void {
    let flushScheduled = false
    store.subscribe((s, prev) => {
      if (s.queue.repeat !== prev.queue.repeat) n.setRepeat(s.queue.repeat)
      if (s.queue.shuffle !== prev.queue.shuffle) n.setShuffle(s.queue.shuffle)
      if (s.queue.items === prev.queue.items || flushScheduled) return
      flushScheduled = true
      // Deferred a microtask so an action that starts playback (startCurrent) syncs the queue itself first.
      queueMicrotask(() => {
        flushScheduled = false
        const q = store.getState().queue
        if (q.items.length === 0 || uidSig(q) === nativeSig) return
        nativeSig = uidSig(q)
        n.setQueue(toNativeItems(q), q.index, { context: q.context })
      })
    })
    n.setRepeat(store.getState().queue.repeat)
    n.setShuffle(store.getState().queue.shuffle)

    const adopt = (snap: NativeSnapshot): void => {
      const queue = queueFromNative(store.getState().queue, snap)
      nativeSig = uidSig(queue)
      const item = Q.currentItem(queue)
      deps.onNativeTime?.(snap.position, item?.track.duration ?? 0)
      deps.onNativePlaying?.(snap.playing)
      store.setState({
        queue,
        status: snap.playing ? 'playing' : 'paused',
        position: snap.position,
        duration: item?.track.duration ?? 0,
        error: null,
        ...(snap.playing ? { interrupted: null } : {})
      })
    }

    const handle = (e: NativePlayerEvent): void => {
      const s = store.getState()
      switch (e.type) {
        case 'state':
          deps.onNativePlaying?.(e.status === 'playing')
          if (e.status === 'playing') store.setState({ status: 'playing', error: null, interrupted: null })
          else if (e.status === 'buffering') store.setState({ status: 'buffering' })
          else if (e.status === 'paused') store.setState({ status: 'paused' })
          else if (e.status === 'ended') {
            void (async () => {
              if (await ensureAutoplay()) {
                const nextQ = Q.advance(store.getState().queue, false)
                if (nextQ) {
                  store.setState({ queue: nextQ })
                  await startCurrent()
                  return
                }
              }
              store.setState({ status: 'paused', position: 0 })
            })()
          }
          return
        case 'position': {
          deps.onNativeTime?.(e.position, e.duration)
          if (Math.abs(e.position - s.position) >= 0.25 || (e.duration > 0 && e.duration !== s.duration)) {
            store.setState({ position: e.position, duration: e.duration > 0 ? e.duration : s.duration })
          }
          return
        }
        case 'index': {
          const i = s.queue.items.findIndex((it) => it.uid === e.uid)
          if (i < 0 || i === s.queue.index) return
          const item = s.queue.items[i]!
          deps.onNativeTime?.(0, item.track.duration)
          store.setState({
            queue: { ...s.queue, index: i },
            position: 0,
            duration: item.track.duration,
            error: null,
            // "End of track" sleep timer: the service paused right at the boundary.
            sleepAfterTrack: false
          })
          void ensureAutoplay()
          return
        }
        case 'error': {
          const item = Q.currentItem(s.queue)
          if (e.waiting && item) {
            // Not a broken song: kept as interrupted, so that Play here loads it again.
            interrupt(item.uid, s.position, false)
            announceInterrupted()
            return
          }
          store.setState({ status: 'error', error: e.message || null })
          if (e.message) deps.onError?.(e.message)
          return
        }
        case 'queue':
          adopt(e.snapshot)
          return
        case 'command':
          if (e.kind === 'shuffle') store.getState().setShuffle(!s.queue.shuffle)
          else store.getState().cycleRepeat()
          return
        default:
      }
    }
    n.on(handle)

    /** Back on screen: events may have been lost meanwhile, so ask what is sounding. */
    const resync = async (): Promise<void> => {
      const items = store.getState().queue.items
      const before = starts
      const stale = (): boolean => starts !== before || store.getState().queue.items !== items
      const at = await n.resync()
      if (!at || stale()) return
      if (at.changed || at.count !== items.length || !items.some((it) => it.uid === at.uid)) {
        // Changed from another device, or another queue altogether (started from the car or a headset).
        const snap = await n.getSnapshot()
        if (snap && !stale()) adopt(snap)
        return
      }
      const failed = store.getState().status === 'error' && Q.currentItem(store.getState().queue)?.uid === at.uid
      handle({ type: 'index', uid: at.uid })
      handle({ type: 'position', position: at.position, duration: at.duration })
      if (at.status === 'playing' || at.status === 'buffering') handle({ type: 'state', status: at.status })
      else if (!failed) handle({ type: 'state', status: 'paused' })
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void resync().then(() => deps.onNativeSynced?.())
      })
    }

    // The service may already be playing (Android Auto started it, or the WebView was recreated).
    void n.getSnapshot().then((snap) => {
      if (starts > 0) return
      if (snap) {
        // The service holds a queue (still playing, or restored from its own saved session): adopt it.
        adopt(snap)
      } else if (restored && store.getState().queue.items.length > 0) {
        // Nothing native: load the restored queue paused at the saved position.
        const q = store.getState().queue
        nativeSig = uidSig(q)
        n.setQueue(toNativeItems(q), q.index, { play: false, startAt: store.getState().position, context: q.context })
      }
    }).then(() => deps.onNativeSynced?.())
  }

  // Best effort: a listen in progress is reported when the page/app is closed.
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', () => reportIfListened())
  }
  return store
}
