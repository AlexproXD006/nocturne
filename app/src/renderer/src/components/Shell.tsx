import { useEffect, useState, type ReactNode } from 'react'
import { ArrowDownToLine, BarChart3, ChevronLeft, ChevronRight, ChevronsUpDown, Copy, Heart, Home, Library, LogOut, MessageSquare, Minus, Plus, Search, Settings, ShieldCheck, Square, UserRound, Users, X } from 'lucide-react'
import { useT, type MessageKey } from '../i18n'
import { api, platform, useSession } from '../services'
import { isAdmin } from '../store/session'
import { useNav, type Route } from '../store/nav'
import { useUi } from '../store/ui'
import { useResource } from '../hooks/useResource'
import { useFriends, useSocial, waitingCount } from '../hooks/useFriends'
import { useReviewCount } from '../hooks/useUploads'
import { useFeedbackEnabled, useMailboxCount } from '../hooks/useMailbox'
import { useFeedback } from '../store/feedback'
import { plural } from '../lib/format'
import type { WindowState } from '../platform'
import { Artwork, IconButton, cx } from './common'
import { SmartMark } from './SmartMark'
import { UserAvatar } from './UserAvatar'
import { Menu, useMenu } from './Menu'
import { CreatePlaylistDialog, usePlaylistsEnabled } from './Playlists'

export function Logo({ className }: { className?: string }): ReactNode {
  return <img src="./logo.svg" alt="" className={cx('brand-logo shrink-0', className ?? 'h-8 w-8')} draggable={false} />
}

/** Custom frameless title bar (desktop only). */
export function TitleBar(): ReactNode {
  const t = useT()
  const win = platform.window
  const [state, setState] = useState<WindowState>({ maximized: false, fullscreen: false, focused: true })
  useEffect(() => win?.onState(setState), [win])
  if (!win || state.fullscreen) return null
  return (
    <div className={cx('app-chrome drag flex h-9 shrink-0 items-center justify-between bg-ink-950 pl-7 text-xs', !state.focused && 'opacity-70')}>
      <div className="flex items-center gap-2 text-fg-subtle">
        <Logo className="h-5 w-5" />
        <span className="font-semibold tracking-wide">Nocturne</span>
      </div>
      <div className="no-drag flex h-full">
        <button aria-label={t('win.minimize')} onClick={() => void win.minimize()} className="flex h-full w-12 items-center justify-center text-fg-muted hover:bg-white/8 hover:text-fg">
          <Minus className="h-4 w-4" />
        </button>
        <button aria-label={state.maximized ? t('win.restore') : t('win.maximize')} onClick={() => void win.toggleMaximize()} className="flex h-full w-12 items-center justify-center text-fg-muted hover:bg-white/8 hover:text-fg">
          {state.maximized ? <Copy className="h-3.5 w-3.5 -scale-x-100" /> : <Square className="h-3.5 w-3.5" />}
        </button>
        <button aria-label={t('win.close')} onClick={() => void win.close()} className="flex h-full w-12 items-center justify-center text-fg-muted hover:bg-[#e81123] hover:text-white">
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  )
}

interface Section {
  route: Route
  label: MessageKey
  icon: typeof Home
}

const NAV: Section[] = [
  { route: { name: 'home' }, label: 'nav.home', icon: Home },
  { route: { name: 'search' }, label: 'nav.search', icon: Search },
  { route: { name: 'library' }, label: 'nav.libraryShort', icon: Library }
]
const FRIENDS_NAV: Section = { route: { name: 'friends' }, label: 'nav.friends', icon: Users }

export function useSections(): Section[] {
  return useSocial() ? [...NAV, FRIENDS_NAV] : NAV
}

export function isActive(current: Route, target: Route): boolean {
  if (target.name === 'library') return ['library', 'liked', 'genre', 'downloads', 'openPlaylists'].includes(current.name)
  if (target.name === 'friends') return ['friends', 'profile', 'chat', 'privacy'].includes(current.name)
  return current.name === target.name
}

/** Requests to answer and messages not read yet. */
export function useWaitingCount(): number {
  return waitingCount(useFriends().data)
}

function Waiting({ className }: { className?: string }): ReactNode {
  const t = useT()
  const n = useWaitingCount()
  if (n === 0) return null
  return (
    <span className={cx('flex h-5 min-w-5 items-center justify-center rounded-full bg-accent px-1.5 text-xs font-bold text-ink-950 tabular-nums', className)}>
      <span className="sr-only">{t('friends.waiting', { count: n })}</span>
      <span aria-hidden>{n > 99 ? '99+' : n}</span>
    </span>
  )
}

/** The account menu: the person, their pages and the settings. */
export function AccountButton({ named = false, className }: { /** With the name beside the photo. */ named?: boolean; className?: string }): ReactNode {
  const t = useT()
  const go = useNav((s) => s.go)
  const user = useSession((s) => s.session?.user)
  const logout = useSession((s) => s.logout)
  const admin = useSession(isAdmin)
  const waiting = useReviewCount() + useMailboxCount()
  const feedback = useFeedbackEnabled()
  const social = useSocial()
  const { menu, open, close } = useMenu()
  const name = user?.displayName || user?.username || ''
  return (
    <>
      <button
        type="button"
        aria-label={t('nav.account')}
        aria-haspopup="menu"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          if (named) open(r.left, r.top - 8)
          else open(r.right - 210, r.bottom + 8)
        }}
        className={cx('no-drag flex shrink-0 items-center transition active:scale-[0.98]', named ? 'h-14 w-full gap-3 rounded-[14px] px-3 text-left hover:bg-white/[0.06]' : 'rounded-full', className)}
      >
        <UserAvatar user={user} size={40} className={named ? 'h-10 w-10 text-base' : 'h-9 w-9 text-sm'} />
        {named && <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">{name}</span>}
        {named && <ChevronsUpDown className="h-4 w-4 shrink-0 text-fg-subtle" aria-hidden />}
      </button>
      {menu && (
        <Menu
          x={menu.x}
          y={menu.y}
          above={named}
          onClose={close}
          items={[
            ...(social && user ? [{ label: t('nav.profile'), icon: <UserRound />, onSelect: () => go({ name: 'profile', id: user.id }) }] : []),
            { label: t('dl.nav'), icon: <ArrowDownToLine />, onSelect: () => go({ name: 'downloads' }) },
            { label: t('nav.stats'), icon: <BarChart3 />, onSelect: () => go({ name: 'stats' }) },
            ...(admin ? [{ label: waiting > 0 ? t('nav.adminReviews', { count: waiting }) : t('nav.admin'), icon: <ShieldCheck />, onSelect: () => go({ name: 'admin' }) }] : []),
            ...(feedback ? [{ label: t('fb.title'), icon: <MessageSquare />, onSelect: () => useFeedback.getState().write('idea') }] : []),
            { label: t('nav.settings'), icon: <Settings />, onSelect: () => go({ name: 'settings' }) },
            { label: t('nav.signOut'), icon: <LogOut />, onSelect: () => void logout() }
          ]}
        />
      )}
    </>
  )
}

/** A list in the menu: cover, name and how many songs. */
function SideList({ art, name, count, smart, active, onClick }: { art: ReactNode; name: string; count?: number; smart?: boolean; active: boolean; onClick: () => void }): ReactNode {
  const t = useT()
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={cx('flex h-14 w-full items-center gap-3 rounded-[14px] px-3 text-left transition-colors', active ? 'bg-white/[0.08]' : 'hover:bg-white/[0.05]')}
    >
      {art}
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-[15px] font-semibold">
          <span className="truncate">{name}</span>
          {smart && <SmartMark />}
        </span>
        <span className="block truncate text-[13px] text-fg-muted">{count === undefined ? t('nav.playlist') : plural(count)}</span>
      </span>
    </button>
  )
}

/**
 * Left column of a computer. Everything in it starts 28 px from the edge of the window (logo, icons, covers, photo),
 * the same as the cover of the player bar below.
 */
export function Sidebar(): ReactNode {
  const t = useT()
  const route = useNav((s) => s.route)
  const { canBack, canForward, back, forward, go } = useNav()
  const sections = useSections()
  const canCreate = usePlaylistsEnabled()
  const [creating, setCreating] = useState(false)
  const playlists = useResource('library:playlists:sidebar', (signal) => api.libraryPlaylists(0, 50, signal))
  return (
    <aside className="hidden w-[248px] shrink-0 flex-col gap-2 p-2 pr-0 md:flex" aria-label={t('nav.main')}>
      <nav className="g-panel bg-ink-900 p-2">
        <div className="mb-2 flex h-12 items-center gap-2.5 pr-1 pl-3">
          <Logo className="h-7 w-7" />
          <span className="flex-1 text-lg font-bold tracking-tight">Nocturne</span>
          <IconButton label={t('nav.back')} size="sm" onClick={back} disabled={!canBack}>
            <ChevronLeft className="h-5 w-5" />
          </IconButton>
          <IconButton label={t('nav.forward')} size="sm" onClick={forward} disabled={!canForward} className="-ml-2.5">
            <ChevronRight className="h-5 w-5" />
          </IconButton>
        </div>
        {sections.map(({ route: r, label, icon: Icon }) => {
          const active = isActive(route, r)
          return (
            <button
              key={label}
              type="button"
              onClick={() => go(r)}
              aria-current={active ? 'page' : undefined}
              className={cx(
                'flex h-11 w-full items-center gap-3.5 rounded-[14px] px-3 text-[15px] font-semibold transition-colors',
                active ? 'bg-white/[0.08] text-fg' : 'text-fg-muted hover:bg-white/[0.04] hover:text-fg'
              )}
            >
              <Icon className="h-[22px] w-[22px] shrink-0" strokeWidth={active ? 2.3 : 2} />
              <span className="flex-1 text-left">{t(label)}</span>
              {r.name === 'friends' && <Waiting />}
            </button>
          )
        })}
      </nav>
      <div className="g-panel flex min-h-0 flex-1 flex-col bg-ink-900 p-2">
        <div className="flex h-11 shrink-0 items-center justify-between pr-1 pl-3">
          <h2 className="text-[15px] font-bold tracking-tight">{t('nav.yourLists')}</h2>
          {canCreate && (
            <button type="button" aria-label={t('plui.new')} title={t('plui.new')} onClick={() => setCreating(true)} className="btn btn-quiet btn-small btn-icon">
              <Plus />
            </button>
          )}
        </div>
        <div className="hide-scrollbar min-h-0 flex-1 overflow-y-auto">
          <SideList
            art={
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-accent text-ink-950">
                <Heart className="h-[18px] w-[18px]" fill="currentColor" />
              </span>
            }
            name={t('nav.likedShort')}
            active={route.name === 'liked'}
            onClick={() => go({ name: 'liked' })}
          />
          {playlists.data?.items.map((p) => (
            <SideList
              key={p.id}
              art={<Artwork images={p.artwork} size={40} className="h-10 w-10 shrink-0" rounded="rounded-[10px]" />}
              name={p.name}
              count={p.trackCount}
              smart={p.smart}
              active={route.name === 'playlist' && route.id === p.id}
              onClick={() => go({ name: 'playlist', id: p.id })}
            />
          ))}
        </div>
        <AccountButton named className="mt-2" />
      </div>
      {creating && <CreatePlaylistDialog onClose={() => setCreating(false)} />}
    </aside>
  )
}

/**
 * What stays at the top of a page. On a computer only a `children` header (the search box); on phones also the way
 * back of the pages `below` a section. A section's own page has nothing there: just the strip of the status bar.
 */
export function TopBar({ children, solid, below = false, actions }: { children?: ReactNode; solid?: boolean; below?: boolean; actions?: ReactNode }): ReactNode {
  const t = useT()
  const canBack = useNav((s) => s.canBack)
  const back = useNav((s) => s.back)
  const go = useNav((s) => s.go)
  return (
    <div className={cx('top-strip sticky top-0 z-20 transition-colors', solid && 'g-top bg-ink-900/90 backdrop-blur-xl', !children && 'md:hidden')}>
      {children ? (
        <div className="flex h-16 items-center px-gutter">
          <div className="min-w-0 flex-1">{children}</div>
        </div>
      ) : (
        below && (
          <div className="flex h-12 items-center justify-between px-gutter">
            <IconButton label={t('nav.back')} size="lg" onClick={() => (canBack ? back() : go({ name: 'home' }))} className="cg-iconbtn -ml-4 text-fg">
              <ChevronLeft className="h-7 w-7" />
            </IconButton>
            {actions && <div className="-mr-2.5 flex items-center">{actions}</div>}
          </div>
        )
      )}
    </div>
  )
}

/** Bottom tab bar on phones. */
export function MobileNav(): ReactNode {
  const t = useT()
  const route = useNav((s) => s.route)
  const go = useNav((s) => s.go)
  const sections = useSections()
  return (
    <nav className="app-chrome-fade g-nav safe-bottom flex shrink-0 justify-around bg-ink-950 px-2 md:hidden" aria-label={t('nav.main')}>
      {sections.map(({ route: r, label, icon: Icon }) => {
        const active = isActive(route, r)
        return (
          <button
            key={label}
            type="button"
            onClick={() => go(r)}
            aria-current={active ? 'page' : undefined}
            className={cx('flex h-15 flex-1 flex-col items-center justify-center gap-1 text-xs font-semibold transition-colors', active ? 'text-fg' : 'text-fg-subtle')}
          >
            <span className="relative">
              <Icon className="h-6 w-6" strokeWidth={active ? 2.3 : 1.9} />
              {r.name === 'friends' && <Waiting className="absolute -top-1 left-3.5" />}
            </span>
            {t(label)}
          </button>
        )
      })}
    </nav>
  )
}

export function Toasts(): ReactNode {
  const toasts = useUi((s) => s.toasts)
  const dismiss = useUi((s) => s.dismissToast)
  return (
    <div className="toasts pointer-events-none fixed inset-x-0 bottom-40 z-[90] flex flex-col items-center gap-2 px-4 md:bottom-26" aria-live="polite">
      {toasts.map((t) =>
        t.action ? (
          <div
            key={t.id}
            className={cx(
              'fade-up g-toast pointer-events-auto flex max-w-md items-center gap-1 py-1 pr-1 pl-5 text-sm font-medium shadow-2xl shadow-black/50',
              t.tone === 'error' ? 'g-toast-error bg-[#3a1d22] text-[#ffd5d5]' : 'bg-fg text-ink-950'
            )}
          >
            <button type="button" onClick={() => dismiss(t.id)} className="min-w-0 py-1.5 text-left">
              {t.message}
            </button>
            <button
              type="button"
              onClick={() => {
                const run = t.action!.run
                dismiss(t.id)
                run()
              }}
              className="min-h-11 shrink-0 rounded-full px-4 font-bold hover:bg-black/10 md:min-h-9 focus-visible:bg-black/10"
            >
              {t.action.label}
            </button>
          </div>
        ) : (
          <button
            key={t.id}
            onClick={() => dismiss(t.id)}
            className={cx(
              'fade-up g-toast pointer-events-auto min-h-11 max-w-md px-5 py-2.5 text-sm font-medium shadow-2xl shadow-black/50',
              t.tone === 'error' ? 'g-toast-error bg-[#3a1d22] text-[#ffd5d5]' : 'bg-fg text-ink-950'
            )}
          >
            {t.message}
          </button>
        )
      )}
    </div>
  )
}
