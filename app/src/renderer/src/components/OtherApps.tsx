import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Copy, KeyRound, RotateCw, Trash2 } from 'lucide-react'
import type { AppPassword, AppPasswordList } from '../api/types'
import { ApiError, describeError } from '../api/errors'
import { api, useConnectivity, useSession } from '../services'
import { copyText } from '../lib/shareText'
import { useUi } from '../store/ui'
import { useT } from '../i18n'
import { formatRelative } from '../i18n/format'
import { Button, Field, InlineError, inputClass, useTick } from '../pages/admin/ui'
import { ConfirmDialog } from './ConfirmDialog'
import { Modal } from './Modal'
import { Spinner } from './common'

/** True when the connected server speaks OpenSubsonic and manages app passwords. */
export function useOtherAppsEnabled(): boolean {
  return useSession((s) => s.server?.capabilities?.openSubsonic === true)
}

function useCopy(): (text: string) => Promise<void> {
  const tr = useT()
  const toast = useUi((s) => s.toast)
  return async (text) => {
    try {
      await copyText(text)
      toast(tr('oa.copied'))
    } catch {
      toast(tr('share.copyFailed'), 'error')
    }
  }
}

function CopyRow({ label, value, copyLabel, disabled }: { label: string; value: string; copyLabel: string; disabled: boolean }): ReactNode {
  const copy = useCopy()
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <dt className="text-[13px] text-fg-muted">{label}</dt>
        <dd className="text-[15px] font-medium [overflow-wrap:anywhere] select-all">{value}</dd>
      </div>
      <dd className="shrink-0">
        <Button className="h-11 w-11 px-0!" aria-label={copyLabel} title={copyLabel} icon={<Copy />} disabled={disabled} onClick={() => void copy(value)} />
      </dd>
    </div>
  )
}

/** The password lives only in this dialog's state: closing it forgets it. */
function CreateDialog({ online, onCreated, onClose }: { online: boolean; onCreated: () => void; onClose: () => void }): ReactNode {
  const tr = useT()
  const copy = useCopy()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [password, setPassword] = useState<string | null>(null)
  const id = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const copyRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (password) copyRef.current?.focus()
  }, [password])

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (!name.trim() || busy || !online) return
    setBusy(true)
    setError(null)
    try {
      const created = await api.createAppPassword(name.trim())
      setPassword(created.password)
      onCreated()
    } catch (err) {
      setError(err instanceof ApiError && err.serverCode === 'limit_reached' ? tr('oa.limit') : describeError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={password ? tr('oa.readyTitle') : tr('oa.create')}
      description={password ? tr('oa.once') : undefined}
      dismissible={!busy}
      onClose={onClose}
      initialFocus={() => inputRef.current}
      footer={
        password ? (
          <>
            <Button className="min-h-11" onClick={onClose}>
              {tr('common.close')}
            </Button>
            <button
              ref={copyRef}
              type="button"
              onClick={() => void copy(password)}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-full bg-accent px-5 text-sm font-semibold text-ink-950 hover:brightness-110"
            >
              <Copy className="h-4 w-4" aria-hidden /> {tr('oa.copy')}
            </button>
          </>
        ) : (
          <>
            <Button className="min-h-11" disabled={busy} onClick={onClose}>
              {tr('common.cancel')}
            </Button>
            <Button type="submit" form={`${id}-form`} variant="primary" className="min-h-11" busy={busy} disabled={!name.trim() || !online}>
              {tr('oa.create')}
            </Button>
          </>
        )
      }
    >
      {password ? (
        <code className="block rounded-xl bg-white/[0.06] px-3 py-4 text-center font-mono text-xl font-semibold [overflow-wrap:anywhere] select-all sm:text-2xl">
          {password}
        </code>
      ) : (
        <form id={`${id}-form`} onSubmit={(e) => void submit(e)} noValidate>
          <Field label={tr('oa.name')} htmlFor={id}>
            <input
              id={id}
              ref={inputRef}
              className={inputClass}
              value={name}
              maxLength={60}
              autoComplete="off"
              placeholder={tr('oa.namePlaceholder')}
              disabled={busy}
              onChange={(e) => setName(e.currentTarget.value)}
            />
          </Field>
          <div className="mt-2 min-h-5">
            <InlineError message={error} />
          </div>
        </form>
      )}
    </Modal>
  )
}

/** Body of the Settings → Other apps section. */
export function OtherAppsSettings(): ReactNode {
  const tr = useT()
  const online = useConnectivity((s) => s.online)
  const now = useTick()
  const [data, setData] = useState<AppPasswordList | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [revoking, setRevoking] = useState<AppPassword | null>(null)
  // Only the newest request may write: an older, slower answer would bring back a revoked entry.
  const latest = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    const mine = ++latest.current
    setLoadError(null)
    try {
      const next = await api.appPasswords()
      if (mine === latest.current) setData(next)
    } catch (err) {
      if (mine === latest.current) setLoadError(describeError(err))
    }
  }, [])

  useEffect(() => {
    if (online) void load()
  }, [online, load])

  const ago = (iso: string): string => formatRelative(Math.max(0, (now - Date.parse(iso)) / 1000))
  const usage = (p: AppPassword): string => {
    if (!p.lastUsedAt) return tr('oa.neverUsed')
    const when = ago(p.lastUsedAt)
    return p.lastUsedBy ? tr('oa.usedBy', { when, app: p.lastUsedBy }) : tr('oa.used', { when })
  }

  const revoke = async (id: string): Promise<void> => {
    try {
      await api.revokeAppPassword(id)
    } catch (err) {
      // Already revoked elsewhere: what the user asked for is done.
      if (!(err instanceof ApiError && err.code === 'not_found')) throw err
    }
    setData((d) => d && { ...d, items: d.items.filter((p) => p.id !== id) })
    void load()
  }

  return (
    <div className="space-y-5">
      <p className="text-sm text-fg-muted">{tr('oa.intro')}</p>

      {data && (
        <dl className="space-y-3">
          <CopyRow label={tr('oa.server')} value={data.serverUrl} copyLabel={tr('oa.copyServer')} disabled={!online} />
          <CopyRow label={tr('oa.username')} value={data.username} copyLabel={tr('oa.copyUsername')} disabled={!online} />
        </dl>
      )}
      <p className="text-[15px] font-medium">{tr('oa.passwordHint')}</p>

      <Button icon={<KeyRound />} className="min-h-11" disabled={!online} onClick={() => setCreating(true)}>
        {tr('oa.create')}
      </Button>

      {loadError && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="min-w-0 text-sm text-fg-muted">
            {loadError}
          </p>
          <Button size="sm" icon={<RotateCw />} className="min-h-11" disabled={!online} onClick={() => void load()}>
            {tr('common.retry')}
          </Button>
        </div>
      )}

      {!data && !loadError && online && (
        <div className="flex py-2" aria-busy>
          <Spinner />
        </div>
      )}

      {data && data.items.length === 0 && <p className="text-sm text-fg-muted">{tr('oa.empty')}</p>}
      {data && data.items.length > 0 && (
        <ul aria-label={tr('oa.list')} className="divide-y divide-line rounded-xl bg-white/[0.03] px-4">
          {data.items.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold [overflow-wrap:anywhere]">{p.name}</p>
                <p className="text-[13px] text-fg-muted">{tr('oa.created', { when: ago(p.createdAt) })}</p>
                <p className="text-[13px] text-fg-muted [overflow-wrap:anywhere]">{usage(p)}</p>
              </div>
              <Button
                variant="danger"
                icon={<Trash2 />}
                className="min-h-11"
                aria-label={tr('oa.revokeLabel', { name: p.name })}
                disabled={!online}
                onClick={() => setRevoking(p)}
              >
                {tr('oa.revoke')}
              </Button>
            </li>
          ))}
        </ul>
      )}

      <p className="text-[13px] text-fg-muted">{tr('oa.accountNote')}</p>

      {creating && <CreateDialog online={online} onCreated={() => void load()} onClose={() => setCreating(false)} />}
      {revoking && (
        <ConfirmDialog
          title={tr('oa.revokeTitle', { name: revoking.name })}
          message={tr('oa.revokeBody')}
          confirmLabel={tr('oa.revoke')}
          tone="danger"
          onConfirm={() => revoke(revoking.id)}
          onClose={() => setRevoking(null)}
        />
      )}
    </div>
  )
}
