import { useState, type ReactNode } from 'react'
import { KeyRound } from 'lucide-react'
import { useSession } from '../services'
import { Logo, TitleBar } from '../components/Shell'
import { LanguageSelect } from '../components/LanguageSelect'
import { PasswordChangeForm } from '../components/PasswordChangeForm'
import { useT } from '../i18n'

/** Full-screen gate shown while the signed-in user still has an admin-set temporary password. */
export function ForcePasswordChange(): ReactNode {
  const tr = useT()
  const logout = useSession((s) => s.logout)
  const name = useSession((s) => s.session?.user.displayName || s.session?.user.username || '')
  const [leaving, setLeaving] = useState(false)

  return (
    <div className="flex h-full flex-col bg-ink-950">
      <TitleBar />
      <div className="absolute top-3 right-3 z-10 md:top-12">
        <LanguageSelect className="rounded-full border border-line bg-ink-850 px-3 py-1.5 text-xs text-fg-muted outline-none focus:border-accent/70" />
      </div>
      <div className="relative flex flex-1 items-start justify-center overflow-y-auto px-5 py-10 sm:items-center">
        <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
          <div className="absolute -top-40 left-1/2 h-[520px] w-[520px] -translate-x-1/2 rounded-full bg-accent/20 blur-[120px]" />
          <div className="absolute -bottom-40 left-1/4 h-[420px] w-[420px] rounded-full bg-[#7b5cff]/15 blur-[120px]" />
        </div>
        <div className="fade-up relative w-full max-w-sm" role="main">
          <div className="mb-6 flex flex-col items-center text-center">
            <Logo className="mb-4 h-12 w-12" />
            <h1 className="flex items-center gap-2 text-2xl font-extrabold tracking-tight">
              <KeyRound className="h-5 w-5 text-accent" aria-hidden /> {tr('pw.forceTitle')}
            </h1>
            <p className="mt-2 text-sm text-fg-muted">{tr('pw.forceBody', { name })}</p>
          </div>
          <PasswordChangeForm submitLabel={tr('pw.forceSubmit')} />
          <button
            type="button"
            disabled={leaving}
            onClick={() => {
              setLeaving(true)
              void logout().finally(() => setLeaving(false))
            }}
            className="mt-5 block w-full text-center text-sm text-fg-muted underline-offset-4 hover:text-fg hover:underline disabled:opacity-50"
          >
            {tr('set.signOut')}
          </button>
        </div>
      </div>
    </div>
  )
}
