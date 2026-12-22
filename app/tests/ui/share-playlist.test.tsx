import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState, type ReactNode } from 'react'
import type { Playlist } from '@/api/types'

const h = vi.hoisted(() => ({ sharePlaylist: vi.fn(), copyText: vi.fn() }))
vi.mock('@/services', () => ({ api: { sharePlaylist: h.sharePlaylist }, platform: { kind: 'desktop' } }))
vi.mock('@/lib/shareText', async (orig) => ({ ...(await orig<typeof import('@/lib/shareText')>()), copyText: h.copyText }))

import { SharePlaylistDialog } from '@/components/SharePlaylistDialog'

const URL_ = 'https://music.example.com/lista/abcdefghijklmnopqrstuv'
const base: Playlist = { id: 'p1', name: 'Verano', artwork: [], editable: true, public: false }
function Host(): ReactNode {
  const [p, setP] = useState(base)
  return <SharePlaylistDialog playlist={p} onChange={setP} onClose={() => undefined} />
}

describe('SharePlaylistDialog', () => {
  beforeEach(() => vi.clearAllMocks())

  it('shows a link only while public, and copies it', async () => {
    h.sharePlaylist.mockImplementation(async (_id: string, on: boolean) => ({ ...base, public: on, shareUrl: on ? URL_ : undefined }))
    const user = userEvent.setup()
    render(<Host />)
    const [priv, pub] = screen.getAllByRole('radio')
    expect(priv).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByRole('textbox')).toBeNull()
    await user.click(pub!)
    expect(await screen.findByRole('textbox')).toHaveValue(URL_)
    await user.click(screen.getByRole('button', { name: /copy link|copiar enlace/i }))
    expect(h.copyText).toHaveBeenCalledWith(URL_)
    await user.click(priv!)
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
    expect(h.sharePlaylist.mock.calls).toEqual([['p1', true], ['p1', false]])
  })

  it('stays private when the server refuses', async () => {
    h.sharePlaylist.mockRejectedValue(new Error('nope'))
    render(<Host />)
    await userEvent.setup().click(screen.getAllByRole('radio')[1]!)
    await waitFor(() => expect(screen.getAllByRole('radio')[0]).toBeEnabled())
    expect(screen.getAllByRole('radio')[0]).toHaveAttribute('aria-checked', 'true')
  })
})
