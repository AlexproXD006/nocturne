import { useRef, useState, type ReactNode } from 'react'
import { useSession } from '../services'
import { describeError } from '../api/errors'
import { avatarFromFile } from '../lib/avatarImage'
import { useUi } from '../store/ui'
import { useT } from '../i18n'
import { Spinner } from './common'
import { UserAvatar } from './UserAvatar'

/** Settings → Account: the profile photo, kept on the server. Hidden on servers without support. */
export function AvatarSettings(): ReactNode {
  const tr = useT()
  const user = useSession((s) => s.session?.user)
  const updateAvatar = useSession((s) => s.updateAvatar)
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!user?.avatar) return null
  const has = user.avatar.length > 0

  const save = async (file: File | null): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      let photo: Blob | null = null
      if (file) {
        try {
          photo = await avatarFromFile(file)
        } catch {
          setError(tr('av.badImage'))
          return
        }
      }
      await updateAvatar(photo)
      useUi.getState().toast(tr(photo ? 'av.saved' : 'av.removed'))
    } catch (err) {
      setError(describeError(err))
    } finally {
      setBusy(false)
    }
  }

  const button = 'inline-flex h-11 items-center justify-center rounded-full px-4 text-sm font-semibold transition active:scale-[0.97] disabled:opacity-50'
  return (
    <div className="flex items-center gap-4 rounded-[14px] bg-white/[0.03] px-4 py-3">
      <UserAvatar user={user} size={64} className="h-16 w-16 text-2xl" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold">{tr('av.title')}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={() => input.current?.click()} className={`${button} bg-white/[0.08] text-fg hover:bg-white/[0.14]`}>
            {busy ? <Spinner className="h-4 w-4" /> : tr(has ? 'av.change' : 'av.add')}
          </button>
          {has && (
            <button type="button" disabled={busy} onClick={() => void save(null)} className={`${button} text-fg-muted hover:text-fg`}>
              {tr('av.remove')}
            </button>
          )}
        </div>
        {error && <p role="alert" className="mt-2 text-sm text-[#ff9b9b]">{error}</p>}
      </div>
      <input
        ref={input}
        type="file"
        accept="image/*"
        aria-label={tr('av.title')}
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0]
          e.target.value = '' // picking the same file again must fire too
          if (file) void save(file)
        }}
      />
    </div>
  )
}
