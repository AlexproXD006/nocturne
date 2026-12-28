import { Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react'
import { MessageSquareWarning, RotateCw, X } from 'lucide-react'
import { t, useT } from './i18n'
import { platform, useConnectivity, useSession } from './services'
import { usePulseLoader } from './hooks/usePulse'
import { useNav, type Route } from './store/nav'
import { useUi } from './store/ui'
import { useLikes } from './store/likes'
import { accentRgb, useSettings } from './store/settings'
import { clearAccent, isClearTheme, resolveScheme } from './lib/clearGlass'
import { resources } from './lib/resource'
import { pickImage } from './lib/url'
import { usePalette } from './hooks/useAccent'
import { useAdaptiveRoot } from './hooks/useAdaptive'
import { FALLBACK_ACCENT, paletteAccent, type Rgb } from './lib/color'
import { useMediaSession } from './hooks/useMediaSession'
import { useOverlay } from './hooks/useOverlay'
import { useShortcuts } from './hooks/useShortcuts'
import { useTheme } from './hooks/useTheme'
import { useClearGlass } from './hooks/useClearGlass'
import { ErrorState, IconButton, Spinner } from './components/common'
import { FullscreenPlayer } from './components/FullscreenPlayer'
import { LyricsView } from './components/LyricsView'
import { MiniPlayer, PlayerBar } from './components/PlayerBar'
import { DevicesSheet } from './components/Devices'
import { useNowTrack } from './hooks/useNowPlaying'
import { PlaylistPickerHost } from './components/Playlists'
import { SongShareHost } from './components/SongShare'
import { AppLinksHost } from './components/AppLinks'
import { SendSongHost } from './components/FriendDialogs'
import { TogetherHost } from './components/Together'
import { StemsHost } from './components/StemsSheet'
import { LyricsEditorHost } from './components/LyricsEditorHost'
import { SpotifyImportsHost } from './components/Spotify'
import { usePlaylistUi } from './store/playlists'
import { QueuePanel } from './components/QueuePanel'
import { UpdateBanner } from './components/UpdateBanner'
import { CrashReportPrompt } from './components/CrashReportPrompt'
import { AdaptiveBackdrop } from './components/AdaptiveBackdrop'
import { ClearBackdrop } from './components/ClearBackdrop'
import { Logo, MobileNav, Sidebar, TitleBar, Toasts } from './components/Shell'
import { ShortcutsHost } from './components/Shortcuts'
import { NativeBars } from './components/NativeBars'
import { AlbumPage } from './pages/Album'
import { ArtistPage } from './pages/Artist'
import { ArtistSongsPage, GenrePage } from './pages/Songs'
import { HomePage } from './pages/Home'
import { LibraryPage, LikedPage } from './pages/Library'
import { AddedPage } from './pages/Added'
import { DownloadsPage } from './pages/Downloads'
import { OfflineBanner } from './components/OfflineBanner'
import { Login } from './pages/Login'
import { ForcePasswordChange } from './pages/ForcePasswordChange'
import { MixPage } from './pages/Mix'
import { PlaylistPage } from './pages/Playlist'
import { OpenPlaylistsPage } from './pages/OpenPlaylists'
import { SearchPage } from './pages/Search'
import { FriendsPage } from './pages/Friends'
import { ProfilePage } from './pages/Profile'
import { ChatPage } from './pages/Chat'
import { PrivacyPage } from './pages/Privacy'
import { lazyPart } from './lib/lazyPart'
import { useTapSync } from './store/tapSync'
import { openingPage } from './lib/pageLink'
import { recordProblem } from './platform/diagnostics'
import { useFeedback } from './store/feedback'
import { useOutbox } from './store/chat'
import { FeedbackDialog } from './components/FeedbackDialog'

function PageLoading(): ReactNode {
  return (
    <div className="flex h-full items-center justify-center">
      <Spinner />
    </div>
  )
}

// What most visits never open is fetched when it is needed (and ahead of time, once the app is idle).
const AdminPage = lazyPart(() => import('./pages/admin/AdminPage').then((m) => m.AdminPage), <PageLoading />)
const SettingsPage = lazyPart(() => import('./pages/Settings').then((m) => m.SettingsPage), <PageLoading />)
const EqualizerPage = lazyPart(() => import('./pages/Equalizer').then((m) => m.EqualizerPage), <PageLoading />)
const StatsPage = lazyPart(() => import('./pages/Stats').then((m) => m.StatsPage), <PageLoading />)
const UploadsPage = lazyPart(() => import('./pages/Uploads').then((m) => m.UploadsPage), <PageLoading />)
const TapSyncScreens = lazyPart(() => import('./components/TapSync').then((m) => m.TapSyncHost))

function TapSyncHost(): ReactNode {
  const wanted = useTapSync((s) => s.req !== null)
  return wanted ? <TapSyncScreens /> : null
}

const PRELOAD_AFTER_MS = 4000

/** Has the everyday pages ready before they are asked for, without competing with the start of the app. */
function usePreloadPages(): void {
  useEffect(() => {
    const id = setTimeout(() => {
      for (const page of [SettingsPage, StatsPage, EqualizerPage]) void page.preload()
    }, PRELOAD_AFTER_MS)
    return () => clearTimeout(id)
  }, [])
}

/** Ice blue: Midnight Glass's idle accent before a cover colour is known. */
const GLASS_ACCENT: Rgb = { r: 143, g: 180, b: 255 }

class RouteBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Page crashed', error, info.componentStack)
    if (platform.diagnostics) void recordProblem(platform.diagnostics, `${error.name}: ${error.message}`, `${error.stack ?? ''}\n${info.componentStack ?? ''}`)
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children
    return (
      <div className="flex h-full flex-col items-center justify-center">
        <ErrorState message={t('err.pageCrashed')} />
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="btn btn-quiet -mt-12"
        >
          <RotateCw /> {t('app.reload')}
        </button>
        {useSession.getState().server?.capabilities?.feedback && (
          <button type="button" onClick={() => useFeedback.getState().write('bug')} className="btn btn-quiet mt-3">
            <MessageSquareWarning /> {t('fb.tell')}
          </button>
        )}
      </div>
    )
  }
}

function RouteView({ route, index }: { route: Route; index: number }): ReactNode {
  switch (route.name) {
    case 'home':
      return <HomePage />
    case 'search':
      // Keyed by history entry: the page rewrites its own `q` while typing, which must not remount it.
      return <SearchPage key={index} initial={route.q} />
    case 'library':
      return <LibraryPage tab={route.tab} />
    case 'album':
      return <AlbumPage key={route.id} id={route.id} />
    case 'artist':
      return <ArtistPage key={route.id} id={route.id} />
    case 'artistSongs':
      return <ArtistSongsPage key={route.id} id={route.id} />
    case 'genre':
      return <GenrePage key={route.id} name={route.id} />
    case 'playlist':
      return <PlaylistPage key={route.id} id={route.id} />
    case 'openPlaylists':
      return <OpenPlaylistsPage />
    case 'mix':
      return <MixPage key={route.id} id={route.id} />
    case 'liked':
      return <LikedPage />
    case 'added':
      return <AddedPage />
    case 'uploads':
      return <UploadsPage />
    case 'downloads':
      return <DownloadsPage />
    case 'stats':
      return <StatsPage />
    case 'settings':
      return <SettingsPage />
    case 'equalizer':
      return <EqualizerPage />
    case 'friends':
      return <FriendsPage />
    case 'profile':
      return <ProfilePage key={route.id} id={route.id} />
    case 'chat':
      return <ChatPage key={route.id} id={route.id} />
    case 'privacy':
      return <PrivacyPage />
    case 'admin':
      return <AdminPage />
  }
}

function SidePanel(): ReactNode {
  const t = useT()
  const panel = useUi((s) => s.panel)
  const closePanel = useUi((s) => s.closePanel)
  const track = useNowTrack()
  if (!panel) return null
  return (
    <aside
      aria-label={panel === 'queue' ? t('app.queue') : t('app.lyrics')}
      // In a small window it lies over the page: beside it there would be no room for the names of the songs.
      className="app-main g-side fade-up isolate m-2 ml-0 hidden w-[340px] shrink-0 flex-col overflow-hidden bg-ink-900 max-[1199px]:absolute max-[1199px]:inset-y-0 max-[1199px]:right-0 max-[1199px]:z-30 md:flex"
    >
      {/* See-through themes: the page must not show under the panel. */}
      <div aria-hidden className="absolute inset-0 -z-10 bg-ink-900/95 min-[1200px]:hidden" />
      <div className="flex h-16 shrink-0 items-center justify-between pr-3 pl-5">
        <h2 className="title-section !text-xl">{panel === 'queue' ? t('app.queue') : t('app.lyrics')}</h2>
        <IconButton label={t('app.closePanel')} onClick={closePanel}>
          <X className="h-5 w-5" />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1">{panel === 'queue' ? <QueuePanel /> : <LyricsView track={track} />}</div>
    </aside>
  )
}

/**
 * Sole writer of the global accent: the user's fixed preset, or — when the
 * preference is 'adaptive' (default) or the theme is Adaptive — a colour from
 * the current track's artwork. Which one (dominant / vibrant / muted) follows
 * Settings → Adaptive background → Accent source (default: dominant, the
 * original behaviour).
 */
function useSystemDark(): boolean {
  const q = '(prefers-color-scheme: dark)'
  const [dark, setDark] = useState(() => (typeof matchMedia === 'function' ? matchMedia(q).matches : true))
  useEffect(() => {
    if (typeof matchMedia !== 'function') return
    const l = matchMedia(q)
    const on = (): void => setDark(l.matches)
    l.addEventListener?.('change', on)
    return () => l.removeEventListener?.('change', on)
  }, [])
  return dark
}

function useGlobalAccent(): void {
  const artwork = useNowTrack()?.artwork
  const palette = usePalette(pickImage(artwork, 120))
  const source = useSettings((s) => s.adaptive.accentSource)
  const glass = useSettings((s) => s.theme === 'glass')
  // Midnight Glass idles on the ice-blue accent until a cover colour is available.
  const accent = paletteAccent(palette, source) ?? (glass ? GLASS_ACCENT : FALLBACK_ACCENT)
  // The Adaptive theme always derives its accent from the cover.
  const fixed = useSettings((s) => (s.theme === 'adaptive' ? null : accentRgb(s.accent)))
  // Clear Glass: the user's preset wins, else the cover colour (if enabled), else the lilac default, darkened in light mode for contrast.
  const isClear = useSettings((s) => isClearTheme(s.theme))
  const clear = useSettings((s) => s.clear)
  const systemDark = useSystemDark()
  const scheme = resolveScheme(clear.scheme, systemDark)
  const presetRgb = fixed ? (fixed.split(' ').map(Number) as [number, number, number]) : null
  const coverRgb = paletteAccent(palette, source)
  const clearFor = (sc: 'light' | 'dark'): string => {
    const c = clearAccent({
      preset: presetRgb ? { r: presetRgb[0], g: presetRgb[1], b: presetRgb[2] } : null,
      cover: coverRgb,
      fromCover: clear.accentFromCover,
      scheme: sc
    })
    return `${c.r} ${c.g} ${c.b}`
  }
  const value = isClear ? clearFor(scheme) : (fixed ?? `${accent.r} ${accent.g} ${accent.b}`)
  // Clear Glass: the fullscreen player stays dark even in light mode, so it needs the undarkened accent.
  const darkValue = isClear ? clearFor('dark') : null
  useEffect(() => {
    document.documentElement.style.setProperty('--accent-rgb', value)
  }, [value])
  useEffect(() => {
    const st = document.documentElement.style
    if (darkValue) st.setProperty('--accent-dark-rgb', darkValue)
    else st.removeProperty('--accent-dark-rgb')
  }, [darkValue])
  useEffect(
    () => () => {
      document.documentElement.style.removeProperty('--accent-rgb')
    },
    []
  )
}

/** On its own, so that a change of song does not draw the whole app again. The sign-in screen needs it too. */
function GlobalAccent(): null {
  useGlobalAccent()
  return null
}

function SignedInShell(): ReactNode {
  const route = useNav((s) => s.route)
  const index = useNav((s) => s.index)
  const fullscreen = useUi((s) => s.fullscreen)
  useMediaSession()
  usePreloadPages()
  useShortcuts()

  return (
    <div className="app-shell relative isolate flex h-full flex-col bg-ink-950">
      <AdaptiveBackdrop />
      <ClearBackdrop />
      <TitleBar />
      <div className="relative z-[1] flex min-h-0 flex-1">
        <Sidebar />
        <main className="app-main isolate m-2 min-w-0 flex-1 overflow-hidden bg-ink-900 max-md:m-0">
          <RouteBoundary key={index}>
            <RouteView route={route} index={index} />
          </RouteBoundary>
        </main>
        <SidePanel />
      </div>
      <PlayerBar />
      <div className="web-bars md:hidden">
        <MiniPlayer />
        <MobileNav />
      </div>
      {platform.nativeGlass && <NativeBars />}
      {fullscreen && <FullscreenPlayer />}
      <DevicesSheet />
      <PlaylistPickerHost />
      <SongShareHost />
      <ShortcutsHost />
      <SendSongHost />
      <TogetherHost />
      <StemsHost />
      <LyricsEditorHost />
      <TapSyncHost />
      <SpotifyImportsHost />
    </div>
  )
}

function Splash(): ReactNode {
  const t = useT()
  return (
    <div className="flex h-full flex-col items-center justify-center gap-6 bg-ink-950" role="status" aria-label={t('app.loading')}>
      <Logo className="h-24 w-24" />
      <Spinner />
    </div>
  )
}

export function App(): ReactNode {
  const t = useT() // re-render the whole tree on language change
  const status = useSession((s) => s.status)
  const userId = useSession((s) => s.session?.user.id ?? null)
  const ended = useSession((s) => s.ended)
  const loginOpen = useSession((s) => s.loginOpen)
  const online = useConnectivity((s) => s.online)
  // Offline, or with the session ended, nothing can be changed: never lock the downloads behind it.
  const mustChange = useSession((s) => s.session?.user.mustChangePassword === true) && online
  const signInOpen = status === 'signedIn' && ended !== null && loginOpen
  useOverlay(() => useSession.getState().closeLogin(), signInOpen)

  useTheme()
  useClearGlass()
  useAdaptiveRoot()
  usePulseLoader()

  useEffect(() => {
    void useSession.getState().restore()
  }, [])

  // Forget everything that belongs to the previous account: on sign-out, or when another one signs in.
  // Renewing the session, or signing in again with the same account, keeps it all.
  const account = useRef<string | null>(null)
  useEffect(() => {
    const previous = account.current
    account.current = userId
    if (status !== 'signedOut' && (previous === null || previous === userId)) return
    useNav.getState().reset()
    useLikes.getState().reset()
    useOutbox.getState().reset()
    resources.clear()
    useUi.getState().closePanel()
    useUi.getState().setFullscreen(false)
    usePlaylistUi.getState().closePicker()
  }, [status, userId])

  // The page the web player was opened at, once there is somebody to show it to.
  useEffect(() => {
    if (status === 'signedOut') openingPage.forgetChat()
    if (status !== 'signedIn') return
    const page = openingPage.take()
    if (page) useNav.getState().go(page)
  }, [status])

  return (
    <>
      <GlobalAccent />
      {status === 'restoring' && <Splash />}
      {status === 'signedOut' && <Login />}
      {status === 'signedIn' && mustChange && <ForcePasswordChange />}
      {status === 'signedIn' && !mustChange && (
        <div className="flex h-full flex-col" inert={signInOpen}>
          <OfflineBanner />
          <UpdateBanner />
          <CrashReportPrompt />
          <FeedbackDialog />
          <div className="min-h-0 flex-1">
            <SignedInShell />
          </div>
        </div>
      )}
      <AppLinksHost ready={status === 'signedIn' && !ended && !mustChange} />
      {signInOpen && (
        <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label={t('login.submit')}>
          <Login onClose={() => useSession.getState().closeLogin()} />
        </div>
      )}
      <Toasts />
    </>
  )
}
