import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  adminSettings: vi.fn(),
  adminUpdateSettings: vi.fn(),
  adminUpdateUser: vi.fn(),
  adminUsers: vi.fn(),
  caps: {} as Record<string, boolean>
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({ status: 'signedIn', server: { capabilities: h.caps }, session: { user: { id: 'me', username: 'demo', displayName: 'Demo', role: 'admin' } } }))
  return { platform: { kind: 'web', hostedOrigin: null }, useSession, api: h }
})

import { YoutubeSettings } from '@/pages/admin/YoutubeSettings'
import { UsersTab } from '@/pages/admin/UsersTab'
import { useSession } from '@/services'
import { useUi } from '@/store/ui'
import { resources } from '@/lib/resource'

const user = (over = {}) => ({ id: 'u2', username: 'ana', displayName: 'Ana', role: 'user', createdAt: '2026-01-01T00:00:00Z', ...over })

beforeEach(() => {
  vi.clearAllMocks()
  resources.clear()
  h.caps = { youtubeStreaming: false }
  ;(useSession as unknown as { setState: (s: unknown) => void }).setState({ server: { capabilities: h.caps } })
  h.adminSettings.mockResolvedValue({ youtubeStreaming: false })
  useUi.setState({ toasts: [] })
})

describe('admin: YouTube streaming setting', () => {
  it('is off by default, shows the legal note and enabling it calls the API and updates the capability', async () => {
    h.adminUpdateSettings.mockResolvedValue({ youtubeStreaming: true })
    render(<YoutubeSettings />)
    const sw = await screen.findByRole('switch', { name: 'Streaming from YouTube' })
    await waitFor(() => expect(sw).toBeEnabled())
    expect(sw).not.toBeChecked()
    expect(screen.getByTestId('yt-legal')).toHaveTextContent('Personal use. Playing YouTube content outside its own app may go against its terms.')
    await userEvent.click(sw)
    expect(h.adminUpdateSettings).toHaveBeenCalledWith({ youtubeStreaming: true })
    await waitFor(() => expect(sw).toBeChecked())
    expect((useSession as unknown as { getState: () => { server: { capabilities: Record<string, boolean> } } }).getState().server.capabilities.youtubeStreaming).toBe(true)
  })

  it('is hidden on servers without the feature', () => {
    ;(useSession as unknown as { setState: (s: unknown) => void }).setState({ server: { capabilities: {} } })
    const { container } = render(<YoutubeSettings />)
    expect(container).toBeEmptyDOMElement()
    expect(h.adminSettings).not.toHaveBeenCalled()
  })

  it('shows the API error when saving fails', async () => {
    h.adminUpdateSettings.mockRejectedValue(new Error('nope'))
    render(<YoutubeSettings />)
    const sw = await screen.findByRole('switch')
    await waitFor(() => expect(sw).toBeEnabled())
    await userEvent.click(sw)
    expect(await screen.findByText(/nope/)).toBeInTheDocument()
    expect(sw).not.toBeChecked()
  })
})

describe('admin: per-user YouTube permission', () => {
  it('the edit dialog has a switch that is sent as canStreamYoutube', async () => {
    h.adminUsers.mockResolvedValue({ users: [user()] })
    h.adminUpdateUser.mockResolvedValue(user({ canStreamYoutube: true }))
    render(<UsersTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Edit ana' }))
    const sw = await screen.findByRole('switch', { name: 'Stream from YouTube' })
    expect(sw).not.toBeChecked()
    await userEvent.click(sw)
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(h.adminUpdateUser).toHaveBeenCalledWith('u2', { canStreamYoutube: true }))
  })
})
