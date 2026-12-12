import { useState, type FormEvent, type ReactNode } from 'react'
import { Check, Eye, EyeOff, Lock } from 'lucide-react'
import { useSession } from '../services'
import { ApiError, describeError } from '../api/errors'
import { passwordRules, passwordStrength, passwordValid } from '../lib/password'
import { Spinner, cx } from './common'
import { useT, type MessageKey } from '../i18n'

const FIELD = 'w-full rounded-xl border border-line bg-ink-850 py-3 pr-12 pl-11 text-[15px] outline-none transition placeholder:text-fg-subtle focus:border-accent/70 focus:bg-ink-800'
const BAR = ['bg-white/10', 'bg-[#ff8f93]', 'bg-[#ffc15e]', 'bg-[#8fd694]', 'bg-[#5fd698]'] as const
const STRENGTH_LABEL: MessageKey[] = ['pw.strength0', 'pw.strength1', 'pw.strength2', 'pw.strength3', 'pw.strength4']

/** Maps a failed change to a localized message (server wording is English-only). */
export function describePasswordError(err: unknown, tr: (k: MessageKey) => string): string {
  if (err instanceof ApiError) {
    if (err.code === 'invalid_current_password') return tr('pw.errCurrent')
    if (err.code === 'weak_password') return tr('pw.errWeak')
    if (err.code === 'same_password') return tr('pw.errSame')
  }
  return describeError(err)
}

function PasswordInput({ id, label, value, onChange, autoComplete, autoFocus }: {
  id: string; label: string; value: string; onChange: (v: string) => void; autoComplete: string; autoFocus?: boolean
}): ReactNode {
  const tr = useT()
  const [show, setShow] = useState(false)
  return (
    <div className="mb-4">
      <label className="mb-1.5 block text-xs font-semibold text-fg-muted" htmlFor={id}>{label}</label>
      <div className="relative">
        <Lock className="pointer-events-none absolute top-1/2 left-4 h-4 w-4 -translate-y-1/2 text-fg-subtle" />
        <input
          id={id}
          type={show ? 'text' : 'password'}
          className={FIELD}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoComplete={autoComplete}
          autoFocus={autoFocus}
          spellCheck={false}
          autoCapitalize="none"
          required
        />
        <button
          type="button"
          aria-label={show ? tr('login.hide') : tr('login.show')}
          onClick={() => setShow((v) => !v)}
          className="absolute top-1/2 right-3 -translate-y-1/2 rounded-full p-1.5 text-fg-subtle hover:text-fg"
        >
          {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </button>
      </div>
    </div>
  )
}

/**
 * Current / new / confirm password form with strength meter and rule checklist. Used by the mandatory
 * "Crea tu contraseña" screen and by Settings → Account. The session survives the change.
 */
export function PasswordChangeForm({ onDone, submitLabel }: { onDone?: () => void; submitLabel?: string }): ReactNode {
  const tr = useT()
  const changePassword = useSession((s) => s.changePassword)
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const rules = passwordRules(current, next, confirm)
  const valid = passwordValid(current, next, confirm)
  const strength = passwordStrength(next)

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (busy || !valid) return
    setBusy(true)
    setError(null)
    try {
      await changePassword(current, next)
      setCurrent('')
      setNext('')
      setConfirm('')
      onDone?.()
    } catch (err) {
      setError(describePasswordError(err, tr))
    } finally {
      setBusy(false)
    }
  }

  const items: Array<[boolean, MessageKey]> = [
    [rules.length, 'pw.ruleLength'],
    [rules.notCommon, 'pw.ruleCommon'],
    [rules.differs, 'pw.ruleDiffers'],
    [rules.matches, 'pw.ruleMatch']
  ]

  return (
    <form onSubmit={(e) => void submit(e)} noValidate>
      <PasswordInput id="pw-current" label={tr('pw.current')} value={current} onChange={setCurrent} autoComplete="current-password" autoFocus />
      <PasswordInput id="pw-new" label={tr('pw.new')} value={next} onChange={setNext} autoComplete="new-password" />
      <div className="-mt-2 mb-4" aria-live="polite">
        <div className="flex gap-1" role="meter" aria-label={tr('pw.strength')} aria-valuemin={0} aria-valuemax={4} aria-valuenow={strength}>
          {[1, 2, 3, 4].map((i) => (
            <span key={i} className={cx('h-1.5 flex-1 rounded-full transition-colors', strength >= i ? BAR[strength] : 'bg-white/10')} />
          ))}
        </div>
        <p className="mt-1.5 text-xs text-fg-subtle">{tr('pw.strength')}: {tr(STRENGTH_LABEL[strength]!)}</p>
      </div>
      <PasswordInput id="pw-confirm" label={tr('pw.confirm')} value={confirm} onChange={setConfirm} autoComplete="new-password" />

      <ul className="mb-3 space-y-1 text-xs" aria-label={tr('pw.rules')}>
        {items.map(([ok, key]) => (
          <li key={key} data-ok={ok} className={cx('flex items-center gap-2', ok ? 'text-[#5fd698]' : 'text-fg-subtle')}>
            <Check className={cx('h-3.5 w-3.5', !ok && 'opacity-30')} aria-hidden /> {tr(key)}
          </li>
        ))}
      </ul>

      <p role="alert" className={cx('min-h-6 text-sm text-[#ff9b9b]', !error && 'invisible')}>{error ?? '.'}</p>
      <button
        type="submit"
        disabled={busy || !valid}
        className="mt-2 flex h-12 w-full items-center justify-center rounded-full bg-accent text-[15px] font-bold text-ink-950 transition hover:brightness-110 active:scale-[0.99] disabled:opacity-50"
      >
        {busy ? <Spinner className="h-5 w-5 text-ink-950" /> : (submitLabel ?? tr('pw.submit'))}
      </button>
    </form>
  )
}
