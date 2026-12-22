import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createStemsStore, type MixerHandle, type StemsDeps } from '@/store/stems'
import { ApiError } from '@/api/errors'
import type { StemsInfo, Track } from '@/api/types'

const track = (id = 't1'): Track => ({ id, title: 'Song', artists: [{ id: 'a', name: 'Artist' }], album: null, duration: 180, artwork: [], liked: false }) as unknown as Track

const info = (over: Partial<StemsInfo> = {}): StemsInfo => ({
  status: 'none',
  progress: 0,
  model: 'm',
  stems: [],
  createdAt: null,
  ...over
})
const readyInfo = (): StemsInfo =>
  info({
    status: 'ready',
    progress: 100,
    stems: (['vocals', 'drums', 'bass', 'other', 'instrumental'] as const).map((name) => ({ name, url: `u/${name}`, size: 1, format: 'flac' as const })),
    zipUrl: 'z'
  })

function setup(opts: { native?: boolean; now?: string | null } = {}) {
  const handle = {
    start: vi.fn(async () => true),
    setGains: vi.fn(),
    stop: vi.fn(),
    onUserVolume: vi.fn()
  } satisfies MixerHandle
  const mem = new Map<string, string>()
  let playerCb: (e: { trackId: string | null }) => void = () => undefined
  const api = {
    stemsInfo: vi.fn(async (_id: string, _s?: AbortSignal, _m?: 'karaoke') => info()),
    createStems: vi.fn(async (_id: string, _m?: 'karaoke') => info({ status: 'queued' }))
  }
  const deps: StemsDeps = {
    api,
    createMixer: vi.fn(() => handle),
    nowTrackId: () => opts.now ?? 't1',
    subscribePlayer: (cb) => {
      playerCb = cb
      return () => undefined
    },
    native: opts.native === true,
    storage: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v) }
  }
  const store = createStemsStore(deps)
  return { store, api, handle, deps, mem, player: (trackId: string | null) => playerCb({ trackId }) }
}

beforeEach(() => vi.useFakeTimers())

describe('sheet states', () => {
  it('openSheet loads the status: none', async () => {
    const { store, api } = setup()
    store.getState().openSheet(track())
    await vi.advanceTimersByTimeAsync(0)
    expect(api.stemsInfo).toHaveBeenCalledWith('t1')
    expect(store.getState().sheetTrack?.id).toBe('t1')
    expect(store.getState().info.t1?.status).toBe('none')
  })

  it('start -> queued -> running (progress) -> ready, polling while the sheet is open', async () => {
    const { store, api } = setup()
    api.stemsInfo
      .mockResolvedValueOnce(info()) // openSheet
      .mockResolvedValueOnce(info({ status: 'running', progress: 40 }))
      .mockResolvedValueOnce(readyInfo())
    store.getState().openSheet(track())
    await vi.advanceTimersByTimeAsync(0)
    await store.getState().start('t1')
    expect(store.getState().info.t1?.status).toBe('queued')
    await vi.advanceTimersByTimeAsync(1600)
    expect(store.getState().info.t1).toMatchObject({ status: 'running', progress: 40 })
    await vi.advanceTimersByTimeAsync(1600)
    expect(store.getState().info.t1?.status).toBe('ready')
    const calls = api.stemsInfo.mock.calls.length
    await vi.advanceTimersByTimeAsync(20000)
    expect(api.stemsInfo.mock.calls.length).toBe(calls) // polling stopped
  })

  it('stops polling when the sheet closes and resumes when it reopens', async () => {
    const { store, api } = setup()
    api.stemsInfo.mockResolvedValue(info({ status: 'running', progress: 10 }))
    store.getState().openSheet(track())
    await vi.advanceTimersByTimeAsync(0)
    store.getState().closeSheet()
    const calls = api.stemsInfo.mock.calls.length
    await vi.advanceTimersByTimeAsync(10000)
    expect(api.stemsInfo.mock.calls.length).toBe(calls)
    store.getState().openSheet(track())
    await vi.advanceTimersByTimeAsync(1600)
    expect(api.stemsInfo.mock.calls.length).toBeGreaterThan(calls + 1)
    store.getState().closeSheet()
  })

  it('maps a 429 to a rate-limit error and a 503 to unavailable', async () => {
    const { store, api } = setup()
    api.createStems.mockRejectedValueOnce(new ApiError('rate_limited', 'slow down', 429, 3600))
    await store.getState().start('t1')
    expect(store.getState().error.t1).toMatchObject({ kind: 'rate', retryAfter: 3600 })
    expect(store.getState().busy.t1).toBe(false)
    api.createStems.mockRejectedValueOnce(new ApiError('server', 'nope', 503))
    await store.getState().start('t1')
    expect(store.getState().error.t1?.kind).toBe('unavailable')
  })

  it('failed jobs are shown as failed (error text kept)', async () => {
    const { store, api } = setup()
    api.stemsInfo.mockResolvedValue(info({ status: 'failed', error: 'CUDA out of memory' }))
    await store.getState().refresh('t1')
    expect(store.getState().info.t1).toMatchObject({ status: 'failed', error: 'CUDA out of memory' })
  })
})

describe('mixer', () => {
  it('enables with the four stem urls and the effective gains, persisting fader moves per session', async () => {
    const { store, handle, mem } = setup()
    store.setState({ info: { t1: readyInfo() } })
    await store.getState().enableMixer('t1')
    expect(store.getState().mixerStatus).toBe('on')
    expect(handle.start).toHaveBeenCalledWith({ vocals: 'u/vocals', drums: 'u/drums', bass: 'u/bass', other: 'u/other' }, { vocals: 1, drums: 1, bass: 1, other: 1 })
    store.getState().setFader('drums', 0.3)
    expect(handle.setGains).toHaveBeenLastCalledWith({ vocals: 1, drums: 0.3, bass: 1, other: 1 })
    store.getState().toggleMute('vocals')
    expect(handle.setGains).toHaveBeenLastCalledWith({ vocals: 0, drums: 0.3, bass: 1, other: 1 })
    store.getState().toggleSolo('bass')
    expect(handle.setGains).toHaveBeenLastCalledWith({ vocals: 0, drums: 0, bass: 1, other: 0 })
    expect(JSON.parse(mem.get('nocturne.stems.mixer')!).drums.gain).toBe(0.3)
  })

  it('restores the fader positions of the session in a new store', () => {
    const a = setup()
    a.store.getState().setFader('bass', 0.2)
    a.store.getState().toggleMute('other')
    const b = createStemsStore({ ...a.deps })
    expect(b.getState().mixer.bass.gain).toBe(0.2)
    expect(b.getState().mixer.other.mute).toBe(true)
  })

  it('ignores corrupt stored state', () => {
    const { deps } = setup()
    const s = createStemsStore({ ...deps, storage: { getItem: () => '{nope', setItem: () => undefined } })
    expect(s.getState().mixer.vocals).toEqual({ gain: 1, mute: false, solo: false })
  })

  it('fetches the status first when it is not cached, and errors when not ready', async () => {
    const { store, api, handle } = setup()
    api.stemsInfo.mockResolvedValueOnce(info({ status: 'running' }))
    await store.getState().enableMixer('t1')
    expect(store.getState().mixerStatus).toBe('error')
    expect(handle.start).not.toHaveBeenCalled()
  })

  it('goes to error when the platform cannot mix (start resolves false)', async () => {
    const { store, handle } = setup()
    handle.start.mockResolvedValueOnce(false)
    store.setState({ info: { t1: readyInfo() } })
    await store.getState().enableMixer('t1')
    expect(store.getState().mixerStatus).toBe('error')
    expect(handle.stop).toHaveBeenCalled()
  })

  it('disableMixer stops the handle; changing track also leaves the mixer', async () => {
    const { store, handle, player } = setup()
    store.setState({ info: { t1: readyInfo() } })
    await store.getState().enableMixer('t1')
    player('t1')
    expect(store.getState().mixerStatus).toBe('on')
    player('t2')
    expect(handle.stop).toHaveBeenCalled()
    expect(store.getState().mixerStatus).toBe('off')
    expect(store.getState().mixerTrackId).toBeNull()
  })

  it('a stale enable (disabled while loading) never turns the mixer on', async () => {
    const { store, handle } = setup()
    store.setState({ info: { t1: readyInfo() } })
    let release: (v: boolean) => void = () => undefined
    handle.start.mockImplementationOnce(() => new Promise<boolean>((r) => (release = r)))
    const p = store.getState().enableMixer('t1')
    await vi.advanceTimersByTimeAsync(0)
    store.getState().disableMixer()
    release(true)
    await p
    expect(store.getState().mixerStatus).toBe('off')
    expect(handle.stop).toHaveBeenCalled()
  })

  it('resetMixer restores defaults', () => {
    const { store } = setup()
    store.getState().setFader('vocals', 0.1)
    store.getState().resetMixer()
    expect(store.getState().mixer.vocals.gain).toBe(1)
  })
})

describe('Android karaoke', () => {
  it('switches to the instrumental stem only', async () => {
    const { store, handle, deps } = setup({ native: true })
    store.setState({ info: { t1: readyInfo() } })
    await store.getState().enableMixer('t1')
    expect(deps.createMixer).toHaveBeenCalledWith('karaoke')
    expect(handle.start).toHaveBeenCalledWith({ instrumental: 'u/instrumental' }, { instrumental: 1 })
    expect(store.getState().mixerMode).toBe('karaoke')
    expect(store.getState().mixerStatus).toBe('on')
  })

  it('forwards user volume changes to the karaoke handle', async () => {
    const { store, handle, player } = setup({ native: true })
    store.setState({ info: { t1: readyInfo() } })
    await store.getState().enableMixer('t1')
    player('t1')
    expect(handle.onUserVolume).toHaveBeenCalled()
  })

  it('fader changes do not touch the karaoke gains', async () => {
    const { store, handle } = setup({ native: true })
    store.setState({ info: { t1: readyInfo() } })
    await store.getState().enableMixer('t1')
    store.getState().setFader('vocals', 0)
    expect(handle.setGains).toHaveBeenLastCalledWith({ instrumental: 1 })
  })

  it('turning karaoke off stops it', async () => {
    const { store, handle } = setup({ native: true })
    store.setState({ info: { t1: readyInfo() } })
    await store.getState().enableMixer('t1')
    store.getState().disableMixer()
    expect(handle.stop).toHaveBeenCalled()
    expect(store.getState().mixerStatus).toBe('off')
  })
})

describe('karaoke separation on Android', () => {
  const two = (): StemsInfo => info({ status: 'ready', stems: readyInfo().stems.filter((s) => s.name === 'vocals' || s.name === 'instrumental') })

  it('asks for the quick separation and sings along with just two stems', async () => {
    const { store, api, handle } = setup({ native: true })
    await store.getState().start('t1')
    expect(api.createStems).toHaveBeenLastCalledWith('t1', 'karaoke')
    api.stemsInfo.mockResolvedValue(two())
    await store.getState().enableMixer('t1')
    expect(api.stemsInfo).toHaveBeenLastCalledWith('t1', undefined, 'karaoke')
    expect(store.getState().mixerStatus).toBe('on')
    expect(handle.start).toHaveBeenCalled()
  })

  it('switches to the four stems for a track when asked to', async () => {
    const { store, api } = setup({ native: true })
    await store.getState().start('t1', true)
    expect(api.createStems).toHaveBeenLastCalledWith('t1')
    await store.getState().refresh('t1')
    expect(api.stemsInfo).toHaveBeenLastCalledWith('t1')
    await store.getState().refresh('t2')
    expect(api.stemsInfo).toHaveBeenLastCalledWith('t2', undefined, 'karaoke')
  })

  it('the desktop mixer never starts with two stems', async () => {
    const { store, handle } = setup()
    store.setState({ info: { t1: two() } })
    await store.getState().enableMixer('t1')
    expect(store.getState().mixerStatus).toBe('error')
    expect(handle.start).not.toHaveBeenCalled()
  })
})

describe('four faders on Android', () => {
  const full = (): StemsInfo => ({ ...readyInfo(), mixUrl: 'u/mix' })

  it('plays the single 8-channel file, so the stems cannot drift apart', async () => {
    const { store, handle, deps } = setup({ native: true })
    store.setState({ info: { t1: full() } })
    await store.getState().enableMixer('t1')
    expect(deps.createMixer).toHaveBeenCalledWith('mixer')
    expect(handle.start).toHaveBeenCalledWith({ mix: 'u/mix' }, { vocals: 1, drums: 1, bass: 1, other: 1 })
    store.getState().setFader('drums', 0.25)
    expect(handle.setGains).toHaveBeenLastCalledWith({ vocals: 1, drums: 0.25, bass: 1, other: 1 })
  })

  it('falls back to karaoke when the server has no 8-channel file', async () => {
    const { store, handle } = setup({ native: true })
    store.setState({ info: { t1: readyInfo() } })
    await store.getState().enableMixer('t1')
    expect(store.getState().mixerMode).toBe('karaoke')
    expect(handle.start).toHaveBeenCalledWith({ instrumental: 'u/instrumental' }, { instrumental: 1 })
  })
})
