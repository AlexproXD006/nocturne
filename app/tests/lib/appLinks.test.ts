import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { APP_LINK_KINDS, APP_WAIT_MS, appLink, appLinkIn, openInApp, parseAppLink, webLink } from '@/lib/appLinks'

const SERVER = 'https://music.example.com'
const TOKEN = 'Ab3_-Ab3_-Ab3_-'
const q = 'server=https%3A%2F%2Fmusic.example.com'

describe('links that open the app', () => {
  it('reads back what it writes', () => {
    for (const kind of APP_LINK_KINDS) {
      const url = appLink(kind, TOKEN, SERVER)
      expect(url).toBe(`nocturne://open?${kind}=${TOKEN}&${q}`)
      expect(parseAppLink(url)).toEqual({ kind, token: TOKEN, server: SERVER })
    }
  })

  it('reads one that a browser or the system has touched', () => {
    const lan = { kind: 'juntos', token: 'abcd1234', server: 'http://192.168.1.4:8000' }
    expect(parseAppLink('NOCTURNE://open/?server=http://192.168.1.4:8000/&juntos=abcd1234')).toEqual(lan)
    expect(parseAppLink('nocturne://open?juntos=abcd1234&other=1&server=HTTP://192.168.1.4:8000')).toEqual(lan)
    expect(parseAppLink('nocturne://open?juntos=abcd1234&server=https://Music.Example.com:443')?.server).toBe(SERVER)
  })

  it('takes nothing else', () => {
    const junk: unknown[] = [
      null, undefined, 42, {}, '', 'nocturne:', 'nocturne://open', 'nocturne://open?', 'es.alexcloudweb.nocturne://widget/player',
      `https://music.example.com/app/?amigo=${TOKEN}`,
      ` ${appLink('amigo', TOKEN, SERVER)}`,
      `nocturne-offline://open?amigo=${TOKEN}&${q}`,
      `nocturne://close?amigo=${TOKEN}&${q}`,
      `nocturne://open/more?amigo=${TOKEN}&${q}`,
      `nocturne://me@open?amigo=${TOKEN}&${q}`,
      `nocturne://open?amigo=${TOKEN}&${q}#x`,
      `nocturne://open?${q}`,
      `nocturne://open?admin=${TOKEN}&${q}`,
      `nocturne://open?amigo=${TOKEN}`,
      `nocturne://open?amigo=short&${q}`,
      `nocturne://open?amigo=..%2F..%2Fadmin&${q}`,
      `nocturne://open?amigo=${'a'.repeat(65)}&${q}`,
      `nocturne://open?amigo=${TOKEN}&lista=${TOKEN}&${q}`,
      `nocturne://open?amigo=${TOKEN}&amigo=${TOKEN}&${q}`,
      `nocturne://open?amigo=${TOKEN}&${q}&${q}`,
      `nocturne://open?amigo=${TOKEN}&${q}&x=${'a'.repeat(2100)}`
    ]
    for (const url of junk) expect(parseAppLink(url), String(url)).toBeNull()
    const servers = [
      '', 'a.example', 'ftp://a.example', 'javascript:alert(1)', 'https://', 'https://a.example/path', 'https://a.example/?q',
      'https://a.example#x', 'https://u:p@a.example', 'https://a.example\\b', 'https://a.example b', 'https://a.example:99999'
    ]
    for (const server of servers) expect(parseAppLink(appLink('amigo', TOKEN, server)), server).toBeNull()
  })

  it('finds one among the arguments of the program', () => {
    expect(appLinkIn(['nocturne', '--no-sandbox', `nocturne://open/?${q}&lista=${TOKEN}`])).toBe(appLink('lista', TOKEN, SERVER))
    expect(appLinkIn(['nocturne', '--amigo=x', 'https://example.com'])).toBeNull()
  })

  it('knows the address for a browser', () => {
    expect(webLink({ kind: 'amigo', token: TOKEN, server: SERVER })).toBe(`${SERVER}/app/?amigo=${TOKEN}`)
    expect(webLink({ kind: 'juntos', token: TOKEN, server: SERVER })).toBe(`${SERVER}/app/?juntos=${TOKEN}`)
    expect(webLink({ kind: 'lista', token: TOKEN, server: SERVER })).toBe(`${SERVER}/lista/${TOKEN}`)
  })
})

describe('handing a link to the installed app', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })
  const hide = (): void => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
  }

  it('takes the app for missing when the page stays in front', () => {
    const [missing, go] = [vi.fn(), vi.fn()]
    openInApp('nocturne://open?x', missing, go)
    expect(go).toHaveBeenCalledWith('nocturne://open?x')
    vi.advanceTimersByTime(APP_WAIT_MS - 1)
    expect(missing).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(missing).toHaveBeenCalledExactlyOnceWith(true)
    // The question of the browser was answered late.
    hide()
    expect(missing).toHaveBeenLastCalledWith(false)
  })

  it('does not when something else came to the front', () => {
    for (const leave of [hide, () => void window.dispatchEvent(new Event('blur'))]) {
      const missing = vi.fn()
      const stop = openInApp('nocturne://open?x', missing, () => undefined)
      leave()
      vi.advanceTimersByTime(APP_WAIT_MS * 2)
      expect(missing).not.toHaveBeenCalledWith(true)
      stop()
    }
  })

  it('stops watching', () => {
    const missing = vi.fn()
    openInApp('nocturne://open?x', missing, () => undefined)()
    vi.advanceTimersByTime(APP_WAIT_MS)
    hide()
    expect(missing).not.toHaveBeenCalled()
  })
})
