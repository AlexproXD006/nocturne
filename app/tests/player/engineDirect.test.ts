import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AudioEngine } from '@/player/engine'
import { inIosBrowser } from '@/lib/ios'
import { DEFAULT_EQ } from '@/lib/eq'
import { FakeAudio, FakeAudioContext } from '../helpers/fake-audio'

/** The engine as an iPhone's browser gets it: see `direct` in EngineOptions. */
const gesture = { isActive: true }
let els: FakeAudio[]
let engine: AudioEngine
const onEnded = vi.fn()
const onError = vi.fn()

const eq = (enabled: boolean) => ({ ...DEFAULT_EQ, enabled, gains: [6, 4, 0, 0, 0, 0, 0, 0, 0, 0] })
const touch = (): boolean => document.dispatchEvent(new Event('click'))
const el = (): FakeAudio => engine['decks'][engine['active']]!.el as unknown as FakeAudio
const settle = (): Promise<void> => vi.advanceTimersByTimeAsync(400) as unknown as Promise<void>
const ctx = (): FakeAudioContext => FakeAudioContext.instances.at(-1)!

async function playing(): Promise<void> {
  engine.load('a', 'https://s/a')
  await settle()
  el().currentTime = 42
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
  FakeAudioContext.reset()
  gesture.isActive = true
  Object.defineProperty(navigator, 'userActivation', { value: gesture, configurable: true })
  els = []
  onEnded.mockReset()
  onError.mockReset()
  engine = new AudioEngine(
    { onEnded, onError },
    {
      direct: true,
      AudioContextCtor: FakeAudioContext as unknown as typeof AudioContext,
      createAudio: () => {
        const a = new FakeAudio()
        els.push(a)
        return a as unknown as HTMLAudioElement
      }
    }
  )
})

afterEach(() => {
  engine.destroy()
  Reflect.deleteProperty(navigator, 'userActivation')
  Reflect.deleteProperty(navigator, 'audioSession')
  vi.useRealTimers()
})

describe('direct playback (iOS browsers)', () => {
  it('plays without Web Audio, which iOS silences with the screen locked', async () => {
    engine.setEq({ ...DEFAULT_EQ }) // on, but flat: how every account starts
    await playing()
    touch()
    expect(FakeAudioContext.instances).toHaveLength(0)
    expect(el().paused).toBe(false)
    expect(engine.reactive).toBe(false)
    expect(engine.canCrossfade).toBe(false)
  })

  it('goes on to the next track on the same element, with no gesture', async () => {
    await playing()
    const first = el()
    gesture.isActive = false
    engine.preload('b', 'https://s/b')
    expect(engine.hasPreloaded('b')).toBe(true)
    first.emit('ended')
    expect(onEnded).toHaveBeenCalledOnce()
    engine.load('b', 'https://s/b')
    await settle()
    expect(el()).toBe(first)
    expect(first.src).toBe('https://s/b')
    expect(first.paused).toBe(false)
    expect(els.filter((a) => a.src !== '')).toEqual([first])
    expect(engine.hasPreloaded('b')).toBe(false)
  })

  it('pauses at once and mutes, as iOS ignores the volume', async () => {
    await playing()
    engine.setVolume(0)
    expect(el().muted).toBe(true)
    engine.setVolume(0.5)
    expect(el().muted).toBe(false)
    void engine.pause()
    expect(el().paused).toBe(true)
  })

  it('reports a failed track instead of changing the element', async () => {
    await playing()
    const first = el()
    first.error = { code: 2 }
    first.emit('error')
    expect(onError).toHaveBeenCalledOnce()
    expect(el()).toBe(first)
  })

  it('uses the graph only while the equalizer is on, without losing the place', async () => {
    const session = { type: 'auto' }
    Object.defineProperty(navigator, 'audioSession', { value: session, configurable: true })
    await playing()
    engine.setEq(eq(true))
    expect(FakeAudioContext.instances).toHaveLength(1)
    expect(engine.eqActive).toBe(true)
    expect(session.type).toBe('playback')

    const inGraph = el()
    engine.setEq(eq(false))
    touch()
    expect(ctx().state).toBe('closed')
    expect(inGraph.paused).toBe(true)
    expect(el()).not.toBe(inGraph)
    expect(el().src).toBe('https://s/a')
    el().emit('loadedmetadata')
    expect(el().currentTime).toBe(42)
    await settle()
    expect(el().paused).toBe(false)
  })

  it('stays paused when the equalizer is turned off in a pause', async () => {
    engine.setEq(eq(true))
    await playing()
    await Promise.all([engine.pause(), settle()])
    engine.setEq(eq(false))
    touch()
    await settle()
    expect(ctx().state).toBe('closed')
    expect(engine.paused).toBe(true)
    expect(engine.currentKey).toBe('a')
  })

  it('does not join a graph that iOS would not start: waits for a touch', async () => {
    gesture.isActive = false
    engine.setEq(eq(true)) // e.g. the curve arrives from the account
    await playing()
    expect(FakeAudioContext.instances).toHaveLength(0)
    expect(el().paused).toBe(false)
    gesture.isActive = true
    touch()
    expect(engine.eqActive).toBe(true)
  })

  it('keeps the graph when turned off without a touch, and leaves it on the next one', async () => {
    engine.setEq(eq(true))
    await playing()
    gesture.isActive = false
    engine.setEq(eq(false))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(ctx().state).toBe('running')
    gesture.isActive = true
    touch()
    await settle()
    expect(ctx().state).toBe('closed')
    expect(engine.paused).toBe(false)
    expect(FakeAudioContext.instances).toHaveLength(1)
  })

  it('wakes an interrupted graph when the page is seen again, and never waits for it', async () => {
    engine.setEq(eq(true))
    await playing()
    ;(ctx() as { state: string }).state = 'interrupted'
    ctx().resume.mockImplementation(() => new Promise<void>(() => undefined))
    engine.load('b', 'https://s/b')
    await settle()
    expect(el().paused).toBe(false)
    const calls = ctx().resume.mock.calls.length
    document.dispatchEvent(new Event('visibilitychange'))
    expect(ctx().resume.mock.calls.length).toBe(calls + 1)
  })

  it('gives the stem mixer a graph and drops it afterwards', async () => {
    await playing()
    expect(engine.getMixerOutput()).not.toBeNull()
    engine.setMainMuted(true)
    touch()
    expect(ctx().state).toBe('running')
    engine.setMainMuted(false)
    touch()
    expect(ctx().state).toBe('closed')
    await settle()
    expect(engine.paused).toBe(false)
    gesture.isActive = false
    expect(engine.getMixerOutput()).toBeNull()
  })
})

describe('inIosBrowser', () => {
  const as = (userAgent: string, maxTouchPoints: number, native = false): boolean => {
    vi.stubGlobal('navigator', { userAgent, maxTouchPoints })
    vi.stubGlobal('Capacitor', { isNativePlatform: () => native })
    const r = inIosBrowser()
    vi.unstubAllGlobals()
    return r
  }
  it('knows iPhones and iPads, not Macs, other systems or the sideloaded app', () => {
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/27.3 Mobile/15E148 Safari/604.1'
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/27.3 Safari/605.1.15'
    expect(as(iphone, 5)).toBe(true)
    expect(as(mac, 5)).toBe(true) // iPad
    expect(as(mac, 0)).toBe(false)
    expect(as('Mozilla/5.0 (Linux; Android 16) Chrome/140 Mobile', 5)).toBe(false)
    expect(as(iphone, 5, true)).toBe(false)
  })
})
