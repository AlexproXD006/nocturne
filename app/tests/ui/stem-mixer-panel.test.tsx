import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { fireEvent } from '@testing-library/react'

const h = vi.hoisted(() => ({ kind: { value: 'mixer' as 'mixer' | 'karaoke' }, enabled: { value: true } }))

vi.mock('@/stemsService', async () => {
  const { create } = await import('zustand')
  const useStems = create<Record<string, unknown>>(() => ({}))
  return { useStems, stemsMixerKind: () => h.kind.value, useStemsEnabled: () => h.enabled.value }
})

import { StemMixerPanel } from '@/components/StemMixerPanel'
import { useStems } from '@/stemsService'
import { cloneMixer, effectiveGains } from '@/lib/stems'
import type { StemsInfo } from '@/api/types'

const readyInfo: StemsInfo = {
  status: 'ready',
  progress: 100,
  model: 'm',
  createdAt: null,
  stems: (['vocals', 'drums', 'bass', 'other', 'instrumental'] as const).map((name) => ({ name, url: `u/${name}`, size: 1, format: 'flac' as const }))
}

type S = { setState: (s: unknown, replace?: boolean) => void; getState: () => Record<string, unknown> }
const store = useStems as unknown as S
const enableMixer = vi.fn()
const disableMixer = vi.fn()

function seed(over: Record<string, unknown> = {}): void {
  const refresh = vi.fn()
  store.setState(
    {
      info: { t1: readyInfo },
      mixerTrackId: null,
      mixerStatus: 'off',
      mixer: cloneMixer(),
      refresh,
      enableMixer,
      disableMixer,
      setFader: (n: string, g: number) => {
        const m = cloneMixer()
        const cur = store.getState().mixer as ReturnType<typeof cloneMixer>
        Object.assign(m, cur)
        store.setState({ mixer: { ...cur, [n]: { ...cur[n as 'vocals'], gain: g } } })
      },
      toggleMute: vi.fn(),
      toggleSolo: vi.fn(),
      resetMixer: vi.fn(),
      ...over
    },
    true
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  h.kind.value = 'mixer'
  h.enabled.value = true
  seed()
})

describe('StemMixerPanel', () => {
  it('renders nothing until the stems are ready or when the server lacks the capability', () => {
    seed({ info: { t1: { ...readyInfo, status: 'running' } } })
    const { container, rerender } = render(<StemMixerPanel trackId="t1" />)
    expect(container).toBeEmptyDOMElement()
    seed()
    h.enabled.value = false
    rerender(<StemMixerPanel trackId="t1" />)
    expect(container).toBeEmptyDOMElement()
  })

  it('loads the status when it is unknown', () => {
    const refresh = vi.fn()
    seed({ info: {}, refresh })
    render(<StemMixerPanel trackId="t1" />)
    expect(refresh).toHaveBeenCalledWith('t1')
  })

  it('the Mixer toggle enables the mixer for the track', async () => {
    render(<StemMixerPanel trackId="t1" />)
    expect(screen.queryByRole('group')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Mixer' }))
    expect(enableMixer).toHaveBeenCalledWith('t1', 'mixer')
  })

  it('shows 4 faders with mute / solo while on and toggling again disables it', async () => {
    seed({ mixerTrackId: 't1', mixerStatus: 'on' })
    render(<StemMixerPanel trackId="t1" />)
    expect(screen.getAllByRole('slider')).toHaveLength(4)
    for (const n of ['Vocals / A cappella', 'Drums', 'Bass', 'Other']) {
      expect(screen.getByRole('button', { name: `Mute ${n}` })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: `Solo ${n}` })).toBeInTheDocument()
    }
    fireEvent.change(screen.getByRole('slider', { name: 'Drums level' }), { target: { value: '35' } })
    const m = store.getState().mixer as ReturnType<typeof cloneMixer>
    expect(effectiveGains(m).drums).toBeCloseTo(0.35)
    await userEvent.click(screen.getByRole('button', { name: 'Mixer' }))
    expect(disableMixer).toHaveBeenCalled()
  })

  it('mute and solo buttons call the store and reflect state', async () => {
    const m = cloneMixer()
    m.bass.mute = true
    m.vocals.solo = true
    seed({ mixerTrackId: 't1', mixerStatus: 'on', mixer: m })
    render(<StemMixerPanel trackId="t1" />)
    expect(screen.getByRole('button', { name: 'Mute Bass' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Solo Vocals / A cappella' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('button', { name: 'Mute Drums' }))
    expect((store.getState().toggleMute as ReturnType<typeof vi.fn>).mock.calls[0]).toEqual(['drums'])
  })

  it('shows loading and error states', () => {
    seed({ mixerTrackId: 't1', mixerStatus: 'loading' })
    const { unmount } = render(<StemMixerPanel trackId="t1" />)
    expect(screen.getByText('Loading stems…')).toBeInTheDocument()
    unmount()
    seed({ mixerTrackId: 't1', mixerStatus: 'error' })
    render(<StemMixerPanel trackId="t1" />)
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t start the mixer.')
  })

  it('Android: only the Karaoke (no vocals) switch, no faders', async () => {
    h.kind.value = 'karaoke'
    render(<StemMixerPanel trackId="t1" />)
    expect(screen.queryByRole('slider')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Karaoke (no vocals)' }))
    expect(enableMixer).toHaveBeenCalledWith('t1', 'karaoke')
  })

  it('Android: karaoke on shows the hint and switches off', async () => {
    h.kind.value = 'karaoke'
    seed({ mixerTrackId: 't1', mixerStatus: 'on' })
    render(<StemMixerPanel trackId="t1" />)
    expect(screen.getByRole('button', { name: 'Karaoke (no vocals)' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText(/instrumental in place of the song/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Karaoke (no vocals)' }))
    expect(disableMixer).toHaveBeenCalled()
  })

  it('a mixer running for another track does not light this one up', () => {
    seed({ mixerTrackId: 't2', mixerStatus: 'on' })
    render(<StemMixerPanel trackId="t1" />)
    expect(screen.getByRole('button', { name: 'Mixer' })).toHaveAttribute('aria-pressed', 'false')
  })
})
