import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { LyricsSearchResult } from '@/api/types'
import { useUi } from '@/store/ui'
import { LyricsEditDialog } from '@/pages/admin/LyricsEditDialog'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  api: { lyrics: vi.fn(), adminSetLyrics: vi.fn(), adminDeleteLyrics: vi.fn(), searchLyrics: vi.fn(), saveUserLyrics: vi.fn(), deleteUserLyrics: vi.fn() }
}))
vi.mock('@/services', () => ({ api: h.api, platform: {}, useSession: (sel: (s: unknown) => unknown) => sel({ server: { capabilities: { lyricsEditor: true } } }) }))

const plain = (source: LyricsSearchResult['source'], n: number, title = 'Yellow'): LyricsSearchResult => ({
  source,
  title,
  artist: 'Coldplay',
  lines: Array.from({ length: n }, (_, i) => ({ text: `line ${i + 1}`, start: null }))
})
const timed: LyricsSearchResult = {
  source: 'lrclib',
  title: 'Yellow',
  artist: 'Coldplay',
  lines: [
    { text: 'Look at the stars', start: 1.5 },
    { text: 'Look how they shine', start: 65.25 }
  ]
}
const song = track('t1', { title: 'Yellow', artists: [{ id: 'a', name: 'Coldplay' }] })

const openUser = (): void => {
  render(<LyricsEditDialog track={song} userMode currentUserId="u1" onClose={() => undefined} />)
}
const goOnline = async (): Promise<void> => {
  await userEvent.click(screen.getByRole('tab', { name: 'Search online' }))
}

beforeEach(() => {
  Object.values(h.api).forEach((f) => f.mockReset())
  h.api.lyrics.mockResolvedValue({ synced: null, plain: null })
  h.api.saveUserLyrics.mockResolvedValue({})
  useUi.setState({ toasts: [] })
})

describe('LyricsEditDialog tabs', () => {
  it('has three keyboard-accessible tabs (arrow keys move and select)', async () => {
    openUser()
    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((t) => t.textContent)).toEqual(['Text', 'File', 'Search online'])
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
    tabs[0]!.focus()
    await userEvent.keyboard('{ArrowRight}')
    expect(screen.getByRole('tab', { name: 'File' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'File' })).toHaveFocus()
    await userEvent.keyboard('{End}')
    expect(screen.getByRole('tab', { name: 'Search online' })).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{ArrowRight}')
    expect(screen.getByRole('tab', { name: 'Text' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toBeInTheDocument()
  })

  it('prefills the query, warns on an empty field without a request, Enter searches', async () => {
    h.api.searchLyrics.mockResolvedValue({ results: [] })
    openUser()
    await goOnline()
    const q = screen.getByLabelText('Song or artist')
    expect(q).toHaveValue('Coldplay - Yellow')
    await userEvent.clear(q)
    await userEvent.click(screen.getByRole('button', { name: 'Search lyrics' }))
    expect(screen.getByText('Type a song or artist to search.')).toBeInTheDocument()
    expect(q).toHaveFocus()
    expect(h.api.searchLyrics).not.toHaveBeenCalled()
    await userEvent.type(q, 'Coldplay Yellow{Enter}')
    await waitFor(() => expect(h.api.searchLyrics).toHaveBeenCalledWith('Coldplay Yellow', expect.anything()))
    expect(await screen.findByText(/No lyrics found/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Search lyrics' })).toBeEnabled()
  })

  it('disables the button while searching, shows source toggles, a 20-line preview and copies the text', async () => {
    let resolve!: (v: unknown) => void
    h.api.searchLyrics.mockReturnValue(new Promise((r) => (resolve = r)))
    openUser()
    await goOnline()
    await userEvent.click(screen.getByRole('button', { name: 'Search lyrics' }))
    expect(screen.getByRole('button', { name: 'Searching…' })).toBeDisabled()
    await act(async () => resolve({ results: [plain('genius', 47), plain('lyricsmania', 30, 'Other')] }))
    const g = screen.getByRole('button', { name: 'Genius · 47' })
    expect(g).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'LyricsMania · 30' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByTestId('lyrics-online-results')).toHaveAttribute('aria-live', 'polite')
    const prev = screen.getByTestId('lyrics-online-preview')
    expect(prev.querySelectorAll('li')).toHaveLength(20)
    expect(prev).toHaveTextContent('… and 27 more lines')
    await userEvent.click(screen.getByRole('button', { name: 'LyricsMania · 30' }))
    expect(screen.getByTestId('lyrics-online-preview')).toHaveTextContent('Other')
    await userEvent.click(screen.getByRole('button', { name: 'Genius · 47' }))
    await userEvent.click(screen.getByRole('button', { name: 'Use these lyrics' }))
    expect(screen.getByRole('tab', { name: 'Text' })).toHaveAttribute('aria-selected', 'true')
    expect((screen.getByLabelText('Lyrics text') as HTMLTextAreaElement).value.split('\n')).toHaveLength(47)
    expect(screen.getByTestId('lyrics-edit-notice')).toHaveTextContent(/review/i)
    await userEvent.click(screen.getByRole('button', { name: 'Save lyrics' }))
    await waitFor(() => expect(h.api.saveUserLyrics).toHaveBeenCalledTimes(1))
    expect(h.api.saveUserLyrics.mock.calls[0]![1]).toMatchObject({ format: 'plain', source: 'genius' })
  })

  it('ignores a stale response when the query changed during the search', async () => {
    const pending: Array<(v: unknown) => void> = []
    h.api.searchLyrics.mockImplementation(() => new Promise((r) => pending.push(r)))
    openUser()
    await goOnline()
    await userEvent.click(screen.getByRole('button', { name: 'Search lyrics' }))
    await userEvent.type(screen.getByLabelText('Song or artist'), ' live')
    expect(screen.getByRole('button', { name: 'Search lyrics' })).toBeEnabled()
    await userEvent.click(screen.getByRole('button', { name: 'Search lyrics' }))
    await act(async () => pending[1]!({ results: [plain('lrclib', 5, 'Fresh')] }))
    await act(async () => pending[0]!({ results: [plain('genius', 9, 'Stale')] }))
    expect(screen.getByRole('button', { name: 'LRCLIB · 5' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Genius/ })).not.toBeInTheDocument()
    expect(screen.getByTestId('lyrics-online-preview')).toHaveTextContent('Fresh')
  })

  it('shows errors in the results area and re-enables the button', async () => {
    h.api.searchLyrics.mockRejectedValue(new Error('network down'))
    openUser()
    await goOnline()
    await userEvent.click(screen.getByRole('button', { name: 'Search lyrics' }))
    await waitFor(() => expect(screen.getByTestId('lyrics-online-results')).toHaveTextContent(/network down|went wrong|error/i))
    expect(screen.getByRole('button', { name: 'Search lyrics' })).toBeEnabled()
  })

  it('renders lyrics as text, never HTML', async () => {
    const evil: LyricsSearchResult = { source: 'genius', title: '<img src=x onerror=alert(1)>', artist: 'A', lines: [{ text: '<b>bold</b><script>x()</script>', start: null }] }
    h.api.searchLyrics.mockResolvedValue({ results: [evil] })
    openUser()
    await goOnline()
    await userEvent.click(screen.getByRole('button', { name: 'Search lyrics' }))
    const prev = await screen.findByTestId('lyrics-online-preview')
    expect(prev.querySelector('b, script, img')).toBeNull()
    expect(prev).toHaveTextContent('<b>bold</b><script>x()</script>')
    expect(prev).toHaveTextContent('<img src=x onerror=alert(1)>')
  })

  it('a timed result keeps its timestamps and saves as LRC only while the text is untouched', async () => {
    h.api.searchLyrics.mockResolvedValue({ results: [timed] })
    openUser()
    await goOnline()
    await userEvent.click(screen.getByRole('button', { name: 'Search lyrics' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Use these lyrics' }))
    expect(screen.getByLabelText('Lyrics text')).toHaveValue('Look at the stars\nLook how they shine')
    await userEvent.click(screen.getByRole('button', { name: 'Save lyrics' }))
    await waitFor(() => expect(h.api.saveUserLyrics).toHaveBeenCalledWith('t1', { format: 'lrc', content: '[00:01.50] Look at the stars\n[01:05.25] Look how they shine', source: 'lrclib' }))
  })

  it('a timed result edited by hand is saved as plain text', async () => {
    h.api.searchLyrics.mockResolvedValue({ results: [timed] })
    openUser()
    await goOnline()
    await userEvent.click(screen.getByRole('button', { name: 'Search lyrics' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Use these lyrics' }))
    await userEvent.type(screen.getByLabelText('Lyrics text'), '!')
    await userEvent.click(screen.getByRole('button', { name: 'Save lyrics' }))
    await waitFor(() => expect(h.api.saveUserLyrics).toHaveBeenCalledTimes(1))
    expect(h.api.saveUserLyrics.mock.calls[0]![1]).toMatchObject({ format: 'plain', content: 'Look at the stars\nLook how they shine!' })
  })

  it('the file tab loads a .lrc into the text tab; user save shows a toast; remove only for author/admin', async () => {
    h.api.lyrics.mockResolvedValue({ synced: '[00:01.00] stored', plain: null, source: 'user', editedBy: 'someone-else' })
    openUser()
    await waitFor(() => expect(screen.getByLabelText('Lyrics text')).toHaveValue('[00:01.00] stored'))
    expect(screen.queryByRole('button', { name: 'Remove lyrics' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('tab', { name: 'File' }))
    await userEvent.upload(screen.getByTestId('lyrics-edit-file'), new File(['[00:02.00] from file'], 'a.lrc', { type: 'text/plain' }))
    await waitFor(() => expect(screen.getByLabelText('Lyrics text')).toHaveValue('[00:02.00] from file'))
    await userEvent.click(screen.getByRole('button', { name: 'Save lyrics' }))
    await waitFor(() => expect(h.api.saveUserLyrics).toHaveBeenCalledWith('t1', { format: 'lrc', content: '[00:02.00] from file', source: 'file' }))
    expect(useUi.getState().toasts.length).toBeGreaterThan(0)
  })

  it('the author can remove their lyrics', async () => {
    h.api.lyrics.mockResolvedValue({ synced: null, plain: 'mine', source: 'user', editedBy: 'u1' })
    h.api.deleteUserLyrics.mockResolvedValue(undefined)
    openUser()
    await userEvent.click(await screen.findByRole('button', { name: 'Remove lyrics' }))
    await waitFor(() => expect(h.api.deleteUserLyrics).toHaveBeenCalledWith('t1'))
  })
})
