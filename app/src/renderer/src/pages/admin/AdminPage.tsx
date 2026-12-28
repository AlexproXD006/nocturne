import type { ReactNode } from 'react'
import { Archive, Database, FileText, FileUp, History, Inbox, LayoutDashboard, ListChecks, Plus, Sparkles, Users } from 'lucide-react'
import { useSession } from '../../services'
import { isAdmin } from '../../store/session'
import { useNav, type AdminTab } from '../../store/nav'
import { ErrorState } from '../../components/common'
import { Tabs, panelDomId, tabDomId, type TabDef } from '../../components/Tabs'
import { Page } from '../Page'
import { useSongScopeEnabled } from '../../hooks/useSongScopeEnabled'
import { useReviewCount, useUploadsKnown } from '../../hooks/useUploads'
import { useMailboxCount } from '../../hooks/useMailbox'
import { ActivityTab } from './ActivityTab'
import { AddMusicTab } from './AddMusicTab'
import { BackupsTab } from './BackupsTab'
import { CleanupTab } from './CleanupTab'
import { DiagnosticsTab } from './DiagnosticsTab'
import { JobsTab } from './JobsTab'
import { LibraryTab } from './LibraryTab'
import { LyricsTab } from './LyricsTab'
import { OverviewTab } from './OverviewTab'
import { UploadsTab } from './UploadsTab'
import { UsersTab } from './UsersTab'
import { useJobs } from './useJobs'
import { useT, type MessageKey } from '../../i18n'

const TABS: (Omit<TabDef<AdminTab>, 'label'> & { label: MessageKey })[] = [
  { id: 'overview', label: 'adm.tab.overview', icon: <LayoutDashboard /> },
  { id: 'add', label: 'adm.tab.add', icon: <Plus /> },
  { id: 'jobs', label: 'adm.tab.jobs', icon: <ListChecks /> },
  { id: 'library', label: 'adm.tab.library', icon: <Database /> },
  { id: 'uploads', label: 'adm.tab.uploads', icon: <FileUp /> },
  { id: 'activity', label: 'adm.tab.activity', icon: <History /> },
  { id: 'cleanup', label: 'adm.tab.cleanup', icon: <Sparkles /> },
  { id: 'lyrics', label: 'adm.tab.lyrics', icon: <FileText /> },
  { id: 'users', label: 'adm.tab.users', icon: <Users /> },
  { id: 'backups', label: 'adm.tab.backups', icon: <Archive /> },
  { id: 'diagnostics', label: 'adm.tab.diagnostics', icon: <Inbox /> }
]
const PREFIX = 'admin'

function JobsBadge(): ReactNode {
  const tr = useT()
  const { active } = useJobs()
  if (active.length === 0) return null
  return (
    <span className="rounded-full bg-accent px-2 py-0.5 text-[11px] font-bold text-ink-950 tabular-nums" aria-label={tr('adm.activeJobs', { count: active.length })}>
      {active.length}
    </span>
  )
}

export function AdminPage(): ReactNode {
  const tr = useT()
  const allowed = useSession(isAdmin)
  const server = useSession((s) => s.server)
  const cleanup = useSession((s) => s.server?.capabilities?.cleanup === true)
  const songLog = useSongScopeEnabled()
  const uploads = useUploadsKnown()
  const reviews = useReviewCount()
  const mail = useMailboxCount()
  const route = useNav((s) => s.route)
  const replace = useNav((s) => s.replace)

  if (!allowed) {
    return (
      <Page>
        <ErrorState message={tr('adm.noAccess')} />
      </Page>
    )
  }

  const requested = route.name === 'admin' ? route.tab : undefined
  const tabs = TABS.filter((t) => (t.id !== 'cleanup' || cleanup) && (t.id !== 'activity' || songLog) && (t.id !== 'uploads' || uploads))
  const tab: AdminTab = tabs.find((t) => t.id === requested)?.id ?? 'overview'
  const select = (t: AdminTab): void => replace({ name: 'admin', tab: t })

  return (
    <Page>
      <header className="fade-up mb-4 flex min-h-12 flex-wrap items-baseline gap-x-4 gap-y-1">
        <h1 className="title-page">{tr('adm.title')}</h1>
        {server && (
          <p className="text-sm text-fg-muted">
            {server.name} <span className="text-fg-subtle tabular-nums">v{server.version}</span>
          </p>
        )}
      </header>
      <div className="mb-5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <Tabs tabs={tabs.map((x) => ({ ...x, label: x.id === 'uploads' && reviews > 0 ? tr('adm.tab.uploadsCount', { count: reviews }) : x.id === 'diagnostics' && mail > 0 ? tr('adm.tab.mailCount', { count: mail }) : tr(x.label) }))} value={tab} onChange={select} label={tr('adm.sections')} idPrefix={PREFIX} />
        </div>
        <JobsBadge />
      </div>
      <div role="tabpanel" id={panelDomId(PREFIX)} aria-labelledby={tabDomId(PREFIX, tab)} tabIndex={-1} className="outline-none">
        {tab === 'overview' && <OverviewTab onNavigate={select} />}
        {tab === 'add' && <AddMusicTab />}
        {tab === 'jobs' && <JobsTab />}
        {tab === 'library' && <LibraryTab />}
        {tab === 'uploads' && <UploadsTab />}
        {tab === 'activity' && <ActivityTab />}
        {tab === 'cleanup' && <CleanupTab />}
        {tab === 'lyrics' && <LyricsTab />}
        {tab === 'users' && <UsersTab />}
        {tab === 'backups' && <BackupsTab />}
        {tab === 'diagnostics' && <DiagnosticsTab />}
      </div>
    </Page>
  )
}
