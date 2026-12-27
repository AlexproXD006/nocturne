import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { LyricsTab } from '@/pages/admin/LyricsTab'

const h = vi.hoisted(() => ({
  api: { adminLyricsCoverage: vi.fn(), adminTracks: vi.fn(), adminLyricsRetryStatus: vi.fn() }
}))
vi.mock('@/components/common', async (orig) => ({ ...(await orig<typeof import('@/components/common')>()), Artwork: () => null }))
vi.mock('@/pages/admin/lyrics/BulkImport', () => ({ BulkImport: () => null }))
vi.mock('@/services', async () => {
  const usePlayer = Object.assign(() => undefined, { getState: () => ({}) })
  const { connectMocks } = await import('../helpers/services-mock')
  return {
    api: h.api,
    platform: {},
    getEngine: () => null,
    lrclib: { find: vi.fn() },
    useSession: Object.assign((sel: (s: unknown) => unknown) => sel({ server: { capabilities: {} } }), { getState: () => ({}) }),
    usePlayer,
    ...connectMocks(usePlayer)
  }
})

beforeEach(() => {
  Object.values(h.api).forEach((f) => f.mockReset())
  h.api.adminLyricsCoverage.mockResolvedValue({ total: 10, synced: 5, plain: 1, instrumental: 0, none: 4, withLyrics: 6, bySource: { stored: 1, lrcFile: 1, auto: 4, novaLrc: 0 } })
  h.api.adminTracks.mockResolvedValue({ items: [], total: 0, offset: 0, limit: 50 })
})

describe('admin retry status', () => {
  it('shows last / next run and the counters', async () => {
    h.api.adminLyricsRetryStatus.mockResolvedValue({ lastRun: { startedAt: '2026-12-12T20:00:00Z', finishedAt: '2026-12-12T20:05:00Z', checked: 42, found: 5 }, nextRunAt: null })
    render(<LyricsTab />)
    const line = await screen.findByTestId('lyrics-retry-status')
    expect(line).toHaveTextContent('2026')
    expect(line).toHaveTextContent('42 checked, 5 found')
    expect(line).toHaveTextContent('next not scheduled')
    expect(line).not.toHaveTextContent('never')
  })

  it('stays hidden when the server has no such endpoint', async () => {
    h.api.adminLyricsRetryStatus.mockRejectedValue(new Error('404'))
    render(<LyricsTab />)
    await waitFor(() => expect(h.api.adminLyricsRetryStatus).toHaveBeenCalled())
    await screen.findByTestId('lyrics-coverage')
    expect(screen.queryByTestId('lyrics-retry-status')).toBeNull()
  })
})
