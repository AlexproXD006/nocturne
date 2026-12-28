import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { DiagnosticReport } from '@/api/types'
import { ApiError } from '@/api/errors'
import { platform, useSession } from '@/services'
import { resources } from '@/lib/resource'
import { createWebDiagnostics, installJsErrorHooks, recordProblem } from '@/platform/diagnostics'
import { useFeedback } from '@/store/feedback'
import { useSettings } from '@/store/settings'
import { useUi } from '@/store/ui'
import { CrashReportPrompt } from '@/components/CrashReportPrompt'
import { FeedbackDialog } from '@/components/FeedbackDialog'
import { DiagnosticsTab } from '@/pages/admin/DiagnosticsTab'

const h = vi.hoisted(() => ({
  api: {
    sendFeedback: vi.fn(),
    sendDiagnostic: vi.fn(),
    adminDiagnostics: vi.fn(),
    adminMarkDiagnostic: vi.fn(),
    adminDeleteDiagnostic: vi.fn(),
    adminDeleteDoneDiagnostics: vi.fn()
  }
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const { createWebDiagnostics } = await import('@/platform/diagnostics')
  const useSession = create(() => ({ status: 'signedIn', session: { user: { id: 'me', username: 'demo', role: 'admin' } }, server: null as unknown }))
  return { api: h.api, autoDeviceName: () => 'PC (Windows)', platform: { kind: 'web', diagnostics: createWebDiagnostics({ version: '2.2.0', os: 'Windows', device: 'PC' }) }, useSession }
})

const diag = platform.diagnostics!
const toasts = (): string[] => useUi.getState().toasts.map((t) => t.message)
const report = (id: string, over: Partial<DiagnosticReport> = {}): DiagnosticReport => ({
  id, userId: 'u', username: 'ana', createdAt: '2026-12-28T10:00:00Z', occurredAt: null, lastAt: '2026-12-28T10:00:00Z',
  source: 'crash', kind: 'js', version: '2.2.0', os: 'Windows', device: 'PC', body: `Error ${id}`, message: '', count: 1, done: false, ...over
})

beforeEach(async () => {
  Object.values(h.api).forEach((f) => f.mockReset().mockResolvedValue(undefined))
  localStorage.clear()
  resources.clear()
  useUi.setState({ toasts: [] })
  useFeedback.getState().close()
  useSettings.getState().update({ errorReports: false })
  useSession.setState({ server: { name: 'x', version: '2', apiVersion: 1, capabilities: { feedback: true } } } as never)
})

describe('writing to the administrators', () => {
  it('sends a suggestion without technical data', async () => {
    await recordProblem(diag, 'TypeError: x', 'at a')
    render(<FeedbackDialog />)
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => useFeedback.getState().write('idea'))
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    await userEvent.type(screen.getByLabelText('What would you like Nocturne to do?'), 'A sleep timer')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    const sent = h.api.sendFeedback.mock.calls[0]![0]
    expect(sent).toMatchObject({ type: 'idea', message: 'A sleep timer', device: 'PC (Windows)' })
    expect(sent).not.toHaveProperty('log')
    expect(toasts()).toEqual(['Sent. Thank you!'])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('attaches the last errors to a problem, unless told not to', async () => {
    await recordProblem(diag, 'TypeError: x', 'at a')
    render(<FeedbackDialog />)
    for (const attached of [true, false]) {
      act(() => useFeedback.getState().write('bug'))
      if (!attached) await userEvent.click(screen.getByRole('checkbox'))
      await userEvent.type(screen.getByLabelText('What were you doing, and what happened?'), 'It stopped')
      await userEvent.click(screen.getByRole('button', { name: 'Send' }))
      const { log } = h.api.sendFeedback.mock.lastCall![0]
      if (attached) expect(log).toContain('TypeError: x\nat a')
      else expect(log).toBeUndefined()
    }
  })

  it('keeps what was written when it cannot be sent', async () => {
    h.api.sendFeedback.mockRejectedValue(new ApiError('network', 'No connection'))
    render(<FeedbackDialog />)
    act(() => useFeedback.getState().write('idea'))
    await userEvent.type(screen.getByRole('textbox'), 'A sleep timer')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(screen.getByRole('alert')).toHaveTextContent('No connection')
    expect(screen.getByRole('textbox')).toHaveValue('A sleep timer')
  })
})

describe('errors noticed by the app', () => {
  it('asks once a day, and can be told not to ask again', async () => {
    await recordProblem(diag, 'TypeError: x', 'at a')
    const first = render(<CrashReportPrompt />)
    expect(await screen.findByText('Nocturne noticed an error')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('checkbox', { name: 'Always send them without asking' }))
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(h.api.sendDiagnostic).toHaveBeenCalledWith(expect.objectContaining({ source: 'crash', kind: 'js', android: 'Windows', trace: 'TypeError: x\nat a' }))
    expect(useSettings.getState().errorReports).toBe(true)
    expect(await diag.pending()).toEqual([])
    first.unmount()
    useSettings.getState().update({ errorReports: false })
    await recordProblem(diag, 'TypeError: y', 'at b')
    render(<CrashReportPrompt />)
    await act(async () => undefined)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('sends them as they happen when allowed, and keeps those that cannot go', async () => {
    useSettings.getState().update({ errorReports: true })
    h.api.sendDiagnostic.mockRejectedValueOnce(new Error('offline'))
    render(<CrashReportPrompt />)
    await act(async () => recordProblem(diag, 'TypeError: x', 'at a'))
    expect(await diag.pending()).toHaveLength(1)
    await act(async () => recordProblem(diag, 'TypeError: y', 'at b'))
    await waitFor(async () => expect(await diag.pending()).toEqual([]))
    expect(h.api.sendDiagnostic).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('says nothing to a server without a mailbox', async () => {
    useSession.setState({ server: { name: 'x', version: '2', apiVersion: 1, capabilities: {} } } as never)
    await recordProblem(diag, 'TypeError: x', 'at a')
    render(<CrashReportPrompt />)
    await act(async () => undefined)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps the last five, each once, and lives with a full or broken storage', async () => {
    const d = createWebDiagnostics({ version: '1', os: 'o', device: 'd' })
    for (const n of [1, 2, 3, 4, 5, 6, 6]) await d.recordJsError(`E${n}`, '')
    expect((await d.pending()).map((r) => r.trace)).toEqual(['E2', 'E3', 'E4', 'E5', 'E6'])
    const broken = createWebDiagnostics({ version: '1', os: 'o', device: 'd' }, { getItem: () => '{', setItem: () => { throw new Error('full') }, removeItem: () => { throw new Error('no') } })
    await broken.recordJsError('E', '')
    await broken.discard()
    expect(await broken.pending()).toEqual([])
  })

  it('leaves out what is not a fault of the app', () => {
    const rec = vi.fn(async () => undefined)
    const target = new EventTarget()
    const off = installJsErrorHooks({ recordJsError: rec }, target as unknown as Window)
    const reject = (reason: unknown): boolean => target.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason }))
    reject(new ApiError('network', 'x'))
    reject(new TypeError('Failed to fetch'))
    reject(new DOMException('play() was interrupted', 'AbortError'))
    target.dispatchEvent(Object.assign(new Event('error'), { message: 'ResizeObserver loop completed' }))
    expect(rec).not.toHaveBeenCalled()
    reject(new TypeError('x is null'))
    expect(rec).toHaveBeenCalledOnce()
    off()
  })
})

describe('the mailbox', () => {
  const rows = [
    report('w1', { source: 'manual', kind: 'idea', message: 'A sleep timer', body: '' }),
    report('n1', { count: 12 }),
    report('n2', { kind: 'server', username: null }),
    report('d1', { done: true })
  ]

  it('shows what there is to do, and the rest by filter', async () => {
    h.api.adminDiagnostics.mockResolvedValue({ reports: rows })
    render(<DiagnosticsTab />)
    expect(await screen.findAllByRole('listitem')).toHaveLength(3)
    expect(screen.getByText('A sleep timer')).toBeInTheDocument()
    expect(screen.getByText('12 times')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('radio', { name: 'Written' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    await userEvent.click(screen.getByRole('radio', { name: 'Automatic' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: /Delete the done/ })).toBeNull()
    await userEvent.click(screen.getByRole('radio', { name: 'Done' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete the done ones' }))
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete the done ones' }).at(-1)!)
    expect(h.api.adminDeleteDoneDiagnostics).toHaveBeenCalledOnce()
    expect(h.api.adminDeleteDiagnostic).not.toHaveBeenCalled()
  })

  it('marks as done, and asks before deleting', async () => {
    h.api.adminDiagnostics.mockResolvedValue({ reports: [rows[0]!] })
    render(<DiagnosticsTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Mark as done' }))
    expect(h.api.adminMarkDiagnostic).toHaveBeenCalledWith('w1', true)
    await userEvent.click(await screen.findByRole('button', { name: 'Delete report' }))
    expect(h.api.adminDeleteDiagnostic).not.toHaveBeenCalled()
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete report' }).at(-1)!)
    expect(h.api.adminDeleteDiagnostic).toHaveBeenCalledWith('w1')
  })
})
