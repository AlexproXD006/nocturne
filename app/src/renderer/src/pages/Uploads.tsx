import { useState, type ReactNode } from 'react'
import { FileUp, Globe, Lock, MoreHorizontal, PencilLine, Trash2, Undo2 } from 'lucide-react'
import type { MyUploads, Upload } from '../api/types'
import { describeError } from '../api/errors'
import { api, playback, useOffline, useSession } from '../services'
import { uploadsChanged, useMyUploads } from '../hooks/useUploads'
import { useNowTrack } from '../hooks/useNowPlaying'
import { artistNames, plural } from '../lib/format'
import { isAdmin } from '../store/session'
import { useUi } from '../store/ui'
import { useT, type MessageKey } from '../i18n'
import { Artwork, EmptyState, ErrorState, Spinner, cx } from '../components/common'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { Menu, useMenu, type MenuItem } from '../components/Menu'
import { TrackMenu } from '../components/trackMenu'
import { UploadZone } from '../components/UploadZone'
import { EditTrackDialog } from './admin/EditTrackDialog'
import { formatBytes } from './admin/format'
import { Button, Chip, ProgressBar, type ChipTone } from './admin/ui'
import { Page, PageTitle } from './Page'

const STATUS: Record<Upload['status'], { tone: ChipTone; label: MessageKey; hint: MessageKey }> = {
  private: { tone: 'neutral', label: 'upl.private', hint: 'upl.privateHint' },
  pending: { tone: 'warn', label: 'upl.pending', hint: 'upl.pendingHint' },
  public: { tone: 'good', label: 'upl.public', hint: 'upl.publicHint' }
}

type Asking = 'publish' | 'unpublish' | 'edit' | 'delete'

function Space({ mine }: { mine: MyUploads }): ReactNode {
  const tr = useT()
  const left = Math.max(0, mine.limitBytes - mine.usedBytes)
  const share = mine.limitBytes > 0 ? mine.usedBytes / mine.limitBytes : 1
  return (
    <section className="rounded-[18px] bg-white/[0.055] p-4">
      <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-[15px] font-semibold">{tr('upl.space')}</h2>
        <p className="text-[13px] text-fg-muted tabular-nums">
          {tr('upl.used', { used: formatBytes(mine.usedBytes), limit: formatBytes(mine.limitBytes) })} · {tr('upl.left', { left: formatBytes(left) })}
        </p>
      </div>
      <ProgressBar value={share} label={tr('upl.space')} tone={share > 0.95 ? 'bad' : share > 0.85 ? 'warn' : 'accent'} />
    </section>
  )
}

function UploadRow({ upload, onPlay }: { upload: Upload; onPlay: () => void }): ReactNode {
  const tr = useT()
  const actions = useMenu()
  const song = useMenu()
  const [asking, setAsking] = useState<Asking | null>(null)
  const { track, status, rejected } = upload
  const current = useNowTrack()?.id === track.id
  const said = STATUS[status]
  const { title } = track

  const cancelRequest = (): void => {
    api.unpublishUpload(track.id).then(uploadsChanged, (err: unknown) => useUi.getState().toast(describeError(err), 'error'))
  }
  const main: MenuItem =
    status === 'private'
      ? { label: tr('upl.publish'), icon: <Globe />, onSelect: () => setAsking('publish') }
      : status === 'pending'
        ? { label: tr('upl.cancelAsk'), icon: <Undo2 />, onSelect: cancelRequest }
        : { label: tr('upl.unpublish'), icon: <Lock />, onSelect: () => setAsking('unpublish') }

  return (
    <li
      className="-mx-2 flex min-h-18 items-center gap-2 rounded-[14px] px-2 transition-colors hover:bg-white/[0.05]"
      onContextMenu={(e) => {
        e.preventDefault()
        song.open(e.clientX, e.clientY)
      }}
    >
      <button type="button" aria-label={tr('tl.playTrack', { title })} aria-current={current || undefined} onClick={onPlay} className="flex min-w-0 flex-1 items-center gap-3 py-2 text-left">
        <Artwork images={track.artwork} size={48} className="h-12 w-12 shrink-0" rounded="rounded-[10px]" />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className={cx('truncate text-[15px] font-semibold', current && 'text-accent')}>{title}</span>
            <Chip tone={said.tone}>{tr(said.label)}</Chip>
          </span>
          <span className="block truncate text-[13px] text-fg-muted">
            {[artistNames(track.artists), track.album?.title, formatBytes(upload.bytes)].filter(Boolean).join(' · ')}
          </span>
          <span className="block truncate text-xs text-fg-subtle">{tr(rejected ? 'upl.rejectedHint' : said.hint)}</span>
        </span>
      </button>
      <Button size="sm" className="max-sm:hidden" icon={main.icon} aria-label={`${main.label}: ${title}`} onClick={main.onSelect}>
        {main.label}
      </Button>
      <button
        type="button"
        aria-label={tr('tl.more', { title })}
        aria-haspopup="menu"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          actions.open(r.right - 208, r.bottom + 4)
        }}
        className="-mr-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-fg-muted transition hover:bg-white/8 hover:text-fg"
      >
        <MoreHorizontal className="h-5 w-5" />
      </button>
      {actions.menu && (
        <Menu
          x={actions.menu.x}
          y={actions.menu.y}
          onClose={actions.close}
          items={[
            main,
            { label: tr('upl.edit'), icon: <PencilLine />, onSelect: () => setAsking('edit') },
            { label: tr('upl.delete'), icon: <Trash2 />, onSelect: () => setAsking('delete') }
          ]}
        />
      )}
      {song.menu && <TrackMenu track={track} x={song.menu.x} y={song.menu.y} onClose={song.close} />}
      {asking && <Dialog asking={asking} upload={upload} onClose={() => setAsking(null)} />}
    </li>
  )
}

/** What is asked before each change that others would notice, or that cannot be undone. */
function Dialog({ asking, upload, onClose }: { asking: Asking; upload: Upload; onClose: () => void }): ReactNode {
  const tr = useT()
  const admin = useSession(isAdmin)
  const { track, status } = upload
  const title = track.title
  const done = (message: string): void => {
    useUi.getState().toast(message)
    uploadsChanged()
  }
  switch (asking) {
    case 'edit':
      return (
        <EditTrackDialog
          track={track}
          onClose={onClose}
          onSave={async (fields) => {
            await api.editUpload(track.id, fields)
            uploadsChanged()
          }}
        />
      )
    case 'publish':
      return (
        <ConfirmDialog
          title={tr('upl.publishQ', { title })}
          message={tr(admin ? 'upl.publishMsgAdmin' : 'upl.publishMsg')}
          confirmLabel={tr(admin ? 'upl.publish' : 'upl.ask')}
          onConfirm={async () => {
            const now = await api.publishUpload(track.id)
            done(now.status === 'public' ? tr('upl.published', { title }) : tr('upl.asked'))
          }}
          onClose={onClose}
        />
      )
    case 'unpublish':
      return (
        <ConfirmDialog
          title={tr('upl.unpublishQ', { title })}
          message={tr('upl.unpublishMsg')}
          confirmLabel={tr('upl.unpublish')}
          onConfirm={async () => {
            await api.unpublishUpload(track.id)
            done(tr('upl.unpublished', { title }))
          }}
          onClose={onClose}
        />
      )
    case 'delete':
      return (
        <ConfirmDialog
          title={tr('upl.deleteQ', { title })}
          message={tr(status === 'public' ? 'upl.deleteMsgPublic' : 'upl.deleteMsg', { size: formatBytes(upload.bytes) })}
          confirmLabel={tr('upl.delete')}
          tone="danger"
          onConfirm={async () => {
            await api.deleteUpload(track.id)
            void useOffline.getState().removeTrackIds([track.id])
            done(tr('upl.deleted', { title }))
          }}
          onClose={onClose}
        />
      )
  }
}

/** The songs this account has uploaded: only its own until an administrator lets everybody have them. */
export function UploadsPage(): ReactNode {
  const tr = useT()
  const uploads = useMyUploads()
  const mine = uploads.data
  const play = (index: number): void =>
    void playback.playTracks(mine!.items.map((u) => u.track), index, { type: 'library', id: 'uploads', name: tr('upl.title') })
  return (
    <Page>
      <PageTitle>{tr('upl.title')}</PageTitle>
      <p className="mt-2 mb-5 max-w-2xl text-[15px] text-fg-muted">{tr(mine && !mine.enabled ? 'upl.off' : 'upl.intro')}</p>
      {!mine ? (
        uploads.error ? (
          <ErrorState message={uploads.error} onRetry={uploads.reload} />
        ) : (
          <div className="flex justify-center py-20">
            <Spinner />
          </div>
        )
      ) : (
        <div className="max-w-4xl space-y-4">
          {mine.enabled && <Space mine={mine} />}
          {mine.enabled && (
            <UploadZone maxBytes={mine.maxFileBytes} room={mine.limitBytes - mine.usedBytes} send={async (file, name, opts) => (await api.uploadSong(file, name, opts)).track} />
          )}
          {mine.items.length === 0 ? (
            <EmptyState icon={<FileUp className="h-9 w-9" strokeWidth={1.4} />} title={tr('upl.empty')} hint={tr('upl.emptyHint')} />
          ) : (
            <div>
              <p className="mb-2 text-[13px] text-fg-muted">{plural(mine.items.length)}</p>
              <ul>
                {mine.items.map((u, i) => (
                  <UploadRow key={u.track.id} upload={u} onPlay={() => play(i)} />
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Page>
  )
}
