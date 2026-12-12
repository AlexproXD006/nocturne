import { useState, type FormEvent, type ReactNode } from 'react'
import { useSession } from '../services'
import { ApiError, describeError } from '../api/errors'
import { useUi } from '../store/ui'
import { Spinner, cx } from './common'
import { useT, type MessageKey } from '../i18n'

const FIELD = 'w-full rounded-xl border border-line bg-ink-850 px-4 py-3 text-[15px] outline-none transition placeholder:text-fg-subtle focus:border-accent/70 focus:bg-ink-800'

export function describeEmailError(err: unknown, tr: (k: MessageKey) => string): string {
  if (err instanceof ApiError) {
    if (err.code === 'invalid_current_password') return tr('pw.errCurrent')
    if (err.code === 'invalid_email') return tr('acct.errEmailInvalid')
    if (err.code === 'email_taken') return tr('acct.errEmailTaken')
  }
  return describeError(err)
}

/** Settings → Account: the e-mail used for password-reset links (changing it needs the current password). */
export function EmailSettings(): ReactNode {
  const tr = useT()
  const current = useSession((s) => s.session?.user.email ?? '')
  const updateEmail = useSession((s) => s.updateEmail)
  const [email, setEmail] = useState(current)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const changed = email.trim().toLowerCase() !== current.toLowerCase()

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (busy || !changed || !password) return
    setBusy(true)
    setError(null)
    try {
      await updateEmail(email.trim() || null, password)
      setPassword('')
      useUi.getState().toast(email.trim() ? tr('acct.emailSaved') : tr('acct.emailCleared'))
    } catch (err) {
      setError(describeEmailError(err, tr))
    } finally {
      setBusy(false)
    }
  }

  return (
    <details className="group rounded-xl bg-white/[0.03] px-4 py-3">
      <summary className="cursor-pointer text-sm font-semibold marker:text-fg-subtle">
        {tr('acct.email')}
        <span className="ml-2 font-normal text-fg-muted">{current || tr('acct.emailNone')}</span>
      </summary>
      <form onSubmit={(e) => void submit(e)} className="mt-4 max-w-sm" noValidate>
        <label className="mb-1.5 block text-xs font-semibold text-fg-muted" htmlFor="acct-email">{tr('acct.email')}</label>
        <input id="acct-email" type="email" className={FIELD} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" autoCapitalize="none" spellCheck={false} />
        <p className="mt-1.5 mb-4 text-xs text-fg-subtle">{tr('acct.emailHint')}</p>
        <label className="mb-1.5 block text-xs font-semibold text-fg-muted" htmlFor="acct-email-pw">{tr('pw.current')}</label>
        <input id="acct-email-pw" type="password" className={FIELD} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        <p role="alert" className={cx('min-h-6 text-sm text-[#ff9b9b]', !error && 'invisible')}>{error ?? '.'}</p>
        <button
          type="submit"
          disabled={busy || !changed || !password}
          className="mt-2 flex h-11 w-full items-center justify-center rounded-full bg-accent text-[15px] font-bold text-ink-950 transition hover:brightness-110 disabled:opacity-50"
        >
          {busy ? <Spinner className="h-5 w-5 text-ink-950" /> : tr('acct.emailSave')}
        </button>
      </form>
    </details>
  )
}
