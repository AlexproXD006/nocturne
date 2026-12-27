import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Eye, EyeOff, Lock, Server } from 'lucide-react'
import { platform, useSession } from '../services'
import { describeError } from '../api/errors'
import { Spinner, cx } from '../components/common'
import { Modal } from '../components/Modal'
import { ServerApi } from '../api/client'
import type { RegistrationMode } from '../api/types'
import { ApiError } from '../api/errors'
import { normalizeServerUrl } from '../lib/url'
import { Logo, TitleBar } from '../components/Shell'
import { LanguageSelect } from '../components/LanguageSelect'
import { RegisterDialog } from '../components/RegisterDialog'
import { useT } from '../i18n'

function ForgotPasswordDialog({ serverUrl, onClose }: { serverUrl: string; onClose: () => void }): ReactNode {
  const tr = useT()
  const [login, setLogin] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (busy || !login.trim()) return
    setBusy(true)
    setError(null)
    try {
      await ServerApi.forgotPassword(normalizeServerUrl(serverUrl), login)
      setDone(true)
    } catch (err) {
      // The server answers the same for known and unknown accounts; only connectivity/limits surface here.
      setError(err instanceof ApiError && err.code === 'rate_limited' ? tr('err.rateLimited') : describeError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={tr('forgot.title')}
      description={done ? undefined : tr('forgot.intro')}
      dismissible={!busy}
      onClose={onClose}
      footer={
        done ? (
          <button type="button" onClick={onClose} className="h-10 rounded-full bg-accent px-5 text-sm font-bold text-ink-950">{tr('forgot.close')}</button>
        ) : (
          <>
            <button type="button" disabled={busy} onClick={onClose} className="h-10 rounded-full bg-white/[0.08] px-5 text-sm font-semibold hover:bg-white/[0.14]">{tr('common.cancel')}</button>
            <button type="submit" form="forgot-form" disabled={busy || !login.trim()} className="flex h-10 items-center justify-center rounded-full bg-accent px-5 text-sm font-bold text-ink-950 disabled:opacity-50">
              {busy ? <Spinner className="h-4 w-4 text-ink-950" /> : tr('forgot.send')}
            </button>
          </>
        )
      }
    >
      {done ? (
        <p role="status" className="text-sm text-fg-muted">{tr('forgot.done')}</p>
      ) : (
        <form id="forgot-form" onSubmit={(e) => void submit(e)} noValidate>
          <label className="mb-1.5 block text-xs font-semibold text-fg-muted" htmlFor="forgot-login">{tr('forgot.field')}</label>
          <input
            id="forgot-login"
            data-autofocus
            className="w-full rounded-xl border border-line bg-ink-850 px-4 py-3 text-[15px] outline-none focus:border-accent/70"
            value={login}
            onChange={(e) => setLogin(e.target.value)}
            autoComplete="username"
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
          />
          <p role="alert" className={cx('mt-2 min-h-5 text-sm text-[#ff9b9b]', !error && 'invisible')}>{error ?? '.'}</p>
        </form>
      )}
    </Modal>
  )
}

/** `onClose`: opened over the app because the session ended, with the account already filled in. */
export function Login({ onClose }: { onClose?: () => void } = {}): ReactNode {
  const tr = useT()
  const lastServer = useSession((s) => s.lastServerUrl)
  const login = useSession((s) => s.login)
  const restoreError = useSession((s) => s.restoreError)
  const hosted = platform.hostedOrigin
  const previous = useSession((s) => (onClose ? s.session : null))
  const [server, setServer] = useState(previous?.serverUrl ?? lastServer)
  const [username, setUsername] = useState(previous?.user.username ?? '')
  const [password, setPassword] = useState('')
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [forgot, setForgot] = useState(false)
  const [registering, setRegistering] = useState(false)
  // Hosted: the server is known, so the link only shows when sign-up is on. In the apps the address may still be typed.
  const [registration, setRegistration] = useState<RegistrationMode | undefined>(undefined)
  useEffect(() => {
    if (!hosted) return
    const ctl = new AbortController()
    ServerApi.info(hosted, fetch, ctl.signal).then(
      (i) => setRegistration(i.registration ?? 'closed'),
      () => undefined
    )
    return () => ctl.abort()
  }, [hosted])
  const canRegister = hosted ? registration === 'open' || registration === 'approval' : true

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await login(hosted ?? server, username, password)
    } catch (err) {
      setError(describeError(err))
      setPassword('')
    } finally {
      setBusy(false)
    }
  }

  const field = 'w-full rounded-xl border border-line bg-ink-850 py-3 pr-4 pl-11 text-[15px] outline-none transition placeholder:text-fg-subtle focus:border-accent/70 focus:bg-ink-800'

  return (
    <div className="flex h-full flex-col bg-ink-950">
      <TitleBar />
      <div className="absolute top-3 right-3 z-10 md:top-12">
        <LanguageSelect className="rounded-full border border-line bg-ink-850 px-3 py-1.5 text-xs text-fg-muted outline-none focus:border-accent/70" />
      </div>
      <div className="relative flex flex-1 items-center justify-center overflow-y-auto px-5 py-10">
        <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
          <div className="absolute -top-40 left-1/2 h-[520px] w-[520px] -translate-x-1/2 rounded-full bg-accent/20 blur-[120px]" />
          <div className="absolute -bottom-40 left-1/4 h-[420px] w-[420px] rounded-full bg-[#7b5cff]/15 blur-[120px]" />
        </div>
        <form onSubmit={(e) => void submit(e)} className="fade-up relative w-full max-w-sm" noValidate>
          <div className="mb-8 flex flex-col items-center text-center">
            <Logo className="mb-5 h-20 w-20" />
            <h1 className="text-3xl font-extrabold tracking-tight">{tr('login.welcome')}</h1>
            <p className="mt-2 text-sm text-fg-muted">{tr('login.subtitle')}</p>
          </div>

          {hosted ? (
            <p className="-mt-4 mb-6 flex items-center justify-center gap-1.5 text-center text-xs text-fg-subtle">
              <Server className="h-3.5 w-3.5" aria-hidden /> {new URL(hosted).host}
            </p>
          ) : (
            <>
          <label className="mb-1.5 block text-xs font-semibold text-fg-muted" htmlFor="server">{tr('login.server')}</label>
          <div className="relative mb-4">
            <Server className="pointer-events-none absolute top-1/2 left-4 h-4 w-4 -translate-y-1/2 text-fg-subtle" />
            <input
              id="server"
              className={field}
              value={server}
              onChange={(e) => setServer(e.target.value)}
              placeholder="music.example.com"
              autoComplete="url"
              inputMode="url"
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              required
            />
          </div>

            </>
          )}

          <label className="mb-1.5 block text-xs font-semibold text-fg-muted" htmlFor="username">{tr('login.username')}</label>
          <div className="relative mb-4">
            <span className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-sm text-fg-subtle">@</span>
            <input
              id="username"
              className={field}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              required
            />
          </div>

          <label className="mb-1.5 block text-xs font-semibold text-fg-muted" htmlFor="password">{tr('login.password')}</label>
          <div className="relative mb-2">
            <Lock className="pointer-events-none absolute top-1/2 left-4 h-4 w-4 -translate-y-1/2 text-fg-subtle" />
            <input
              id="password"
              type={show ? 'text' : 'password'}
              className={cx(field, 'pr-12')}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              autoFocus={Boolean(onClose)}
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

          <div className="mb-1 flex justify-end">
            <button type="button" onClick={() => setForgot(true)} className="text-xs font-medium text-accent hover:underline">{tr('forgot.link')}</button>
          </div>

          <p role="alert" className={cx('min-h-6 text-sm text-[#ff9b9b]', !(error ?? restoreError) && 'invisible')}>{error ?? restoreError ?? '.'}</p>

          <button
            type="submit"
            disabled={busy}
            className="mt-2 flex h-12 w-full items-center justify-center rounded-full bg-accent text-[15px] font-bold text-ink-950 transition hover:brightness-110 active:scale-[0.99] disabled:opacity-60"
          >
            {busy ? <Spinner className="h-5 w-5 text-ink-950" /> : tr('login.submit')}
          </button>
          {canRegister && (
            <button
              type="button"
              onClick={() => (hosted || server.trim() ? setRegistering(true) : setError(tr('reg.serverFirst')))}
              className="mt-3 h-12 w-full rounded-full bg-white/[0.08] text-[15px] font-semibold text-fg transition hover:bg-white/[0.14] active:scale-[0.99]"
            >
              {tr('reg.create')}
            </button>
          )}
          {onClose && (
            <button type="button" onClick={onClose} className="mt-3 h-12 w-full rounded-full text-[15px] font-semibold text-fg-muted transition hover:bg-white/[0.08] hover:text-fg">
              {tr('session.notNow')}
            </button>
          )}
          <p className="mt-6 text-center text-xs text-fg-subtle">{tr('login.privacy')}</p>
        </form>
        {registering && <RegisterDialog serverUrl={hosted ?? server} onClose={() => setRegistering(false)} />}
        {forgot && <ForgotPasswordDialog serverUrl={hosted ?? server} onClose={() => setForgot(false)} />}
      </div>
    </div>
  )
}
