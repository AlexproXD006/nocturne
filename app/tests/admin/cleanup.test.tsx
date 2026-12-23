import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  adminCleanup: vi.fn(),
  adminCleanupScan: vi.fn(),
  adminCleanupApply: vi.fn(),
  adminCleanupIgnore: vi.fn(),
  adminCleanupHistory: vi.fn(),
  adminCleanupUndo: vi.fn(),
  adminEditTrack: vi.fn(),
  adminTracks: vi.fn(),
  adminDeleteTrack: vi.fn(),
  adminStats: vi.fn(),
  adminJobs: vi.fn(),
  playTracks: vi.fn(),
  capabilities: {} as { admin?: boolean; cleanup?: boolean }
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({
    status: 'signedIn',
    session: { user: { id: 'u', role: 'admin' } },
    server: {
      name: 'Test',
      version: '1',
      get capabilities() {
        return h.capabilities
      }
    }
  }))
  const useConnectivity = create(() => ({ online: true }))
  return { platform: { kind: 'web', hostedOrigin: null }, playback: { playTracks: h.playTracks }, useSession, useConnectivity, api: h }
})

import { CleanupTab } from '@/pages/admin/CleanupTab'
import { LibraryTab } from '@/pages/admin/LibraryTab'
import { AdminPage } from '@/pages/admin/AdminPage'
import { jobsStore } from '@/pages/admin/useJobs'
import { useUi } from '@/store/ui'
import { useNav } from '@/store/nav'
import { resources } from '@/lib/resource'
import { setLanguagePref } from '@/i18n'

const track = (id: string, title: string, over = {}) => ({ id, title, artists: [{ id: 'ar', name: 'Band' }], album: { id: 'al', title: 'Record' }, duration: 60, artwork: [], format: 'flac', sizeBytes: 2048, playCount: 3, ...over })
const page = <T,>(items: T[]) => ({ items, offset: 0, limit: 50, total: items.length })
const data = (id: string, title: string, confidence: number) => ({
  id,
  kind: 'data',
  confidence,
  source: 'deezer',
  track: track(`t-${id}`, title),
  before: { title, artist: '', album: '' },
  after: { title: `${title} fixed`, artist: 'Band', album: 'Record' }
})
const duplicate = {
  id: 'dup',
  kind: 'duplicate',
  confidence: 0.8,
  source: 'title',
  tracks: [
    { ...track('a', 'Twin'), likes: 1, playlists: 2 },
    { ...track('b', 'Twin', { format: 'mp3' }), likes: 0, playlists: 0 }
  ],
  keep: 'a'
}
const scan = (over = {}) => ({ running: false, done: 0, total: 0, finishedAt: '2026-01-01T00:00:00Z', ...over })
const overview = (items: unknown[], over = {}) => ({ scan: scan(over), items })
const result = (over = {}) => ({ batchId: 'b1', applied: [], stale: [], failed: [], ...over })
const toasts = () => useUi.getState().toasts.map((t) => t.message)
const toastAction = () => useUi.getState().toasts.find((t) => t.action)?.action
const box = (title: string) => screen.getByRole('checkbox', { name: `Select ${title}` })

beforeEach(() => {
  vi.clearAllMocks()
  h.capabilities = { admin: true, cleanup: true }
  vi.stubGlobal('IntersectionObserver', class {
    observe(): void {}
    disconnect(): void {}
  })
  setLanguagePref('en')
  resources.clear()
  jobsStore.reset()
  useUi.setState({ toasts: [] })
  h.adminJobs.mockResolvedValue({ jobs: [] })
  h.adminCleanup.mockResolvedValue(overview([data('p1', 'One', 0.9), data('p2', 'Two', 0.5), duplicate]))
  h.adminCleanupHistory.mockResolvedValue(page([]))
  h.adminCleanupUndo.mockResolvedValue({ undone: ['c1'], failed: [] })
  h.adminTracks.mockResolvedValue(page([track('t1', 'Song', { artists: [{ id: 'x', name: 'Ann' }, { id: 'y', name: 'Bob' }] })]))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('clean-up: reviewing', () => {
  it('starts with nothing selected and selects only the safe ones', async () => {
    render(<CleanupTab />)
    await screen.findByRole('checkbox', { name: 'Select One' })
    expect(screen.getAllByRole('checkbox').filter((c) => (c as HTMLInputElement).checked)).toEqual([])
    expect(screen.queryByRole('button', { name: /^Apply/ })).not.toBeInTheDocument()
    await userEvent.click(box('Two'))
    await userEvent.click(screen.getByRole('button', { name: 'Select the safe ones' }))
    expect(box('One')).toBeChecked()
    expect(box('Two')).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Apply 1' })).toBeInTheDocument()
  })

  it('applies what is selected, with the hand corrections, and undoes it from the notice', async () => {
    h.adminCleanupApply.mockResolvedValue(result({ applied: ['p1', 'p2'] }))
    render(<CleanupTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Correct the proposal for One' }))
    const title = screen.getByRole('textbox', { name: 'Proposed title for One' })
    await userEvent.clear(title)
    await userEvent.click(box('One'))
    expect(screen.getByRole('button', { name: 'Apply 1' })).toBeDisabled()
    expect(screen.getByText('The title cannot be empty.')).toBeInTheDocument()
    await userEvent.type(title, 'Mine')
    await userEvent.click(box('Two'))
    h.adminCleanup.mockResolvedValue(overview([duplicate]))
    await userEvent.click(screen.getByRole('button', { name: 'Apply 2' }))
    expect(h.adminCleanupApply).toHaveBeenCalledWith([{ id: 'p1', after: { title: 'Mine', artist: 'Band', album: 'Record' } }, { id: 'p2' }], undefined)
    await waitFor(() => expect(toasts()).toContain('2 changes made'))
    expect(await screen.findByText('All in order')).toBeInTheDocument()
    act(() => toastAction()?.run())
    await waitFor(() => expect(h.adminCleanupUndo).toHaveBeenCalledWith({ batchId: 'b1' }))
  })

  it('sends the chosen song to keep', async () => {
    h.adminCleanupApply.mockResolvedValue(result({ applied: ['dup'] }))
    render(<CleanupTab />)
    await userEvent.click(await screen.findByRole('radio', { name: 'Duplicates (1)' }))
    const radios = screen.getAllByRole('radio', { name: /^Keep this one/ })
    expect(radios[0]).toBeChecked()
    await userEvent.click(radios[1]!)
    await userEvent.click(box('Twin'))
    await userEvent.click(screen.getByRole('button', { name: 'Apply 1' }))
    expect(h.adminCleanupApply).toHaveBeenCalledWith([{ id: 'dup', keep: 'b' }], undefined)
  })

  it('sends in chunks of 20', async () => {
    const many = Array.from({ length: 45 }, (_, i) => data(`p${i}`, `Song ${i}`, 1))
    h.adminCleanup.mockResolvedValue(overview(many))
    h.adminCleanupApply.mockImplementation(async (items: { id: string }[]) => result({ applied: items.map((x) => x.id) }))
    render(<CleanupTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Select the safe ones' }))
    await userEvent.click(screen.getByRole('button', { name: 'Apply 45' }))
    await waitFor(() => expect(toasts()).toContain('45 changes made'))
    expect(h.adminCleanupApply.mock.calls.map((c) => (c[0] as unknown[]).length)).toEqual([20, 20, 5])
  })

  it('sends the chunks as one batch and undoes it once', async () => {
    const many = Array.from({ length: 45 }, (_, i) => data(`p${i}`, `Song ${i}`, 1))
    h.adminCleanup.mockResolvedValue(overview(many))
    h.adminCleanupApply.mockImplementation(async (items: { id: string }[], batchId?: string) => result({ batchId: batchId ?? 'b-first', applied: items.map((x) => x.id) }))
    render(<CleanupTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Select the safe ones' }))
    await userEvent.click(screen.getByRole('button', { name: 'Apply 45' }))
    await waitFor(() => expect(toasts()).toContain('45 changes made'))
    expect(h.adminCleanupApply.mock.calls.map((c) => c[1])).toEqual([undefined, 'b-first', 'b-first'])
    expect(useUi.getState().toasts.filter((x) => x.action)).toHaveLength(1)
    act(() => toastAction()?.run())
    await waitFor(() => expect(h.adminCleanupUndo).toHaveBeenCalledWith({ batchId: 'b-first' }))
    expect(h.adminCleanupUndo).toHaveBeenCalledTimes(1)
  })

  it('shows the proposed cover next to the current one, same size, only when there is one', async () => {
    const withCover = { ...data('p1', 'One', 0.9), after: { title: 'One fixed', artist: 'Band', album: 'Record', coverUrl: 'https://covers.test/new.jpg' } }
    h.adminCleanup.mockResolvedValue(overview([withCover, data('p2', 'Two', 0.5)]))
    // Without an observer the covers get their src at once, so the alt text is there to find.
    vi.stubGlobal('IntersectionObserver', undefined)
    render(<CleanupTab />)
    const cover = await screen.findByRole('img', { name: 'New cover for One' })
    expect(cover).toHaveClass('h-11', 'w-11')
    expect(screen.getAllByText('→')).toHaveLength(1)
  })

  it('shows stale ones and failures; the rest leaves the list', async () => {
    h.adminCleanup.mockResolvedValue(overview([data('p1', 'One', 1), data('p2', 'Two', 1), data('p3', 'Three', 1)]))
    h.adminCleanupApply.mockImplementation(async () => {
      h.adminCleanup.mockResolvedValue(overview([data('p3', 'Three', 1)]))
      return result({ applied: ['p1'], stale: ['p2'], failed: [{ id: 'p3', message: 'No space left' }] })
    })
    render(<CleanupTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Select the safe ones' }))
    await userEvent.click(screen.getByRole('button', { name: 'Apply 3' }))
    expect(await screen.findByText('1 has changed in the meantime: search again')).toBeInTheDocument()
    expect(screen.getByText('No space left')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'Select One' })).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'Select Two' })).not.toBeInTheDocument()
    expect(box('Three')).toBeChecked()
  })

  it('ignoring takes it off the list', async () => {
    h.adminCleanupIgnore.mockResolvedValue(undefined)
    render(<CleanupTab />)
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Select One' }))
    await userEvent.click(screen.getByRole('button', { name: 'Ignore' }))
    expect(h.adminCleanupIgnore).toHaveBeenCalledWith(['p1'])
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'Select One' })).not.toBeInTheDocument())
    expect(box('Two')).toBeInTheDocument()
  })

  it('works with the keyboard', async () => {
    render(<CleanupTab />)
    const first = await screen.findByRole('checkbox', { name: 'Select One' })
    first.focus()
    await userEvent.keyboard(' ')
    expect(first).toBeChecked()
    await userEvent.tab()
    expect(screen.getByRole('button', { name: 'Play One' })).toHaveFocus()
    await userEvent.tab()
    expect(screen.getByRole('button', { name: 'Correct the proposal for One' })).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    await userEvent.tab()
    expect(screen.getByRole('textbox', { name: 'Proposed title for One' })).toHaveFocus()
    screen.getByRole('radio', { name: 'Duplicates (1)' }).focus()
    await userEvent.keyboard('{Enter}')
    screen.getAllByRole('radio', { name: /^Keep this one/ })[0]!.focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(screen.getAllByRole('radio', { name: /^Keep this one/ })[1]).toBeChecked()
  })

  it('tells apart never searched and all in order, and retries after an error', async () => {
    h.adminCleanup.mockRejectedValueOnce(new Error('Down')).mockResolvedValue(overview([], { finishedAt: null }))
    render(<CleanupTab />)
    await userEvent.click(await screen.findByRole('button', { name: /try again/i }))
    expect(await screen.findByText('No search yet')).toBeInTheDocument()
  })
})

describe('clean-up: searching', () => {
  it('checks every 2 s while it runs and stops when it ends', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    h.adminCleanup.mockResolvedValue(overview([], { running: true, done: 34, total: 125 }))
    render(<CleanupTab />)
    expect(await screen.findByText('34 of 125')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Find problems' })).toBeDisabled()
    h.adminCleanup.mockResolvedValue(overview([data('p1', 'One', 1)]))
    await act(() => vi.advanceTimersByTimeAsync(2000))
    expect(await screen.findByRole('checkbox', { name: 'Select One' })).toBeInTheDocument()
    const calls = h.adminCleanup.mock.calls.length
    await act(() => vi.advanceTimersByTimeAsync(10_000))
    expect(h.adminCleanup).toHaveBeenCalledTimes(calls)
  })

  it('stops checking when the tab is left', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    h.adminCleanup.mockResolvedValue(overview([], { running: true }))
    h.adminCleanupScan.mockResolvedValue({ jobId: 'j' })
    const view = render(<CleanupTab />)
    await screen.findByRole('progressbar')
    await act(() => vi.advanceTimersByTimeAsync(4000))
    expect(h.adminCleanup.mock.calls.length).toBeGreaterThan(1)
    view.unmount()
    const calls = h.adminCleanup.mock.calls.length
    await act(() => vi.advanceTimersByTimeAsync(10_000))
    expect(h.adminCleanup).toHaveBeenCalledTimes(calls)
  })

  it('starts a search', async () => {
    h.adminCleanupScan.mockImplementation(async () => {
      h.adminCleanup.mockResolvedValue(overview([], { running: true }))
      return { jobId: 'j' }
    })
    render(<CleanupTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Find problems' }))
    expect(h.adminCleanupScan).toHaveBeenCalled()
    expect(await screen.findByRole('progressbar')).toBeInTheDocument()
  })
})

describe('clean-up: history', () => {
  const change = (id: string, title: string, over = {}) => ({ id, batchId: 'b1', kind: 'data', before: { title: `${title} old` }, after: { title }, at: '2026-01-02T10:00:00Z', by: 'root', state: 'applied', ...over })

  it('undoes one change and a whole batch; undone ones have no button', async () => {
    h.adminCleanupHistory.mockResolvedValue(page([change('c1', 'One'), change('c2', 'Two'), change('c3', 'Three', { state: 'undone' })]))
    render(<CleanupTab />)
    await userEvent.click(await screen.findByRole('radio', { name: 'History (3)' }))
    expect(screen.queryByRole('button', { name: 'Undo the change to Three' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Undo the change to One' }))
    expect(h.adminCleanupUndo).toHaveBeenCalledWith({ ids: ['c1'] })
    await waitFor(() => expect(toasts()).toContain('1 change undone'))
    await userEvent.click(await screen.findByRole('button', { name: /^Undo all changes from/ }))
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Undo all' }))
    expect(h.adminCleanupUndo).toHaveBeenLastCalledWith({ batchId: 'b1' })
  })

  it('shows the song kept by a duplicate change and how many copies it hid', async () => {
    const merged = (id: string, batchId: string, tracks: unknown[]) => ({ id, batchId, kind: 'duplicate', tracks, at: '2026-01-02T10:00:00Z', by: 'root', state: 'applied' })
    h.adminCleanupHistory.mockResolvedValue(
      page([
        merged('d1', 'b1', [track('a', 'Twin'), track('b', 'Twin', { format: 'mp3' })]),
        merged('d2', 'b2', [track('c', 'Solo'), track('d', 'Solo'), track('e', 'Solo')])
      ])
    )
    render(<CleanupTab />)
    await userEvent.click(await screen.findByRole('radio', { name: 'History (2)' }))
    expect(screen.getByText('Twin')).toBeInTheDocument()
    expect(screen.getByText('This one was kept. 1 hidden copy')).toBeInTheDocument()
    expect(screen.getByText('Solo')).toBeInTheDocument()
    expect(screen.getByText('This one was kept. 2 hidden copies')).toBeInTheDocument()
  })
})

describe('clean-up: only with the capability', () => {
  it('has a tab after Library only when the server can', () => {
    h.adminStats.mockReturnValue(new Promise(() => undefined))
    useNav.getState().replace({ name: 'admin', tab: 'jobs' })
    const view = render(<AdminPage />)
    const names = screen.getAllByRole('tab').map((t) => t.textContent)
    expect(names.indexOf('Clean-up')).toBe(names.indexOf('Library') + 1)
    view.unmount()
    h.capabilities = { admin: true }
    render(<AdminPage />)
    expect(screen.queryByRole('tab', { name: 'Clean-up' })).not.toBeInTheDocument()
  })

  it('offers no data editing without it', async () => {
    h.capabilities = { admin: true }
    render(<LibraryTab />)
    await screen.findByRole('button', { name: 'Hide Song' })
    expect(screen.queryByRole('button', { name: 'Edit data of Song' })).not.toBeInTheDocument()
  })
})

describe('admin: editing the data of a song', () => {
  it('wants a title, saves and undoes', async () => {
    h.adminEditTrack.mockResolvedValue({ changeId: 'c9' })
    render(<LibraryTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Edit data of Song' }))
    const dialog = screen.getByRole('dialog')
    const title = within(dialog).getByRole('textbox', { name: 'Title' })
    expect(title).toHaveFocus()
    expect(within(dialog).getByRole('textbox', { name: 'Artists (separated by commas)' })).toHaveValue('Ann, Bob')
    await userEvent.clear(title)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(within(dialog).getByText('The title cannot be empty.')).toBeInTheDocument()
    expect(h.adminEditTrack).not.toHaveBeenCalled()
    await userEvent.type(title, 'Better')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(h.adminEditTrack).toHaveBeenCalledWith('t1', { title: 'Better', artist: 'Ann, Bob', album: 'Record' })
    await waitFor(() => expect(toasts()).toContain('Data saved'))
    act(() => toastAction()?.run())
    await waitFor(() => expect(h.adminCleanupUndo).toHaveBeenCalledWith({ ids: ['c9'] }))
    expect(h.adminEditTrack).toHaveBeenCalledTimes(1)
  })

  it('offers no undo when the server made no change', async () => {
    h.adminEditTrack.mockResolvedValue({ changeId: null })
    render(<LibraryTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Edit data of Song' }))
    const dialog = screen.getByRole('dialog')
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Title' }), ' again')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toasts()).toContain('Data saved'))
    expect(toastAction()).toBeUndefined()
  })

  it('shows the server message when the undo of an edit fails', async () => {
    h.adminEditTrack.mockResolvedValue({ changeId: 'c9' })
    h.adminCleanupUndo.mockResolvedValue({ undone: [], failed: [{ id: 'c9', message: 'The song was removed.' }] })
    render(<LibraryTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Edit data of Song' }))
    const dialog = screen.getByRole('dialog')
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Title' }), ' again')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toastAction()).toBeDefined())
    act(() => toastAction()?.run())
    await waitFor(() => expect(toasts()).toContain('The song was removed.'))
  })

  it('keeps every action in the narrow screen menu', async () => {
    render(<LibraryTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'More options for Song' }))
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem').map((i) => i.textContent)
    expect(items).toEqual(['Edit data', 'Edit lyrics', 'Manage lyrics', 'Hide'])
  })
})
