import { useId, useState, type FormEvent, type ReactNode } from 'react'
import type { Track, TrackFields } from '../../api/types'
import { describeError } from '../../api/errors'
import { Modal } from '../../components/Modal'
import { api } from '../../services'
import { resources } from '../../lib/resource'
import { useUi } from '../../store/ui'
import { t, useT } from '../../i18n'
import { Button, Field, InlineError, inputClass } from './ui'

/** Saves and returns the id of the clean-up change that undoes it, null when nothing changed. */
async function save(id: string, fields: TrackFields): Promise<string | null> {
  const edited = await api.adminEditTrack(id, fields)
  resources.invalidate('')
  return edited.changeId
}

async function undoEdit(changeId: string): Promise<void> {
  try {
    const result = await api.adminCleanupUndo({ ids: [changeId] })
    if (result.failed[0]) useUi.getState().toast(result.failed[0].message, 'error')
  } catch (err) {
    useUi.getState().toast(describeError(err), 'error')
  } finally {
    resources.invalidate('')
  }
}

/**
 * Corrects title, artists and album of one song; the file is not touched. `onSave` does it another way than as an
 * administrator, who can undo it from the clean-up.
 */
export function EditTrackDialog({ track, onSave, onClose }: { track: Track; onSave?: (fields: TrackFields) => Promise<void>; onClose: () => void }): ReactNode {
  const tr = useT()
  const id = useId()
  const previous: TrackFields = { title: track.title, artist: track.artists.map((a) => a.name).join(', '), album: track.album?.title ?? '' }
  const [fields, setFields] = useState(previous)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    const next: TrackFields = {
      title: fields.title.trim(),
      artist: fields.artist.split(',').map((a) => a.trim()).filter(Boolean).join(', '),
      album: fields.album.trim()
    }
    if (!next.title) return setError(tr('cln.titleRequired'))
    if (next.title === previous.title && next.artist === previous.artist && next.album === previous.album) return onClose()
    setBusy(true)
    setError(null)
    try {
      const changeId = onSave ? (await onSave(next), null) : await save(track.id, next)
      const undo = changeId ? { action: { label: t('cln.undo'), run: () => void undoEdit(changeId) } } : undefined
      useUi.getState().toast(t('albl.saved'), 'info', undo)
      onClose()
    } catch (err) {
      setError(describeError(err))
      setBusy(false)
    }
  }

  const input = (name: keyof TrackFields, label: string): ReactNode => (
    <Field label={label} htmlFor={`${id}-${name}`}>
      <input
        id={`${id}-${name}`}
        className={inputClass}
        maxLength={300}
        value={fields[name]}
        disabled={busy}
        autoComplete="off"
        data-autofocus={name === 'title' ? true : undefined}
        onChange={(e) => setFields((f) => ({ ...f, [name]: e.target.value }))}
      />
    </Field>
  )

  return (
    <Modal
      title={tr('albl.editData')}
      dismissible={!busy}
      onClose={onClose}
      footer={
        <>
          <Button className="h-11" disabled={busy} onClick={onClose}>
            {tr('common.cancel')}
          </Button>
          <Button type="submit" form={`${id}-form`} variant="primary" className="h-11" busy={busy}>
            {tr('common.save')}
          </Button>
        </>
      }
    >
      <form id={`${id}-form`} onSubmit={(e) => void submit(e)} noValidate className="space-y-3">
        {input('title', tr('cln.fieldTitle'))}
        {input('artist', tr('albl.fieldArtists'))}
        {input('album', tr('cln.fieldAlbum'))}
        <InlineError message={error} />
      </form>
    </Modal>
  )
}
