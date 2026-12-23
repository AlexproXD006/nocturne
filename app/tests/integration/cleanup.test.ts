// @vitest-environment node
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/* eslint-disable @typescript-eslint/no-explicit-any */
// Same loading pattern as admin.test.ts: the renderer stays out of tsconfig.node.json.
const SERVER_FILE = resolve(__dirname, '../../mock-server/server.mjs')
const RENDERER = resolve(__dirname, '../../src/renderer/src')

type Api = Record<string, (...args: any[]) => Promise<any>>

describe('clean-up against the mock server', () => {
  let mock: any
  let api: Api

  beforeAll(async () => {
    const { createMockServer } = (await import(/* @vite-ignore */ pathToFileURL(SERVER_FILE).href)) as { createMockServer: (o: Record<string, unknown>) => any }
    const { ApiClient, ServerApi } = (await import(/* @vite-ignore */ `${RENDERER}/api/client.ts`)) as { ApiClient: any; ServerApi: any }
    mock = createMockServer({ tickMs: 0 })
    const { url } = await mock.listen(0, '127.0.0.1')
    let session = await ServerApi.login(url, 'demo', 'demo', fetch)
    api = new ApiClient({ getSession: () => session, setSession: (s: any) => (session = s), fetch }) as Api
  })

  afterAll(async () => {
    await mock?.close()
  })

  it('searches, applies, ignores, edits and undoes', async () => {
    await expect(api.serverInfo!()).resolves.toMatchObject({ capabilities: { cleanup: true } })
    await expect(api.adminCleanupScan!()).resolves.toHaveProperty('jobId')
    await expect(api.adminCleanupScan!()).rejects.toMatchObject({ status: 409 })
    mock.advanceJobs(10)

    const { scan, items } = await api.adminCleanup!()
    expect(scan).toMatchObject({ running: false, done: scan.total })
    expect(items.map((p: any) => p.kind)).toEqual(expect.arrayContaining(['data', 'duplicate', 'cover']))
    const [data, other] = items.filter((p: any) => p.kind === 'data')
    const duplicate = items.find((p: any) => p.kind === 'duplicate')

    const applied = await api.adminCleanupApply!([{ id: data.id, after: { ...data.after, title: 'By hand' } }, { id: duplicate.id }, { id: 'gone' }])
    expect(applied).toMatchObject({ applied: [data.id, duplicate.id], stale: ['gone'], failed: [] })
    await api.adminCleanupIgnore!([other.id])
    expect((await api.adminCleanup!()).items.map((p: any) => p.id)).not.toContain(other.id)

    const edited = await api.adminEditTrack!(data.track.id, { title: 'Edited', artist: 'Someone New', album: '' })
    expect(edited).toMatchObject({ title: 'Edited', artists: [{ name: 'Someone New' }] })
    const history = await api.adminCleanupHistory!({ limit: 50 })
    expect(history.items.map((c: any) => c.kind)).toEqual(['data', 'duplicate', 'data'])
    expect(edited.changeId).toBe(history.items[0].id)

    await expect(api.adminCleanupUndo!({ ids: [history.items[0].id] })).resolves.toMatchObject({ undone: [history.items[0].id] })
    await expect(api.adminCleanupUndo!({ batchId: applied.batchId })).resolves.toMatchObject({ failed: [] })
    const after = await api.adminCleanupHistory!()
    expect(after.items.every((c: any) => c.state === 'undone')).toBe(true)
    const tracks = await api.adminTracks!({ q: data.before.title })
    expect(tracks.items.map((t: any) => t.title)).toContain(data.before.title)
  })
})
