import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const h = vi.hoisted(() => ({
  kind: 'mixer',
  native: false,
  start: vi.fn(),
  enableMixer: vi.fn(),
  openExternal: vi.fn(async () => undefined),
  pause: vi.fn(),
  setFullscreen: vi.fn()
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  return {
    platform: { kind: 'desktop', openExternal: h.openExternal },
    useSession: create(() => ({ status: 'signedIn', server: { capabilities: { stems: true, stemsGpu: true, stemsKaraoke: true } } })),
    usePlayer: Object.assign(
      create(() => ({ queue: { items: [{ track: { id: 't1' } }], index: 0 }, status: 'idle' })),
      {}
    )
  }
})
vi.mock('@/stemsService', async () => {
  const { create } = await import('zustand')
  const useStems = create<Record<string, unknown>>(() => ({}))
  return { useStems, stemsMixerKind: () => h.kind, stemsNative: () => h.native }
})
vi.mock('@/store/ui', async () => {
  const { create } = await import('zustand')
  const useUi = create(() => ({ setFullscreen: h.setFullscreen, toast: vi.fn() }))
  return { useUi }
})

import { StemsSheet } from '@/components/StemsSheet'
import { useStems } from '@/stemsService'
import { usePlayer } from '@/services'
import type { StemsInfo, Track } from '@/api/types'

const track = { id: 't1', title: 'Hitboy', artists: [{ id: 'a', name: 'Duki' }], album: null, duration: 180, artwork: [], liked: false } as unknown as Track
const files = (['vocals', 'drums', 'bass', 'other', 'instrumental'] as const).map((name) => ({
  name,
  url: `http://s/v1/media/stems/t1/m/${name}?sig=x&exp=1`,
  size: 15_000_000,
  format: 'flac' as const
}))
const info = (over: Partial<StemsInfo>): StemsInfo => ({ status: 'none', progress: 0, model: 'm', stems: [], createdAt: null, ...over })

function setState(i: StemsInfo | undefined, extra: Record<string, unknown> = {}): void {
  ;(useStems as unknown as { setState: (s: unknown, replace?: boolean) => void }).setState(
    { info: i ? { t1: i } : {}, busy: {}, error: {}, start: h.start, enableMixer: h.enableMixer, mixer: {}, ...extra },
    true
  )
}

beforeEach(() => {
  h.kind = 'mixer'
  h.native = false
  vi.clearAllMocks()
  ;(usePlayer as unknown as { setState: (s: unknown) => void }).setState({ status: 'idle', pause: h.pause })
  window.HTMLMediaElement.prototype.play = vi.fn(async () => undefined)
  window.HTMLMediaElement.prototype.pause = vi.fn()
})

describe('StemsSheet states', () => {
  it('none: explains the feature and starts the separation', async () => {
    setState(info({ status: 'none', remaining: 7 }))
    render(<StemsSheet track={track} onClose={() => undefined} />)
    expect(screen.getByText(/Split this song into vocals/)).toBeInTheDocument()
    expect(screen.getByText('7 separations left today')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Separate stems' }))
    expect(h.start).toHaveBeenCalledWith('t1')
  })

  it('shows the loading state before the first answer', () => {
    setState(undefined)
    render(<StemsSheet track={track} onClose={() => undefined} />)
    expect(screen.getByRole('status')).toBeInTheDocument()
  })

  it('queued shows a waiting message without a percentage', () => {
    setState(info({ status: 'queued' }))
    render(<StemsSheet track={track} onClose={() => undefined} />)
    expect(screen.getByText('Waiting in the queue…')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow')
  })

  it('running shows the progress', () => {
    setState(info({ status: 'running', progress: 42.4 }))
    render(<StemsSheet track={track} onClose={() => undefined} />)
    expect(screen.getByText('Separating… 42%')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42')
  })

  it('failed shows the error and retries', async () => {
    setState(info({ status: 'failed', error: 'CUDA out of memory' }))
    render(<StemsSheet track={track} onClose={() => undefined} />)
    expect(screen.getByRole('alert')).toHaveTextContent('CUDA out of memory')
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(h.start).toHaveBeenCalledWith('t1')
  })

  it('rate limit and unavailable errors are explained', () => {
    setState(info({ status: 'none' }), { error: { t1: { kind: 'rate', message: 'x' } } })
    const { unmount } = render(<StemsSheet track={track} onClose={() => undefined} />)
    expect(screen.getByRole('alert')).toHaveTextContent('limit')
    unmount()
    setState(undefined, { error: { t1: { kind: 'unavailable', message: 'x' } } })
    render(<StemsSheet track={track} onClose={() => undefined} />)
    expect(screen.getByRole('alert')).toHaveTextContent('can’t separate')
  })
})

describe('StemsSheet ready', () => {
  const ready = (): StemsInfo =>
    info({ status: 'ready', progress: 100, stems: files, zipUrl: 'http://s/v1/media/stems-zip/t1/m?sig=x&exp=1', dj: { bpm: 152, key: 'G# minor', camelot: '1A' } })

  it('lists the stems with BPM, key and Camelot badges', () => {
    setState(ready())
    render(<StemsSheet track={track} onClose={() => undefined} />)
    const badges = screen.getByTestId('stems-badges')
    expect(within(badges).getByText('152 BPM')).toBeInTheDocument()
    expect(within(badges).getByText('Key G# minor')).toBeInTheDocument()
    expect(within(badges).getByText('Camelot 1A')).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(5)
    expect(screen.getByText('Vocals / A cappella')).toBeInTheDocument()
    expect(screen.getByText('Instrumental')).toBeInTheDocument()
  })

  it('previews a stem (pausing the song) and stops it again', async () => {
    ;(usePlayer as unknown as { setState: (s: unknown) => void }).setState({ status: 'playing', pause: h.pause })
    setState(ready())
    render(<StemsSheet track={track} onClose={() => undefined} />)
    await userEvent.click(screen.getByRole('button', { name: 'Preview Drums' }))
    expect(h.pause).toHaveBeenCalled()
    expect(window.HTMLMediaElement.prototype.play).toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Stop preview of Drums' }))
    expect(window.HTMLMediaElement.prototype.pause).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Preview Drums' })).toBeInTheDocument()
  })

  it('downloads a stem in the chosen format', async () => {
    setState(ready())
    render(<StemsSheet track={track} onClose={() => undefined} />)
    await userEvent.click(screen.getByRole('button', { name: 'Download Bass' }))
    expect(h.openExternal).toHaveBeenLastCalledWith(expect.stringMatching(/bass\?sig=x&exp=1&dl=1$/))
    await userEvent.click(screen.getByRole('radio', { name: 'mp3' }))
    await userEvent.click(screen.getByRole('button', { name: 'Download Bass' }))
    expect(h.openExternal).toHaveBeenLastCalledWith(expect.stringContaining('&dl=1&format=mp3'))
  })

  it('downloads the ZIP with the selected format', async () => {
    setState(ready())
    render(<StemsSheet track={track} onClose={() => undefined} />)
    await userEvent.click(screen.getByRole('radio', { name: 'wav' }))
    await userEvent.click(screen.getByRole('button', { name: 'Download all (ZIP)' }))
    expect(h.openExternal).toHaveBeenLastCalledWith('http://s/v1/media/stems-zip/t1/m?sig=x&exp=1&format=wav')
  })

  it('opens the mixer only when this song is the one playing', async () => {
    setState(ready())
    const onClose = vi.fn()
    render(<StemsSheet track={track} onClose={onClose} />)
    await userEvent.click(screen.getByRole('button', { name: 'Open the mixer' }))
    expect(h.enableMixer).toHaveBeenCalledWith('t1')
    expect(h.setFullscreen).toHaveBeenCalledWith(true)
    expect(onClose).toHaveBeenCalled()
  })

  it('disables the mixer button for a song that is not playing', () => {
    setState(ready())
    ;(usePlayer as unknown as { setState: (s: unknown) => void }).setState({ queue: { items: [{ track: { id: 'other' } }], index: 0 } })
    render(<StemsSheet track={track} onClose={() => undefined} />)
    expect(screen.getByRole('button', { name: 'Open the mixer' })).toBeDisabled()
    expect(screen.getByText('Play this song to use the mixer.')).toBeInTheDocument()
  })
})

describe('Android sheet', () => {
  it('offers the quick karaoke and the four-stem mixer', async () => {
    h.native = true
    h.kind = 'karaoke'
    ;(useStems as unknown as { setState: (s: unknown) => void }).setState({
      info: { t1: { status: 'none', progress: 0, model: 'm', stems: [], createdAt: null } }, busy: {}, error: {}, start: h.start, enableMixer: h.enableMixer
    })
    render(<StemsSheet track={track} onClose={() => undefined} />)
    await userEvent.click(screen.getByRole('button', { name: 'Prepare karaoke' }))
    expect(h.start).toHaveBeenLastCalledWith('t1')
    await userEvent.click(screen.getByRole('button', { name: /Prepare the mixer/ }))
    expect(h.start).toHaveBeenLastCalledWith('t1', true)
  })
})
