import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { SongLogEntry } from '@/api/types'
import { ApiError } from '@/api/errors'
import { useSession } from '@/services'
import { resources } from '@/lib/resource'
import { useNav } from '@/store/nav'
import { useUi } from '@/store/ui'
import { AdminPage } from '@/pages/admin/AdminPage'
import { ActivityTab } from '@/pages/admin/ActivityTab'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  api: { adminSongLog: vi.fn(), adminUsers: vi.fn(), adminJobs: vi.fn(), adminTracks: vi.fn(), track: vi.fn(), adminEditTrack: vi.fn() }
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({ status: 'signedIn', session: { user: { id: 'me', username: 'demo', role: 'admin' } }, server: null as unknown }))
  const usePlayer = create(() => ({ queue: { items: [], index: -1, shuffle: false, repeat: 'off', context: null }, status: 'idle' }))
  const { connectMocks } = await import('../helpers/services-mock')
  return { api: h.api, platform: { kind: 'web' }, getEngine: () => null, useSession, usePlayer, ...connectMocks(usePlayer) }
})

const marta = { id: 'u2', name: 'Marta', avatar: [] }
const entry = (id: number, over: Partial<SongLogEntry> = {}): SongLogEntry => ({
  id, at: '2026-12-03T10:00:00Z', action: 'added', source: 'youtube', trackId: `t${id}`, title: `Song ${id}`, artist: 'Band', artwork: [], exists: true, scope: 'everyone', user: marta, ...over
})
const page = (items: SongLogEntry[]) => ({ items, offset: 0, limit: 50, total: items.length })
const server = (capabilities: object): void => useSession.setState({ server: { name: 'x', version: '2', apiVersion: 1, capabilities } } as never)
const row = async (title: string): Promise<HTMLElement> => (await screen.findByText(title)).closest('li')!
const lastAsked = (): Record<string, unknown> => h.api.adminSongLog.mock.lastCall![0]

beforeEach(() => {
  Object.values(h.api).forEach((f) => f.mockReset())
  resources.clear()
  useNav.getState().reset()
  useUi.setState({ toasts: [] })
  server({ admin: true, songScope: true, cleanup: true })
  h.api.adminJobs.mockResolvedValue({ jobs: [] })
  h.api.adminTracks.mockResolvedValue(page([]))
  h.api.adminUsers.mockResolvedValue({
    users: [
      { id: 'u2', username: 'marta', displayName: 'Marta', role: 'user', createdAt: '' },
      { id: 'u3', username: 'someone@mail.example', displayName: '', role: 'user', createdAt: '' }
    ]
  })
  h.api.adminSongLog.mockResolvedValue(page([entry(1)]))
  vi.stubGlobal('IntersectionObserver', class {
    observe(): void {}
    disconnect(): void {}
  })
})

describe('admin: who adds each song', () => {
  it('is a tab only with a server that keeps the log', async () => {
    useNav.getState().go({ name: 'admin', tab: 'activity' })
    const { unmount } = render(<AdminPage />)
    expect(screen.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true')
    expect(await screen.findByText('Marta added it')).toBeInTheDocument()
    unmount()
    server({ admin: true, cleanup: true })
    useNav.getState().go({ name: 'admin', tab: 'library' })
    h.api.adminSongLog.mockClear()
    render(<AdminPage />)
    expect(await screen.findByText('The library is empty')).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Activity' })).toBeNull()
    expect(h.api.adminSongLog).not.toHaveBeenCalled()
  })

  it('says who did what, from where and when', async () => {
    h.api.adminSongLog.mockResolvedValue(
      page([entry(1), entry(2, { action: 'joined', source: null }), entry(3, { action: 'shared' }), entry(4, { action: 'unshared', scope: 'private' }), entry(5, { action: 'removed' })])
    )
    render(<ActivityTab />)
    const first = await row('Song 1')
    expect(first).toHaveTextContent('Marta added it')
    expect(first).toHaveTextContent(/Dec 3, 2026.* · STREAM/)
    expect(await row('Song 2')).toHaveTextContent('Marta put it in their library')
    expect(await row('Song 3')).toHaveTextContent('Marta shared it with everybody')
    expect(await row('Song 4')).toHaveTextContent('Marta stopped sharing it')
    expect(await row('Song 4')).toHaveTextContent('Not shared')
    expect(await row('Song 5')).toHaveTextContent('Marta took it out of their library')
    expect(screen.getByText('5 entries')).toBeInTheDocument()
  })

  it('says when the account was deleted', async () => {
    h.api.adminSongLog.mockResolvedValue(page([entry(1, { user: null })]))
    render(<ActivityTab />)
    expect(await row('Song 1')).toHaveTextContent('Deleted account added it')
  })

  it('filters by person, by action and by text', async () => {
    render(<ActivityTab />)
    await screen.findByText('Song 1')
    expect(lastAsked()).toMatchObject({ q: undefined, user: undefined, action: undefined, offset: 0, limit: 50 })
    const people = screen.getByRole('combobox', { name: 'Person' })
    expect(within(people).getAllByRole('option').map((o) => o.textContent)).toEqual(['Anybody', 'Marta', 'someone'])
    await userEvent.selectOptions(people, 'u2')
    await waitFor(() => expect(lastAsked()).toMatchObject({ user: 'u2' }))
    await userEvent.click(screen.getByRole('button', { name: 'Shared' }))
    await waitFor(() => expect(lastAsked()).toMatchObject({ user: 'u2', action: 'shared' }))
    h.api.adminSongLog.mockResolvedValue(page([]))
    await userEvent.type(screen.getByRole('searchbox'), 'noche')
    await waitFor(() => expect(lastAsked()).toMatchObject({ user: 'u2', action: 'shared', q: 'noche' }))
    expect(await screen.findByText('Nothing matches')).toBeInTheDocument()
  })

  it('opens the data of a song with what the server has now, not of one that is gone', async () => {
    h.api.adminSongLog.mockResolvedValue(page([entry(1), entry(2, { exists: false, scope: null })]))
    h.api.track.mockResolvedValue(track('t1', { title: 'New name' }))
    render(<ActivityTab />)
    expect(await row('Song 2')).toHaveTextContent('No longer on the server')
    expect(within(await row('Song 2')).queryByRole('button')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Edit data of Song 1' }))
    expect(h.api.track).toHaveBeenCalledWith('t1')
    expect(within(await screen.findByRole('dialog', { name: 'Edit data' })).getByLabelText('Title')).toHaveValue('New name')
  })

  it('tells when the song cannot be opened or the log cannot be read', async () => {
    h.api.track.mockRejectedValue(new ApiError('not_found', 'Track not found.'))
    const { unmount } = render(<ActivityTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Edit data of Song 1' }))
    await waitFor(() => expect(useUi.getState().toasts.map((t) => t.message)).toEqual(['Track not found.']))
    unmount()
    resources.clear()
    h.api.adminSongLog.mockRejectedValueOnce(new ApiError('forbidden', 'Not allowed'))
    render(<ActivityTab />)
    expect(await screen.findByText('Not allowed')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Song 1')).toBeInTheDocument()
  })

  it('says it is empty', async () => {
    h.api.adminSongLog.mockResolvedValue(page([]))
    render(<ActivityTab />)
    expect(await screen.findByText('Nothing here yet')).toBeInTheDocument()
  })
})
