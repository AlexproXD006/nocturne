import { create } from 'zustand'
import { isStreamed } from '../lib/streamed'
import type { StemName, StemsInfo, Track } from '../api/types'
import { ApiError } from '../api/errors'
import {
  cloneMixer,
  clamp01,
  DEFAULT_MIXER,
  effectiveGains,
  findStem,
  isActiveStatus,
  karaokeReady,
  mixerKind,
  mixerReady,
  MIXER_STEMS,
  pollDelayMs,
  type MixerState,
  type MixerStem
} from '../lib/stems'

export type StemsErrorKind = 'rate' | 'unavailable' | 'failed'

/** What the store needs from the audio side of the app (a fake in tests). */
export interface MixerHandle {
  start(urls: Partial<Record<StemName | 'mix', string>>, gains: Partial<Record<StemName, number>>): Promise<boolean>
  setGains(gains: Partial<Record<StemName, number>>): void
  stop(): void
  /** The user changed the volume (Android karaoke keeps the service muted and scales its own audio). */
  onUserVolume?(): void
}

export interface StemsDeps {
  api: {
    stemsInfo(trackId: string, signal?: AbortSignal, mode?: 'karaoke'): Promise<StemsInfo>
    createStems(trackId: string, mode?: 'karaoke'): Promise<StemsInfo>
  }
  /** Creates the mixer for the platform: `mixer` (4 stems; on Android from the 8-channel file) or `karaoke` (instrumental). Null = unsupported. */
  createMixer(mode: 'mixer' | 'karaoke'): MixerHandle | null
  /** Id of the track the player is on (null = none). */
  nowTrackId(): string | null
  /** Called whenever the player state changes (track, volume). */
  subscribePlayer(cb: (e: { trackId: string | null }) => void): () => void
  /** Android: the native player keeps the clock and the app plays the stems. */
  native: boolean
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (h: ReturnType<typeof setTimeout>) => void
}

export type MixerStatus = 'off' | 'loading' | 'on' | 'error'

export interface StemsState {
  /** Track whose "Stems" sheet is open (null = closed). */
  sheetTrack: Track | null
  info: Record<string, StemsInfo | undefined>
  busy: Record<string, boolean | undefined>
  error: Record<string, { kind: StemsErrorKind; message: string; retryAfter?: number } | undefined>

  openSheet(track: Track): void
  closeSheet(): void
  /** Fetches the status (and resumes polling while a job is running). */
  refresh(trackId: string): Promise<void>
  /** Starts the separation (or reuses the finished one) and follows it. `full` asks for the four stems where karaoke would do. */
  start(trackId: string, full?: boolean): Promise<void>

  mixerTrackId: string | null
  mixerStatus: MixerStatus
  mixerMode: 'mixer' | 'karaoke' | null
  mixer: MixerState
  enableMixer(trackId: string, mode?: 'mixer' | 'karaoke'): Promise<void>
  disableMixer(): void
  setFader(stem: MixerStem, gain: number): void
  toggleMute(stem: MixerStem): void
  toggleSolo(stem: MixerStem): void
  resetMixer(): void
}

const STORE_KEY = 'nocturne.stems.mixer'

function loadMixer(storage: StemsDeps['storage']): MixerState {
  try {
    const raw = storage?.getItem(STORE_KEY)
    if (!raw) return cloneMixer()
    const p = JSON.parse(raw) as Partial<Record<MixerStem, { gain?: unknown; mute?: unknown; solo?: unknown }>>
    const out = cloneMixer()
    for (const n of MIXER_STEMS) {
      const c = p[n]
      if (!c) continue
      if (typeof c.gain === 'number') out[n].gain = clamp01(c.gain)
      out[n].mute = c.mute === true
      out[n].solo = c.solo === true
    }
    return out
  } catch {
    return cloneMixer()
  }
}

function errorOf(e: unknown): { kind: StemsErrorKind; message: string; retryAfter?: number } {
  if (e instanceof ApiError) {
    if (e.code === 'rate_limited') return { kind: 'rate', message: e.message, retryAfter: e.retryAfter }
    if (e.status === 503 || e.status === 404) return { kind: 'unavailable', message: e.message }
    return { kind: 'failed', message: e.message }
  }
  return { kind: 'failed', message: e instanceof Error ? e.message : String(e) }
}

export function createStemsStore(deps: StemsDeps) {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h))
  /** Android only sings along: it asks for the fast vocals + instrumental separation. */
  const mode = deps.native ? ('karaoke' as const) : undefined
  /** Tracks whose four-stem separation was asked for on purpose. */
  const full = new Set<string>()
  const fetchInfo = (trackId: string): Promise<StemsInfo> =>
    mode && !full.has(trackId) ? deps.api.stemsInfo(trackId, undefined, mode) : deps.api.stemsInfo(trackId)
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  let mixerHandle: MixerHandle | null = null
  let enableToken = 0

  const store = create<StemsState>((set, get) => {
    const persist = (): void => {
      try {
        deps.storage?.setItem(STORE_KEY, JSON.stringify(get().mixer))
      } catch {
        /* ignore */
      }
    }
    const applyGains = (): void => {
      const s = get()
      if (!mixerHandle || s.mixerStatus !== 'on') return
      if (s.mixerMode === 'karaoke') mixerHandle.setGains({ instrumental: 1 })
      else mixerHandle.setGains(effectiveGains(s.mixer))
    }
    const stopTimer = (trackId: string): void => {
      const h = timers.get(trackId)
      if (h !== undefined) clearTimer(h)
      timers.delete(trackId)
    }
    const setInfo = (trackId: string, info: StemsInfo): void =>
      set((s) => ({ info: { ...s.info, [trackId]: info }, error: { ...s.error, [trackId]: undefined } }))

    const follow = (trackId: string, attempt = 0): void => {
      stopTimer(trackId)
      const info = get().info[trackId]
      if (!isActiveStatus(info?.status)) return
      timers.set(
        trackId,
        setTimer(() => {
          timers.delete(trackId)
          fetchInfo(trackId).then(
            (next) => {
              setInfo(trackId, next)
              if (isActiveStatus(next.status) && get().sheetTrack?.id === trackId) follow(trackId, attempt + 1)
            },
            () => {
              if (get().sheetTrack?.id === trackId) follow(trackId, attempt + 1)
            }
          )
        }, pollDelayMs(attempt))
      )
    }

    return {
      sheetTrack: null,
      info: {},
      busy: {},
      error: {},

      openSheet: (track) => {
        if (isStreamed(track)) return // streamed items have no stored audio to separate
        set({ sheetTrack: track })
        void get().refresh(track.id)
      },
      closeSheet: () => {
        const t = get().sheetTrack
        if (t) stopTimer(t.id)
        set({ sheetTrack: null })
      },

      async refresh(trackId) {
        try {
          const info = await fetchInfo(trackId)
          setInfo(trackId, info)
          if (get().sheetTrack?.id === trackId) follow(trackId)
        } catch (e) {
          set((s) => ({ error: { ...s.error, [trackId]: errorOf(e) } }))
        }
      },

      async start(trackId, wantFull = false) {
        if (wantFull) full.add(trackId)
        set((s) => ({ busy: { ...s.busy, [trackId]: true }, error: { ...s.error, [trackId]: undefined } }))
        try {
          const info = await (mode && !full.has(trackId) ? deps.api.createStems(trackId, mode) : deps.api.createStems(trackId))
          setInfo(trackId, info)
          follow(trackId)
        } catch (e) {
          set((s) => ({ error: { ...s.error, [trackId]: errorOf(e) } }))
        } finally {
          set((s) => ({ busy: { ...s.busy, [trackId]: false } }))
        }
      },

      mixerTrackId: null,
      mixerStatus: 'off',
      mixerMode: null,
      mixer: loadMixer(deps.storage),

      async enableMixer(trackId, requested) {
        const mode = requested ?? mixerKind(get().info[trackId], deps.native)
        get().disableMixer()
        const token = ++enableToken
        set({ mixerTrackId: trackId, mixerStatus: 'loading', mixerMode: mode })
        try {
          let info = get().info[trackId]
          const ready = mode === 'karaoke' ? karaokeReady : mixerReady
          if (!ready(info)) {
            info = await (mode === 'karaoke' && deps.native ? fetchInfo(trackId) : deps.api.stemsInfo(trackId))
            setInfo(trackId, info)
          }
          if (token !== enableToken) return
          if (!ready(info)) throw new Error('stems not ready')
          const handle = deps.createMixer(mode)
          if (!handle) throw new Error('mixer unavailable')
          const urls: Partial<Record<StemName | 'mix', string>> = {}
          if (mode === 'karaoke') {
            const f = findStem(info, 'instrumental')
            if (!f) throw new Error('no instrumental')
            urls.instrumental = f.url
          } else if (deps.native) {
            // Four elements would drift apart against the native clock: one file with every stem cannot.
            if (!info!.mixUrl) throw new Error('no mix file')
            urls.mix = info!.mixUrl
          } else {
            for (const n of MIXER_STEMS) urls[n] = findStem(info, n)!.url
          }
          mixerHandle = handle
          const gains = mode === 'karaoke' ? { instrumental: 1 } : effectiveGains(get().mixer)
          const ok = await handle.start(urls, gains)
          if (token !== enableToken) {
            handle.stop()
            return
          }
          if (!ok) {
            handle.stop()
            mixerHandle = null
            throw new Error('mixer unsupported')
          }
          set({ mixerStatus: 'on' })
        } catch {
          if (token !== enableToken) return
          mixerHandle?.stop()
          mixerHandle = null
          set({ mixerStatus: 'error', mixerMode: mode })
        }
      },

      disableMixer() {
        enableToken++
        mixerHandle?.stop()
        mixerHandle = null
        set({ mixerTrackId: null, mixerStatus: 'off', mixerMode: null })
      },

      setFader(stem, gain) {
        set((s) => ({ mixer: { ...s.mixer, [stem]: { ...s.mixer[stem], gain: clamp01(gain) } } }))
        persist()
        applyGains()
      },
      toggleMute(stem) {
        set((s) => ({ mixer: { ...s.mixer, [stem]: { ...s.mixer[stem], mute: !s.mixer[stem].mute } } }))
        persist()
        applyGains()
      },
      toggleSolo(stem) {
        set((s) => ({ mixer: { ...s.mixer, [stem]: { ...s.mixer[stem], solo: !s.mixer[stem].solo } } }))
        persist()
        applyGains()
      },
      resetMixer() {
        set({ mixer: cloneMixer(DEFAULT_MIXER) })
        persist()
        applyGains()
      }
    }
  })

  // The mixer belongs to one track: leave it when the player moves on.
  deps.subscribePlayer(({ trackId }) => {
    mixerHandle?.onUserVolume?.()
    const s = store.getState()
    if (s.mixerTrackId && trackId !== s.mixerTrackId) s.disableMixer()
  })

  return store
}
