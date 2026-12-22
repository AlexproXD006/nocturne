import { useState, type ReactNode } from 'react'
import { Check, Copy, Globe, Lock, Share2 } from 'lucide-react'
import type { Playlist } from '../api/types'
import { describeError } from '../api/errors'
import { api, platform } from '../services'
import { canNativeShareText, copyText, nativeShareText } from '../lib/shareText'
import { useUi } from '../store/ui'
import { useT } from '../i18n'
import { Modal } from './Modal'
import { cx } from './common'

/** Private / public switch of a playlist and, when public, its Nocturne link. */
export function SharePlaylistDialog({ playlist, onChange, onClose }: { playlist: Playlist; onChange: (p: Playlist) => void; onClose: () => void }): ReactNode {
  const tr = useT()
  const toast = useUi((s) => s.toast)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const url = playlist.public ? playlist.shareUrl : undefined

  const set = async (isPublic: boolean): Promise<void> => {
    if (busy || isPublic === (playlist.public === true)) return
    setBusy(true)
    try {
      onChange(await api.sharePlaylist(playlist.id, isPublic))
      setCopied(false)
    } catch (err) {
      toast(describeError(err), 'error')
    } finally {
      setBusy(false)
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

  const option = (isPublic: boolean, icon: ReactNode, title: string, hint: string): ReactNode => {
    const on = isPublic === (playlist.public === true)
    return (
      <button
        type="button"
        role="radio"
        aria-checked={on}
        disabled={busy}
        onClick={() => void set(isPublic)}
        className={cx(
          'flex w-full items-center gap-3.5 rounded-2xl px-4 py-3 text-left transition-colors disabled:opacity-60',
          on ? 'bg-white/12 ring-2 ring-accent ring-inset' : 'bg-white/5 hover:bg-white/8'
        )}
      >
        <span className={cx('grid h-10 w-10 shrink-0 place-items-center rounded-full', on ? 'bg-accent text-ink-950' : 'bg-white/10 text-fg')}>{icon}</span>
        <span className="min-w-0">
          <span className="block font-semibold">{title}</span>
          <span className="block text-sm text-fg-muted">{hint}</span>
        </span>
      </button>
    )
  }

  const btn = 'inline-flex h-11 flex-1 items-center justify-center gap-2 rounded-full px-4 text-sm font-semibold transition active:scale-[0.97]'
  return (
    <Modal title={tr('sp.title')} description={playlist.name} onClose={onClose}>
      <div role="radiogroup" aria-label={tr('sp.title')} className="flex flex-col gap-2">
        {option(false, <Lock className="h-5 w-5" />, tr('sp.private'), tr('sp.privateHint'))}
        {option(true, <Globe className="h-5 w-5" />, tr('sp.public'), tr('sp.publicHint'))}
      </div>
      {url && (
        <div className="mt-4">
          <input
            readOnly
            value={url}
            aria-label={tr('sp.link')}
            onFocus={(e) => e.currentTarget.select()}
            className="h-11 w-full truncate rounded-xl border border-line bg-white/5 px-3.5 text-sm text-fg"
          />
          <div className="mt-3 flex gap-2">
            <button type="button" onClick={() => void copy()} className={cx(btn, 'bg-accent text-ink-950')}>
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />} {tr('share.copyLink')}
            </button>
            {canNativeShareText(platform.kind) && (
              <button type="button" onClick={() => void share()} className={cx(btn, 'bg-white/10 text-fg hover:bg-white/14')}>
                <Share2 className="h-4 w-4" /> {tr('share.shareLink')}
              </button>
            )}
          </div>
          <p className="mt-3 text-[13px] text-fg-muted">{tr('sp.offNote')}</p>
        </div>
      )}
    </Modal>
  )
}
