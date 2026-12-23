import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  adminTracks: vi.fn(),
  adminDeleteTrack: vi.fn(),
  adminHiddenTracks: vi.fn(),
  adminRestoreTrack: vi.fn(),
  adminBackups: vi.fn(),
  adminDeleteBackup: vi.fn(),
  adminRestoreBackup: vi.fn(),
  adminCreateBackup: vi.fn(),
  adminRescan: vi.fn(),
  adminJobs: vi.fn()
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({ status: 'signedIn' }))
  const useConnectivity = create(() => ({ online: true }))
  return { platform: { kind: 'web', hostedOrigin: null }, playback: { playTracks: vi.fn() }, useSession, useConnectivity, api: h }
})

import { LibraryTab } from '@/pages/admin/LibraryTab'
import { BackupsTab } from '@/pages/admin/BackupsTab'
import { jobsStore, rescanSummary, startRescan } from '@/pages/admin/useJobs'
import { ApiError } from '@/api/errors'
import { useUi } from '@/store/ui'
import { resources } from '@/lib/resource'
import { setLanguagePref } from '@/i18n'

const track = (id: string, title: string) => ({ id, title, artists: [{ id: 'ar', name: 'Band' }], duration: 60, artwork: [] })
const page = <T,>(items: T[]) => ({ items, offset: 0, limit: 50, total: items.length })
const toasts = () => useUi.getState().toasts.map((t) => t.message)
const backup = (over = {}) => ({ id: 'manual-1', createdAt: '2026-01-02T10:00:00Z', sizeBytes: 2048, kind: 'manual', tracks: 3, accounts: 1, parts: ['library', 'nocturne'], ...over })

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('IntersectionObserver', class {
    observe(): void {}
    disconnect(): void {}
  })
  resources.clear()
  jobsStore.reset()
  useUi.setState({ toasts: [] })
  h.adminJobs.mockResolvedValue({ jobs: [] })
  h.adminTracks.mockResolvedValue(page([track('t1', 'Song')]))
  h.adminHiddenTracks.mockResolvedValue(page([]))
})

describe('admin: hiding songs', () => {
  it('asks first, saying the file stays, and the toast undoes it', async () => {
    h.adminDeleteTrack.mockImplementation(async () => h.adminTracks.mockResolvedValue(page([])))
    h.adminRestoreTrack.mockImplementation(async () => h.adminTracks.mockResolvedValue(page([track('t1', 'Song')])))
    render(<LibraryTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Hide Song' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('The file is not deleted and you can bring it back whenever you like.')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Hide' }))
    expect(h.adminDeleteTrack).toHaveBeenCalledWith('t1')
    await waitFor(() => expect(toasts()).toContain('Hidden “Song”'))
    const toast = useUi.getState().toasts.find((t) => t.action)
    expect(toast?.action?.label).toBe('Undo')
    act(() => toast?.action?.run())
    expect(h.adminRestoreTrack).toHaveBeenCalledWith('t1')
    expect(await screen.findByRole('button', { name: 'Hide Song' })).toBeInTheDocument()
  })

  it('lists the hidden ones and brings one back', async () => {
    h.adminHiddenTracks.mockResolvedValue(page([{ ...track('h1', 'Gone'), hiddenAt: '2026-01-01T00:00:00Z' }]))
    h.adminRestoreTrack.mockImplementation(async () => h.adminHiddenTracks.mockResolvedValue(page([])))
    render(<LibraryTab />)
    const filter = screen.getByRole('button', { name: 'Hidden' })
    await userEvent.click(filter)
    expect(filter).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(await screen.findByRole('button', { name: 'Bring back Gone' }))
    expect(h.adminRestoreTrack).toHaveBeenCalledWith('h1')
    expect(await screen.findByText('No hidden songs')).toBeInTheDocument()
    expect(toasts()).toContain('“Gone” is back')
  })

  it('says when the file of a hidden song is gone', async () => {
    h.adminHiddenTracks.mockResolvedValue(page([{ ...track('h1', 'Gone'), hiddenAt: '2026-01-01T00:00:00Z' }]))
    const error = new ApiError('bad_request', 'raw', 409)
    error.serverCode = 'file_missing'
    h.adminRestoreTrack.mockRejectedValue(error)
    render(<LibraryTab />)
    await userEvent.click(screen.getByRole('button', { name: 'Hidden' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Bring back Gone' }))
    await waitFor(() => expect(toasts()).toContain('Its file is no longer on the server.'))
  })
})

describe('admin: rescan result', () => {
  it('says what it found', () => {
    expect(rescanSummary('New: 3 · Errors: 0 · Missing: 0')).toBe('3 new songs')
    expect(rescanSummary('New: 0 · Errors: 1 · Missing: 2')).toBe('Nothing new · 1 file with errors · 2 files missing')
    expect(rescanSummary('Downloading')).toBeNull()
    setLanguagePref('es')
    expect(rescanSummary('New: 0 · Errors: 0 · Missing: 1')).toBe('No hay nada nuevo · Falta 1 archivo')
    setLanguagePref('en')
  })

  it('shows it when the scan ends', () => {
    const job = { id: 'j1', kind: 'rescan' as const, title: 'Library rescan', createdAt: '2026-01-01T00:00:00Z' }
    jobsStore.upsert({ ...job, status: 'running' })
    jobsStore.upsert({ ...job, status: 'done', message: 'New: 1 · Errors: 0 · Missing: 0' })
    expect(toasts()).toContain('1 new song')
  })

  it('says a scan is already running', async () => {
    h.adminRescan.mockRejectedValue(new ApiError('bad_request', 'raw', 409))
    await startRescan()
    expect(toasts()).toContain('A scan is already running')
  })
})

describe('admin: backups', () => {
  it('shows what each one is and lets only manual ones be deleted', async () => {
    h.adminBackups.mockResolvedValue({ backups: [backup(), backup({ id: 'auto-1', kind: 'auto' }), backup({ id: 'b', kind: 'legacy', accounts: null, parts: ['library'] })] })
    h.adminDeleteBackup.mockResolvedValue(undefined)
    render(<BackupsTab />)
    const rows = await screen.findAllByRole('listitem')
    expect(rows[0]).toHaveTextContent(/3 tracks.*1 account.*Manual/)
    expect(rows[1]).toHaveTextContent('Automatic')
    expect(rows[2]).toHaveTextContent('Old')
    expect(screen.getAllByRole('button', { name: /^Delete backup from/ })).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: /^Delete backup from/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete backup' }))
    expect(h.adminDeleteBackup).toHaveBeenCalledWith('manual-1')
  })

  it.each([
    ['Everything', undefined],
    ['Only library and playlists', ['library']],
    ['Only accounts, likes and plays', ['nocturne']]
  ])('restores "%s" after typing the word', async (label, parts) => {
    h.adminBackups.mockResolvedValue({ backups: [backup()] })
    h.adminRestoreBackup.mockResolvedValue({ id: 'j', kind: 'restore', title: 'Restore', status: 'queued', createdAt: '2026-01-02T10:00:00Z' })
    render(<BackupsTab />)
    await userEvent.click(await screen.findByRole('button', { name: /^Restore backup from/ }))
    await userEvent.click(screen.getByRole('radio', { name: label }))
    const confirm = screen.getByRole('button', { name: 'Restore backup' })
    expect(confirm).toBeDisabled()
    await userEvent.type(screen.getByRole('textbox'), 'RESTORE')
    await userEvent.click(confirm)
    expect(h.adminRestoreBackup).toHaveBeenCalledWith('manual-1', parts)
  })

  it('loads the app data again once a restore ends', async () => {
    h.adminBackups.mockResolvedValue({ backups: [backup()] })
    render(<BackupsTab />)
    await screen.findByRole('listitem')
    resources.set('library:other', 'old data')
    h.adminBackups.mockResolvedValue({ backups: [backup(), backup({ id: 'before-restore-1', kind: 'before-restore' })] })
    const job = { id: 'j', kind: 'restore' as const, title: 'Restore', createdAt: '2026-01-02T10:00:00Z' }
    act(() => {
      jobsStore.upsert({ ...job, status: 'running' })
      jobsStore.upsert({ ...job, status: 'done' })
    })
    expect(resources.peek('library:other')).toBeUndefined()
    expect(await screen.findByText('Before restoring')).toBeInTheDocument()
  })
})
