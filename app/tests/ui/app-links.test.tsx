import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AppLinksHost } from '@/components/AppLinks'
import { appLink } from '@/lib/appLinks'
import * as links from '@/lib/appLinks'
import { useAppLinks } from '@/store/appLinks'
import { useNav } from '@/store/nav'
import { useUi } from '@/store/ui'

const h = vi.hoisted(() => ({
  api: { friendInvite: vi.fn(), askFriend: vi.fn(), sharedPlaylist: vi.fn() },
  platform: { kind: 'desktop', hostedOrigin: null as string | null, openExternal: vi.fn(async () => undefined) }
}))
vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({ status: 'signedIn', session: { serverUrl: 'https://music.example.com', user: { id: 'me' } }, server: null }))
  const usePlayer = create(() => ({ queue: { items: [], index: -1, shuffle: false, repeat: 'off', context: null }, status: 'idle' }))
  const { connectMocks } = await import('../helpers/services-mock')
  return { api: h.api, platform: h.platform, getEngine: () => null, useSession, usePlayer, ...connectMocks(usePlayer) }
})
vi.mock('@/components/Together', () => ({
  JoinTogetherDialog: ({ code, onClose }: { code: string; onClose: () => void }) => <button onClick={onClose}>Join {code}</button>
}))

const MINE = 'https://music.example.com'
const OTHER = 'https://elsewhere.example.org'
const TOKEN = 'Ab3_-Ab3_-Ab3_-'
const receive = (url: string): boolean => {
  let ours = false
  act(() => {
    ours = useAppLinks.getState().receive(url)
  })
  return ours
}
const calls = (): number => Object.values(h.api).reduce((n, f) => n + f.mock.calls.length, 0)

beforeEach(() => {
  Object.values(h.api).forEach((f) => f.mockReset())
  h.api.friendInvite.mockResolvedValue({ id: 'f1', name: 'Marta', avatar: [] })
  h.api.sharedPlaylist.mockResolvedValue({ id: 'p1', name: 'Trip' })
  h.platform.openExternal.mockClear()
  Object.assign(h.platform, { kind: 'desktop', hostedOrigin: null })
  useAppLinks.setState({ link: null })
  useNav.getState().reset()
  useUi.setState({ toasts: [], fullscreen: false } as never)
  window.history.replaceState(null, '', '/app/')
})

describe('a link opens the app', () => {
  it('asks somebody who sent their link', async () => {
    render(<AppLinksHost ready />)
    expect(receive(appLink('amigo', TOKEN, MINE))).toBe(true)
    expect(await screen.findByRole('dialog', { name: /Marta/ })).toBeInTheDocument()
    expect(h.api.friendInvite).toHaveBeenCalledWith(TOKEN)
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(useAppLinks.getState().link).toBeNull()
  })

  it('goes to a shared playlist, also twice, out of the full screen player', async () => {
    useUi.setState({ fullscreen: true } as never)
    render(<AppLinksHost ready />)
    for (const times of [1, 2]) {
      receive(appLink('lista', TOKEN, MINE))
      await waitFor(() => expect(useAppLinks.getState().link).toBeNull())
      expect(h.api.sharedPlaylist).toHaveBeenCalledTimes(times)
    }
    expect(useNav.getState().route).toEqual({ name: 'playlist', id: 'p1' })
    expect(useUi.getState().fullscreen).toBe(false)
  })

  it('asks before joining a group', async () => {
    render(<AppLinksHost ready />)
    receive(appLink('juntos', TOKEN, MINE))
    await userEvent.click(screen.getByRole('button', { name: `Join ${TOKEN}` }))
    expect(useAppLinks.getState().link).toBeNull()
  })

  it('waits in memory until there is a session', async () => {
    const { rerender } = render(<AppLinksHost ready={false} />)
    receive(appLink('lista', TOKEN, MINE))
    expect(calls()).toBe(0)
    rerender(<AppLinksHost ready />)
    await waitFor(() => expect(useNav.getState().route).toEqual({ name: 'playlist', id: 'p1' }))
  })

  it('never uses one of another server: it says whose it is and offers the browser', async () => {
    render(<AppLinksHost ready />)
    receive(appLink('amigo', TOKEN, OTHER))
    const dialog = await screen.findByRole('dialog', { name: 'This link is from another server' })
    expect(dialog).toHaveTextContent(OTHER)
    expect(dialog).toHaveTextContent(MINE)
    await userEvent.click(screen.getByRole('button', { name: 'Open in the browser' }))
    expect(h.platform.openExternal).toHaveBeenCalledWith(`${OTHER}/app/?amigo=${TOKEN}`)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(calls()).toBe(0)
  })

  it('takes http and https, or another port, for another server', async () => {
    render(<AppLinksHost ready />)
    for (const server of ['http://music.example.com', `${MINE}:8443`]) {
      receive(appLink('lista', TOKEN, server))
      expect(await screen.findByRole('dialog', { name: 'This link is from another server' })).toBeInTheDocument()
    }
    expect(calls()).toBe(0)
  })

  it('does nothing with junk, and keeps the link there was', () => {
    render(<AppLinksHost ready={false} />)
    receive(appLink('amigo', TOKEN, MINE))
    const before = useAppLinks.getState().link
    for (const junk of ['', 'nocturne://open?amigo=x', 'https://music.example.com/app/?amigo=' + TOKEN]) expect(receive(junk)).toBe(false)
    expect(useAppLinks.getState().link).toBe(before)
  })
})

describe('a link in a browser', () => {
  const visit = (search: string, offerApp = true): void => {
    Object.assign(h.platform, { kind: 'web', hostedOrigin: MINE })
    window.history.replaceState(null, '', `/app/${search}`)
    act(() => useAppLinks.getState().takeFromAddress(offerApp))
  }

  it('offers the app before signing in, and goes on here if that is chosen', async () => {
    visit(`?amigo=${TOKEN}`)
    expect(window.location.search).toBe('')
    const { rerender } = render(<AppLinksHost ready={false} />)
    expect(screen.getByRole('dialog', { name: 'Open it in the app?' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Continue here' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(calls()).toBe(0)
    rerender(<AppLinksHost ready />)
    expect(await screen.findByRole('dialog', { name: /Marta/ })).toBeInTheDocument()
  })

  it('tries the app only when asked, and offers to get it when nothing opens', async () => {
    const open = vi.spyOn(links, 'openInApp').mockImplementation((_url, missing) => (missing(true), () => undefined))
    visit(`?juntos=${TOKEN}`)
    render(<AppLinksHost ready />)
    expect(open).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Open in the app' }))
    expect(open).toHaveBeenCalledWith(appLink('juntos', TOKEN, MINE), expect.any(Function))
    expect(screen.getByRole('status')).toHaveTextContent("doesn't seem to be installed")
    expect(screen.getByRole('link', { name: 'Get the app' })).toHaveAttribute('href', '/descargar')
    open.mockRestore()
  })

  it('does not ask again after the page of a playlist, nor when it is installed from the browser', async () => {
    visit(`?lista=${TOKEN}`)
    render(<AppLinksHost ready />)
    await waitFor(() => expect(h.api.sharedPlaylist).toHaveBeenCalledWith(TOKEN))
    visit(`?amigo=${TOKEN}`, false)
    expect(await screen.findByRole('dialog', { name: /Marta/ })).toBeInTheDocument()
  })
})
