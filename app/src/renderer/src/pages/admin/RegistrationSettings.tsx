import { useEffect, useState, type ReactNode } from 'react'
import { api } from '../../services'
import { describeError } from '../../api/errors'
import type { RegistrationMode } from '../../api/types'
import { useUi } from '../../store/ui'
import { useT } from '../../i18n'
import { Card, InlineError, Segmented } from './ui'

/** Who may create an account. Hidden on servers without sign-up. */
export function RegistrationSettings(): ReactNode {
  const tr = useT()
  const [mode, setMode] = useState<RegistrationMode | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const ctl = new AbortController()
    api.adminSettings(ctl.signal).then((s) => setMode(s.registration ?? null), () => undefined)
    return () => ctl.abort()
  }, [])
  if (mode === null) return null

  const change = async (next: RegistrationMode): Promise<void> => {
    if (next === mode) return
    const before = mode
    setMode(next)
    setError(null)
    try {
      setMode((await api.adminUpdateSettings({ registration: next })).registration ?? next)
      useUi.getState().toast(tr('reg.admin.saved'))
    } catch (err) {
      setMode(before)
      setError(describeError(err))
    }
  }

  return (
    <Card id="registration-title" title={tr('reg.admin.title')}>
      <Segmented
        label={tr('reg.admin.title')}
        value={mode}
        onChange={(m) => void change(m)}
        options={[{ id: 'closed', label: tr('reg.admin.closed') }, { id: 'approval', label: tr('reg.admin.approval') }, { id: 'open', label: tr('reg.admin.open') }]}
      />
      <p className="mt-3 text-[13px] text-fg-muted">{tr(`reg.admin.${mode}Hint`)}</p>
      {mode !== 'closed' && <p className="mt-2 text-[13px] text-fg-muted">{tr('reg.admin.limits')}</p>}
      <InlineError message={error} />
    </Card>
  )
}
