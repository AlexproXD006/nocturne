import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { AdminTrack } from '@/api/types'
import { LyricsTab } from '@/pages/admin/LyricsTab'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({ api: { adminTracks: vi.fn(), adminLyricsCoverage: vi.fn(), adminSetLyrics: vi.fn(), adminDeleteLyrics: vi.fn() } }))
vi.mock('@/services', async () => {
  const usePlayer = Object.assign(() => undefined, { getState: () => ({}) })
  const { connectMocks } = await import('../helpers/services-mock')
  return {
    api: h.api,
    platform: {},
    getEngine: () => null,
    lrclib: { find: vi.fn() },
    useSession: Object.assign((sel: (s: unknown) => unknown) => sel({ server: null }), { getState: () => ({}) }),
    usePlayer,
    ...connectMocks(usePlayer)
  }
})

const song = (id: string, over: Partial<AdminTrack> = {}): AdminTrack => ({ ...track(id, { title: `Song ${id}` }), ...over })

beforeEach(() => {
  Object.values(h.api).forEach((f) => f.mockReset())
  h.api.adminLyricsCoverage.mockResolvedValue({
    total: 2046, synced: 1500, plain: 300, instrumental: 6, none: 240, withLyrics: 1800,
    bySource: { stored: 2, lrcFile: 100, auto: 1650, novaLrc: 48 }
  })
  h.api.adminTracks.mockImplementation(async (o: { lyrics?: string }) => ({
    items: o.lyrics === 'unsynced' ? [song('u1', { lyricsStatus: 'plain', lyricsSource: 'auto' })] : o.lyrics === 'present' ? [song('p1', { lyricsStatus: 'synced', lyricsSource: 'auto' })] : [song('m1')],
    offset: 0, limit: 50, total: 1
  }))
  globalThis.IntersectionObserver = class { observe(): void {} unobserve(): void {} disconnect(): void {} takeRecords(): [] { return [] } } as never
})

describe('LyricsTab coverage across all sources', () => {
  it('shows the breakdown bar, legend and per-source counts', async () => {
    render(<LyricsTab />)
    const box = await screen.findByTestId('lyrics-coverage')
    expect(box).toHaveTextContent('1,800')
    expect(box).toHaveTextContent('240 missing')
    const legend = screen.getByTestId('lyrics-coverage-legend')
    expect(legend).toHaveTextContent('Synced: 1,500')
    expect(legend).toHaveTextContent('Plain only: 300')
    expect(legend).toHaveTextContent('None: 240')
    expect(legend).toHaveTextContent('Instrumental: 6')
    expect(screen.getByTestId('lyrics-coverage-bar').children).toHaveLength(4)
    expect(screen.getByTestId('lyrics-coverage-sources')).toHaveTextContent('automatic 1,650')
  })

  it('the missing list can be filtered to tracks that are not synced', async () => {
    render(<LyricsTab />)
    await screen.findByText('Song m1')
    await userEvent.click(screen.getByRole('button', { name: 'Not synced only' }))
    expect(await screen.findByText('Song u1')).toBeInTheDocument()
    expect(h.api.adminTracks).toHaveBeenCalledWith(expect.objectContaining({ lyrics: 'unsynced' }))
    expect(screen.getByRole('button', { name: 'Not synced only' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('lyrics that come from automatic sources have no Remove button', async () => {
    render(<LyricsTab />)
    await screen.findByText('Song p1')
    await waitFor(() => expect(screen.queryByRole('button', { name: /Remove lyrics from Song p1/i })).not.toBeInTheDocument())
  })
})
