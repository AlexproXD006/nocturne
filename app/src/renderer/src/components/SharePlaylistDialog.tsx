import { useRef, useState, type ReactNode } from 'react'
import { Check, Copy, Globe, Link2, Lock, Share2, UserRound } from 'lucide-react'
import type { Playlist, SocialSettings } from '../api/types'
import { describeError } from '../api/errors'
import { api, platform, useSession } from '../services'
import { FRIENDS, useSocial } from '../hooks/useFriends'
import { useResource } from '../hooks/useResource'
import { canNativeShareText, copyText, nativeShareText } from '../lib/shareText'
import { useNav } from '../store/nav'
import { canManage, ownsPlaylist } from '../store/playlists'
import { useUi } from '../store/ui'
import { useT, type MessageKey } from '../i18n'
import { Toggle } from '../pages/SettingsControls'
import { Modal } from './Modal'
import { cx } from './common'

/** The ways a playlist can be seen by others. Each is on or off by itself; with none, only its owner sees it. */
type Audience = 'profile' | 'open' | 'link'
export type PlaylistSeen = Pick<Playlist, 'onProfile' | 'open' | 'public' | 'shareUrl'>

const AUDIENCES: Record<Audience, { icon: ReactNode; label: MessageKey; hint: MessageKey; short: MessageKey; on: (p: Playlist) => boolean }> = {
  profile: { icon: <UserRound />, label: 'seen.profile', hint: 'seen.profileHint', short: 'seen.isProfile', on: (p) => p.onProfile === true },
  open: { icon: <Globe />, label: 'seen.open', hint: 'seen.openHint', short: 'seen.isOpen', on: (p) => p.open === true },
  link: { icon: <Link2 />, label: 'seen.link', hint: 'seen.linkHint', short: 'seen.isLink', on: (p) => p.public === true }
}

/** What this account may decide about who sees the playlist; empty when there is nothing to show. */
export function useAudiences(p: Playlist | undefined): Audience[] {
  const social = useSocial()
  const openOn = useSession((s) => s.server?.capabilities?.openPlaylists === true)
  const linkOn = useSession((s) => s.server?.capabilities?.playlistSharing === true)
  const user = useSession((s) => s.session?.user)
  // The server refuses all of it to a limited account; a smart playlist cannot be shared.
  if (!p || p.smart || user?.limited || !canManage(p)) return []
  const out: Audience[] = []
  if (social && p.onProfile !== undefined) out.push('profile') // only sent to its owner
  if (openOn && ownsPlaylist(p, user?.id)) out.push('open')
  if (linkOn) out.push('link')
  return out
}

/** In the header of my playlist: who sees it now, in icons and words. Opens the dialog that changes it. */
export function SeenBy({ playlist, audiences, onOpen }: { playlist: Playlist; audiences: Audience[]; onOpen: () => void }): ReactNode {
  const tr = useT()
  const on = audiences.map((a) => AUDIENCES[a]).filter((a) => a.on(playlist))
  const shown = on.length > 0 ? on : [{ icon: <Lock />, short: 'seen.isPrivate' as const }]
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`${tr('seen.title')}: ${shown.map((s) => tr(s.short)).join(', ')}`}
      // The ::after extends the hit area to 44px tall without changing the look.
      className="relative flex flex-wrap items-center justify-center gap-x-3 gap-y-1 rounded-lg text-fg after:absolute after:-inset-x-2 after:-inset-y-3 hover:underline md:justify-start"
    >
      {shown.map((s) => (
        <span key={s.short} className="inline-flex items-center gap-1.5 [&>svg]:h-4 [&>svg]:w-4">
          {s.icon} {tr(s.short)}
        </span>
      ))}
    </button>
  )
}

/** Everything about who can see a playlist, in one place; the link is below its switch. */
export function SharePlaylistDialog({ playlist, audiences, onChange, onClose }: { playlist: Playlist; audiences: Audience[]; onChange: (p: PlaylistSeen) => void; onClose: () => void }): ReactNode {
  const tr = useT()
  const toast = useUi((s) => s.toast)
  const go = useNav((s) => s.go)
  const userId = useSession((s) => s.session?.user.id)
  // Shown ahead of the server's answer, and taken back if it says no.
  const [ahead, setAhead] = useState<Partial<Record<Audience, boolean>>>({})
  const [copied, setCopied] = useState(false)
  const busy = useRef(false)
  const isOn = (a: Audience): boolean => ahead[a] ?? AUDIENCES[a].on(playlist)
  const onProfile = audiences.includes('profile') && isOn('profile')
  // On a profile that nobody can see, the playlist is not seen either.
  const settings = useResource<SocialSettings>(onProfile ? `${FRIENDS}settings` : null, (s) => api.socialSettings(s))
  const url = isOn('link') && playlist.public ? playlist.shareUrl : undefined
  const seen = audiences.some(isOn)

  const send = async (a: Audience, on: boolean): Promise<PlaylistSeen> => {
    if (a === 'profile') return api.publishPlaylist(playlist.id, on).then(() => ({ onProfile: on }))
    if (a === 'open') return api.setPlaylistOpen(playlist.id, on).then(() => ({ open: on }))
    const p = await api.sharePlaylist(playlist.id, on)
    return { public: p.public, shareUrl: p.shareUrl }
  }
  const set = async (which: Audience[], on: boolean): Promise<void> => {
    if (busy.current) return
    busy.current = true
    setAhead(Object.fromEntries(which.map((a) => [a, on])))
    try {
      for (const a of which) onChange(await send(a, on))
      setCopied(false)
    } catch (err) {
      toast(describeError(err), 'error')
    } finally {
      busy.current = false
      setAhead({})
    }
  }

  const copy = async (): Promise<void> => {
    if (!url) return
    try {
      await copyText(url)
      setCopied(true)
      toast(tr('share.linkCopied'))
    } catch {
      toast(tr('share.copyFailed'), 'error')
    }
  }

  const share = async (): Promise<void> => {
    if (!url) return
    try {
      await nativeShareText(platform.kind, tr('sp.text', { name: playlist.name, url }), playlist.name)
    } catch {
      toast(tr('card.shareFailed'), 'error')
    }
  }

  const row = (on: boolean, icon: ReactNode, title: string, hint: string, end: ReactNode): ReactNode => (
    <div className={cx('flex min-h-16 items-center gap-3.5 rounded-[14px] px-4 py-3 transition-colors', on ? 'bg-white/12 ring-2 ring-accent ring-inset' : 'bg-white/5')}>
      <span className={cx('grid h-10 w-10 shrink-0 place-items-center rounded-full [&>svg]:h-5 [&>svg]:w-5', on ? 'bg-accent text-ink-950' : 'bg-white/10 text-fg')} aria-hidden>
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block font-semibold">{title}</span>
        <span className="block text-sm text-fg-muted">{hint}</span>
      </span>
      {end}
    </div>
  )

  return (
    <Modal title={tr('seen.title')} description={playlist.name} onClose={onClose}>
      <ul className="flex flex-col gap-2">
        {/* An administrator does not know how somebody else's playlist is seen, only its link. */}
        {ownsPlaylist(playlist, userId) && (
          <li>
            {row(
              !seen,
              <Lock />,
              tr('seen.me'),
              tr(playlist.editors ? 'seen.meEditors' : 'seen.meHint'),
              seen ? (
                <button type="button" onClick={() => void set(audiences.filter(isOn), false)} className="btn btn-quiet">
                  {tr('seen.makePrivate')}
                </button>
              ) : (
                <Check className="h-5 w-5 shrink-0 text-accent" role="img" aria-label={tr('seen.now')} />
              )
            )}
          </li>
        )}
        {audiences.map((a) => {
          const { icon, label, hint } = AUDIENCES[a]
          return <li key={a}>{row(isOn(a), icon, tr(label), tr(hint), <Toggle checked={isOn(a)} label={tr(label)} onChange={(on) => void set([a], on)} />)}</li>
        })}
      </ul>
      {onProfile && settings.data?.showProfile === false && (
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-3 rounded-[14px] bg-accent/20 px-4 py-3">
          <p className="min-w-0 flex-1 basis-40 text-sm">{tr('profile.hidden')}</p>
          <button
            type="button"
            onClick={() => {
              onClose()
              go({ name: 'privacy' })
            }}
            className="btn btn-quiet"
          >
            {tr('profile.choose')}
          </button>
        </div>
      )}
      {url && (
        <div className="mt-4">
          <input
            readOnly
            value={url}
            aria-label={tr('sp.link')}
            onFocus={(e) => e.currentTarget.select()}
            className="input truncate"
          />
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" onClick={() => void copy()} className="btn btn-main !flex-1">
              {copied ? <Check /> : <Copy />} {tr('share.copyLink')}
            </button>
            {canNativeShareText(platform.kind) && (
              <button type="button" onClick={() => void share()} className="btn btn-quiet !flex-1">
                <Share2 /> {tr('share.shareLink')}
              </button>
            )}
          </div>
          <p className="mt-3 text-[13px] text-fg-muted">{tr('sp.offNote')}</p>
        </div>
      )}
    </Modal>
  )
}
