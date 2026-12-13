// Lyrics batch 2 for the mock server (all in memory, all invented): the user lyrics editor endpoints,
// reports, search inside the lyrics, translation, "publish to LRCLIB", the retry status and version history.

import { HttpError } from './auth.mjs'
import { readJson, sendJson, sendNoContent } from './http.mjs'
import { lyricLines } from './lyrics.mjs'
import { trackJson } from './catalog.mjs'
import { validateLyrics } from './ttml.mjs'
import { fold } from './util.mjs'

const REASONS = ['wrong_song', 'out_of_sync', 'incomplete', 'other']

/** Lines of what the track currently shows: stored LRC / plain, else the generated demo lyrics. */
function linesOf(track) {
  const s = track.lyricsStored
  if (s && s.format === 'lrc') {
    return s.content
      .split(/\r?\n/)
      .map((l) => {
        const m = /^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/.exec(l)
        return m ? { time: Number(m[1]) * 60 + Number(m[2]), text: m[3].trim() } : null
      })
      .filter(Boolean)
  }
  if (s && s.format === 'plain') return s.content.split(/\r?\n/).filter((l) => l.trim()).map((text) => ({ time: null, text }))
  return lyricLines(track).map((l) => ({ time: l.time, text: l.text }))
}

export function createLyricsExtra({ catalog, ctxFor, opt }) {
  const nowIso = () => new Date(opt.now()).toISOString()
  let seq = 0
  const reports = []
  const cache = new Map()
  const cachedLines = (t) => {
    if (t.lyricsStored) return linesOf(t)
    let v = cache.get(t.id)
    if (!v) cache.set(t.id, (v = linesOf(t)))
    return v
  }

  // A few open reports so the admin tab is not empty.
  function seedReports() {
    const sample = catalog.tracks.filter((t) => t.lyricsMode !== 'none').slice(0, 3)
    const who = ['Ana', 'Marcos', 'Lucía']
    const why = [['wrong_song', 'These are the lyrics of another song.'], ['out_of_sync', 'Lines come in about two seconds late.'], ['incomplete', '']]
    sample.forEach((t, i) =>
      reports.push({
        id: `rep${++seq}`,
        trackId: t.id,
        user: { id: `u-seed-${i}`, name: who[i] },
        reason: why[i][0],
        comment: why[i][1],
        createdAt: new Date(opt.now() - (i + 1) * 3_600_000 * 5).toISOString(),
        status: 'open'
      })
    )
  }
  seedReports()

  const reportJson = (ctx, r) => {
    const t = catalog.trackById.get(r.trackId)
    return {
      id: r.id,
      track: {
        id: r.trackId,
        title: t?.title ?? '?',
        artist: t ? t.artistIds.map((id) => catalog.artistById.get(id)?.name ?? '').filter(Boolean).join(', ') : '',
        artwork: t ? trackJson(ctx, t).artwork : undefined
      },
      user: r.user,
      reason: r.reason,
      comment: r.comment,
      createdAt: r.createdAt,
      status: r.status
    }
  }

  const trackOr404 = (id) => {
    const t = catalog.trackById.get(id)
    if (!t) throw new HttpError(404, 'Track not found.')
    return t
  }

  const handlers = {
    async put({ req, res, params, user }) {
      const t = trackOr404(params[0])
      const body = await readJson(req, { required: true, max: 4 * 1024 * 1024 })
      if (body.format !== 'lrc' && body.format !== 'plain') throw new HttpError(400, 'format must be "lrc" or "plain".')
      const content = validateLyrics(body.format, body.content)
      if (t.lyricsStored) (t.lyricsHistory ??= []).unshift({ id: `v${++seq}`, at: t.lyricsStored.updatedAt, by: t.lyricsStored.by ?? null, source: t.lyricsStored.origin ?? null, format: t.lyricsStored.format, content: t.lyricsStored.content })
      t.lyricsStored = { format: body.format, content, updatedAt: nowIso(), by: user.id, origin: typeof body.source === 'string' ? body.source.slice(0, 40) : 'manual' }
      cache.delete(t.id)
      sendNoContent(res)
    },
    del({ res, params }) {
      const t = trackOr404(params[0])
      delete t.lyricsStored
      cache.delete(t.id)
      sendNoContent(res)
    },
    async report({ req, res, params, user }) {
      const t = trackOr404(params[0])
      const body = await readJson(req, { required: true })
      if (!REASONS.includes(body.reason)) throw new HttpError(400, `"reason" must be one of ${REASONS.join(', ')}.`)
      const comment = typeof body.comment === 'string' ? body.comment.trim().slice(0, 500) : ''
      reports.unshift({ id: `rep${++seq}`, trackId: t.id, user: { id: user.id, name: user.displayName ?? user.username ?? 'User' }, reason: body.reason, comment, createdAt: nowIso(), status: 'open' })
      sendJson(res, 201, { ok: true })
    },
    search({ req, res, user, query }) {
      const ctx = ctxFor(req, user)
      const q = fold(query.get('q') ?? '').trim()
      const limit = Math.max(1, Math.min(50, Number(query.get('limit')) || 20))
      const out = []
      if (q.length >= 2) {
        for (const t of catalog.tracks) {
          if (t.lyricsMode === 'none' && !t.lyricsStored) continue
          for (const l of cachedLines(t)) {
            const i = fold(l.text).indexOf(q)
            if (i < 0) continue
            // fold() keeps the length for plain ASCII; good enough for demo data.
            const snippet = `${l.text.slice(0, i)}«${l.text.slice(i, i + q.length)}»${l.text.slice(i + q.length)}`
            out.push({ track: trackJson(ctx, t), snippet, lineStart: l.time })
            break
          }
          if (out.length >= limit) break
        }
      }
      sendJson(res, 200, out)
    },
    translation({ res, params, query }) {
      const t = trackOr404(params[0])
      const to = query.get('to')
      if (to !== 'es' && to !== 'en') throw new HttpError(400, '"to" must be "es" or "en".')
      const lines = cachedLines(t)
      if (!lines.length) throw new HttpError(404, 'This track has no lyrics.')
      const human = t.id.charCodeAt(t.id.length - 1) % 2 === 0
      sendJson(res, 200, { source: human ? 'genius' : 'machine', lang: to, lines: lines.map((l) => ({ text: `(${to}) ${l.text}`, start: l.time })) })
    },
    publish({ res, params }) {
      const t = trackOr404(params[0])
      if (t.lyricsStored?.format !== 'lrc') throw new HttpError(400, 'Only stored synced lyrics can be published.')
      sendJson(res, 200, { ok: true })
    },
    reports({ req, res, user, query }) {
      const ctx = ctxFor(req, user)
      const status = query.get('status') ?? 'open'
      sendJson(res, 200, reports.filter((r) => r.status === status).map((r) => reportJson(ctx, r)))
    },
    async resolve({ req, res, params }) {
      const r = reports.find((x) => x.id === params[0])
      if (!r) throw new HttpError(404, 'Report not found.')
      const body = await readJson(req, { required: true })
      if (body.action !== 'resolved' && body.action !== 'dismissed') throw new HttpError(400, '"action" must be "resolved" or "dismissed".')
      r.status = body.action
      sendJson(res, 200, { ok: true })
    },
    retryStatus({ res }) {
      const now = opt.now()
      sendJson(res, 200, { lastRun: new Date(now - 6 * 3_600_000).toISOString(), nextRun: new Date(now + 18 * 3_600_000).toISOString(), checked: 42, found: 5 })
    },
    history({ res, params }) {
      const t = trackOr404(params[0])
      sendJson(res, 200, (t.lyricsHistory ?? []).map((v) => ({ id: v.id, at: v.at, by: v.by, source: v.source, format: v.format, lines: v.content.split(/\r?\n/).filter(Boolean).length })))
    },
    revert({ res, params }) {
      const t = trackOr404(params[0])
      const v = (t.lyricsHistory ?? []).find((x) => x.id === params[1])
      if (!v) throw new HttpError(404, 'Version not found.')
      t.lyricsStored = { format: v.format, content: v.content, updatedAt: nowIso(), by: null, origin: 'revert' }
      cache.delete(t.id)
      sendNoContent(res)
    }
  }

  const E = '([^/]+)'
  const user = [
    [['PUT'], new RegExp(`^/v1/tracks/${E}/lyrics$`), handlers.put, true],
    [['DELETE'], new RegExp(`^/v1/tracks/${E}/lyrics$`), handlers.del, true],
    [['POST'], new RegExp(`^/v1/tracks/${E}/lyrics/report$`), handlers.report, true],
    [['GET'], /^\/v1\/search\/lyrics$/, handlers.search, true],
    [['GET'], new RegExp(`^/v1/tracks/${E}/lyrics/translation$`), handlers.translation, true],
    [['POST'], new RegExp(`^/v1/tracks/${E}/lyrics/publish-lrclib$`), handlers.publish, true]
  ]
  const admin = [
    [['GET'], /^\/v1\/admin\/lyrics\/reports$/, handlers.reports, 'admin'],
    [['POST'], new RegExp(`^/v1/admin/lyrics/reports/${E}/resolve$`), handlers.resolve, 'admin'],
    [['GET'], /^\/v1\/admin\/lyrics\/retry-status$/, handlers.retryStatus, 'admin'],
    [['GET'], new RegExp(`^/v1/admin/tracks/${E}/lyrics/history$`), handlers.history, 'admin'],
    [['POST'], new RegExp(`^/v1/admin/tracks/${E}/lyrics/history/${E}/revert$`), handlers.revert, 'admin']
  ]
  return { routes: [...user, ...admin] }
}

export const LYRICS_CAPABILITIES = { lyricsEditor: true, lyricsReports: true, lyricsSearchByText: true, lyricsTranslation: true, lyricsPublish: true, lyricsHistory: true }
