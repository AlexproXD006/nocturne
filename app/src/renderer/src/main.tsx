import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import { App } from './App'
import { platform, useOffline, usePlayer, useSession } from './services'
import { currentItem } from './player/queue'
import { useNav } from './store/nav'
import { useUi } from './store/ui'
import { useAppLinks } from './store/appLinks'
import { keepPageInPlace } from './lib/ios'
import { openingPage } from './lib/pageLink'
import { parseWidgetLink } from './lib/widgetLink'
import { closeTopOverlay } from './lib/overlays'
import { targetPlatform, useUpdates } from './store/updates'
import { installJsErrorHooks } from './platform/diagnostics'
import { inBrowserTab, listenForDesktopLinks } from './platform/appLinks'
import { createUpdateNotifications } from './store/updateNotifications'
import { registerServiceWorker } from './platform/serviceWorker'

async function setupAndroid(): Promise<void> {
  try {
    const { StatusBar, Style } = await import('@capacitor/status-bar')
    await StatusBar.setStyle({ style: Style.Dark })
    await StatusBar.setOverlaysWebView({ overlay: true })
    // Transparent overlay over the navy backdrop (matches theme-color / capacitor.config.ts).
    await StatusBar.setBackgroundColor({ color: '#070a12' })
  } catch {
    /* status bar plugin unavailable */
  }
  try {
    const { App: CapApp } = await import('@capacitor/app')
    await CapApp.addListener('backButton', () => {
      if (closeTopOverlay()) return
      const ui = useUi.getState()
      const nav = useNav.getState()
      if (ui.videoFull) ui.setVideoFull(false)
      else if (ui.fullscreen) ui.setFullscreen(false)
      else if (ui.panel) ui.closePanel()
      else if (nav.canBack) nav.back()
      else void CapApp.minimizeApp()
    })
    // Links of ours, and home-screen widget taps: the cover opens the fullscreen player.
    // On a cold start the queue is adopted from native a moment later: wait for a song (max 10 s) first.
    const handleLink = (url: string | null | undefined): void => {
      if (useAppLinks.getState().receive(url) || parseWidgetLink(url) !== 'player') return
      if (currentItem(usePlayer.getState().queue)) {
        useUi.getState().setFullscreen(true)
        return
      }
      const stop = usePlayer.subscribe((st) => {
        if (!currentItem(st.queue)) return
        stop()
        clearTimeout(timer)
        useUi.getState().setFullscreen(true)
      })
      const timer = setTimeout(stop, 10_000)
    }
    await CapApp.addListener('appUrlOpen', (e) => handleLink(e.url))
    handleLink((await CapApp.getLaunchUrl())?.url)
  } catch {
    /* app plugin unavailable */
  }
}

async function setupIos(): Promise<void> {
  keepPageInPlace()
  try {
    const { StatusBar, Style } = await import('@capacitor/status-bar')
    await StatusBar.setStyle({ style: Style.Dark })
  } catch {
    /* status bar plugin unavailable */
  }
  try {
    const { App: CapApp } = await import('@capacitor/app')
    // The one that opened the app comes this way too, kept until somebody listens; getLaunchUrl would give it twice.
    await CapApp.addListener('appUrlOpen', (e) => void useAppLinks.getState().receive(e.url))
  } catch {
    /* app plugin unavailable */
  }
}

if (platform.diagnostics) installJsErrorHooks(platform.diagnostics)
if (platform.kind === 'android') void setupAndroid()
else if (platform.kind === 'ios') void setupIos()
else if (platform.kind === 'web') {
  openingPage.readAddress()
  useAppLinks.getState().takeFromAddress(platform.hostedOrigin !== null && inBrowserTab())
}
if (window.nocturne?.links) listenForDesktopLinks(window.nocturne.links, (url) => useAppLinks.getState().receive(url))

// "New version available" system notifications (Android background check + desktop). No-op on web.
try {
  createUpdateNotifications({ platform, session: useSession, updates: useUpdates, channel: () => targetPlatform() })
} catch {
  /* best-effort */
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing #root element')
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>
)

// Hosted web only: keeps the app itself in the browser so it opens without a connection.
registerServiceWorker(useOffline)
