import { useEffect, useId, useState, type ReactNode } from 'react'
import { Check, ChevronDown, Download, LogOut, MessageSquare, RotateCw, ShieldAlert, ShieldCheck, Smartphone, SlidersHorizontal } from 'lucide-react'
import { platform, useSession } from '../services'
import { isAdmin } from '../store/session'
import { useNav, type SettingsTab } from '../store/nav'
import { Tabs, panelDomId, tabDomId } from '../components/Tabs'
import { useUi } from '../store/ui'
import { PasswordChangeForm } from '../components/PasswordChangeForm'
import { AvatarSettings } from '../components/AvatarSettings'
import { EmailSettings } from '../components/EmailSettings'
import { ACCENTS, THEMES, VISUALIZERS, accentRgb, prefersReducedMotion, useSettings, type AccentId, type AccentPresetId, type MotionPref, type ThemeId } from '../store/settings'
import { useUpdates } from '../store/updates'
import { isClearTheme } from '../lib/clearGlass'
import { sendDiagnosticLog } from '../lib/sendDiagnostics'
import { ExternalLink, cx } from '../components/common'
import { Logo } from '../components/Shell'
import { LanguageSelect } from '../components/LanguageSelect'
import { Page, PageTitle } from './Page'
import { ShortcutList } from '../components/Shortcuts'
import { SpotifySettings, useSpotifyImportEnabled } from '../components/Spotify'
import { ListenBrainzSettings, useListenBrainzEnabled } from '../components/ListenBrainz'
import { PushSettings, usePushEnabled } from '../components/PushSettings'
import { OtherAppsSettings, useOtherAppsEnabled } from '../components/OtherApps'
import { onIos } from '../lib/ios'
import { useSongScopeEnabled } from '../hooks/useSongScopeEnabled'
import { useFeedbackEnabled } from '../hooks/useMailbox'
import { useFeedback } from '../store/feedback'
import { isPrerelease } from '../lib/version'
import { Row, Segmented, Toggle } from './SettingsControls'
import { AdaptiveSettingsPanel } from './AdaptiveSettings'
import { ClearGlassPanel } from './ClearGlassSettings'
import { ThemePicker } from './ThemePicker'
import { OfflineSettingsRows } from './OfflineSettings'
import { LibrarySettingsRows } from './LibrarySettings'
import { useT, type MessageKey } from '../i18n'

function FeedbackSection(): ReactNode {
  const tr = useT()
  const always = useSettings((s) => s.errorReports)
  const update = useSettings((s) => s.update)
  const id = useId()
  return (
    <Section title={tr('fb.title')}>
      <Row label={tr('fb.row')} hint={tr('fb.rowHint')}>
        <button type="button" onClick={() => useFeedback.getState().write('idea')} className="btn btn-quiet">
          <MessageSquare className="h-4 w-4" /> {tr('fb.write')}
        </button>
      </Row>
      <Row label={tr('fb.auto')} hint={tr('fb.autoHint')} htmlFor={id}>
        <Toggle id={id} label={tr('fb.auto')} checked={always} onChange={(errorReports) => update({ errorReports })} />
      </Row>
    </Section>
  )
}

/** For servers without a mailbox. */
function DiagnosticsSection(): ReactNode {
  const tr = useT()
  const [busy, setBusy] = useState(false)
  return (
    <Section title={tr('set.diag')}>
      <Row label={tr('set.diagRow')} hint={tr('set.diagHint')}>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            void sendDiagnosticLog(tr('set.diagSent'), tr('set.diagFailed')).finally(() => setBusy(false))
          }}
          className="no-drag btn btn-quiet"
        >
          {tr('set.diagSend')}
        </button>
      </Row>
    </Section>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return (
    <section className="g-card fade-up mb-4 bg-white/[0.055] p-5 md:px-6">
      <h2 className="mb-4 text-lg font-bold tracking-tight">{title}</h2>
      <div className="space-y-5">{children}</div>
    </section>
  )
}

const PREFIX = 'settings'
const TABS: { id: SettingsTab; label: MessageKey }[] = [
  { id: 'playback', label: 'set.playback' },
  { id: 'look', label: 'set.visuals' },
  { id: 'offline', label: 'set.tab.offline' },
  { id: 'account', label: 'set.account' },
  { id: 'connect', label: 'set.tab.connect' },
  { id: 'help', label: 'set.tab.help' }
]

const MOTION: { id: MotionPref; label: MessageKey }[] = [
  { id: 'system', label: 'set.motion.system' },
  { id: 'reduced', label: 'set.motion.reduced' },
  { id: 'full', label: 'set.motion.full' }
]

function AccentPicker({ value, onChange }: { value: AccentId; onChange: (id: AccentId) => void }): ReactNode {
  const tr = useT()
  return (
    <div role="radiogroup" aria-label={tr('set.accent')} className="flex flex-wrap items-center gap-2.5">
      <button
        type="button"
        role="radio"
        aria-checked={value === 'adaptive'}
        aria-label={tr('set.accentAdaptiveLabel')} title={tr('set.accentAdaptiveTitle')}
        onClick={() => onChange('adaptive')}
        className={cx(
          'flex h-9 items-center gap-2 rounded-full bg-white/[0.06] pl-1.5 pr-3.5 text-[13px] font-semibold ring-offset-2 ring-offset-ink-900 transition-shadow',
          value === 'adaptive' ? 'ring-2 ring-accent' : 'ring-1 ring-inset ring-white/15 hover:ring-white/30'
        )}
      >
        <span
          aria-hidden
          className="flex h-6 w-6 items-center justify-center rounded-full"
          style={{ background: 'conic-gradient(from 0deg, #ff7a5c, #fabd2f, #4ade80, #7aa2f7, #bd93f9, #ff79c6, #ff7a5c)' }}
        >
          {value === 'adaptive' && <Check className="h-3.5 w-3.5 text-ink-950" strokeWidth={3} />}
        </span>
        {tr('accent.adaptive')}
      </button>
      {(Object.keys(ACCENTS) as AccentPresetId[]).map((id) => {
        const { labelKey, rgb } = ACCENTS[id]
        const label = tr(labelKey)
        const selected = value === id
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={label}
            title={label}
            onClick={() => onChange(id)}
            className={cx(
              'flex h-9 w-9 items-center justify-center rounded-full ring-offset-2 ring-offset-ink-900 transition-shadow',
              selected ? 'ring-2 ring-accent' : 'ring-1 ring-inset ring-white/15 hover:ring-white/30'
            )}
            style={{ background: `rgb(${rgb})` }}
          >
            {selected && <Check className="h-4 w-4 text-ink-950" strokeWidth={3} />}
          </button>
        )
      })}
    </div>
  )
}

function SecurityStatus(): ReactNode {
  const tr = useT()
  const [state, setState] = useState<'checking' | 'secure' | 'weak'>('checking')
  useEffect(() => {
    let alive = true
    platform
      .secureAtRest()
      .then((ok) => alive && setState(ok ? 'secure' : 'weak'))
      .catch(() => alive && setState('weak'))
    return () => {
      alive = false
    }
  }, [])
  if (state === 'checking') return <p className="text-sm text-fg-muted">{tr('set.checkingStorage')}</p>
  const secure = state === 'secure'
  const Icon = secure ? ShieldCheck : ShieldAlert
  return (
    <div className={cx('flex items-start gap-3 rounded-[14px] p-3.5 text-sm', secure ? 'bg-white/[0.04]' : 'bg-[#3a2a1d] text-[#ffe2c2]')}>
      <Icon className={cx('mt-0.5 h-5 w-5 shrink-0', secure ? 'text-accent' : 'text-[#ffb870]')} />
      <p>
        {secure
          ? tr('set.secure') : tr('set.weak')}
      </p>
    </div>
  )
}

function UpdatesSection(): ReactNode {
  const tr = useT()
  const available = useUpdates((s) => s.available)
  const latest = useUpdates((s) => s.latest)
  const downloadUrl = useUpdates((s) => s.downloadUrl)
  const checking = useUpdates((s) => s.checking)
  const checked = useUpdates((s) => s.checked)
  const check = useUpdates((s) => s.check)

  return (
    <Section title={tr('set.updates')}>
      <Row
        label={tr('set.appVersion')}
        hint={
          isPrerelease(__APP_VERSION__)
            ? tr('set.runningBeta', { version: __APP_VERSION__ })
            : tr('set.running', { version: __APP_VERSION__ })
        }
      >
        {available && downloadUrl ? (
          <button
            type="button"
            onClick={() => void platform.openExternal(downloadUrl)}
            className="btn btn-main"
          >
            <Download className="h-4 w-4" /> {tr('set.updateNow')}
          </button>
        ) : (
          <button
            type="button"
            disabled={checking}
            onClick={() => void check()}
            className="btn btn-quiet"
          >
            <RotateCw className={cx('h-4 w-4', checking && 'animate-spin')} /> {checking ? tr('set.checking') : tr('set.checkUpdates')}
          </button>
        )}
      </Row>
      {checked && !checking && (
        <p className="text-sm text-fg-muted">
          {available && latest ? tr('set.updateAvailable', { version: latest.version }) : tr('set.upToDate')}
        </p>
      )}
    </Section>
  )
}

export function SettingsPage(): ReactNode {
  const tr = useT()
  const { crossfade, visualizer, motion, lyrics, theme, accent, autoplay, levelling, automix, clear, update } = useSettings()
  const session = useSession((s) => s.session)
  const server = useSession((s) => s.server)
  const lastServerUrl = useSession((s) => s.lastServerUrl)
  const logout = useSession((s) => s.logout)
  const admin = useSession(isAdmin)
  const spotify = useSpotifyImportEnabled()
  const sound = useSession((s) => s.server?.capabilities?.sound === true)
  const listenbrainz = useListenBrainzEnabled()
  const otherApps = useOtherAppsEnabled()
  const push = usePushEnabled()
  const ownLibrary = useSongScopeEnabled()
  const feedback = useFeedbackEnabled()
  const go = useNav((s) => s.go)
  const [signingOut, setSigningOut] = useState(false)
  const fadeId = useId()
  const langId = useId()
  const connects = spotify || listenbrainz || otherApps || platform.hostedOrigin !== null
  const tabs = TABS.filter((x) => x.id !== 'connect' || connects).map((x) => ({ id: x.id, label: tr(x.label) }))
  const asked = useNav((s) => (s.route.name === 'settings' ? s.route.tab : undefined))
  const replace = useNav((s) => s.replace)
  const tab = tabs.find((x) => x.id === asked)?.id ?? 'playback'
  const serverUrl = session?.serverUrl || lastServerUrl
  // With scheme 'system' the card that matches the device's current look is the highlighted one.
  const clearCardScheme = clear.scheme === 'system' ? (typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : clear.scheme

  return (
    <Page>
      <PageTitle>{tr('set.title')}</PageTitle>
      <div className="mt-4 mb-5">
        <Tabs tabs={tabs} value={tab} onChange={(id) => replace({ name: 'settings', tab: id })} label={tr('set.title')} idPrefix={PREFIX} />
      </div>
      <div role="tabpanel" id={panelDomId(PREFIX)} aria-labelledby={tabDomId(PREFIX, tab)} tabIndex={-1} className="max-w-5xl outline-none">
        {tab === 'playback' && (
          <>
          <Section title={tr('set.playback')}>
            {sound && !onIos() && (
              <>
                <Row label={tr('set.levelling')} hint={tr('set.levellingHint')}>
                  <Toggle label={tr('set.levelling')} checked={levelling} onChange={(v) => update({ levelling: v })} />
                </Row>
                <Row label={tr('set.automix')} hint={tr('set.automixHint')}>
                  <Toggle label={tr('set.automix')} checked={automix} onChange={(v) => update({ automix: v })} />
                </Row>
              </>
            )}
            {!platform.nativePlayer && !onIos() && (
            <Row
              label={tr('set.crossfade')}
              htmlFor={fadeId}
              hint={crossfade === 0 ? tr('set.gapless') : tr('set.overlap', { count: crossfade })}
            >
              <div className="flex items-center gap-3">
                <input
                  id={fadeId}
                  type="range"
                  className="range w-44 sm:w-52"
                  min={0}
                  max={12}
                  step={1}
                  value={crossfade}
                  aria-valuetext={crossfade === 0 ? tr('set.gaplessShort') : tr('set.seconds', { count: crossfade })}
                  style={{ ['--fill' as string]: `${(crossfade / 12) * 100}%` }}
                  onChange={(e) => update({ crossfade: Number(e.currentTarget.value) })}
                />
                <span className="min-w-16 shrink-0 text-right text-sm whitespace-nowrap text-fg-muted tabular-nums">{crossfade === 0 ? tr('set.gaplessShort') : `${crossfade} s`}</span>
              </div>
            </Row>
            )}
            <Row label={tr('set.autoplay')} hint={tr('set.autoplayHint')}>
              <Toggle label={tr('set.autoplay')} checked={autoplay} onChange={(v) => update({ autoplay: v })} />
            </Row>
          </Section>

          <Section title={tr('set.eq')}>
            <Row label={tr('set.eq')} hint={tr('set.eqHint')}>
              <button
                type="button"
                onClick={() => go({ name: 'equalizer' })}
                className="btn btn-quiet"
              >
                <SlidersHorizontal className="h-4 w-4" /> {tr('set.eqOpen')}
              </button>
            </Row>
          </Section>

          <Section title={tr('set.lyrics')}>
            <Row label={tr('set.showLyrics')} hint={tr('set.showLyricsHint')}>
              <Toggle label={tr('set.showLyrics')} checked={lyrics} onChange={(v) => update({ lyrics: v })} />
            </Row>
          </Section>
          </>
        )}
        {tab === 'look' && (
          <>
          <Section title={tr('set.visuals')}>
            <div className="py-3">
              <p className="text-[15px] font-medium">{tr('set.theme')}</p>
              <p className="mt-0.5 mb-3 text-[13px] text-fg-muted">{tr('set.themeHint')}</p>
              <ThemePicker
                value={theme}
                clearScheme={clearCardScheme}
                accentRgb={accentRgb(accent) ?? ACCENTS.coral.rgb}
                onChange={(id) => update({ theme: id })}
                onPickClear={(scheme) => update({ theme: 'clear', clear: { ...clear, scheme } })}
              />
            </div>
            {isClearTheme(theme) && <ClearGlassPanel />}
            {theme === 'adaptive' ? (
              <>
                <Row
                  label={tr('set.accent')} hint={tr('set.accentAdaptiveHint')}
                />
                <AdaptiveSettingsPanel />
              </>
            ) : (
              <Row label={tr('set.accent')} hint={isClearTheme(theme) ? tr('cg.accentHint') : tr('set.accentHint')}>
                <AccentPicker value={accent} onChange={(id) => update({ accent: id })} />
              </Row>
            )}
            <Row label={tr('set.visualizer')} hint={tr('set.visualizerHint')}>
              <Segmented label={tr('set.visualizer')} value={visualizer} options={VISUALIZERS.map((o) => ({ id: o.id, label: tr(o.labelKey) }))} onChange={(v) => update({ visualizer: v })} />
            </Row>
            <Row label={tr('set.motion')} hint={tr('set.motionHint')}>
              <Segmented label={tr('set.motion')} value={motion} options={MOTION.map((o) => ({ id: o.id, label: tr(o.label) }))} onChange={(v) => update({ motion: v })} />
            </Row>
          </Section>

          <Section title={tr('set.language')}>
            <Row label={tr('set.languageRow')} hint={tr('set.languageHint')} htmlFor={langId}>
              <LanguageSelect id={langId} className="input !w-auto" />
            </Row>
          </Section>
          </>
        )}
        {tab === 'offline' && (
          <>
          <Section title={tr('set.offline')}>
            <OfflineSettingsRows />
          </Section>
          </>
        )}
        {tab === 'account' && (
          <>
          <Section title={tr('set.account')}>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2 text-sm">
              <dt className="text-fg-muted">{tr('set.signedInAs')}</dt>
              <dd className="truncate font-medium">{session?.user.displayName || session?.user.username || '—'}</dd>
              <dt className="text-fg-muted">{tr('set.server')}</dt>
              <dd className="truncate font-medium">{serverUrl || '—'}</dd>
              {server && (
                <>
                  <dt className="text-fg-muted">{tr('set.serverSoftware')}</dt>
                  <dd className="truncate font-medium">
                    {server.name} <span className="text-fg-muted">v{server.version}</span>
                  </dd>
                </>
              )}
            </dl>
            <AvatarSettings />
            {ownLibrary && <LibrarySettingsRows />}
            <EmailSettings />
            <details className="group inset-box">
              <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 text-[15px] font-medium [&::-webkit-details-marker]:hidden">
                {tr('pw.change')}
                <ChevronDown className="h-5 w-5 text-fg-muted transition-transform group-open:rotate-180" />
              </summary>
              <div className="mt-4 max-w-sm">
                <PasswordChangeForm onDone={() => useUi.getState().toast(tr('pw.changed'))} />
              </div>
            </details>
            <button
              type="button"
              disabled={signingOut}
              onClick={() => {
                setSigningOut(true)
                void logout().finally(() => setSigningOut(false))
              }}
              className="btn btn-quiet"
            >
              <LogOut className="h-4 w-4" /> {tr('set.signOut')}
            </button>
          </Section>

          {push && (
            <Section title={tr('push.title')}>
              <PushSettings />
            </Section>
          )}

          <Section title={tr('set.security')}>
            <SecurityStatus />
          </Section>

          {admin && (
            <Section title={tr('set.admin')}> <Row label={tr('set.adminRow')} hint={tr('set.adminHint')}>
                <button
                  type="button"
                  onClick={() => go({ name: 'admin' })}
                  className="btn btn-quiet"
                >
                  <ShieldCheck className="h-4 w-4" /> {tr('set.openAdmin')}
                </button>
              </Row>
            </Section>
          )}
          </>
        )}
        {tab === 'connect' && (
          <>
          {(spotify || listenbrainz) && (
            <Section title={tr('set.integrations')}>
              {spotify && (
                <div>
                  <h3 className="mb-3 text-[15px] font-semibold">Spotify</h3>
                  <SpotifySettings />
                </div>
              )}
              {listenbrainz && (
                <div>
                  <h3 className="mb-3 text-[15px] font-semibold">ListenBrainz</h3>
                  <ListenBrainzSettings />
                </div>
              )}
            </Section>
          )}

          {otherApps && (
            <Section title={tr('set.otherApps')}>
              <OtherAppsSettings />
            </Section>
          )}

          {platform.hostedOrigin && (
            <Section title={tr('set.apps')}> <Row label={tr('set.appsRow')} hint={tr('set.appsHint')}>
                <a
                  href="/descargar"
                  className="btn btn-quiet"
                >
                  <Smartphone className="h-4 w-4" /> {tr('set.getApps')}
                </a>
              </Row>
            </Section>
          )}
          </>
        )}
        {tab === 'help' && (
          <>
          {feedback ? <FeedbackSection /> : platform.kind === 'android' && <DiagnosticsSection />}

          <Section title={tr('set.shortcuts')}>
            <ShortcutList />
          </Section>

          {!platform.hostedOrigin && <UpdatesSection />}

          <Section title={tr('set.about')}>
            <div className="flex items-center gap-4">
              <Logo className="h-14 w-14" />
              <div className="text-sm">
                <p className="font-semibold">Nocturne</p>
                <p className="flex items-center gap-2 text-fg-muted tabular-nums">
                  {tr('set.version', { version: __APP_VERSION__ })}
                  {isPrerelease(__APP_VERSION__) && (
                    <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-bold tracking-wider text-accent">{tr('set.beta')}</span>
                  )}
                </p>
              </div>
            </div>
            <p className="text-sm text-fg-muted">
              {tr('set.lyricsBy', { source: '\u0000' }).split('\u0000').flatMap((part, i) => (i === 0 ? [part] : [<ExternalLink key="l" href="https://lrclib.net">LRCLIB</ExternalLink>, part]))}
            </p>
            <p className="text-sm text-fg-muted" data-testid="stems-credits">
              {tr('set.stemsBy')}{' '}
              <ExternalLink href="https://huggingface.co/KimberleyJSN/melbandroformer">Mel-Band RoFormer</ExternalLink> (Kimberley Jensen,{' '}
              <ExternalLink href="https://github.com/lucidrains/BS-RoFormer">lucidrains</ExternalLink>) ·{' '}
              <ExternalLink href="https://github.com/facebookresearch/demucs">Demucs</ExternalLink> (Meta AI)
            </p>
            <p className="text-sm text-fg-muted">
              {tr('set.glassBy')} <ExternalLink href="https://github.com/gelenmedya/rustyfiles">RustyFiles</ExternalLink> (© 2026 Özer Güzel, MIT) ·{' '}
              <ExternalLink href="https://github.com/tomacco/amazing-glass">amazing-glass</ExternalLink> (© 2026 Ivan Tomac, MIT)
            </p>
          </Section>
          </>
        )}
      </div>
    </Page>
  )
}
