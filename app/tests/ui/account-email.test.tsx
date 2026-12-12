import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  login: vi.fn(),
  updateEmail: vi.fn(),
  adminCreateUser: vi.fn(),
  adminUpdateUser: vi.fn(),
  adminUsers: vi.fn(),
  toast: vi.fn(),
  email: null as string | null
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({
    status: 'signedOut',
    lastServerUrl: 'music.example.com',
    restoreError: null,
    login: h.login,
    updateEmail: h.updateEmail,
    session: { user: { id: 'me', username: 'demo', displayName: 'Demo', email: h.email } }
  }))
  return {
    platform: { kind: 'web', hostedOrigin: null },
    useSession,
    api: { adminCreateUser: h.adminCreateUser, adminUpdateUser: h.adminUpdateUser, adminUsers: h.adminUsers }
  }
})
vi.mock('@/store/ui', () => ({ useUi: { getState: () => ({ toast: h.toast }) } }))

import { ServerApi } from '@/api/client'
import { ApiError } from '@/api/errors'
import { Login } from '@/pages/Login'
import { UsersTab } from '@/pages/admin/UsersTab'
import { EmailSettings } from '@/components/EmailSettings'
import { resources } from '@/lib/resource'

beforeEach(() => {
  vi.clearAllMocks()
  resources.clear()
  h.email = null
})

describe('login: forgot password', () => {
  it('opens a dialog, calls the forgot endpoint and shows the generic message', async () => {
    const spy = vi.spyOn(ServerApi, 'forgotPassword').mockResolvedValue(undefined)
    render(<Login />)
    await userEvent.click(screen.getByRole('button', { name: 'Forgot your password?' }))
    const send = screen.getByRole('button', { name: 'Send link' })
    expect(send).toBeDisabled()
    await userEvent.type(screen.getByLabelText('Username or e-mail'), 'ana@example.com')
    await userEvent.click(send)
    expect(await screen.findByText(/If an account matches/)).toBeInTheDocument()
    expect(spy).toHaveBeenCalledWith('https://music.example.com', 'ana@example.com')
  })
})

describe('admin users: e-mail', () => {
  const user = (over = {}) => ({ id: 'u2', username: 'ana', displayName: 'Ana', role: 'user', createdAt: '2026-01-01T00:00:00Z', ...over })

  it('create: welcome checkbox follows the e-mail field and the result is toasted', async () => {
    h.adminUsers.mockResolvedValue({ users: [] })
    h.adminCreateUser.mockResolvedValue({ ...user(), welcomeEmail: { sent: false, error: 'not_configured' } })
    render(<UsersTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Create user' }))
    const box = screen.getByRole('checkbox', { name: /Send welcome e-mail/ })
    expect(box).toBeDisabled()
    expect(box).not.toBeChecked()
    await userEvent.type(screen.getByLabelText('Username'), 'ana')
    await userEvent.type(screen.getByLabelText('E-mail (optional)'), 'ana@example.com')
    expect(box).toBeEnabled()
    expect(box).toBeChecked()
    await userEvent.type(screen.getByLabelText('Password'), 'temporary-pass1')
    await userEvent.click(screen.getAllByRole('button', { name: 'Create user' }).at(-1)!)
    await waitFor(() => expect(h.adminCreateUser).toHaveBeenCalled())
    expect(h.adminCreateUser.mock.calls[0]![0]).toMatchObject({ email: 'ana@example.com', sendWelcomeEmail: true })
    await waitFor(() => expect(h.toast).toHaveBeenCalledWith(expect.stringContaining('not_configured')))
  })

  it('create without e-mail sends no e-mail fields', async () => {
    h.adminUsers.mockResolvedValue({ users: [] })
    h.adminCreateUser.mockResolvedValue(user())
    render(<UsersTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Create user' }))
    await userEvent.type(screen.getByLabelText('Username'), 'ana')
    await userEvent.type(screen.getByLabelText('Password'), 'temporary-pass1')
    await userEvent.click(screen.getAllByRole('button', { name: 'Create user' }).at(-1)!)
    await waitFor(() => expect(h.adminCreateUser).toHaveBeenCalled())
    expect(h.adminCreateUser.mock.calls[0]![0]).not.toHaveProperty('sendWelcomeEmail')
  })

  it('reset password: "e-mail the new password" needs an address and sends sendEmail', async () => {
    h.adminUsers.mockResolvedValue({ users: [user({ email: 'ana@example.com' })] })
    h.adminUpdateUser.mockResolvedValue({ ...user(), passwordEmail: { sent: true } })
    render(<UsersTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Edit ana' }))
    await userEvent.type(screen.getByLabelText(/Reset password/), 'another-temp-123')
    await userEvent.click(screen.getByRole('checkbox', { name: /E-mail the new password/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(h.adminUpdateUser).toHaveBeenCalled())
    expect(h.adminUpdateUser.mock.calls[0]![1]).toMatchObject({ password: 'another-temp-123', sendEmail: true })
    await waitFor(() => expect(h.toast).toHaveBeenCalledWith('New password sent by e-mail'))
  })
})

describe('settings: own e-mail', () => {
  it('needs the current password and reports an e-mail already in use', async () => {
    h.updateEmail.mockRejectedValue(new ApiError('email_taken', 'x', 409))
    render(<EmailSettings />)
    await userEvent.click(screen.getByText('E-mail', { selector: 'summary' }))
    await userEvent.type(screen.getByLabelText('E-mail', { selector: 'input' }), 'me@example.com')
    const save = screen.getByRole('button', { name: 'Save e-mail' })
    expect(save).toBeDisabled()
    await userEvent.type(screen.getByLabelText(/Current/), 'my-password-1')
    await userEvent.click(save)
    expect(await screen.findByRole('alert')).toHaveTextContent('already in use')
    expect(h.updateEmail).toHaveBeenCalledWith('me@example.com', 'my-password-1')
  })
})
