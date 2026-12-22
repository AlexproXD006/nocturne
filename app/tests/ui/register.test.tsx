import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const h = vi.hoisted(() => ({ register: vi.fn(), adminSettings: vi.fn(), adminUpdateSettings: vi.fn() }))
vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  return { useSession: create(() => ({ register: h.register })), api: { adminSettings: h.adminSettings, adminUpdateSettings: h.adminUpdateSettings } }
})

import { RegisterDialog } from '@/components/RegisterDialog'
import { RegistrationSettings } from '@/pages/admin/RegistrationSettings'

beforeEach(() => vi.clearAllMocks())

const fill = async (name: string, pass: string, mail = ''): Promise<void> => {
  const user = userEvent.setup()
  await user.type(screen.getByLabelText('Username'), name)
  await user.type(screen.getByLabelText('Password'), pass)
  if (mail) await user.type(screen.getByLabelText('E-mail (optional)'), mail)
  await user.click(screen.getByRole('button', { name: 'Create account' }))
}

describe('RegisterDialog', () => {
  it('creates the account; the hidden field stays out of the request', async () => {
    h.register.mockResolvedValue(true)
    render(<RegisterDialog serverUrl="https://m.example" onClose={() => undefined} />)
    await fill('ana', 'luna-llena-2026', 'ana@example.com')
    expect(h.register).toHaveBeenCalledWith('https://m.example', { username: 'ana', password: 'luna-llena-2026', email: 'ana@example.com' })
    expect(screen.queryByText('Request sent')).toBeNull()
  })

  it('says when an admin has to approve it', async () => {
    h.register.mockResolvedValue(false)
    render(<RegisterDialog serverUrl="x" onClose={() => undefined} />)
    await fill('ana', 'luna-llena-2026')
    expect(await screen.findByText('Request sent')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('has to approve your account')
  })

  it('checks the fields before asking the server, and shows what it answers', async () => {
    render(<RegisterDialog serverUrl="x" onClose={() => undefined} />)
    await fill('a b', 'short')
    expect(h.register).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Username')).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByLabelText('Password')).toHaveAttribute('aria-invalid', 'true')
    h.register.mockRejectedValue(new Error('That username is not available.'))
    const user = userEvent.setup()
    await user.clear(screen.getByLabelText('Username'))
    await user.clear(screen.getByLabelText('Password'))
    await fill('ana', 'luna-llena-2026')
    expect(await screen.findByRole('alert')).toHaveTextContent('That username is not available.')
  })
})

describe('RegistrationSettings', () => {
  it('changes the mode and goes back when the server refuses', async () => {
    h.adminSettings.mockResolvedValue({ youtubeStreaming: false, registration: 'closed' })
    h.adminUpdateSettings.mockResolvedValueOnce({ youtubeStreaming: false, registration: 'approval' }).mockRejectedValueOnce(new Error('nope'))
    const user = userEvent.setup()
    render(<RegistrationSettings />)
    await user.click(await screen.findByRole('radio', { name: 'With approval' }))
    expect(h.adminUpdateSettings).toHaveBeenCalledWith({ registration: 'approval' })
    await waitFor(() => expect(screen.getByRole('radio', { name: 'With approval' })).toBeChecked())
    await user.click(screen.getByRole('radio', { name: 'Open' }))
    expect(await screen.findByText('nope')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'With approval' })).toBeChecked()
  })

  it('is hidden on servers without sign-up', async () => {
    h.adminSettings.mockResolvedValue({ youtubeStreaming: false })
    const { container } = render(<RegistrationSettings />)
    await waitFor(() => expect(h.adminSettings).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })
})
