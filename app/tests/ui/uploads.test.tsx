import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { MyUploads, Upload, UploadReviews } from '@/api/types'
import { ApiError } from '@/api/errors'
import { useConnectivity, useSession } from '@/services'
import { resources } from '@/lib/resource'
import { useNav } from '@/store/nav'
import { useUi } from '@/store/ui'
import { TrackMenu } from '@/components/trackMenu'
import { validateUpload } from '@/components/UploadZone'
import { LibraryPage } from '@/pages/Library'
import { UploadsPage } from '@/pages/Uploads'
import { UploadsTab } from '@/pages/admin/UploadsTab'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  api: {
    myUploads: vi.fn(),
    uploadSong: vi.fn(),
    editUpload: vi.fn(),
    deleteUpload: vi.fn(),
    publishUpload: vi.fn(),
    unpublishUpload: vi.fn(),
    adminUploads: vi.fn(),
    adminReviewUpload: vi.fn(),
    librarySongs: vi.fn()
  },
  playTracks: vi.fn(async () => undefined)
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({ status: 'signedIn', session: { user: { id: 'me', username: 'demo', role: 'user' } }, server: null as unknown }))
  const usePlayer = create(() => ({
    queue: { items: [], index: -1, shuffle: false, repeat: 'off', context: null },
    status: 'idle',
    toggle: () => undefined,
    playTracks: h.playTracks,
    addNext: () => undefined,
    addToQueue: () => undefined
  }))
  const { connectMocks } = await import('../helpers/services-mock')
  return { api: h.api, platform: { kind: 'web' }, getEngine: () => null, useSession, usePlayer, ...connectMocks(usePlayer) }
})

const GB = 1024 ** 3
const upload = (id: string, over: Partial<Upload> = {}): Upload => ({
  track: track(id, over.status === 'public' ? {} : { upload: over.status === 'pending' ? 'pending' : 'private' }),
  status: 'private', bytes: 5 * 1024 ** 2, at: '2026-12-28T10:00:00Z', rejected: false, ...over
})
const mine = (items: Upload[], over: Partial<MyUploads> = {}): MyUploads => ({
  items, usedBytes: items.reduce((s, i) => s + i.bytes, 0), limitBytes: 3 * GB, maxFileBytes: 200 * 1024 ** 2, enabled: true, ...over
})
const toasts = (): string[] => useUi.getState().toasts.map((t) => t.message)
const session = (capabilities: object, role = 'user'): void =>
  useSession.setState({ session: { user: { id: 'me', username: 'demo', role } }, server: { name: 'x', version: '2', apiVersion: 1, capabilities } } as never)
const more = async (title: string, action: string): Promise<void> => {
  await userEvent.click(await screen.findByRole('button', { name: `More options for ${title}` }))
  await userEvent.click(screen.getByRole('menuitem', { name: action }))
}
const file = (name: string, size = 10, type = 'audio/mpeg'): File => {
  const f = new File(['x'], name, { type })
  Object.defineProperty(f, 'size', { value: size })
  return f
}

beforeEach(() => {
  Object.values(h.api).forEach((f) => f.mockReset())
  h.playTracks.mockClear()
  resources.clear()
  useNav.getState().reset()
  useUi.setState({ toasts: [] })
  useConnectivity.setState({ online: true } as never)
  session({ userUploads: true, admin: true })
  vi.stubGlobal('IntersectionObserver', class {
    observe(): void {}
    disconnect(): void {}
  })
})

describe('your music', () => {
  it('shows the room used and each song with what it is', async () => {
    h.api.myUploads.mockResolvedValue(mine([upload('a'), upload('b', { status: 'pending' }), upload('c', { status: 'public' }), upload('d', { rejected: true })]))
    render(<UploadsPage />)
    const [a, b, c, d] = (await screen.findAllByRole('listitem')) as [HTMLElement, HTMLElement, HTMLElement, HTMLElement]
    expect(a).toHaveTextContent('Title aPrivate')
    expect(a).toHaveTextContent('Only you can see it')
    expect(b).toHaveTextContent('An administrator can hear it to decide')
    expect(c).toHaveTextContent('Everybody on this server has it')
    expect(d).toHaveTextContent('It was not approved. It is still only yours')
    expect(screen.getByText(/20 MB of 3 GB · 2.98 GB left/)).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Space used' })).toHaveAttribute('aria-valuenow', '1')
    await userEvent.click(screen.getByRole('button', { name: 'Play Title b' }))
    expect(h.playTracks).toHaveBeenCalledWith([expect.objectContaining({ id: 'a' }), expect.anything(), expect.anything(), expect.anything()], 1, expect.objectContaining({ id: 'uploads' }))
  })

  it('uploads one file after another and loads the list again', async () => {
    h.api.myUploads.mockResolvedValueOnce(mine([])).mockResolvedValue(mine([upload('n1'), upload('n2')]))
    const answers: ((u: Upload) => void)[] = []
    h.api.uploadSong.mockImplementation(() => new Promise((r) => answers.push(r)))
    render(<UploadsPage />)
    expect(await screen.findByText("You haven't uploaded any music yet")).toBeInTheDocument()
    await userEvent.upload(screen.getByTestId('upload-input'), [file('one.mp3'), file('two.flac')])
    expect(h.api.uploadSong).toHaveBeenCalledTimes(1)
    expect(h.api.uploadSong).toHaveBeenCalledWith(expect.objectContaining({ name: 'one.mp3' }), 'one.mp3', expect.anything())
    act(() => h.api.uploadSong.mock.calls[0]![2].onProgress(0.4))
    expect(screen.getByRole('progressbar', { name: 'Uploading one.mp3' })).toHaveAttribute('aria-valuenow', '40')
    await act(async () => answers[0]!(upload('n1')))
    expect(h.api.uploadSong).toHaveBeenCalledTimes(2)
    expect(h.api.myUploads).toHaveBeenCalledTimes(1)
    await act(async () => answers[1]!(upload('n2')))
    await waitFor(() => expect(h.api.myUploads).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('button', { name: 'Play Title n1' })).toBeInTheDocument()
  })

  it('takes files that are dropped, and says which cannot go before sending them', async () => {
    h.api.myUploads.mockResolvedValue(mine([], { usedBytes: 3 * GB - 100, maxFileBytes: 90 }))
    h.api.uploadSong.mockImplementation(() => new Promise(() => undefined))
    render(<UploadsPage />)
    fireEvent.drop(await screen.findByTestId('upload-dropzone'), {
      dataTransfer: { files: [file('fits.mp3', 80), file('big.mp3', 91), file('no-room.mp3', 30), file('photo.jpg', 5, 'image/jpeg')] }
    })
    expect(h.api.uploadSong).toHaveBeenCalledTimes(1)
    const rows = screen.getAllByRole('listitem')
    expect(rows[1]).toHaveTextContent('Too large')
    expect(rows[2]).toHaveTextContent('You have no room left for this file.')
    expect(rows[3]).toHaveTextContent('Not an audio file')
  })

  it("shows the server's reason when it refuses one, and goes on with the next", async () => {
    h.api.myUploads.mockResolvedValue(mine([]))
    h.api.uploadSong.mockRejectedValueOnce(ApiError.fromStatus(415, 'El archivo no es una canción que se pueda leer.')).mockResolvedValueOnce(upload('ok'))
    render(<UploadsPage />)
    await userEvent.upload(await screen.findByTestId('upload-input'), [file('bad.mp3'), file('ok.mp3')])
    expect(await screen.findByText('El archivo no es una canción que se pueda leer.')).toBeInTheDocument()
    await waitFor(() => expect(h.api.uploadSong).toHaveBeenCalledTimes(2))
  })

  it('asks before making one public, and says an administrator decides', async () => {
    h.api.myUploads.mockResolvedValue(mine([upload('a')]))
    h.api.publishUpload.mockResolvedValue(upload('a', { status: 'pending' }))
    render(<UploadsPage />)
    await more('Title a', 'Make public')
    const dialog = screen.getByRole('dialog', { name: 'Make “Title a” public?' })
    expect(dialog).toHaveTextContent('An administrator will hear it before deciding.')
    expect(h.api.publishUpload).not.toHaveBeenCalled()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ask' }))
    expect(h.api.publishUpload).toHaveBeenCalledWith('a')
    await waitFor(() => expect(toasts()).toEqual(['Asked. This screen will tell you once it is reviewed.']))
    expect(h.api.myUploads).toHaveBeenCalledTimes(2)
  })

  it('an administrator makes it public at once', async () => {
    session({ userUploads: true, admin: true }, 'admin')
    h.api.adminUploads.mockResolvedValue({ items: [], usage: [], limitBytes: 0 })
    h.api.myUploads.mockResolvedValue(mine([upload('a')]))
    h.api.publishUpload.mockResolvedValue(upload('a', { status: 'public' }))
    render(<UploadsPage />)
    await more('Title a', 'Make public')
    const dialog = screen.getByRole('dialog')
    expect(dialog).not.toHaveTextContent('An administrator')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make public' }))
    await waitFor(() => expect(toasts()).toEqual(['“Title a” is public now']))
  })

  it('withdraws a request at once, and asks before taking back a public one', async () => {
    h.api.myUploads.mockResolvedValue(mine([upload('b', { status: 'pending' }), upload('c', { status: 'public' })]))
    h.api.unpublishUpload.mockResolvedValue(upload('b'))
    render(<UploadsPage />)
    await more('Title b', 'Withdraw the request')
    expect(h.api.unpublishUpload).toHaveBeenLastCalledWith('b')
    await more('Title c', 'Take back')
    const dialog = screen.getByRole('dialog', { name: 'Take “Title c” back?' })
    expect(h.api.unpublishUpload).toHaveBeenCalledTimes(1)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Take back' }))
    expect(h.api.unpublishUpload).toHaveBeenLastCalledWith('c')
  })

  it('changes its details', async () => {
    h.api.myUploads.mockResolvedValue(mine([upload('a')]))
    h.api.editUpload.mockResolvedValue(upload('a'))
    render(<UploadsPage />)
    await more('Title a', 'Edit details')
    const title = screen.getByLabelText('Title')
    await userEvent.clear(title)
    await userEvent.type(title, 'Otro')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(h.api.editUpload).toHaveBeenCalledWith('a', expect.objectContaining({ title: 'Otro' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('deletes after saying what is lost and how much is freed', async () => {
    h.api.myUploads.mockResolvedValue(mine([upload('a')]))
    h.api.deleteUpload.mockRejectedValueOnce(new ApiError('network', 'No connection')).mockResolvedValueOnce(undefined)
    render(<UploadsPage />)
    await more('Title a', 'Delete')
    const dialog = screen.getByRole('dialog', { name: 'Delete “Title a”?' })
    expect(dialog).toHaveTextContent("The file is deleted from the server and 5 MB are freed. This can't be undone.")
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('No connection')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(h.api.deleteUpload).toHaveBeenCalledTimes(2)
    expect(toasts()).toEqual(['“Title a” deleted'])
  })

  it('keeps what there was when uploads are turned off', async () => {
    h.api.myUploads.mockResolvedValue(mine([upload('a')], { enabled: false }))
    render(<UploadsPage />)
    expect(await screen.findByRole('button', { name: 'Play Title a' })).toBeInTheDocument()
    expect(screen.queryByTestId('upload-dropzone')).toBeNull()
    expect(screen.getByText(/Music can't be uploaded to this server right now/)).toBeInTheDocument()
  })

  it('tells what went wrong and tries again', async () => {
    h.api.myUploads.mockRejectedValueOnce(new ApiError('network', 'No connection')).mockResolvedValueOnce(mine([upload('a')]))
    render(<UploadsPage />)
    expect(await screen.findByText('No connection')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Title a')).toBeInTheDocument()
  })

  it('is reached from the library, only with a server that has it', async () => {
    h.api.librarySongs.mockResolvedValue({ items: [], offset: 0, limit: 50, total: 0 })
    const { unmount } = render(<LibraryPage />)
    await userEvent.click(await screen.findByRole('button', { name: 'Your music' }))
    expect(useNav.getState().route).toEqual({ name: 'uploads' })
    unmount()
    for (const capabilities of [{}, { userUploads: false }]) {
      session(capabilities)
      const { unmount: close } = render(<LibraryPage />)
      expect(screen.queryByRole('button', { name: 'Your music' })).toBeNull()
      close()
    }
  })
})

describe('a song that is not public', () => {
  it.each(['private', 'pending'] as const)('is not offered to anybody (%s)', (status) => {
    session({ social: true, userUploads: true })
    const { unmount } = render(<TrackMenu track={track('a', { upload: status })} x={0} y={0} onClose={() => undefined} />)
    expect(screen.queryByRole('menuitem', { name: /friend/i })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: /share/i })).toBeNull()
    unmount()
    render(<TrackMenu track={track('a')} x={0} y={0} onClose={() => undefined} />)
    expect(screen.getByRole('menuitem', { name: /friend/i })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /share/i })).toBeInTheDocument()
  })

  it('counts the room before a file goes', () => {
    const f = { name: 'a.mp3', type: 'audio/mpeg', size: 10 }
    expect(validateUpload(f, 100, 10)).toBeNull()
    expect(validateUpload(f, 100, 9)).toBe('You have no room left for this file.')
    expect(validateUpload(f, 100)).toBeNull()
  })
})

describe('reviewing', () => {
  const ana = { id: 'u1', name: 'Ana', avatar: [] }
  const reviews = (over: Partial<UploadReviews> = {}): UploadReviews => ({
    items: [{ ...upload('p', { status: 'pending' }), user: ana }], usage: [{ user: ana, count: 2, bytes: 3 * 1024 ** 2 }, { user: null, count: 1, bytes: 1024 }], limitBytes: 3 * GB, ...over
  })

  beforeEach(() => session({ userUploads: true, admin: true }, 'admin'))

  it('lists who asks, plays the song and shows only how much each account takes', async () => {
    h.api.adminUploads.mockResolvedValue(reviews())
    render(<UploadsTab />)
    expect(await screen.findByText(/Uploaded by Ana/)).toBeInTheDocument()
    expect(screen.getByText('2 songs · 3 MB')).toBeInTheDocument()
    expect(screen.getByText('Deleted account')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Play Title p' }))
    expect(h.playTracks).toHaveBeenCalledWith([expect.objectContaining({ id: 'p' })], 0, expect.anything())
  })

  it.each([
    ['Approve Title p', true, 'Everybody has “Title p” now'],
    ['Reject Title p', false, '“Title p” is still private']
  ])('%s', async (name, approve, said) => {
    h.api.adminUploads.mockResolvedValueOnce(reviews()).mockResolvedValue(reviews({ items: [] }))
    h.api.adminReviewUpload.mockResolvedValue({ status: approve ? 'public' : 'private' })
    render(<UploadsTab />)
    await userEvent.click(await screen.findByRole('button', { name }))
    expect(h.api.adminReviewUpload).toHaveBeenCalledWith('p', approve)
    expect(await screen.findByText('Nothing to review')).toBeInTheDocument()
    expect(toasts()).toEqual([said])
  })

  it('loads the list again when its owner took it back first', async () => {
    h.api.adminUploads.mockResolvedValueOnce(reviews()).mockResolvedValue(reviews({ items: [] }))
    h.api.adminReviewUpload.mockRejectedValue(ApiError.fromStatus(404, 'No se ha encontrado la canción.'))
    render(<UploadsTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Approve Title p' }))
    expect(await screen.findByText('Nothing to review')).toBeInTheDocument()
    expect(toasts()).toEqual(['No se ha encontrado la canción.'])
  })
})
