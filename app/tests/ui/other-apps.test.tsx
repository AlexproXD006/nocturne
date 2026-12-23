import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'

const h = vi.hoisted(() => ({ appPasswords: vi.fn(), createAppPassword: vi.fn(), revokeAppPassword: vi.fn(), copyText: vi.fn() }))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  return {
    useSession: create(() => ({ server: { capabilities: { openSubsonic: true } } })),
    useConnectivity: create(() => ({ online: true })),
    api: { appPasswords: h.appPasswords, createAppPassword: h.createAppPassword, revokeAppPassword: h.revokeAppPassword }
  }
})
vi.mock('@/lib/shareText', () => ({ copyText: h.copyText }))

import { ApiError } from '@/api/errors'
import { OtherAppsSettings, useOtherAppsEnabled } from '@/components/OtherApps'
import { useConnectivity, useSession } from '@/services'
import { useUi } from '@/store/ui'

const HOUR = 3_600_000
const PASSWORD = 'k7f3-9m2q-xw4d-hj8n-c5tb'
const phone = { id: 'k7f3', name: 'Home phone', createdAt: new Date(Date.now() - 72 * HOUR).toISOString(), lastUsedAt: new Date(Date.now() - 2 * HOUR).toISOString(), lastUsedBy: 'Amperfy' }
const laptop = { id: 'ab12', name: 'Laptop', createdAt: new Date(Date.now() - HOUR).toISOString(), lastUsedAt: null, lastUsedBy: null }
const list = (...items: object[]): object => ({ items, serverUrl: 'https://music.example', username: 'ana' })

const setOnline = (online: boolean): void => {
  act(() => (useConnectivity as unknown as { setState(s: object): void }).setState({ online }))
}

function Gate(): string {
  return useOtherAppsEnabled() ? 'shown' : 'hidden'
}

beforeEach(() => {
  vi.resetAllMocks()
  setOnline(true)
  h.appPasswords.mockResolvedValue(list(phone, laptop))
  h.copyText.mockResolvedValue(undefined)
  h.revokeAppPassword.mockResolvedValue(undefined)
  h.createAppPassword.mockResolvedValue({ id: 'k7f3', name: 'Car', createdAt: new Date().toISOString(), password: PASSWORD })
})

async function createPassword(user: UserEvent, name: string): Promise<void> {
  await user.click(screen.getByRole('button', { name: 'Create password' }))
  await user.type(screen.getByLabelText('Name'), `${name}{Enter}`)
}

describe('Settings → Other apps', () => {
  it('only shows with the server capability', () => {
    const store = useSession as unknown as { setState(s: object): void }
    const { container } = render(<Gate />)
    expect(container).toHaveTextContent('shown')
    act(() => store.setState({ server: { capabilities: {} } }))
    expect(container).toHaveTextContent('hidden')
    act(() => store.setState({ server: { capabilities: { openSubsonic: true } } }))
  })

  it('lists what to type in the other app and the passwords with their use', async () => {
    render(<OtherAppsSettings />)
    expect(await screen.findByText('https://music.example')).toBeInTheDocument()
    expect(screen.getByText('ana')).toBeInTheDocument()
    expect(screen.getByText('Password: create an app password')).toBeInTheDocument()
    const rows = within(screen.getByRole('list', { name: 'App passwords' })).getAllByRole('listitem')
    expect(rows[0]).toHaveTextContent(/Created 3 days ago/)
    expect(rows[0]).toHaveTextContent(/Used 2 hr\.? ago by Amperfy/)
    expect(rows[1]).toHaveTextContent('Not used yet')
    expect(screen.getByText(/If you change your account password/)).toBeInTheDocument()
  })

  it('copies the server and the username', async () => {
    const user = userEvent.setup()
    render(<OtherAppsSettings />)
    await user.click(await screen.findByRole('button', { name: 'Copy server' }))
    await user.click(screen.getByRole('button', { name: 'Copy username' }))
    expect(h.copyText.mock.calls).toEqual([['https://music.example'], ['ana']])
  })

  it('says when copying fails', async () => {
    h.copyText.mockRejectedValue(new Error('denied'))
    const toast = vi.fn()
    useUi.setState({ toast })
    const user = userEvent.setup()
    render(<OtherAppsSettings />)
    await user.click(await screen.findByRole('button', { name: 'Copy server' }))
    expect(toast).toHaveBeenCalledWith('Could not copy.', 'error')
  })

  it('shows the new password once, copies it and forgets it on close', async () => {
    const user = userEvent.setup()
    render(<OtherAppsSettings />)
    await screen.findByText('ana')
    await createPassword(user, '  Car ')
    expect(h.createAppPassword).toHaveBeenCalledWith('Car')
    const dialog = screen.getByRole('dialog', { name: 'Your new password' })
    expect(dialog).toHaveAccessibleDescription('It is only shown now. If you lose it, create another one.')
    expect(within(dialog).getByText(PASSWORD)).toBeInTheDocument()
    await waitFor(() => expect(h.appPasswords).toHaveBeenCalledTimes(2))
    // The copy button has the focus, so the keyboard is enough.
    expect(within(dialog).getByRole('button', { name: 'Copy' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(h.copyText).toHaveBeenCalledWith(PASSWORD)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body).not.toHaveTextContent(PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Create password' }))
    expect(screen.getByLabelText('Name')).toHaveValue('')
    expect(document.body).not.toHaveTextContent(PASSWORD)
  })

  it('explains the limit', async () => {
    const err = ApiError.fromStatus(409, 'Too many app passwords.', undefined, 'limit_reached')
    err.serverCode = 'limit_reached'
    h.createAppPassword.mockRejectedValue(err)
    const user = userEvent.setup()
    render(<OtherAppsSettings />)
    await screen.findByText('ana')
    await createPassword(user, 'Car')
    expect(await screen.findByRole('alert')).toHaveTextContent('You have reached the limit of app passwords.')
  })

  it('asks before revoking and then removes the entry', async () => {
    const user = userEvent.setup()
    render(<OtherAppsSettings />)
    await user.click(await screen.findByRole('button', { name: 'Revoke Home phone' }))
    const dialog = screen.getByRole('dialog', { name: 'Revoke “Home phone”?' })
    expect(dialog).toHaveAccessibleDescription('That app will stop working until you give it another password.')
    expect(h.revokeAppPassword).not.toHaveBeenCalled()
    h.appPasswords.mockResolvedValue(list(laptop))
    await user.click(within(dialog).getByRole('button', { name: 'Revoke' }))
    expect(h.revokeAppPassword).toHaveBeenCalledWith('k7f3')
    await waitFor(() => expect(screen.queryByText('Home phone')).toBeNull())
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('treats a password already revoked elsewhere as done, and keeps it on other errors', async () => {
    h.revokeAppPassword.mockRejectedValueOnce(new ApiError('server', 'Server broke', 500)).mockRejectedValueOnce(ApiError.fromStatus(404))
    const user = userEvent.setup()
    render(<OtherAppsSettings />)
    await user.click(await screen.findByRole('button', { name: 'Revoke Home phone' }))
    const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke' })
    await user.click(confirm)
    expect(await screen.findByRole('alert')).toHaveTextContent('Server broke')
    h.appPasswords.mockResolvedValue(list(laptop))
    await user.click(confirm)
    await waitFor(() => expect(screen.queryByText('Home phone')).toBeNull())
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('says when there are none', async () => {
    h.appPasswords.mockResolvedValue(list())
    render(<OtherAppsSettings />)
    expect(await screen.findByText('You have not created any yet.')).toBeInTheDocument()
    expect(screen.queryByRole('list')).toBeNull()
  })

  it('offers to retry after a failed load', async () => {
    h.appPasswords.mockRejectedValueOnce(new Error('Server broke'))
    const user = userEvent.setup()
    render(<OtherAppsSettings />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Server broke')
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Home phone')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('disables its buttons without a connection', async () => {
    render(<OtherAppsSettings />)
    await screen.findByText('Home phone')
    setOnline(false)
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled()
  })

  it('shows offline without asking, and loads when the connection is back', async () => {
    setOnline(false)
    render(<OtherAppsSettings />)
    expect(screen.getByRole('button', { name: 'Create password' })).toBeDisabled()
    expect(h.appPasswords).not.toHaveBeenCalled()
    setOnline(true)
    expect(await screen.findByText('Home phone')).toBeInTheDocument()
  })
})
