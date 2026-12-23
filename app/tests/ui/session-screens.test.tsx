// What is on screen for each session state: the app, the banner, the sign-in form on top.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { App } from '@/App'
import { useConnectivity, usePlayer, useSession } from '@/services'
import { useNav } from '@/store/nav'
import { storedSession, track, wireSession } from '../helpers/fixtures'
import { jsonResponse } from '../helpers/http'

const SERVER = 'https://music.example.com'
const USER = { id: 'u1', username: 'demo', displayName: 'Demo' }
let loginUser = USER

beforeAll(() => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname
    if (path === '/v1/info') return jsonResponse({ name: 'Nocturne', version: '1', apiVersion: 1 })
    if (path === '/v1/auth/login') return jsonResponse(wireSession({ user: loginUser }))
    return jsonResponse({ code: 'not_found', message: 'nope' }, { status: 404 })
  })
})
afterEach(cleanup)

const signIn = (): Promise<void> => useSession.getState().login(SERVER, 'demo', 'pw')

/** Signed in, somewhere in the app, with a queue; then the server ends the session. */
async function endedWithHistory(): Promise<void> {
  loginUser = USER
  render(<App />)
  await act(signIn)
  act(() => {
    useNav.getState().go({ name: 'settings' })
    usePlayer.getState().playTracks([track('a')], 0, { type: 'playlist', id: 'p', name: 'P' })
    useSession.getState().endSession('expired')
  })
}

describe('session screens', () => {
  it('shows the app with a banner, not a wall, and the form on request', async () => {
    await endedWithHistory()
    expect(useConnectivity.getState().online).toBe(false)
    expect(screen.getByTestId('offline-banner').textContent).toContain('Your session has expired. Downloads keep playing.')
    expect(screen.queryByLabelText('Password')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect((screen.getByLabelText('Username') as HTMLInputElement).value).toBe('demo')
    expect((screen.getByLabelText('Server') as HTMLInputElement).value).toBe(SERVER)
    expect(document.activeElement).toBe(screen.getByLabelText('Password'))

    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(screen.queryByLabelText('Password')).toBeNull()
    expect(useSession.getState().status).toBe('signedIn')
  })

  it('has no sign-in button for a disabled account', async () => {
    await endedWithHistory()
    act(() => useSession.getState().endSession('disabled'))
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
  })

  it('keeps the page and the queue when the same account signs in again', async () => {
    await endedWithHistory()
    await act(signIn)
    await waitFor(() => expect(screen.queryByTestId('offline-banner')).toBeNull())
    expect(useNav.getState().route.name).toBe('settings')
    expect(usePlayer.getState().queue.items).toHaveLength(1)
  })

  it('forgets them when another account signs in', async () => {
    await endedWithHistory()
    loginUser = { id: 'u2', username: 'other', displayName: 'Other' }
    await act(signIn)
    expect(useNav.getState().route.name).toBe('home')
    expect(usePlayer.getState().queue.items).toHaveLength(0)
  })

  it('does not hold a mandatory password change over an ended session', async () => {
    render(<App />)
    act(() => void useSession.getState().setSession(storedSession({ serverUrl: SERVER, user: { ...USER, mustChangePassword: true } })))
    expect(screen.queryByRole('navigation')).toBeNull()
    act(() => useSession.getState().endSession('password'))
    expect(screen.getAllByRole('navigation').length).toBeGreaterThan(0)
  })
})
