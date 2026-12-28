/**
 * An iPhone or iPad, in a browser or in the app: both run on WebKit, which silences Web Audio with the screen
 * locked and ignores the volume of an <audio>.
 */
export function onIos(): boolean {
  if (typeof navigator === 'undefined') return false
  // An iPad says it is a Mac, but Macs have no touch screen.
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
}

/** How long the keyboard takes to go away. */
const KEYBOARD_MS = 400

/**
 * The app on iOS: what scrolls is inside the page, which never moves itself. iOS does move it to make room for the
 * keyboard and may leave it there, so it is put back once nothing is being typed. Dialogs and the box of a chat are
 * kept above the keyboard instead (`--keyboard`, in the style sheets), so with them the page has no reason to move at all.
 */
export function keepPageInPlace(): () => void {
  document.documentElement.dataset['app'] = 'ios'
  let timer: ReturnType<typeof setTimeout> | undefined
  const settle = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      const typing = document.activeElement?.closest('input, textarea, select, [contenteditable]')
      if (!typing || typing.closest('.g-scrim, .chat-page')) window.scrollTo(0, 0)
    }, KEYBOARD_MS)
  }
  const view = window.visualViewport
  const resized = (): void => {
    const keyboard = view ? Math.round(document.documentElement.clientHeight - view.height * view.scale) : 0
    document.documentElement.style.setProperty('--keyboard', `${Math.max(0, keyboard)}px`)
    settle()
  }
  document.addEventListener('focusout', settle)
  document.addEventListener('visibilitychange', settle)
  view?.addEventListener('resize', resized)
  return () => {
    clearTimeout(timer)
    document.removeEventListener('focusout', settle)
    document.removeEventListener('visibilitychange', settle)
    view?.removeEventListener('resize', resized)
    document.documentElement.style.removeProperty('--keyboard')
  }
}
