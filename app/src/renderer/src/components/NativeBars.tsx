import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { platform, playback } from '../services'
import { useIsRemote, useNowPlaying, useNowTrack, useRemoteName } from '../hooks/useNowPlaying'
import { overlayOpen, watchOverlays } from '../lib/overlays'
import { artistNames } from '../lib/format'
import { pickImage } from '../lib/url'
import { useMedia } from '../hooks/useMedia'
import { useNav } from '../store/nav'
import { useUi } from '../store/ui'
import { useT } from '../i18n'
import type { GlassEvents, GlassState } from '../platform/nativeGlass'
import { isActive, useSections, useWaitingCount } from './Shell'

const SYMBOLS: Record<string, string> = { home: 'house.fill', search: 'magnifyingglass', library: 'books.vertical.fill', friends: 'person.2.fill' }

function watchLook(fn: () => void): () => void {
  const seen = new MutationObserver(fn)
  seen.observe(document.documentElement, { attributes: true })
  return () => seen.disconnect()
}
/** "r g b light|dark": what the theme and the cover of the song have made of the page. */
function look(): string {
  const st = getComputedStyle(document.documentElement)
  return `${st.getPropertyValue('--accent-rgb').trim()} ${st.colorScheme === 'light' ? 'light' : 'dark'}`
}

/**
 * On an iPhone with Liquid Glass, the tab bar and the small player are the system's (see platform/nativeGlass.ts).
 * They are over the page, so they go away when something of the page covers it. Draws nothing: the marks on <html>
 * hide the page's own bars and leave room at the end of each page.
 */
export function NativeBars(): null {
  const tr = useT()
  const [update, setUpdate] = useState<((s: GlassState) => void) | null>(null)
  const route = useNav((s) => s.route)
  const sections = useSections()
  const waiting = useWaitingCount()
  const track = useNowTrack()
  const playing = useNowPlaying()
  const remote = useIsRemote()
  const device = useRemoteName()
  const covered = useUi((s) => s.fullscreen || s.videoFull)
  const overlay = useSyncExternalStore(watchOverlays, overlayOpen)
  const [r, g, b, scheme] = useSyncExternalStore(watchLook, look).split(' ')

  const events = useRef<GlassEvents | null>(null)
  events.current = {
    onTab: (i) => sections[i] && useNav.getState().go(sections[i].route),
    onPlayer: (action) => {
      if (action === 'open') useUi.getState().setFullscreen(true)
      else if (action === 'toggle') playback.toggle()
      else playback.next()
    },
    onHeight: (height) => document.documentElement.style.setProperty('--bars', `${height}px`)
  }

  useEffect(() => {
    let gone = false
    void platform.nativeGlass
      ?.connect({
        onTab: (i) => !gone && events.current?.onTab(i),
        onPlayer: (a) => !gone && events.current?.onPlayer(a),
        onHeight: (h) => !gone && events.current?.onHeight(h)
      })
      .then((send) => {
        if (!gone && send) setUpdate(() => send)
      })
    return () => {
      gone = true
    }
  }, [])

  // A wide screen (iPad) has the menu at the side and the big player instead.
  const narrow = useMedia('(max-width: 767px)')
  const on = update !== null && narrow
  useEffect(() => {
    if (!on) return
    document.documentElement.dataset['bars'] = 'native'
    return () => void delete document.documentElement.dataset['bars']
  }, [on])

  const state: GlassState = {
    visible: narrow && !covered && !overlay,
    dark: scheme !== 'light',
    accent: [r, g, b].map(Number),
    tabs: sections.map((s) => ({ label: tr(s.label), symbol: SYMBOLS[s.route.name] ?? 'circle', badge: s.route.name === 'friends' ? waiting : 0 })),
    selected: sections.findIndex((s) => isActive(route, s.route)),
    player: track && {
      title: track.title,
      subtitle: remote && device ? tr('dev.listeningOn', { name: device }) : artistNames(track.artists),
      cover: pickImage(track.artwork, 120),
      playing,
      toggleLabel: tr(playing ? 'ctl.pause' : 'ctl.play'),
      nextLabel: tr('ctl.next')
    }
  }
  const key = JSON.stringify(state)
  const last = useRef(state)
  last.current = state
  useEffect(() => update?.(last.current), [update, key])
  // Signed out: the login page has no bars.
  useEffect(() => () => update?.({ ...last.current, visible: false }), [update])
  return null
}
