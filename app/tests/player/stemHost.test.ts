import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nativeKaraokeHost, webMixerHost } from '@/player/stemHost'
import { FakeAudioContext } from '../helpers/fake-audio'

beforeEach(() => FakeAudioContext.reset())

describe('webMixerHost', () => {
  it('uses the engine as clock and mute switch', () => {
    const engine = { currentTime: 7, paused: false, getMixerOutput: vi.fn(() => null), setMainMuted: vi.fn() }
    const host = webMixerHost(engine)
    expect(host.currentTime()).toBe(7)
    expect(host.isPlaying()).toBe(true)
    engine.paused = true
    expect(host.isPlaying()).toBe(false)
    host.muteMain(true)
    expect(engine.setMainMuted).toHaveBeenCalledWith(true)
    expect(host.output()).toBeNull()
  })
})

describe('Android karaoke host', () => {
  function make(volume = 0.8) {
    const state = { volume, native: [] as number[], playing: true, t: 33 }
    const host = nativeKaraokeHost({
      clock: { get currentTime() { return state.t } },
      isPlaying: () => state.playing,
      setNativeVolume: (v) => state.native.push(v),
      userVolume: () => state.volume,
      AudioContextCtor: FakeAudioContext as unknown as typeof AudioContext
    })
    return { host, state }
  }

  it('follows the Media3 clock and mutes the service while karaoke plays', () => {
    const { host, state } = make()
    expect(host.currentTime()).toBe(33)
    expect(host.isPlaying()).toBe(true)
    host.muteMain(true)
    expect(state.native).toEqual([0])
  })

  it('plays the instrumental on its own context at the user volume', () => {
    const { host } = make(0.6)
    const out = host.output()!
    expect(out).not.toBeNull()
    const ctx = FakeAudioContext.instances[0]!
    expect(ctx.gains[0]!.gain.value).toBe(0.6)
    expect(ctx.gains[0]!.connect).toHaveBeenCalledWith(ctx.destination)
    expect(out.node).toBe(ctx.gains[0])
  })

  it('levels the instrumental like the song, and gives the service back only the user volume', () => {
    const native: number[] = []
    const host = nativeKaraokeHost({
      clock: { currentTime: 0 }, isPlaying: () => true, setNativeVolume: (v) => native.push(v), userVolume: () => 0.8, songLevel: () => 0.5,
      AudioContextCtor: FakeAudioContext as unknown as typeof AudioContext
    })
    host.output()
    expect(FakeAudioContext.instances[0]!.gains[0]!.gain.value).toBeCloseTo(0.4)
    host.muteMain(true)
    host.muteMain(false)
    expect(native).toEqual([0, 0.8])
  })

  it('keeps the service silent and scales the instrumental when the user changes the volume', () => {
    const { host, state } = make(0.6)
    host.output()
    host.muteMain(true)
    state.volume = 0.3
    host.onUserVolume()
    expect(FakeAudioContext.instances[0]!.gains[0]!.gain.value).toBe(0.3)
    expect(state.native.at(-1)).toBe(0)
  })

  it('switching karaoke off restores the service volume and closes the context', () => {
    const { host, state } = make(0.7)
    host.output()
    host.muteMain(true)
    host.muteMain(false)
    expect(state.native).toEqual([0, 0.7])
    expect(FakeAudioContext.instances[0]!.close).toHaveBeenCalled()
  })

  it('turns the service karaoke mode on before the instrumental plays, and off when karaoke stops', () => {
    const calls: string[] = []
    const host = nativeKaraokeHost({
      clock: { currentTime: 10 },
      isPlaying: () => true,
      setNativeVolume: (v) => calls.push(`vol:${v}`),
      setNativeKaraoke: (on) => calls.push(`karaoke:${on}`),
      userVolume: () => 0.5,
      AudioContextCtor: FakeAudioContext as unknown as typeof AudioContext
    })
    host.output()
    host.muteMain(true)
    host.muteMain(false)
    expect(calls).toEqual(['karaoke:true', 'vol:0', 'karaoke:false', 'vol:0.5'])
  })

  it('has no output without AudioContext', () => {
    const host = nativeKaraokeHost({ clock: { currentTime: 0 }, isPlaying: () => false, setNativeVolume: vi.fn(), userVolume: () => 1, AudioContextCtor: null })
    expect(host.output()).toBeNull()
  })
})
