import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { LyricsReport } from '@/api/types'
import { LyricsReports } from '@/pages/admin/lyrics/LyricsReports'
import { useUi } from '@/store/ui'

const h = vi.hoisted(() => ({
  caps: { lyricsReports: true } as Record<string, boolean>,
  api: { adminLyricsReports: vi.fn(), adminResolveLyricsReport: vi.fn(), adminLyricsHistory: vi.fn(), adminRevertLyrics: vi.fn(), lyrics: vi.fn() }
}))
vi.mock('@/hooks/useLyrics', () => ({ invalidateLyrics: vi.fn() }))
vi.mock('@/components/common', async (orig) => ({ ...(await orig<typeof import('@/components/common')>()), Artwork: () => null }))
vi.mock('@/services', () => ({
  api: h.api,
  platform: {},
  useSession: (sel: (s: unknown) => unknown) => sel({ server: { capabilities: h.caps }, session: { user: { id: 'admin1' } } })
}))

const rep = (id: string, over: Partial<LyricsReport> = {}): LyricsReport => ({
  id,
  track: { id: `t-${id}`, title: `Song ${id}`, artist: 'Some Artist' },
  user: { id: 'u1', name: 'Ana' },
  reason: 'out_of_sync',
  comment: 'two seconds late',
  createdAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
  status: 'open',
  ...over
})

beforeEach(() => {
  h.caps = { lyricsReports: true }
  Object.values(h.api).forEach((f) => f.mockReset())
  h.api.adminLyricsReports.mockResolvedValue([rep('r1'), rep('r2', { reason: 'wrong_song', comment: '' })])
  h.api.adminResolveLyricsReport.mockResolvedValue({ ok: true })
  h.api.lyrics.mockResolvedValue({ synced: '[00:01.00] hi', plain: null })
  useUi.setState({ toasts: [] })
})

describe('admin lyrics reports', () => {
  it('lists open reports with track, reporter, reason, comment and age', async () => {
    render(<LyricsReports />)
    const items = await screen.findAllByTestId('lyrics-report')
    expect(h.api.adminLyricsReports).toHaveBeenCalledWith('open', expect.anything())
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('Song r1')
    expect(items[0]).toHaveTextContent('Some Artist')
    expect(items[0]).toHaveTextContent('They are out of sync')
    expect(items[0]).toHaveTextContent('Reported by Ana')
    expect(items[0]).toHaveTextContent('two seconds late')
    expect(items[0]).toHaveTextContent(/3 hr\. ago|3 h ago|3 hr ago/)
    expect(items[1]).toHaveTextContent('No comment')
  })

  it('Resolve and Dismiss call the endpoint, remove the row and toast', async () => {
    render(<LyricsReports />)
    await screen.findAllByTestId('lyrics-report')
    await userEvent.click(screen.getByRole('button', { name: 'Resolve: Song r1' }))
    await waitFor(() => expect(h.api.adminResolveLyricsReport).toHaveBeenCalledWith('r1', 'resolved'))
    await waitFor(() => expect(screen.getAllByTestId('lyrics-report')).toHaveLength(1))
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss: Song r2' }))
    await waitFor(() => expect(h.api.adminResolveLyricsReport).toHaveBeenCalledWith('r2', 'dismissed'))
    expect(await screen.findByText('No open reports')).toBeInTheDocument()
    expect(useUi.getState().toasts.map((t) => t.message)).toEqual(expect.arrayContaining(['Report resolved', 'Report dismissed']))
  })

  it('a failed action keeps the report and shows an error toast', async () => {
    h.api.adminResolveLyricsReport.mockRejectedValue(new Error('nope'))
    render(<LyricsReports />)
    await screen.findAllByTestId('lyrics-report')
    await userEvent.click(screen.getByRole('button', { name: 'Resolve: Song r1' }))
    await waitFor(() => expect(useUi.getState().toasts.some((t) => t.tone === 'error')).toBe(true))
    expect(screen.getAllByTestId('lyrics-report')).toHaveLength(2)
  })

  it('opens the lyrics editor for the reported track', async () => {
    render(<LyricsReports />)
    await screen.findAllByTestId('lyrics-report')
    await userEvent.click(screen.getByRole('button', { name: 'Open editor: Song r1' }))
    expect(await screen.findByRole('dialog', { name: 'Edit lyrics' })).toBeInTheDocument()
    await waitFor(() => expect(h.api.lyrics).toHaveBeenCalledWith('t-r1', expect.anything()))
  })

  it('History (with lyricsHistory) lists versions and restores one', async () => {
    h.caps = { lyricsReports: true, lyricsHistory: true }
    h.api.adminLyricsHistory.mockResolvedValue([{ id: 'v9', at: '2026-01-02T10:00:00Z', by: 'Marcos', source: 'tap-sync', format: 'lrc', lines: 42 }])
    h.api.adminRevertLyrics.mockResolvedValue({})
    render(<LyricsReports />)
    await screen.findAllByTestId('lyrics-report')
    await userEvent.click(screen.getByRole('button', { name: 'History: Song r1' }))
    const dlg = await screen.findByRole('dialog', { name: 'Lyrics history' })
    expect(within(dlg).getByText(/42 lines · LRC/)).toBeInTheDocument()
    await userEvent.click(within(dlg).getByRole('button', { name: 'Restore' }))
    await waitFor(() => expect(h.api.adminRevertLyrics).toHaveBeenCalledWith('t-r1', 'v9'))
    expect(useUi.getState().toasts.map((t) => t.message)).toContain('Version restored')
  })

  it('has no History button without the capability, and renders nothing without lyricsReports', async () => {
    const { container, unmount } = render(<LyricsReports />)
    await screen.findAllByTestId('lyrics-report')
    expect(screen.queryByRole('button', { name: /History/ })).toBeNull()
    unmount()
    h.caps = {}
    h.api.adminLyricsReports.mockClear()
    const r = render(<LyricsReports />)
    expect(r.container).toBeEmptyDOMElement()
    expect(h.api.adminLyricsReports).not.toHaveBeenCalled()
    void container
  })
})
