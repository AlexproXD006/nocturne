import type { ReactNode } from 'react'
import { Lock } from 'lucide-react'
import type { SocialSettings } from '../api/types'
import { describeError } from '../api/errors'
import { api } from '../services'
import { FRIENDS, refreshFriends, useChatEnabled, useFriends } from '../hooks/useFriends'
import { useResource } from '../hooks/useResource'
import { resources } from '../lib/resource'
import { useUi } from '../store/ui'
import { getLocale, useT, type MessageKey } from '../i18n'
import { ErrorState, SectionHeader, Spinner } from '../components/common'
import { PersonAvatar } from '../components/people'
import { Page, PageTitle } from './Page'
import { Toggle } from './SettingsControls'

const KEY = `${FRIENDS}settings`
type Switch = 'showProfile' | 'showNow' | 'showTop' | 'showActivity'
const SWITCHES: { id: Switch; label: MessageKey; hint: MessageKey }[] = [
  { id: 'showProfile', label: 'priv.profile', hint: 'priv.profileHint' },
  { id: 'showNow', label: 'priv.now', hint: 'priv.nowHint' },
  { id: 'showTop', label: 'priv.top', hint: 'priv.topHint' },
  { id: 'showActivity', label: 'priv.activity', hint: 'priv.activityHint' }
]

/** Everything others can see of me, each thing by itself. Nobody sees anything until it is turned on here. */
export function PrivacyPage(): ReactNode {
  const tr = useT()
  const res = useResource<SocialSettings>(KEY, (s) => api.socialSettings(s))
  const blocked = useFriends().data?.blocked ?? []
  const chat = useChatEnabled()
  const s = res.data

  const save = async (ahead: Partial<SocialSettings>, run: () => Promise<SocialSettings>): Promise<void> => {
    const before = s!
    resources.mutate<SocialSettings>(KEY, (d) => ({ ...d, ...ahead }))
    try {
      const saved = await run()
      resources.mutate<SocialSettings>(KEY, () => saved)
    } catch (err) {
      resources.mutate<SocialSettings>(KEY, () => before)
      useUi.getState().toast(describeError(err), 'error')
    }
  }
  const unblock = async (id: string): Promise<void> => {
    try {
      await api.blockPerson(id, false)
    } catch (err) {
      useUi.getState().toast(describeError(err), 'error')
    } finally {
      refreshFriends()
    }
  }
  const until = s?.privateUntil ? new Intl.DateTimeFormat(getLocale(), { hour: '2-digit', minute: '2-digit' }).format(new Date(s.privateUntil)) : null

  return (
    <Page>
      <PageTitle>{tr('priv.title')}</PageTitle>
      <p className="mt-2 max-w-2xl text-[15px] text-fg-muted">{tr('priv.intro')}</p>
      {res.error && !s && <ErrorState message={res.error} onRetry={res.reload} />}
      {!s && !res.error && (
        <div className="flex justify-center py-20">
          <Spinner />
        </div>
      )}
      {s && (
        <div className="fade-up mt-6 max-w-2xl">
          <ul className="grid gap-2.5">
            {SWITCHES.map(({ id, label, hint }) => (
              <li key={id} className="flex items-center gap-5 rounded-[18px] bg-white/[0.07] px-5 py-4">
                <div className="min-w-0 flex-1">
                  <p className="text-base font-semibold">{tr(label)}</p>
                  <p className="mt-0.5 text-sm text-fg-muted">{tr(hint)}</p>
                </div>
                <Toggle checked={s[id]} label={tr(label)} onChange={(on) => void save({ [id]: on }, () => api.saveSocialSettings({ [id]: on }))} />
              </li>
            ))}
          </ul>
          {chat && <p className="mt-4 px-5 text-sm text-fg-muted">{tr('priv.chat')}</p>}
          <section className="mt-5 rounded-[18px] bg-accent/20 px-5 py-4">
            <div className="flex items-center gap-3.5">
              <Lock className="h-5 w-5 shrink-0" aria-hidden />
              <h2 className="min-w-0 flex-1 text-base font-semibold">{tr('priv.session')}</h2>
              <Toggle checked={until !== null} label={tr('priv.session')} onChange={(on) => void save({ privateUntil: on ? new Date(Date.now() + 6 * 3_600_000).toISOString() : null }, () => api.setPrivateSession(on))} />
            </div>
            <p className="mt-2 text-sm text-fg-muted">{until ? tr('priv.sessionOn', { time: until }) : tr('priv.sessionHint')}</p>
          </section>
          {blocked.length > 0 && (
            <section className="page-section">
              <SectionHeader title={tr('priv.blocked')} />
              <ul>
                {blocked.map((p) => (
                  <li key={p.id} className="flex min-h-16 items-center gap-3">
                    <PersonAvatar person={p} size={44} className="h-11 w-11 text-base" />
                    <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">{p.name}</span>
                    <button type="button" onClick={() => void unblock(p.id)} className="btn btn-quiet">
                      {tr('priv.unblock')}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </Page>
  )
}
