// What the page sees as `window.nocturne`: the same as Electron's preload gives (types in src/shared/ipc.ts).
// Runs before the page's own scripts. __PLATFORM__ and __IMPORT__ are filled in by window.rs.
;(() => {
  if (window.top !== window) return
  const old = __IMPORT__
  if (old) {
    // What the Electron app kept. What this one has already is newer.
    for (const [key, value] of Object.entries(old)) if (localStorage.getItem(key) === null) localStorage.setItem(key, value)
  }

  // Nor the browser's menu. Last of all, so that the app's own menus open first.
  addEventListener('contextmenu', (event) => event.preventDefault())

  const call = (command, args, options) => window.__TAURI_INTERNALS__.invoke(command, args, options)
  const listeners = { state: new Set(), link: new Set(), offline: new Set(), update: new Set(), 'message-tapped': new Set() }
  const listen = (event) => (listener) => {
    listeners[event].add(listener)
    return () => listeners[event].delete(listener)
  }
  // Called from Rust (see `tell` in window.rs).
  Object.defineProperty(window, '__nocturneTell', {
    value: (event, data) => listeners[event].forEach((listener) => listener(data))
  })
  const address = (scheme) => (__PLATFORM__ === 'win32' ? `http://${scheme}.localhost/` : `${scheme}://localhost/`)

  const bridge = {
    secure: {
      get: (key) => call('secure_get', { key }),
      set: (key, value) => call('secure_set', { key, value }),
      delete: (key) => call('secure_delete', { key })
    },
    window: {
      minimize: () => call('window_minimize'),
      toggleMaximize: () => call('window_toggle_maximize'),
      close: () => call('window_close'),
      setFullscreen: (on) => call('window_set_fullscreen', { on: on === true }),
      setBackdrop: (request) => call('window_set_backdrop', { request }),
      onState: listen('state')
    },
    app: {
      info: () => call('app_info'),
      openExternal: (url) => call('open_external', { url }),
      notifyUpdate: (info) => call('notify_update', { info }),
      notifyMessage: (message) => call('notify_message', { info: message }),
      clearMessage: (from) => call('clear_message', { from }),
      onMessageTapped: listen('message-tapped')
    },
    links: {
      take: () => call('link_take'),
      onArrival: listen('link')
    },
    offline: {
      urls: { stored: address('nocturne-offline'), stream: address('nocturne-stream') },
      list: () => call('offline_list'),
      store: (id, url, options) => call('offline_store', { id, url, pinned: options.pinned === true }),
      abort: (id) => call('offline_abort', { id }),
      onProgress: listen('offline'),
      setPinned: (id, pinned) => call('offline_set_pinned', { id, pinned: pinned === true }),
      touch: (id) => call('offline_touch', { id }),
      remove: (ids) => call('offline_remove', { ids }),
      clearAuto: () => call('offline_clear'),
      configure: (settings) => call('offline_configure', { settings })
    },
    update: {
      supported: () => call('update_supported'),
      download: (request) => call('update_download', { request }),
      install: () => call('update_install'),
      onProgress: listen('update')
    },
    image: {
      save: (bytes, filename) => call('image_save', bytes, { headers: { 'x-name': encodeURIComponent(filename) } }),
      copy: (bytes) => call('image_copy', bytes)
    }
  }
  for (const part of Object.values(bridge)) Object.freeze(part)
  Object.defineProperty(window, 'nocturne', { value: Object.freeze(bridge), enumerable: true })
})()
