import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  changePassword: vi.fn(),
  logout: vi.fn(),
  adminCreateUser: vi.fn(),
  adminUpdateUser: vi.fn(),
  adminUsers: vi.fn()
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({
    status: 'signedIn',
    session: { user: { id: 'me', username: 'demo', displayName: 'Demo', mustChangePassword: true } },
    changePassword: h.changePassword,
    logout: h.logout
  }))
  return {
    platform: { kind: 'web', hostedOrigin: null },
    useSession,
    api: { adminCreateUser: h.adminCreateUser, adminUpdateUser: h.adminUpdateUser, adminUsers: h.adminUsers }
  }
})

import { ApiError } from '@/api/errors'
import { ForcePasswordChange } from '@/pages/ForcePasswordChange'
import { PasswordChangeForm } from '@/components/PasswordChangeForm'
import { UsersTab } from '@/pages/admin/UsersTab'
import { resources } from '@/lib/resource'

beforeEach(() => {
  vi.clearAllMocks()
  resources.clear()
})

async function fill(cur: string, next: string, conf: string): Promise<void> {
  await userEvent.type(screen.getByLabelText(/Current/), cur)
  await userEvent.type(screen.getByLabelText('New password'), next)
  await userEvent.type(screen.getByLabelText('Confirm new password'), conf)
}

describe('mandatory password screen', () => {
  it('shows the create-your-password screen with a sign-out link', async () => {
    h.logout.mockResolvedValue(undefined)
    render(<ForcePasswordChange />)
    expect(screen.getByRole('heading', { name: /Create your password/ })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(h.logout).toHaveBeenCalled()
  })

  it('keeps submit disabled until every rule passes, then submits', async () => {
    h.changePassword.mockResolvedValue(undefined)
    const done = vi.fn()
    render(<PasswordChangeForm onDone={done} />)
    const submit = screen.getByRole('button', { name: 'Change password' })
    await fill('temp-pass-1', 'Password123', 'Password123')
    expect(submit).toBeDisabled()
    await userEvent.clear(screen.getByLabelText('New password'))
    await userEvent.clear(screen.getByLabelText('Confirm new password'))
    await userEvent.type(screen.getByLabelText('New password'), 'Brand-new-77')
    await userEvent.type(screen.getByLabelText('Confirm new password'), 'Brand-new-78')
    expect(submit).toBeDisabled()
    await userEvent.type(screen.getByLabelText('Confirm new password'), '{Backspace}7')
    expect(submit).toBeEnabled()
    await userEvent.click(submit)
    await waitFor(() => expect(done).toHaveBeenCalled())
    expect(h.changePassword).toHaveBeenCalledWith('temp-pass-1', 'Brand-new-77')
  })

  it('shows a localized message for a wrong current password and stays put', async () => {
    h.changePassword.mockRejectedValue(new ApiError('invalid_current_password', 'bad', 401))
    const done = vi.fn()
    render(<PasswordChangeForm onDone={done} />)
    await fill('wrong-temp', 'Brand-new-77', 'Brand-new-77')
    await userEvent.click(screen.getByRole('button', { name: 'Change password' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The current password is incorrect.')
    expect(done).not.toHaveBeenCalled()
  })

  it('toggles password visibility and renders the strength meter', async () => {
    render(<PasswordChangeForm />)
    const input = screen.getByLabelText('New password')
    expect(input).toHaveAttribute('type', 'password')
    await userEvent.click(screen.getAllByRole('button', { name: 'Show password' })[1]!)
    expect(input).toHaveAttribute('type', 'text')
    await userEvent.type(input, 'C0rrect-Horse-Battery!')
    expect(screen.getByRole('meter')).toHaveAttribute('aria-valuenow', '4')
  })
})

describe('admin users: mustChangePassword', () => {
  const user = (over = {}) => ({ id: 'u2', username: 'ana', displayName: 'Ana', role: 'user', createdAt: '2026-01-01T00:00:00Z', ...over })

  it('lists a "Temporary password" badge only for flagged users', async () => {
    h.adminUsers.mockResolvedValue({ users: [user({ mustChangePassword: true }), user({ id: 'u3', username: 'bob', displayName: 'Bob' })] })
    render(<UsersTab />)
    expect(await screen.findByText('Ana')).toBeInTheDocument()
    expect(screen.getAllByText('Temporary password')).toHaveLength(1)
  })

  it('create dialog sends mustChangePassword (default on, can be turned off)', async () => {
    h.adminUsers.mockResolvedValue({ users: [] })
    h.adminCreateUser.mockResolvedValue(user())
    render(<UsersTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Create user' }))
    const box = screen.getByRole('checkbox', { name: /Force a password change/ })
    expect(box).toBeChecked()
    await userEvent.type(screen.getByLabelText('Username'), 'ana')
    await userEvent.type(screen.getByLabelText('Password'), 'temporary-pass1')
    await userEvent.click(box)
    await userEvent.click(screen.getAllByRole('button', { name: 'Create user' }).at(-1)!)
    await waitFor(() => expect(h.adminCreateUser).toHaveBeenCalled())
    expect(h.adminCreateUser.mock.calls[0]![0]).toMatchObject({ username: 'ana', mustChangePassword: false })
  })

  it('reset-password sends mustChangePassword true by default', async () => {
    h.adminUsers.mockResolvedValue({ users: [user()] })
    h.adminUpdateUser.mockResolvedValue(user())
    render(<UsersTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Edit ana' }))
    await userEvent.type(screen.getByLabelText(/Reset password/), 'another-temp-123')
    expect(screen.getByRole('checkbox', { name: /Force a password change/ })).toBeChecked()
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(h.adminUpdateUser).toHaveBeenCalled())
    expect(h.adminUpdateUser.mock.calls[0]![1]).toMatchObject({ password: 'another-temp-123', mustChangePassword: true })
  })
})
