import { beforeEach, describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useSession } from '@/services'
import { useNav } from '@/store/nav'
import { SettingsPage } from '@/pages/Settings'

const caps = (capabilities: object): void => useSession.setState({ server: { name: 'x', version: '2', apiVersion: 1, capabilities } } as never)
const tab = (name: string): HTMLElement => screen.getByRole('tab', { name })

describe('settings in tabs', () => {
  beforeEach(() => {
    useNav.getState().reset()
    useNav.getState().go({ name: 'settings' })
    caps({})
  })

  it('shows one group at a time, and goes back to where it was', async () => {
    render(<SettingsPage />)
    expect(tab('Playback')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('switch', { name: /Autoplay/ })).toBeInTheDocument()
    await userEvent.click(tab('Visuals'))
    expect(screen.queryByRole('switch', { name: /Autoplay/ })).toBeNull()
    expect(screen.getByRole('radiogroup', { name: 'Motion' })).toBeInTheDocument()
    expect(useNav.getState().route).toEqual({ name: 'settings', tab: 'look' })
    expect(useNav.getState().stack).toHaveLength(2)
  })

  it('has connections only when there is something to connect, and writing to the administrators in help', async () => {
    const { unmount } = render(<SettingsPage />)
    expect(screen.queryByRole('tab', { name: 'Connections' })).toBeNull()
    unmount()
    caps({ spotifyImport: true, feedback: true })
    render(<SettingsPage />)
    expect(tab('Connections')).toBeInTheDocument()
    await userEvent.click(tab('Help'))
    expect(screen.getByRole('switch', { name: 'Send errors automatically' })).not.toBeChecked()
  })
})
