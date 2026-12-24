import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  return { api: {}, useSession: create(() => ({ status: 'signedIn' })) }
})

import type { AdminJob, JobKind } from '@/api/types'
import { JobRow } from '@/pages/admin/JobRow'

const row = (kind: string): AdminJob => ({ id: kind, kind: kind as JobKind, title: `A ${kind} task`, status: 'done', createdAt: '2026-12-24T00:00:00Z' })

describe('JobRow', () => {
  it.each([
    ['download', 'Download'],
    ['import', 'Playlist import'],
    ['rescan', 'Library scan'],
    ['backup', 'Backup'],
    ['restore', 'Restore'],
    ['cleanup', 'Library clean-up'],
    ['stems', 'Vocal and instrument separation'],
    ['youtube_save', 'Saved from YouTube'],
    ['from_a_newer_server', 'Task']
  ])('shows a %s task', (kind, label) => {
    render(<JobRow job={row(kind)} now={Date.parse('2026-12-24T01:00:00Z')} />)
    expect(screen.getByRole('listitem')).toHaveTextContent(`A ${kind} task`)
    expect(screen.getByRole('listitem')).toHaveTextContent(label)
  })

  it('shows the progress of stems, which count to 100, without their internal step', () => {
    render(<JobRow job={{ ...row('stems'), status: 'running', progress: 47, message: 'separate' }} now={0} />)
    expect(screen.getByText('47%')).toBeInTheDocument()
    expect(screen.queryByText('separate')).toBeNull()
  })
})
