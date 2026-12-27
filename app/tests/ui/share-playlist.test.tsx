import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState, type ReactNode } from 'react'
import type { Playlist } from '@/api/types'

const h = vi.hoisted(() => ({ sharePlaylist: vi.fn(), copyText: vi.fn() }))
vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  return {
    api: { sharePlaylist: h.sharePlaylist },
    platform: { kind: 'desktop' },
    useSession: create(() => ({ session: { user: { id: 'u1' } }, server: null })),
    useConnectivity: create(() => ({ online: true }))
  }
})
vi.mock('@/lib/shareText', async (orig) => ({ ...(await orig<typeof import('@/lib/shareText')>()), copyText: h.copyText }))

import { SharePlaylistDialog } from '@/components/SharePlaylistDialog'

const URL_ = 'https://music.example.com/lista/abcdefghijklmnopqrstuv'
const base: Playlist = { id: 'p1', name: 'Verano', artwork: [], editable: true, public: false }
function Host(): ReactNode {
  const [p, setP] = useState(base)
  return <SharePlaylistDialog playlist={p} audiences={['link']} onChange={(seen) => setP((x) => ({ ...x, ...seen }))} onClose={() => undefined} />
}
const link = (): HTMLElement => screen.getByRole('switch', { name: 'Anyone with the link' })

describe('the link of a playlist', () => {
  beforeEach(() => vi.clearAllMocks())

  it('is there only while it is on, and can be copied', async () => {
    h.sharePlaylist.mockImplementation(async (_id: string, on: boolean) => ({ ...base, public: on, shareUrl: on ? URL_ : undefined }))
    const user = userEvent.setup()
    render(<Host />)
    expect(link()).toHaveAttribute('aria-checked', 'false')
    expect(screen.queryByRole('textbox')).toBeNull()
    await user.click(link())
    expect(await screen.findByRole('textbox')).toHaveValue(URL_)
    await user.click(screen.getByRole('button', { name: 'Copy link' }))
    expect(h.copyText).toHaveBeenCalledWith(URL_)
    await user.click(link())
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
    expect(h.sharePlaylist.mock.calls).toEqual([['p1', true], ['p1', false]])
  })

  it('stays off when the server refuses', async () => {
    h.sharePlaylist.mockRejectedValue(new Error('nope'))
    render(<Host />)
    await userEvent.setup().click(link())
    await waitFor(() => expect(link()).toHaveAttribute('aria-checked', 'false'))
    expect(screen.queryByRole('textbox')).toBeNull()
  })
})
