import type { MixerHost } from './stemMixer'

/** Subset of AudioEngine the mixer host needs. */
export interface MixerEngine {
  readonly currentTime: number
  readonly paused: boolean
  getMixerOutput(): { ctx: AudioContext; node: AudioNode } | null
  setMainMuted(muted: boolean): void
}

/** Web / desktop / iOS: the `<audio>` decks are the clock, the mixer joins the engine's master gain. */
export function webMixerHost(engine: MixerEngine): MixerHost {
  return {
    currentTime: () => engine.currentTime,
    isPlaying: () => !engine.paused,
    output: () => engine.getMixerOutput(),
    muteMain: (muted) => engine.setMainMuted(muted)
  }
}

export interface NativeKaraokeDeps {
  /** Interpolated position of the Media3 service. */
  clock: { readonly currentTime: number }
  isPlaying(): boolean
  /** Sets the Media3 service volume (0..1). */
  setNativeVolume(v: number): void
  /** Karaoke on/off in the service: it must not pause when the WebView audio takes the focus. */
  setNativeKaraoke?(on: boolean): void
  /** The user's current output volume (0..1, 0 when muted). */
  userVolume(): number
  /** What the service multiplies that by to level the song (1 = nothing). */
  songLevel?(): number
  AudioContextCtor?: typeof AudioContext | null
}

export interface NativeMixerHost extends MixerHost {
  /** The user changed the volume while karaoke is on: keep the service silent and scale the WebView audio. */
  onUserVolume(): void
}

/**
 * Android: ExoPlayer keeps playing (muted) as the clock and the WebView plays the instrumental stem on its own
 * AudioContext. This is the "simple karaoke" path - sync is the service's position reports (about 1/s,
 * interpolated), so alignment is looser than on web and the audio stops when Android suspends the WebView.
 */
export function nativeKaraokeHost(deps: NativeKaraokeDeps): NativeMixerHost {
  let ctx: AudioContext | null = null
  let vol: GainNode | null = null
  const ownVolume = (): number => deps.userVolume() * (deps.songLevel?.() ?? 1)
  const Ctor = deps.AudioContextCtor === undefined ? ((globalThis as { AudioContext?: typeof AudioContext }).AudioContext ?? null) : deps.AudioContextCtor
  return {
    currentTime: () => deps.clock.currentTime,
    isPlaying: () => deps.isPlaying(),
    output() {
      if (!Ctor) return null
      if (!ctx) {
        try {
          ctx = new Ctor({ latencyHint: 'playback' })
          vol = ctx.createGain()
          vol.gain.value = ownVolume()
          vol.connect(ctx.destination)
        } catch {
          ctx = null
          vol = null
          return null
        }
      }
      void ctx.resume?.()
      return { ctx, node: vol! }
    },
    muteMain(muted) {
      // Before the WebView starts playing (it takes the audio focus): the service must not pause on that.
      deps.setNativeKaraoke?.(muted)
      deps.setNativeVolume(muted ? 0 : deps.userVolume())
      if (!muted && ctx) {
        void ctx.close().catch(() => undefined)
        ctx = null
        vol = null
      }
    },
    onUserVolume() {
      if (!vol) return
      vol.gain.value = ownVolume()
      deps.setNativeVolume(0)
    }
  }
}
