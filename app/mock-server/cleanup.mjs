// The clean-up API of the admin (capabilities.cleanup): invented proposals over the demo library,
// applied and undone in memory, plus PATCH /v1/admin/tracks/{id}, which shares the same history.

import { HttpError } from './auth.mjs'
import { addTrack, ensureAlbum, ensureArtist, reindex } from './library.mjs'
import { page, readJson, sendJson, sendNoContent } from './http.mjs'

const APPLY_MAX = 50
const FIELD_MAX = 300

/**
 * @param {{opt:object, lib:object, jobs:import('./jobs.mjs').JobEngine, ctxFor:Function, originOf:Function, adminTrackJson:Function}} env
 */
export function createCleanup({ opt, lib, jobs, ctxFor, originOf, adminTrackJson }) {
  const nowIso = () => new Date(opt.now()).toISOString()
  const scan = { done: 0, total: 0, finishedAt: null }
  const proposals = new Map()
  const history = [] // newest first: { change, revert }
  const ignored = new Set()
  let counter = 0
  let seed = null

  const artistNames = (t) => t.artistIds.map((id) => lib.artistById.get(id).name).join(', ')
  const fieldsOf = (t) => ({ title: t.title, artist: artistNames(t), album: lib.albumById.get(t.albumId).title })

  const without = (list, id) => {
    const i = list.indexOf(id)
    if (i >= 0) list.splice(i, 1)
  }

  /** Changes title, artists and album (an empty artist or album keeps the current one here); returns how to go back. */
  function editTrack(t, fields) {
    const before = { title: t.title, artistIds: t.artistIds, albumId: t.albumId }
    const move = (next) => {
      for (const id of t.artistIds) without(lib.artistById.get(id).trackIds, t.id)
      without(lib.albumById.get(t.albumId).trackIds, t.id)
      Object.assign(t, next)
      for (const id of t.artistIds) lib.artistById.get(id).trackIds.push(t.id)
      lib.albumById.get(t.albumId).trackIds.push(t.id)
      reindex(lib)
    }
    const names = fields.artist.split(',').map((n) => n.trim()).filter(Boolean)
    const artistIds = names.length ? names.map((n) => ensureArtist(lib, n).id) : t.artistIds
    const current = lib.albumById.get(t.albumId)
    const albumId = fields.album && fields.album !== current.title ? ensureAlbum(lib, { title: fields.album, artistId: artistIds[0], year: current.year, type: current.type }).id : t.albumId
    move({ title: fields.title, artistIds, albumId })
    return () => move(before)
  }

  /** Takes a duplicate out of the library without forgetting it. */
  function hideTrack(t) {
    lib.tracks.splice(lib.tracks.indexOf(t), 1)
    without(lib.albumById.get(t.albumId).trackIds, t.id)
    reindex(lib)
    return () => {
      lib.tracks.push(t)
      lib.albumById.get(t.albumId).trackIds.push(t.id)
      reindex(lib)
    }
  }

  /** The songs the proposals are about; the first scan spoils a few titles and adds two copies. */
  function seedProblems() {
    const base = [...lib.tracks]
    const data = base.slice(0, 4).map((t, i) => {
      const fixed = fieldsOf(t)
      t.title = `${fixed.artist} - ${fixed.title} (Official Video)`
      // The second one also brings a new cover, from a demo playlist.
      return { id: t.id, fixed, confidence: [1, 0.92, 0.7, 0.4][i], source: ['spotify', 'deezer', 'itunes', 'title'][i], art: i === 1 ? lib.playlists[0].id : null }
    })
    const duplicates = base.slice(20, 22).map((t, i) => {
      const fields = fieldsOf(t)
      const copy = addTrack(lib, { title: t.title, artistName: fields.artist, albumTitle: fields.album, albumType: 'album', year: 2024, duration: t.duration, format: 'mp3', mime: 'audio/mpeg', sizeBytes: Math.round(t.sizeBytes / 4), now: nowIso() })
      return { keep: t.id, other: copy.id, confidence: i ? 0.8 : 1, source: i ? 'title' : 'isrc' }
    })
    const covers = base.slice(10, 13).map((t, i) => ({ id: t.id, art: lib.playlists[i % lib.playlists.length].id, confidence: [0.95, 0.88, 0.6][i] }))
    reindex(lib)
    return { data, duplicates, covers }
  }

  function search() {
    seed ??= seedProblems()
    proposals.clear()
    const add = (p) => {
      if (!ignored.has(p.id)) proposals.set(p.id, p)
    }
    for (const d of seed.data) {
      const t = lib.trackById.get(d.id)
      if (t && t.title !== d.fixed.title) add({ id: `data-${d.id}`, kind: 'data', trackId: d.id, confidence: d.confidence, source: d.source, before: fieldsOf(t), after: d.fixed, art: d.art })
    }
    for (const d of seed.duplicates) {
      if (lib.trackById.has(d.keep) && lib.trackById.has(d.other)) add({ id: `dup-${d.keep}`, kind: 'duplicate', trackIds: [d.keep, d.other], keep: d.keep, confidence: d.confidence, source: d.source })
    }
    for (const c of seed.covers) {
      if (lib.trackById.has(c.id) && !history.some((h) => h.change.state === 'applied' && h.proposalId === `cover-${c.id}`)) add({ id: `cover-${c.id}`, kind: 'cover', trackId: c.id, art: c.art, confidence: c.confidence, source: 'deezer' })
    }
  }

  const coverUrl = (req, art) => `${originOf(req)}/art/playlist/${encodeURIComponent(art)}.svg?s=640`

  function proposalJson(req, ctx, p) {
    const head = { id: p.id, kind: p.kind, confidence: p.confidence, source: p.source }
    if (p.kind === 'duplicate') {
      const tracks = p.trackIds.map((id, i) => ({ ...adminTrackJson(ctx, lib.trackById.get(id)), likes: i ? 0 : 1, playlists: i ? 0 : 2 }))
      return { ...head, tracks, keep: p.keep }
    }
    const track = adminTrackJson(ctx, lib.trackById.get(p.trackId))
    if (p.kind === 'data') return { ...head, track, before: p.before, after: p.art ? { ...p.after, coverUrl: coverUrl(req, p.art) } : p.after }
    return { ...head, track, after: { coverUrl: coverUrl(req, p.art) } }
  }

  const exists = (p) => (p.kind === 'duplicate' ? p.trackIds.every((id) => lib.trackById.has(id)) : lib.trackById.has(p.trackId))

  /** Keeps the change in the history and returns its id. */
  function record({ batchId, kind, user, revert, proposalId, ...details }) {
    const change = { id: `chg-${++counter}`, batchId, kind, ...details, at: nowIso(), by: user.displayName, state: 'applied' }
    history.unshift({ change, revert, proposalId })
    return change.id
  }

  /** Applies one proposal; false when the song changed since the search. */
  function applyOne(req, ctx, p, item, batchId, user) {
    if (!exists(p)) return false
    const entry = { batchId, kind: p.kind, user, proposalId: p.id }
    if (p.kind === 'duplicate') {
      const keep = item.keep ?? p.keep
      if (!p.trackIds.includes(keep)) throw new HttpError(400, 'The song to keep is not part of this group.')
      const tracks = [keep, ...p.trackIds.filter((id) => id !== keep)].map((id) => adminTrackJson(ctx, lib.trackById.get(id)))
      const undo = p.trackIds.filter((id) => id !== keep).map((id) => hideTrack(lib.trackById.get(id)))
      record({ ...entry, tracks, revert: () => undo.forEach((fn) => fn()) })
      return true
    }
    const t = lib.trackById.get(p.trackId)
    if (p.kind === 'cover') {
      // Demo covers belong to albums, so only the history changes.
      record({ ...entry, before: { title: t.title }, after: { title: t.title, coverUrl: coverUrl(req, p.art) }, revert: () => {} })
      return true
    }
    const before = fieldsOf(t)
    if (before.title !== p.before.title || before.artist !== p.before.artist || before.album !== p.before.album) return false
    const revert = editTrack(t, item.after ?? p.after)
    record({ ...entry, before, after: fieldsOf(t), revert })
    return true
  }

  function fields(body) {
    for (const name of ['title', 'artist', 'album']) {
      if (typeof body?.[name] !== 'string' || body[name].length > FIELD_MAX) throw new HttpError(400, `"${name}" must be a text of at most ${FIELD_MAX} characters.`)
    }
    if (!body.title.trim()) throw new HttpError(400, 'The title cannot be empty.')
    return { title: body.title.trim(), artist: body.artist.trim(), album: body.album.trim() }
  }

  function idList(value) {
    if (!Array.isArray(value) || value.some((id) => typeof id !== 'string')) throw new HttpError(400, '"ids" must be an array of ids.')
    return value
  }

  const restoring = () => {
    if (jobs.hasActive('restore')) throw new HttpError(409, 'A restore is in progress.')
  }

  const handlers = {
    scan({ res }) {
      if (jobs.hasActive('cleanup')) throw new HttpError(409, 'A search is already running.')
      const total = lib.tracks.length
      Object.assign(scan, { done: 0, total })
      const steps = [0.25, 0.5, 0.75].map((progress) => ({
        message: `Reviewing ${Math.round(total * progress)}/${total}`,
        progress,
        run: () => (scan.done = Math.round(total * progress))
      }))
      steps.push({
        message: 'Search complete',
        progress: 1,
        run() {
          search()
          Object.assign(scan, { done: total, finishedAt: nowIso() })
        }
      })
      sendJson(res, 202, { jobId: jobs.create({ kind: 'cleanup', title: 'Library clean-up', steps }).id })
    },

    overview({ req, res, user }) {
      const ctx = ctxFor(req, user)
      const items = [...proposals.values()].filter(exists).sort((a, b) => b.confidence - a.confidence)
      sendJson(res, 200, { scan: { running: jobs.hasActive('cleanup'), ...scan }, items: items.map((p) => proposalJson(req, ctx, p)) })
    },

    async apply({ req, res, user }) {
      restoring()
      const body = await readJson(req, { required: true })
      const { items } = body
      if (!Array.isArray(items) || items.length < 1 || items.length > APPLY_MAX) throw new HttpError(400, `"items" must hold 1 to ${APPLY_MAX} proposals.`)
      if (body.batchId !== undefined && typeof body.batchId !== 'string') throw new HttpError(400, '"batchId" must be a text.')
      const ctx = ctxFor(req, user)
      // A batch sent in chunks keeps the id of its first chunk.
      const batchId = body.batchId ?? `batch-${++counter}`
      const result = { batchId, applied: [], stale: [], failed: [] }
      for (const item of items) {
        const p = proposals.get(item.id)
        try {
          const done = p && applyOne(req, ctx, p, { ...item, after: item.after && fields(item.after) }, batchId, user)
          if (done) proposals.delete(item.id)
          result[done ? 'applied' : 'stale'].push(item.id)
        } catch (err) {
          result.failed.push({ id: item.id, message: err.message })
        }
      }
      sendJson(res, 200, result)
    },

    async ignore({ req, res }) {
      const body = await readJson(req, { required: true })
      for (const id of idList(body.ids)) {
        ignored.add(id)
        proposals.delete(id)
      }
      sendNoContent(res)
    },

    history({ res, query }) {
      sendJson(res, 200, page(history, query, (h) => h.change))
    },

    async undo({ req, res }) {
      restoring()
      const body = await readJson(req, { required: true })
      const wanted = body.batchId === undefined ? new Set(idList(body.ids)) : null
      const result = { undone: [], failed: [] }
      // Newest first, the order the list is kept in.
      for (const { change, revert } of history) {
        if (change.state !== 'applied' || !(wanted ? wanted.has(change.id) : change.batchId === body.batchId)) continue
        revert()
        change.state = 'undone'
        result.undone.push(change.id)
      }
      sendJson(res, 200, result)
    },

    async editTrack({ req, res, user, params }) {
      restoring()
      const t = lib.trackById.get(params[0])
      if (!t) throw new HttpError(404, 'Track not found.')
      const next = fields(await readJson(req, { required: true }))
      const before = fieldsOf(t)
      const revert = editTrack(t, next)
      const after = fieldsOf(t)
      const changed = after.title !== before.title || after.artist !== before.artist || after.album !== before.album
      // Edits are kept as data changes, as the server does.
      const changeId = changed ? record({ batchId: `batch-${++counter}`, kind: 'data', user, before, after, revert }) : null
      sendJson(res, 200, { ...adminTrackJson(ctxFor(req, user), t), changeId })
    }
  }

  const routes = [
    [['POST'], /^\/v1\/admin\/cleanup\/scan$/, handlers.scan],
    [['GET'], /^\/v1\/admin\/cleanup$/, handlers.overview],
    [['POST'], /^\/v1\/admin\/cleanup\/apply$/, handlers.apply],
    [['POST'], /^\/v1\/admin\/cleanup\/ignore$/, handlers.ignore],
    [['GET'], /^\/v1\/admin\/cleanup\/history$/, handlers.history],
    [['POST'], /^\/v1\/admin\/cleanup\/undo$/, handlers.undo],
    [['PATCH'], /^\/v1\/admin\/tracks\/([^/]+)$/, handlers.editTrack]
  ]

  return { routes }
}
