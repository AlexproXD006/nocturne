import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Archive, History, Trash2 } from 'lucide-react'
import type { Backup, BackupKind, BackupPart } from '../../api/types'
import { api } from '../../services'
import { useUi } from '../../store/ui'
import { useResource } from '../../hooks/useResource'
import { resources } from '../../lib/resource'
import { EmptyState, ErrorState, Spinner } from '../../components/common'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { formatBytes, formatDateTime } from './format'
import { startBackup, useJobs } from './useJobs'
import { Button, Card, Chip } from './ui'
import { useT, type MessageKey } from '../../i18n'

const KEY = 'admin:backups'

const KIND_LABEL: Record<BackupKind, MessageKey> = {
  manual: 'bk.kindManual',
  auto: 'bk.kindAuto',
  'before-restore': 'bk.kindBeforeRestore',
  legacy: 'bk.kindLegacy'
}

type Choice = 'all' | BackupPart
const CHOICES: { value: Choice; label: MessageKey }[] = [
  { value: 'all', label: 'bk.partAll' },
  { value: 'library', label: 'bk.partLibrary' },
  { value: 'nocturne', label: 'bk.partNocturne' }
]

export function BackupsTab(): ReactNode {
  const tr = useT()
  const backups = useResource<Backup[]>(KEY, async (signal) => (await api.adminBackups(signal)).backups)
  const { jobs, upsert } = useJobs()
  const [creating, setCreating] = useState(false)
  const [restoring, setRestoring] = useState<Backup | null>(null)
  const [choice, setChoice] = useState<Choice>('all')
  const [deleting, setDeleting] = useState<Backup | null>(null)

  // A finished backup job adds a row.
  const doneBackups = jobs.filter((j) => j.kind === 'backup' && j.status === 'done').length
  const prev = useRef(doneBackups)
  const { reload } = backups
  useEffect(() => {
    if (doneBackups > prev.current) {
      resources.invalidate(KEY)
      reload()
    }
    prev.current = doneBackups
  }, [doneBackups, reload])

  if (backups.loading) return <div className="flex justify-center py-20"><Spinner /></div>
  if (backups.error && !backups.data) return <ErrorState message={backups.error} onRetry={backups.reload} />
  const list = backups.data ?? []

  return (
    <Card
      id="backups-title"
      title={tr('bk.title')}
      action={
        <Button
          variant="primary"
          icon={<Archive />}
          busy={creating}
          onClick={() => {
            setCreating(true)
            void startBackup().finally(() => setCreating(false))
          }}
        >
          {tr('bk.create')}
        </Button>
      }
    >
      {list.length === 0 ? (
        <EmptyState icon={<Archive className="h-8 w-8" strokeWidth={1.5} />} title={tr('bk.none')} hint={tr('bk.noneHint')} />
      ) : (
        <ul className="space-y-2">
          {list.map((b) => (
            <li key={b.id} className="flex flex-col gap-3 rounded-[14px] bg-white/[0.06] p-3 sm:flex-row sm:items-center">
              <div className="flex min-w-0 items-center gap-3 sm:flex-1">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/[0.06] text-fg-muted" aria-hidden>
                  <Archive className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold tabular-nums">{formatDateTime(b.createdAt) || b.id}</p>
                  <p className="flex flex-wrap items-center gap-2 text-[13px] text-fg-muted tabular-nums">
                    {formatBytes(b.sizeBytes)}
                    {b.tracks != null && <span>{tr('albl.trackCount', { count: b.tracks })}</span>}
                    {b.accounts != null && <span>{tr('bk.accounts', { count: b.accounts })}</span>}
                    {b.kind ? <Chip>{tr(KIND_LABEL[b.kind])}</Chip> : b.label && <Chip>{b.label}</Chip>}
                  </p>
                </div>
              </div>
              <div className="flex gap-2">
                {b.kind === 'manual' && (
                  <Button variant="danger" className="h-11 max-sm:flex-1" icon={<Trash2 />} aria-label={tr('bk.deleteLabel', { date: formatDateTime(b.createdAt) })} onClick={() => setDeleting(b)}>
                    {tr('bk.delete')}
                  </Button>
                )}
                <Button
                  className="h-11 max-sm:flex-1"
                  icon={<History />}
                  aria-label={tr('bk.restoreLabel', { date: formatDateTime(b.createdAt) })}
                  onClick={() => {
                    setChoice('all')
                    setRestoring(b)
                  }}
                >
                  {tr('bk.restore')}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {restoring && (
        <ConfirmDialog
          title={tr('bk.restoreQ')}
          tone="danger"
          confirmLabel={tr('bk.restoreConfirm')}
          requireText={tr('bk.restoreWord')}
          message={
            <>
              {tr('bk.restoreMsg1', { strong: '\u0000', date: formatDateTime(restoring.createdAt) }).split('\u0000').flatMap((part, i) => (i === 0 ? [part] : [<strong key="s" className="text-fg">{tr('bk.restoreStrong')}</strong>, part]))}
              {(restoring.parts?.length ?? 0) > 1 && (
                <fieldset className="mt-3">
                  <legend className="sr-only">{tr('bk.partLegend')}</legend>
                  {CHOICES.map((c) => (
                    <label key={c.value} className="flex min-h-11 cursor-pointer items-center gap-3 text-fg">
                      <input type="radio" name="backup-part" checked={choice === c.value} onChange={() => setChoice(c.value)} className="check" />
                      {tr(c.label)}
                    </label>
                  ))}
                </fieldset>
              )}
            </>
          }
          onConfirm={async () => {
            const job = await api.adminRestoreBackup(restoring.id, choice === 'all' ? undefined : [choice])
            upsert(job)
            useUi.getState().toast(tr('bk.restoreStarted'))
          }}
          onClose={() => setRestoring(null)}
        />
      )}

      {deleting && (
        <ConfirmDialog
          title={tr('bk.deleteQ')}
          tone="danger"
          confirmLabel={tr('bk.deleteConfirm')}
          message={tr('bk.deleteMsg', { date: formatDateTime(deleting.createdAt) })}
          onConfirm={async () => {
            await api.adminDeleteBackup(deleting.id)
            resources.invalidate(KEY)
          }}
          onClose={() => setDeleting(null)}
        />
      )}
    </Card>
  )
}
