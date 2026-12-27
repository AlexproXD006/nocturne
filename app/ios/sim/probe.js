// Only in the copy that the simulator runs: tells sim.py how the page is, twice a second.
;(() => {
  const media = new Set()
  const play = HTMLMediaElement.prototype.play
  HTMLMediaElement.prototype.play = function () {
    if (!media.has(this)) this.addEventListener('timeupdate', tell) // timers slow down with the screen locked
    media.add(this)
    return play.call(this)
  }

  const touch = { count: 0, x: 0, y: 0 }
  window.addEventListener(
    'pointerdown',
    (e) => Object.assign(touch, { count: touch.count + 1, x: Math.round(e.clientX), y: Math.round(e.clientY) }),
    true
  )

  let last = 0
  function tell() {
    if (Date.now() - last < 400) return
    last = Date.now()
    const view = window.visualViewport
    const song = [...media].find((m) => !m.paused && m.duration > 5)
    const state = {
      signedIn: Boolean(document.querySelector('.app-main')),
      heading: document.querySelector('.app-main h1')?.textContent ?? '',
      nativeBars: document.documentElement.dataset.bars === 'native',
      barsHeight: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--bars')) || 0,
      width: window.innerWidth,
      scale: view.scale,
      left: view.pageLeft,
      top: view.pageTop,
      hidden: document.hidden,
      title: navigator.mediaSession?.metadata?.title ?? '',
      menu: Boolean(document.querySelector('[role=menu]')),
      touch,
      time: song ? song.currentTime : -1
    }
    fetch('http://127.0.0.1:8099/state', { method: 'POST', mode: 'no-cors', body: JSON.stringify(state) }).catch(() => undefined)
  }
  setInterval(tell, 500)
})()
