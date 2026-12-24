import { api, getEngine, getNativeClock, platform, usePlayer, useSession } from './services'
import { createStemsStore, type MixerHandle } from './store/stems'
import { StemMixer } from './player/stemMixer'
import { nativeKaraokeHost, webMixerHost } from './player/stemHost'
import { currentItem } from './player/queue'
import { mixerKind } from './lib/stems'
import type { StemsInfo } from './api/types'

/** Wiring of the stems store to the real api / player / engine (kept out of services.ts). */
function safeSession(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null
  } catch {
    return null
  }
}

function createMixer(mode: 'mixer' | 'karaoke'): MixerHandle | null {
  const native = platform.nativePlayer ?? null
  if (native) {
    const clock = getNativeClock()
    if (!clock) return null
    const volume = (): number => {
      const p = usePlayer.getState()
      return p.muted ? 0 : p.volume
    }
    const host = nativeKaraokeHost({
      clock,
      isPlaying: () => usePlayer.getState().status === 'playing',
      setNativeVolume: (v) => native.setVolume(v),
      setNativeKaraoke: (on) => native.setKaraoke?.(on),
      userVolume: volume,
      songLevel: () => 10 ** (usePlayer.getState().levelDb() / 20)
    })
    // The service reports its position in steps: wider margins, so the karaoke track is never chased.
    const mixer = new StemMixer(host, { deadbandS: 0.06, hardDriftS: 0.45, maxRateDelta: 0.008, seekCooldownMs: 4000 })
    return {
      start: (u, g) => mixer.start(u, g),
      setGains: (g) => mixer.setGains(g),
      stop: () => mixer.stop(),
      onUserVolume: () => host.onUserVolume()
    }
  }
  const engine = getEngine()
  if (!engine || mode !== 'mixer') return null
  const mixer = new StemMixer(webMixerHost(engine))
  return { start: (u, g) => mixer.start(u, g), setGains: (g) => mixer.setGains(g), stop: () => mixer.stop() }
}

export const useStems = createStemsStore({
  api,
  createMixer,
  nowTrackId: () => currentItem(usePlayer.getState().queue)?.track.id ?? null,
  subscribePlayer: (cb) =>
    usePlayer.subscribe((s) => cb({ trackId: currentItem(s.queue)?.track.id ?? null })),
  native: Boolean(platform.nativePlayer),
  storage: safeSession()
})

/** True when the server can separate stems for this signed-in user. */
export function useStemsEnabled(): boolean {
  return useSession((s) => s.status === 'signedIn' && s.server?.capabilities?.stems === true)
}

/** Whether this device offers the 4-fader mixer for these stems or only the karaoke switch. */
export function stemsMixerKind(info?: StemsInfo | null): 'mixer' | 'karaoke' {
  return mixerKind(info, Boolean(platform.nativePlayer))
}

/** Android: the player runs outside the web view. */
export const stemsNative = (): boolean => Boolean(platform.nativePlayer)
