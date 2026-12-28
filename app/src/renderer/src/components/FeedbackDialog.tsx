import { useId, useState, type ReactNode } from 'react'
import { Bug, Lightbulb } from 'lucide-react'
import type { Feedback } from '../api/types'
import { describeError } from '../api/errors'
import { mailboxChanged } from '../hooks/useMailbox'
import { api, autoDeviceName, platform } from '../services'
import { useFeedback } from '../store/feedback'
import { useUi } from '../store/ui'
import { Button, inputClass } from '../pages/admin/ui'
import { cx } from './common'
import { Modal } from './Modal'
import { useT } from '../i18n'

const MAX = 4000
const LOG_MAX = 40_000
const TYPES = [
  { id: 'idea', label: 'fb.idea', icon: Lightbulb },
  { id: 'bug', label: 'fb.bug', icon: Bug }
] as const

/** The log of the app where there is one, and the last errors: without passwords or links (the server cleans it again). */
async function technicalData(): Promise<{ log: string; os?: string; device?: string }> {
  const snap = await platform.diagnostics?.logSnapshot()
  const problems = (await platform.diagnostics?.pending()) ?? []
  const log = [...problems.map((p) => `${new Date(p.at).toISOString()} ${p.version}\n${p.trace}`), snap?.log ?? ''].filter(Boolean).join('\n\n')
  return { log: log.slice(-LOG_MAX), os: snap?.android, device: snap?.device }
}

function Write({ first, onClose }: { first: Feedback['type']; onClose: () => void }): ReactNode {
  const tr = useT()
  const [type, setType] = useState(first)
  const [message, setMessage] = useState('')
  const [attach, setAttach] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const id = useId()
  const ready = message.trim().length >= 3

  const send = async (): Promise<void> => {
    if (!ready || busy) return
    setBusy(true)
    setError(null)
    try {
      const data = type === 'bug' && attach ? await technicalData() : null
      await api.sendFeedback({
        type,
        message: message.trim(),
        version: __APP_VERSION__,
        os: (data?.os || navigator.userAgent).slice(0, 200),
        device: data?.device || autoDeviceName(),
        ...(data?.log ? { log: data.log } : {})
      })
      mailboxChanged()
      useUi.getState().toast(tr('fb.sent'))
      onClose()
    } catch (err) {
      setError(describeError(err))
      setBusy(false)
    }
  }

  return (
    <Modal
      title={tr('fb.title')}
      description={tr('fb.intro')}
      dismissible={!busy}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            {tr('common.cancel')}
          </Button>
          <Button variant="primary" busy={busy} disabled={!ready} onClick={() => void send()}>
            {tr('fb.send')}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <fieldset className="grid grid-cols-2 gap-2">
          <legend className="sr-only">{tr('fb.kind')}</legend>
          {TYPES.map(({ id: value, label, icon: Icon }) => (
            <label
              key={value}
              className={cx(
                'flex min-h-12 cursor-pointer items-center justify-center gap-2 rounded-[14px] px-3 text-sm font-semibold transition-colors has-focus-visible:outline-2 has-focus-visible:outline-accent',
                type === value ? 'bg-accent-soft text-accent' : 'bg-white/[0.05] text-fg-muted hover:bg-white/[0.09]'
              )}
            >
              <input type="radio" name={id} value={value} checked={type === value} onChange={() => setType(value)} className="sr-only" />
              <Icon className="h-4 w-4 shrink-0" aria-hidden /> {tr(label)}
            </label>
          ))}
        </fieldset>
        <div>
          <label htmlFor={`${id}-m`} className="mb-1 block text-[13px] font-medium text-fg-muted">
            {tr(type === 'idea' ? 'fb.askIdea' : 'fb.askBug')}
          </label>
          <textarea id={`${id}-m`} data-autofocus value={message} onChange={(e) => setMessage(e.target.value)} maxLength={MAX} rows={5} className={`${inputClass} resize-y`} />
        </div>
        {type === 'bug' && (
          <label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm">
            <input type="checkbox" checked={attach} onChange={(e) => setAttach(e.target.checked)} className="check mt-0.5" />
            <span>
              {tr('fb.attach')}
              <span className="mt-0.5 block text-[13px] text-fg-muted">{tr('fb.attachHint')}</span>
            </span>
          </label>
        )}
        <p className="text-[13px] text-fg-subtle">{tr('fb.goesWith', { version: __APP_VERSION__, device: autoDeviceName() })}</p>
        <p role="alert" className={`text-sm text-[#ff9b9b] ${error ? '' : 'sr-only'}`}>
          {error ?? ''}
        </p>
      </div>
    </Modal>
  )
}

/** Suggestions and errors for the administrators, opened from anywhere with `useFeedback`. */
export function FeedbackDialog(): ReactNode {
  const type = useFeedback((s) => s.open)
  const close = useFeedback((s) => s.close)
  return type && <Write first={type} onClose={close} />
}
