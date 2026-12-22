import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { describeError } from '../api/errors'
import { useSession } from '../services'
import { useT } from '../i18n'
import { Spinner, cx } from './common'
import { Modal } from './Modal'

const USERNAME = /^[A-Za-z0-9][A-Za-z0-9._-]{1,22}[A-Za-z0-9]$/
export const MIN_PASSWORD = 10

/** Create an account on a server that allows it: signs in at once, or says that an admin has to approve it. */
export function RegisterDialog({ serverUrl, onClose }: { serverUrl: string; onClose: () => void }): ReactNode {
  const tr = useT()
  const register = useSession((s) => s.register)
  const ids = useId()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [email, setEmail] = useState('')
  const [website, setWebsite] = useState('')
  const [tried, setTried] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const badName = !USERNAME.test(username.trim())
  const badPassword = password.length < MIN_PASSWORD

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    setTried(true)
    if (busy || badName || badPassword) return
    setBusy(true)
    setError(null)
    try {
      const entered = await register(serverUrl, { username: username.trim(), password, ...(email.trim() ? { email: email.trim() } : {}), ...(website ? { website } : {}) })
      if (!entered) setPending(true)
    } catch (err) {
      setError(describeError(err))
    } finally {
      setBusy(false)
    }
  }

  const input = 'w-full rounded-xl border border-line bg-ink-850 px-4 py-3 text-[15px] outline-none focus:border-accent/70'
  const label = 'mb-1.5 block text-xs font-semibold text-fg-muted'
  const hint = (bad: boolean): string => cx('mt-1.5 text-xs', bad ? 'text-[#ff9b9b]' : 'text-fg-muted')

  return (
    <Modal
      title={tr(pending ? 'reg.pendingTitle' : 'reg.create')}
      dismissible={!busy}
      onClose={onClose}
      footer={
        pending ? (
          <button type="button" onClick={onClose} className="h-11 rounded-full bg-accent px-5 text-sm font-bold text-ink-950">{tr('forgot.close')}</button>
        ) : (
          <>
            <button type="button" disabled={busy} onClick={onClose} className="h-11 rounded-full bg-white/[0.08] px-5 text-sm font-semibold hover:bg-white/[0.14]">{tr('common.cancel')}</button>
            <button type="submit" form={`${ids}-form`} disabled={busy} className="flex h-11 items-center justify-center rounded-full bg-accent px-5 text-sm font-bold text-ink-950 disabled:opacity-50">
              {busy ? <Spinner className="h-4 w-4 text-ink-950" /> : tr('reg.submit')}
            </button>
          </>
        )
      }
    >
      {pending ? (
        <p role="status" className="pb-2 text-sm text-fg-muted">{tr(email.trim() ? 'reg.pendingMail' : 'reg.pending')}</p>
      ) : (
        <form id={`${ids}-form`} onSubmit={(e) => void submit(e)} className="space-y-4 pb-2" noValidate>
          <div>
            <label className={label} htmlFor={`${ids}-u`}>{tr('login.username')}</label>
            <input id={`${ids}-u`} data-autofocus className={input} value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={24} aria-describedby={`${ids}-uh`} aria-invalid={(tried && badName) || undefined} />
            <p id={`${ids}-uh`} className={hint(tried && badName)}>{tr('reg.usernameHint')}</p>
          </div>
          <div>
            <label className={label} htmlFor={`${ids}-p`}>{tr('login.password')}</label>
            <input id={`${ids}-p`} type="password" className={input} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" aria-describedby={`${ids}-ph`} aria-invalid={(tried && badPassword) || undefined} />
            <p id={`${ids}-ph`} className={hint(tried && badPassword)}>{tr('reg.passwordHint', { count: MIN_PASSWORD })}</p>
          </div>
          <div>
            <label className={label} htmlFor={`${ids}-e`}>{tr('reg.email')}</label>
            <input id={`${ids}-e`} type="email" className={input} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" autoCapitalize="none" spellCheck={false} aria-describedby={`${ids}-eh`} />
            <p id={`${ids}-eh`} className={hint(false)}>{tr('reg.emailHint')}</p>
          </div>
          {/* Hidden from people and assistive technology; form-filling bots give themselves away here. */}
          <div aria-hidden className="absolute -left-[9999px] h-0 w-0 overflow-hidden">
            <input tabIndex={-1} name="website" autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} />
          </div>
          {error && <p role="alert" className="text-sm text-[#ff9b9b]">{error}</p>}
        </form>
      )}
    </Modal>
  )
}
