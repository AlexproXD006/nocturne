import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { platform, usePush, useSession } from '@/services'
import type { PushReason } from '@/platform/push'
import { useNav } from '@/store/nav'
import { SettingsPage } from '@/pages/Settings'

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({
    status: 'signedIn',
    session: { serverUrl: 'https://music.example.com', user: { id: 'u1', username: 'demo', displayName: 'Demo' } },
    server: null as unknown,
    lastServerUrl: '',
    logout: async () => undefined
  }))
  const usePlayer = create(() => ({ queue: { items: [], index: -1, shuffle: false, repeat: 'off', context: null }, status: 'idle' }))
  const { connectMocks } = await import('../helpers/services-mock')
  return {
    api: {},
    platform: { kind: 'web', hostedOrigin: null, secureAtRest: async () => false, window: null },
    getEngine: () => null,
    useSession,
    usePlayer,
    ...connectMocks(usePlayer)
  }
})

const turnOn = vi.fn(async () => undefined)
const turnOff = vi.fn(async () => undefined)
const refresh = vi.fn(async () => undefined)
const set = (state: Partial<ReturnType<typeof usePush.getState>>): void => act(() => usePush.setState(state))
const caps = (capabilities: object): void => useSession.setState({ server: { name: 'x', version: '2', apiVersion: 1, capabilities } } as never)
const toggle = (): HTMLElement => screen.getByRole('switch', { name: 'Messages from friends' })
const noToggle = (): void => expect(screen.queryByRole('switch', { name: 'Messages from friends' })).toBeNull()
/** The account tab has alerts of its own (the e-mail). */
const section = (): HTMLElement => screen.getByRole('heading', { name: 'Notifications' }).closest('section')!
const HELP = /even with Nocturne closed/
const visible = (state: 'visible' | 'hidden'): void => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
}

beforeEach(() => {
  turnOn.mockClear()
  turnOff.mockClear()
  refresh.mockClear()
  platform.kind = 'web'
  visible('visible')
  usePush.setState({ status: 'off', reason: 'here', busy: false, error: null, offer: false, turnOn, turnOff, refresh })
  caps({ social: true, chat: true, push: true })
  useNav.getState().reset()
  useNav.getState().go({ name: 'settings', tab: 'account' })
})

describe('notifications in the settings', () => {
  it.each([{}, { social: true, chat: true }, { social: true, push: true }, { chat: true, push: true }])('are not there with %o', (capabilities) => {
    caps(capabilities)
    render(<SettingsPage />)
    expect(screen.queryByRole('heading', { name: 'Notifications' })).toBeNull()
    noToggle()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('show no switch until it is known how it is', () => {
    set({ status: null })
    render(<SettingsPage />)
    expect(screen.getByRole('heading', { name: 'Notifications' })).toBeInTheDocument()
    expect(screen.getByText(HELP)).toBeInTheDocument()
    noToggle()
    set({ status: 'on' })
    expect(toggle()).toBeChecked()
  })

  it('are turned on and off, also from the keyboard', async () => {
    render(<SettingsPage />)
    expect(toggle()).not.toBeChecked()
    expect(screen.getByText(HELP)).toBeInTheDocument()
    await userEvent.click(toggle())
    expect(turnOn).toHaveBeenCalledTimes(1)
    set({ status: 'on' })
    expect(toggle()).toBeChecked()
    toggle().focus()
    await userEvent.keyboard(' ')
    expect(turnOff).toHaveBeenCalledTimes(1)
  })

  it('wait while busy, and say what failed', () => {
    set({ busy: true })
    render(<SettingsPage />)
    expect(toggle()).toBeDisabled()
    expect(within(section()).queryByRole('alert')).toBeNull()
    set({ busy: false, error: 'It did not work.' })
    expect(toggle()).toBeEnabled()
    expect(within(section()).getByRole('alert')).toHaveTextContent('It did not work.')
  })

  it.each([
    ['web', /browser’s site settings/],
    ['android', /Apps, Nocturne, Notifications/]
  ] as const)('say how to unblock them on %s', (kind, how) => {
    platform.kind = kind
    set({ status: 'denied' })
    render(<SettingsPage />)
    expect(toggle()).not.toBeChecked()
    expect(toggle()).toBeDisabled()
    expect(screen.getByText(how)).toBeInTheDocument()
  })

  it.each<[PushReason, RegExp]>([
    ['homeScreen', /Add to Home Screen/],
    ['iosApp', /Apple does not allow it/],
    ['desktopApp', /On Windows they reach you while Nocturne is open/],
    ['here', /This browser or device cannot receive notifications/]
  ])('say why they cannot be (%s)', (reason, why) => {
    set({ status: 'unsupported', reason })
    render(<SettingsPage />)
    expect(screen.getByText(why)).toBeInTheDocument()
    expect(screen.queryByText(HELP)).toBeNull()
    noToggle()
  })

  it('are looked at again on coming back to the page', () => {
    const { unmount } = render(<SettingsPage />)
    expect(refresh).toHaveBeenCalledTimes(1)
    visible('hidden')
    expect(refresh).toHaveBeenCalledTimes(1)
    visible('visible')
    expect(refresh).toHaveBeenCalledTimes(2)
    unmount()
    visible('visible')
    expect(refresh).toHaveBeenCalledTimes(2)
  })
})
