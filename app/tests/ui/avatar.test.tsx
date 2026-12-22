import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const h = vi.hoisted(() => ({ update: vi.fn(), convert: vi.fn() }))
vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  return { useSession: create(() => ({ session: null, updateAvatar: h.update })), useConnectivity: create(() => ({ online: true })) }
})
vi.mock('@/lib/avatarImage', async (orig) => ({ ...(await orig<object>()), avatarFromFile: h.convert }))

import { AvatarSettings } from '@/components/AvatarSettings'
import { squareCrop } from '@/lib/avatarImage'
import { useSession } from '@/services'

const as = (avatar?: unknown[]): void => useSession.setState({ session: { user: { id: 'u', username: 'ana', displayName: 'Ana', avatar } } } as never)
const pick = (): void => {
  fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [new File(['x'], 'a.heic')] } })
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('AvatarSettings', () => {
  it('uploads the converted photo, never the original file', async () => {
    const jpeg = new Blob(['j'], { type: 'image/jpeg' })
    h.convert.mockResolvedValue(jpeg)
    as([])
    render(<AvatarSettings />)
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
    pick()
    await waitFor(() => expect(h.update).toHaveBeenCalledWith(jpeg))
  })

  it('explains a file that cannot be opened', async () => {
    h.convert.mockRejectedValue(new Error('decode'))
    as([])
    render(<AvatarSettings />)
    pick()
    expect(await screen.findByRole('alert')).toHaveTextContent('cannot be opened')
    expect(h.update).not.toHaveBeenCalled()
  })

  it('removes it, and shows what the server answers', async () => {
    h.update.mockRejectedValue(new Error('nope'))
    as([{ url: 'https://x/a.jpg', width: 512, height: 512 }])
    render(<AvatarSettings />)
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(h.update).toHaveBeenCalledWith(null)
    expect(await screen.findByRole('alert')).toHaveTextContent('nope')
  })

  it('is hidden on servers without profile photos', () => {
    as(undefined)
    const { container } = render(<AvatarSettings />)
    expect(container).toBeEmptyDOMElement()
  })
})

it('crops the centre of the photo', () => {
  expect(squareCrop(900, 600)).toEqual({ x: 150, y: 0, side: 600 })
  expect(squareCrop(600, 900)).toEqual({ x: 0, y: 150, side: 600 })
})
