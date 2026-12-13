import { describe, expect, it } from 'vitest'
import { DRAFT_MAX_AGE_MS, clearDraft, loadDraft, saveDraft } from '@/lyrics/syncDraft'

const base = { trackId: 't1', phase: 'sync' as const, lines: [{ text: 'a', time: 1000 }, { text: 'b', time: null }], cursor: 1, offsetMs: 0 }

describe('in-progress sync persistence', () => {
  it('round-trips a draft through localStorage', () => {
    saveDraft(base, 1000)
    expect(loadDraft('t1', 2000)).toEqual({ ...base, v: 1, savedAt: 1000 })
    expect(loadDraft('other')).toBeNull()
  })
  it('clears, expires after two weeks and ignores corrupt data', () => {
    saveDraft(base, 1000)
    expect(loadDraft('t1', 1000 + DRAFT_MAX_AGE_MS + 1)).toBeNull()
    expect(localStorage.getItem('nocturne.lyricsSync.t1')).toBeNull()
    saveDraft(base)
    clearDraft('t1')
    expect(loadDraft('t1')).toBeNull()
    localStorage.setItem('nocturne.lyricsSync.t1', '{"v":1,"trackId":"t1","phase":"sync","lines":[{"text":5}],"cursor":0,"offsetMs":0,"savedAt":1}')
    expect(loadDraft('t1', 2)).toBeNull()
    localStorage.setItem('nocturne.lyricsSync.t1', 'not json')
    expect(loadDraft('t1')).toBeNull()
  })
  it('a sync draft without a single stamp is not worth resuming', () => {
    saveDraft({ ...base, cursor: 0 })
    expect(loadDraft('t1')).toBeNull()
    saveDraft({ ...base, phase: 'tune', cursor: 0 })
    expect(loadDraft('t1')).not.toBeNull()
  })
})
