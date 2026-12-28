import type { ArtistRef } from '../api/types'
import { getLocale, t, type MessageKey } from '../i18n'

/** 83 → "1:23", 3723 → "1:02:03". */
export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0
  const s = Math.floor(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

/** Long-form total: "47 min", "1 hr 12 min". */
export function formatTotal(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return t('dur.min', { m: 0 })
  const totalMin = Math.round(seconds / 60)
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  if (h === 0) return t('dur.min', { m: Math.max(1, m) })
  return m === 0 ? t('dur.hr', { h }) : t('dur.hrMin', { h, m })
}

const STEPS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['minute', 60],
  ['hour', 3600],
  ['day', 86_400],
  ['week', 604_800]
]

/** How long ago: "ahora", "hace 12 min", "ayer". */
export function timeAgo(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000)
  if (!Number.isFinite(s) || s < 60) return t('ago.now')
  const [unit, size] = STEPS.filter(([, n]) => s >= n).at(-1)!
  return new Intl.RelativeTimeFormat(getLocale(), { numeric: 'auto', style: 'short' }).format(-Math.floor(s / size), unit)
}

/** The time of a moment: "18:05". */
export function clockTime(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : new Intl.DateTimeFormat(getLocale(), { hour: 'numeric', minute: '2-digit' }).format(d)
}

/** The day of a moment, as said now: "Hoy", "Ayer", "lunes, 4 de mayo", and the year when it is another one. */
export function dayName(iso: string, now = new Date()): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const midnight = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((midnight(now) - midnight(d)) / 86_400_000)
  const said =
    days === 0 || days === 1
      ? new Intl.RelativeTimeFormat(getLocale(), { numeric: 'auto' }).format(-days, 'day')
      : new Intl.DateTimeFormat(getLocale(), { weekday: 'long', day: 'numeric', month: 'long', ...(d.getFullYear() !== now.getFullYear() && { year: 'numeric' }) }).format(d)
  return said.charAt(0).toLocaleUpperCase(getLocale()) + said.slice(1)
}

export function artistNames(artists: ArtistRef[] | undefined): string {
  return (artists ?? []).map((a) => a.name).join(', ')
}

/** "1 song" / "2 songs" in the active language: `key` is a plural message taking `{count}`. */
export function plural(n: number, key: MessageKey = 'common.song'): string {
  return t(key, { count: n })
}

export function greeting(hour: number): string {
  if (hour >= 5 && hour < 12) return t('greet.morning')
  if (hour >= 12 && hour < 18) return t('greet.afternoon')
  return t('greet.evening')
}
