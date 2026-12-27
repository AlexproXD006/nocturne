import { useEffect } from 'react'
import { playback, useConnect, usePlayer, useSession } from '../services'
import type { Track } from '../api/types'
import { openDevices } from '../components/Devices'
import { isStreamed } from '../lib/streamed'
import { currentItem } from '../player/queue'
import { usePlaylistUi } from '../store/playlists'
import { useUi } from '../store/ui'
import { useNav } from '../store/nav'
import { toggleLike } from './useMediaSession'

/** Whether the key is for what has the focus: a text, a list of choices, a box to tick. */
function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

function isSlider(target: EventTarget | null): boolean {
  return (target as HTMLInputElement | null)?.type === 'range'
}

/** A dialog keeps every key for itself (the full-screen player is not one of those). */
function inDialog(): boolean {
  return document.querySelector('[role="dialog"][aria-modal="true"]:not(.fs)') !== null
}

/** The song that is on, here or in the device being controlled. */
function nowTrack(): Track | null {
  const remote = useConnect.getState().remote
  return (remote ? remote.state.track : currentItem(usePlayer.getState().queue)?.track) ?? null
}

/** Browsers press the button that has the focus when the space bar goes up. */
function onKeyUp(e: KeyboardEvent): void {
  if (e.key === ' ' && !e.defaultPrevented && !inDialog() && (e.target as HTMLElement | null)?.tagName === 'BUTTON') e.preventDefault()
}

/** Global keyboard shortcuts. See Settings → Shortcuts for the list. */
export function useShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // Whoever has the focus already used the key.
      if (e.defaultPrevented || inDialog()) return
      const mod = e.ctrlKey || e.metaKey
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        useNav.getState().go({ name: 'search' })
        requestAnimationFrame(() => document.getElementById('search-input')?.focus())
        return
      }
      if (mod && e.key === ',') {
        e.preventDefault()
        useNav.getState().go({ name: 'settings' })
        return
      }
      const p = playback
      // Always the song, also right after pressing a button or moving a slider: those answer to Enter and the arrows.
      if (e.key === ' ' && !e.altKey && !mod && (isSlider(e.target) || !isTyping(e.target))) {
        e.preventDefault()
        if (!e.repeat) p.toggle()
        return
      }
      if (isTyping(e.target) || mod) return
      if (e.altKey) {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        e.preventDefault()
        if (e.key === 'ArrowLeft') useNav.getState().back()
        else useNav.getState().forward()
        return
      }
      if (e.repeat && !e.key.startsWith('Arrow')) return
      const ui = useUi.getState()
      if (/^[0-9]$/.test(e.key)) {
        const total = p.hasItem() ? p.duration() : 0
        if (total > 0) p.seek((total * Number(e.key)) / 10)
        return
      }
      switch (e.key) {
        case 'ArrowRight':
          e.preventDefault()
          if (e.shiftKey) void p.next()
          else p.seek(p.position() + 5)
          break
        case 'ArrowLeft':
          e.preventDefault()
          if (e.shiftKey) void p.previous()
          else p.seek(Math.max(0, p.position() - 5))
          break
        case 'ArrowUp':
          e.preventDefault()
          p.setVolume(p.volume() + 0.05)
          break
        case 'ArrowDown':
          e.preventDefault()
          p.setVolume(p.volume() - 0.05)
          break
        case 'm':
        case 'M':
          p.toggleMute()
          break
        case 'l':
        case 'L':
          ui.togglePanel('lyrics')
          break
        case 'q':
        case 'Q':
          ui.togglePanel('queue')
          break
        case 'f':
        case 'F':
          if (p.hasItem()) ui.setFullscreen(!ui.fullscreen)
          break
        case 's':
        case 'S':
          p.setShuffle(!p.shuffle())
          break
        case 'r':
        case 'R':
          p.cycleRepeat()
          break
        case 'g':
        case 'G': {
          const track = nowTrack()
          if (track && !isStreamed(track)) toggleLike(track)
          break
        }
        case 'a':
        case 'A': {
          const track = nowTrack()
          if (!track || !useSession.getState().server?.capabilities?.playlists) return
          e.preventDefault()
          usePlaylistUi.getState().openPicker([track])
          break
        }
        case 'd':
        case 'D':
          if (useConnect.getState().active) openDevices()
          break
        case '?':
          ui.setShortcuts(true)
          break
        case '/':
          e.preventDefault()
          useNav.getState().go({ name: 'search' })
          requestAnimationFrame(() => document.getElementById('search-input')?.focus())
          break
        case 'Escape':
          if (ui.videoFull) ui.setVideoFull(false)
          else if (ui.fullscreen) ui.setFullscreen(false)
          break
      }
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKeyUp)
    }
  }, [])
}
