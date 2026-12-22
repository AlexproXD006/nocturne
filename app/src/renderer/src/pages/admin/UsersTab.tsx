import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { Dices, Eye, EyeOff, Pencil, Plus, Trash2 } from 'lucide-react'
import type { AdminUser, MailResult, UserRole } from '../../api/types'
import { describeError } from '../../api/errors'
import { api, useSession } from '../../services'
import { useUi } from '../../store/ui'
import { useResource } from '../../hooks/useResource'
import { resources } from '../../lib/resource'
import { EmptyState, ErrorState, IconButton, Spinner } from '../../components/common'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Modal } from '../../components/Modal'
import { UserAvatar } from '../../components/UserAvatar'
import { generatePassword, relativeTime } from './format'
import { RegistrationSettings } from './RegistrationSettings'
import { Button, Card, Chip, Field, InlineError, Segmented, inputClass, useTick } from './ui'
import { getLanguage, useT, type TFn } from '../../i18n'

const MIN_PASSWORD = 10
const KEY = 'admin:users'

/** Toast text for the e-mail outcome the server reports (creation/reset never fail because of it). */
function mailToast(tr: TFn, r: MailResult | undefined, okKey: 'usr.mailSent' | 'usr.mailSentTemp'): string | null {
  if (!r) return null
  return r.sent ? tr(okKey) : tr('usr.mailFailed', { reason: r.error ?? 'error' })
}

function EmailField({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }): ReactNode {
  const tr = useT()
  return (
    <Field label={tr('usr.email')} htmlFor={id} hint={tr('usr.emailHint')}>
      <input id={id} type="email" className={inputClass} value={value} onChange={(e) => onChange(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} />
    </Field>
  )
}

function CheckField({ id, checked, disabled, onChange, label, hint }: { id: string; checked: boolean; disabled?: boolean; onChange: (v: boolean) => void; label: string; hint?: string }): ReactNode {
  return (
    <div className="flex items-start gap-3">
      <input id={id} type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-accent)] disabled:opacity-40" />
      <label htmlFor={id} className="text-sm">
        <span className="block font-medium">{label}</span>
        {hint && <span className="block text-xs text-fg-muted">{hint}</span>}
      </label>
    </div>
  )
}

function PasswordField({ id, value, onChange, label }: { id: string; value: string; onChange: (v: string) => void; label: string }): ReactNode {
  const tr = useT()
  const [show, setShow] = useState(false)
  const short = value.length > 0 && value.length < MIN_PASSWORD
  return (
    <Field label={label} htmlFor={id} hint={<span className={short ? 'text-[#ff9b9b]' : undefined}>{tr('usr.atLeast', { count: MIN_PASSWORD })}</span>}>
      <div className="flex gap-2">
        <div className="relative min-w-0 flex-1">
          <input
            id={id}
            type={show ? 'text' : 'password'}
            className={`${inputClass} pr-11 font-mono`}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            autoComplete="new-password"
            spellCheck={false}
            aria-invalid={short || undefined}
          />
          <button
            type="button"
            aria-label={show ? tr('usr.hide') : tr('usr.show')}
            onClick={() => setShow((v) => !v)}
            className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded-full p-1.5 text-fg-subtle hover:text-fg"
          >
            {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        </div>
        <Button
          icon={<Dices />}
          aria-label={tr('usr.generate')} title={tr('usr.generate')}
          onClick={() => {
            onChange(generatePassword())
            setShow(true)
          }}
        >
          <span className="max-sm:sr-only">{tr('usr.generateShort')}</span>
        </Button>
      </div>
    </Field>
  )
}

function RoleField({ value, onChange }: { value: UserRole; onChange: (r: UserRole) => void }): ReactNode {
  const tr = useT()
  return (
    <div>
      <p className="mb-1.5 text-xs font-semibold text-fg-muted">{tr('usr.role')}</p>
      <Segmented label={tr('usr.role')} value={value} onChange={onChange} options={[{ id: 'user', label: tr('usr.roleUser') }, { id: 'admin', label: tr('usr.roleAdmin') }]} />
    </div>
  )
}

function MustChangeField({ id, checked, onChange }: { id: string; checked: boolean; onChange: (v: boolean) => void }): ReactNode {
  const tr = useT()
  return (
    <div className="flex items-start gap-3">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-accent)]"
      />
      <label htmlFor={id} className="text-sm">
        <span className="block font-medium">{tr('usr.mustChange')}</span>
        <span className="block text-xs text-fg-muted">{tr('usr.mustChangeHint')}</span>
      </label>
    </div>
  )
}

function CreateUserDialog({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }): ReactNode {
  const tr = useT()
  const ids = useId()
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState<UserRole>('user')
  const [mustChange, setMustChange] = useState(true)
  const [email, setEmail] = useState('')
  const [sendWelcome, setSendWelcome] = useState<boolean | null>(null) // null = follow the e-mail field
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const hasEmail = email.trim().length > 0
  const welcome = hasEmail && (sendWelcome ?? true)
  const valid = username.trim().length > 0 && password.length >= MIN_PASSWORD

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (!valid || busy) return
    setBusy(true)
    setError(null)
    try {
      const u = await api.adminCreateUser({
        username: username.trim(), displayName: displayName.trim() || undefined, password, role, mustChangePassword: mustChange,
        ...(hasEmail ? { email: email.trim(), language: getLanguage(), sendWelcomeEmail: welcome } : {})
      })
      useUi.getState().toast(tr('usr.created', { username: u.username }))
      const mail = mailToast(tr, u.welcomeEmail, 'usr.mailSent')
      if (mail) useUi.getState().toast(mail)
      onCreated()
      onClose()
    } catch (err) {
      setError(describeError(err))
      setBusy(false)
    }
  }

  return (
    <Modal
      title={tr('usr.createTitle')}
      size="md"
      dismissible={!busy}
      onClose={onClose}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>{tr('common.cancel')}</Button>
          <Button type="submit" form={`${ids}-create`} variant="primary" busy={busy} disabled={!valid}>{tr('usr.createTitle')}</Button>
        </>
      }
    >
      <form id={`${ids}-create`} onSubmit={(e) => void submit(e)} className="space-y-4" noValidate>
        <Field label={tr('usr.username')} htmlFor={`${ids}-u`}>
          <input id={`${ids}-u`} data-autofocus className={inputClass} value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} required />
        </Field>
        <Field label={tr('usr.displayOptional')} htmlFor={`${ids}-d`}>
          <input id={`${ids}-d`} className={inputClass} value={displayName} onChange={(e) => setDisplayName(e.target.value)} autoComplete="off" />
        </Field>
        <EmailField id={`${ids}-e`} value={email} onChange={setEmail} />
        <CheckField id={`${ids}-sw`} checked={welcome} disabled={!hasEmail} onChange={setSendWelcome} label={tr('usr.sendWelcome')} hint={tr('usr.sendWelcomeHint')} />
        <PasswordField id={`${ids}-p`} label={tr('usr.password')} value={password} onChange={setPassword} />
        <RoleField value={role} onChange={setRole} />
        <MustChangeField id={`${ids}-mc`} checked={mustChange} onChange={setMustChange} />
        <InlineError message={error} />
      </form>
    </Modal>
  )
}

function EditUserDialog({ user, self, onClose, onSaved }: { user: AdminUser; self: boolean; onClose: () => void; onSaved: () => void }): ReactNode {
  const tr = useT()
  const ids = useId()
  const [displayName, setDisplayName] = useState(user.displayName)
  const [role, setRole] = useState<UserRole>(user.role)
  const [disabled, setDisabled] = useState(Boolean(user.disabled))
  const [password, setPassword] = useState('')
  const [mustChange, setMustChange] = useState(true)
  const [email, setEmail] = useState(user.email ?? '')
  const [sendEmail, setSendEmail] = useState(false)
  const [trusted, setTrusted] = useState(user.trusted !== false)
  const [ytPerm, setYtPerm] = useState(Boolean(user.canStreamYoutube))
  const ytSupported = useSession((s) => s.server?.capabilities?.youtubeStreaming !== undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const canMail = email.trim().length > 0
  const passwordOk = password.length === 0 || password.length >= MIN_PASSWORD

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (!passwordOk || busy) return
    const patch: Parameters<typeof api.adminUpdateUser>[1] = {}
    if (displayName.trim() !== user.displayName) patch.displayName = displayName.trim()
    if (role !== user.role) patch.role = role
    if (email.trim() !== (user.email ?? '')) patch.email = email.trim()
    if (disabled !== Boolean(user.disabled)) patch.disabled = disabled
    if (trusted !== (user.trusted !== false)) patch.trusted = trusted
    if (ytPerm !== Boolean(user.canStreamYoutube)) patch.canStreamYoutube = ytPerm
    if (password) {
      patch.password = password
      patch.mustChangePassword = mustChange
      if (sendEmail && canMail) patch.sendEmail = true
    }
    if (Object.keys(patch).length === 0) {
      onClose()
      return
    }
    setBusy(true)
    setError(null)
    try {
      const res = await api.adminUpdateUser(user.id, patch)
      useUi.getState().toast(patch.password ? tr('usr.savedSignedOut', { username: user.username }) : tr('usr.saved', { username: user.username }))
      const mail = mailToast(tr, res.passwordEmail, 'usr.mailSentTemp')
      if (mail) useUi.getState().toast(mail)
      onSaved()
      onClose()
    } catch (err) {
      setError(describeError(err))
      setBusy(false)
    }
  }

  const selfNote = tr('usr.selfNote')
  return (
    <Modal
      title={tr('usr.editTitle', { username: user.username })}
      size="md"
      dismissible={!busy}
      onClose={onClose}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>{tr('common.cancel')}</Button>
          <Button type="submit" form={`${ids}-edit`} variant="primary" busy={busy} disabled={!passwordOk}>{tr('usr.saveChanges')}</Button>
        </>
      }
    >
      <form id={`${ids}-edit`} onSubmit={(e) => void submit(e)} className="space-y-4" noValidate>
        <Field label={tr('usr.display')} htmlFor={`${ids}-d`}>
          <input id={`${ids}-d`} data-autofocus className={inputClass} value={displayName} onChange={(e) => setDisplayName(e.target.value)} autoComplete="off" />
        </Field>
        <EmailField id={`${ids}-e`} value={email} onChange={setEmail} />
        <div title={self ? selfNote : undefined} className={self ? 'pointer-events-none opacity-50' : undefined} aria-disabled={self || undefined}>
          <RoleField value={role} onChange={self ? () => undefined : setRole} />
        </div>
        <div className="flex items-center justify-between gap-4" title={self ? selfNote : undefined}>
          <div>
            <label htmlFor={`${ids}-dis`} className="block text-sm font-medium">{tr('usr.disable')}</label>
            <p className="text-xs text-fg-muted">{tr('usr.disableHint')}</p>
          </div>
          <input
            id={`${ids}-dis`}
            type="checkbox"
            role="switch"
            checked={disabled}
            disabled={self}
            onChange={(e) => setDisabled(e.target.checked)}
            className="h-5 w-5 shrink-0 accent-[var(--color-accent)] disabled:opacity-40"
          />
        </div>
        {self && <p className="text-xs text-fg-subtle">{selfNote}</p>}
        {user.trusted !== undefined && role !== 'admin' && (
          <div className="flex items-center justify-between gap-4">
            <div>
              <label htmlFor={`${ids}-tr`} className="block text-sm font-medium">{tr('reg.admin.trusted')}</label>
              <p className="text-xs text-fg-muted">{tr('reg.admin.trustedHint')}</p>
            </div>
            <input id={`${ids}-tr`} type="checkbox" role="switch" checked={trusted} onChange={(e) => setTrusted(e.target.checked)} className="h-5 w-5 shrink-0 accent-[var(--color-accent)]" />
          </div>
        )}
        {ytSupported && (
          <div className="flex items-center justify-between gap-4">
            <div>
              <label htmlFor={`${ids}-yt`} className="block text-sm font-medium">{tr('yt.admin.userPerm')}</label>
              <p className="text-xs text-fg-muted">{tr('yt.admin.userPermHint')}</p>
            </div>
            <input
              id={`${ids}-yt`}
              type="checkbox"
              role="switch"
              checked={ytPerm || role === 'admin'}
              disabled={role === 'admin'}
              onChange={(e) => setYtPerm(e.target.checked)}
              className="h-5 w-5 shrink-0 accent-[var(--color-accent)] disabled:opacity-40"
            />
          </div>
        )}
        <PasswordField id={`${ids}-p`} label={tr('usr.reset')} value={password} onChange={setPassword} />
        {password.length > 0 && <MustChangeField id={`${ids}-mc`} checked={mustChange} onChange={setMustChange} />}
        {password.length > 0 && <CheckField id={`${ids}-se`} checked={sendEmail && canMail} disabled={!canMail} onChange={setSendEmail} label={tr('usr.sendNewPassword')} hint={canMail ? undefined : tr('usr.sendNewPasswordNoEmail')} />}
        <InlineError message={error} />
      </form>
    </Modal>
  )
}

export function UsersTab(): ReactNode {
  const tr = useT()
  const me = useSession((s) => s.session?.user.id)
  const signUp = useSession((s) => s.server?.registration !== undefined)
  const users = useResource<AdminUser[]>(KEY, async (signal) => (await api.adminUsers(signal)).users)
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<AdminUser | null>(null)
  const [deleting, setDeleting] = useState<AdminUser | null>(null)
  const now = useTick()

  const refresh = (): void => {
    resources.invalidate(KEY)
    users.reload()
  }

  if (users.loading) return <div className="flex justify-center py-20"><Spinner /></div>
  if (users.error && !users.data) return <ErrorState message={users.error} onRetry={users.reload} />
  // People waiting for an answer come first.
  const list = [...(users.data ?? [])].sort((a, b) => Number(b.pending === true) - Number(a.pending === true))

  const approve = async (u: AdminUser): Promise<void> => {
    try {
      await api.adminUpdateUser(u.id, { approve: true })
      useUi.getState().toast(tr('reg.admin.approved', { username: u.username }))
      refresh()
    } catch (err) {
      useUi.getState().toast(describeError(err), 'error')
    }
  }

  return (
    <div className="space-y-6">
    {signUp && <RegistrationSettings />}
    <Card id="users-title" title={tr('usr.title')} action={<Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>{tr('usr.createTitle')}</Button>}>
      {list.length === 0 ? (
        <EmptyState icon={<Plus className="h-8 w-8" strokeWidth={1.5} />} title={tr('usr.none')} />
      ) : (
        <ul className="space-y-2">
          {list.map((u) => {
            const self = u.id === me
            return (
              <li key={u.id} className="flex items-center gap-3 rounded-xl bg-white/[0.03] p-3">
                <UserAvatar user={u} size={40} className="h-10 w-10 text-sm" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <p className="min-w-0 truncate text-sm font-semibold">{u.displayName || u.username}</p>
                    <Chip tone={u.role === 'admin' ? 'accent' : 'neutral'}>{u.role === 'admin' ? tr('usr.roleAdmin') : tr('usr.roleUser')}</Chip>
                    {u.pending ? <Chip tone="warn">{tr('reg.admin.pending')}</Chip> : u.disabled && <Chip tone="bad">{tr('usr.disabled')}</Chip>}
                    {u.trusted === false && u.role !== 'admin' && <Chip tone="neutral">{tr('reg.admin.limited')}</Chip>}
                    {u.canStreamYoutube && u.role !== 'admin' && <Chip tone="neutral">{tr('yt.badge')}</Chip>}
                    {u.mustChangePassword && <Chip tone="warn">{tr('usr.tempPassword')}</Chip>}
                    {self && <Chip tone="good">{tr('usr.you')}</Chip>}
                  </div>
                  <p className="truncate text-[13px] text-fg-muted">
                    @{u.username}{u.email ? ` · ${u.email}` : ''}
                    <span className="text-fg-subtle"> · {u.lastLoginAt ? tr('usr.lastLogin', { when: relativeTime(u.lastLoginAt, now) }) : tr('usr.never')}</span>
                  </p>
                  {u.pending && (
                    <Button size="sm" variant="primary" onClick={() => void approve(u)} className="mt-2 min-h-11">
                      {tr('reg.admin.approve')}
                    </Button>
                  )}
                </div>
                <IconButton label={tr('usr.edit', { username: u.username })} size="sm" onClick={() => setEditing(u)}>
                  <Pencil className="h-4 w-4" />
                </IconButton>
                <span title={self ? tr('usr.noDeleteSelf') : undefined}>
                  <IconButton label={self ? tr('usr.noDeleteSelf') : tr('usr.delete', { username: u.username })} size="sm" disabled={self} onClick={() => setDeleting(u)} className="hover:text-[#ff8f93]">
                    <Trash2 className="h-4 w-4" />
                  </IconButton>
                </span>
              </li>
            )
          })}
        </ul>
      )}

      {creating && <CreateUserDialog onClose={() => setCreating(false)} onCreated={refresh} />}
      {editing && <EditUserDialog user={editing} self={editing.id === me} onClose={() => setEditing(null)} onSaved={refresh} />}
      {deleting && (
        <ConfirmDialog
          title={tr('usr.deleteQ', { username: deleting.username })}
          tone="danger"
          confirmLabel={tr('usr.deleteConfirm')}
          message={tr('usr.deleteMsg')}
          onConfirm={async () => {
            await api.adminDeleteUser(deleting.id)
            useUi.getState().toast(tr('usr.deleted', { username: deleting.username }))
            refresh()
          }}
          onClose={() => setDeleting(null)}
        />
      )}
    </Card>
    </div>
  )
}
