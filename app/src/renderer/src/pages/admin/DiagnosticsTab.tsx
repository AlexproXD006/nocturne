import { useState, type ReactNode } from 'react'
import { Check, Copy, Inbox, Trash2, Undo2 } from 'lucide-react'
import type { DiagnosticReport } from '../../api/types'
import { describeError } from '../../api/errors'
import { api } from '../../services'
import { useUi } from '../../store/ui'
import { MAILBOX, mailboxChanged, useFeedbackEnabled } from '../../hooks/useMailbox'
import { useResource } from '../../hooks/useResource'
import { EmptyState, ErrorState, Spinner } from '../../components/common'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { formatDateTime } from './format'
import { Button, Card, Chip, Segmented, type ChipTone } from './ui'
import { useT, type MessageKey } from '../../i18n'

type Filter = 'open' | 'written' | 'noticed' | 'done'
const FILTERS: Filter[] = ['open', 'written', 'noticed', 'done']

const isWritten = (r: DiagnosticReport): boolean => r.source === 'manual'

/** Which reports each filter shows. */
export function filterReports(rows: DiagnosticReport[], filter: Filter): DiagnosticReport[] {
  if (filter === 'done') return rows.filter((r) => r.done)
  const open = rows.filter((r) => !r.done)
  return filter === 'open' ? open : open.filter((r) => isWritten(r) === (filter === 'written'))
}

function labelOf(r: DiagnosticReport): { tone: ChipTone; label: MessageKey } {
  if (r.kind === 'idea') return { tone: 'accent', label: 'dg.idea' }
  if (r.kind === 'bug') return { tone: 'warn', label: 'dg.bug' }
  if (r.kind === 'server') return { tone: 'bad', label: 'dg.server' }
  if (isWritten(r)) return { tone: 'neutral', label: 'dg.manual' }
  return { tone: 'bad', label: r.kind === 'js' ? 'dg.error' : 'dg.crash' }
}

/** First lines of a trace, for the collapsed row. */
export function headLines(body: string, n = 3): string {
  return body.split('\n').filter((l) => l.trim()).slice(0, n).join('\n')
}

function Row({ r, canMark }: { r: DiagnosticReport; canMark: boolean }): ReactNode {
  const tr = useT()
  const [open, setOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const { tone, label } = labelOf(r)
  const at = r.lastAt ?? r.occurredAt ?? r.createdAt
  const about = [r.version && `v${r.version}`, r.device, r.os].filter(Boolean).join(' · ')
  const copy = (): void => {
    const text = [`${about} | ${at}`, r.message, r.body].filter(Boolean).join('\n\n')
    void navigator.clipboard?.writeText(text).then(
      () => useUi.getState().toast(tr('dg.copied')),
      () => undefined
    )
  }
  const mark = (): void => {
    api.adminMarkDiagnostic(r.id, !r.done).then(mailboxChanged, (err: unknown) => useUi.getState().toast(describeError(err), 'error'))
  }
  return (
    <li className="rounded-[14px] bg-white/[0.06] p-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Chip tone={tone}>{tr(label)}</Chip>
        {(r.count ?? 1) > 1 && <Chip>{tr('dg.times', { count: r.count! })}</Chip>}
        {/* On a phone who and when have a line of their own. */}
        <span className="min-w-0 truncate text-[13px] text-fg-muted max-sm:order-last max-sm:w-full sm:flex-1">
          {r.kind === 'server' ? '' : `${r.username ?? '?'} · `}
          {formatDateTime(at)}
        </span>
        <span className="flex max-sm:ml-auto">
          {canMark && <Button size="sm" variant="ghost" icon={r.done ? <Undo2 /> : <Check />} onClick={mark} aria-label={tr(r.done ? 'dg.reopen' : 'dg.markDone')} title={tr(r.done ? 'dg.reopen' : 'dg.markDone')} />}
          <Button size="sm" variant="ghost" icon={<Copy />} onClick={copy} aria-label={tr('dg.copy')} title={tr('dg.copy')} />
          <Button size="sm" variant="ghost" icon={<Trash2 />} onClick={() => setDeleting(true)} aria-label={tr('dg.delete')} title={tr('dg.delete')} />
        </span>
      </div>
      {r.message && <p className="mt-2 text-[15px] whitespace-pre-wrap [overflow-wrap:anywhere]">{r.message}</p>}
      {about && <p className="mt-1 truncate text-xs text-fg-subtle" title={about}>{about}</p>}
      {r.body && (open || !r.message) && (
        <pre className="mt-2 max-h-[28rem] overflow-auto rounded-[10px] bg-black/30 p-2 text-[12px] leading-snug whitespace-pre-wrap break-all text-fg-muted">
          {open ? r.body : headLines(r.body)}
        </pre>
      )}
      {r.body && (
        <button type="button" className="mt-1 text-[13px] font-semibold text-accent" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {tr(open ? 'dg.collapse' : r.message ? 'dg.data' : 'dg.expand')}
        </button>
      )}
      {deleting && (
        <ConfirmDialog
          title={tr('dg.deleteQ')}
          tone="danger"
          message={tr('dg.deleteMsg')}
          confirmLabel={tr('dg.delete')}
          onConfirm={async () => {
            await api.adminDeleteDiagnostic(r.id)
            mailboxChanged()
          }}
          onClose={() => setDeleting(false)}
        />
      )}
    </li>
  )
}

/** The mailbox: what people write, and what the apps and the server notice by themselves. */
export function DiagnosticsTab(): ReactNode {
  const tr = useT()
  const mailbox = useFeedbackEnabled()
  const list = useResource<DiagnosticReport[]>(MAILBOX, async (signal) => (await api.adminDiagnostics(signal)).reports)
  const [filter, setFilter] = useState<Filter>('open')
  const [clearing, setClearing] = useState(false)

  if (list.loading) return <div className="flex justify-center py-20"><Spinner /></div>
  if (list.error && !list.data) return <ErrorState message={list.error} onRetry={list.reload} />
  const all = list.data ?? []
  const rows = mailbox ? filterReports(all, filter) : all
  const canClear = rows.length > 0 && (!mailbox || filter === 'done')

  return (
    <Card
      id="dg-title"
      title={tr('dg.title')}
      action={
        canClear ? (
          <Button variant="danger" icon={<Trash2 />} onClick={() => setClearing(true)}>
            {tr(mailbox ? 'dg.clearDone' : 'dg.clear')}
          </Button>
        ) : undefined
      }
    >
      {mailbox && (
        <div className="mb-4 overflow-x-auto">
          <Segmented label={tr('dg.show')} value={filter} onChange={setFilter} options={FILTERS.map((id) => ({ id, label: tr(`dg.f.${id}` as MessageKey) }))} />
        </div>
      )}
      {rows.length === 0 ? (
        <EmptyState icon={<Inbox className="h-8 w-8" strokeWidth={1.5} />} title={tr('dg.none')} hint={all.length === 0 ? tr('dg.noneHint') : undefined} />
      ) : (
        <ul className="space-y-2">
          {rows.map((r) => (
            <Row key={r.id} r={r} canMark={mailbox} />
          ))}
        </ul>
      )}
      {clearing && (
        <ConfirmDialog
          title={tr(mailbox ? 'dg.clearDoneQ' : 'dg.clearQ')}
          tone="danger"
          message={tr(mailbox ? 'dg.clearDoneMsg' : 'dg.clearMsg')}
          confirmLabel={tr(mailbox ? 'dg.clearDone' : 'dg.clear')}
          onConfirm={async () => {
            await (mailbox ? api.adminDeleteDoneDiagnostics() : api.adminDeleteDiagnostic())
            mailboxChanged()
          }}
          onClose={() => setClearing(false)}
        />
      )}
    </Card>
  )
}
