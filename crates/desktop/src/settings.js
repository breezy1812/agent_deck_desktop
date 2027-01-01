// Main page only. Session ids, credentials, search history and paths stay in this origin.
// Runs once with the preferences known when the window was built (install = true), and once more
// with the latest ones after a page saved some. `snapshot.port` is the page that saved them.
((ports, keys, snapshot, install) => {
  if (window !== window.top || location.protocol !== 'http:' || location.hostname !== '127.0.0.1' ||
      !ports.includes(Number(location.port)) || !/^\/(?:[sg]\/.*)?$/.test(location.pathname)) return
  try {
    const store = localStorage
    // Each port has its own storage. This one is at least as new as a snapshot that it saved
    // itself or has already taken over, for example before a reload.
    const restored = Number(sessionStorage.getItem('preview.restored') || 0)
    if (snapshot.serial > restored && snapshot.port !== Number(location.port)) {
      for (const key of keys) {
        if (typeof snapshot.prefs[key] === 'string') store.setItem(key, snapshot.prefs[key])
        else store.removeItem(key)
      }
      sessionStorage.setItem('preview.restored', String(snapshot.serial))
    }
    if (!install) return
    let timer
    function save() {
      clearTimeout(timer)
      const prefs = {}
      for (const key of keys) {
        const value = store.getItem(key)
        if (value !== null) prefs[key] = value
      }
      window.chrome.webview.postMessage({ previewPreferences: prefs })
    }
    for (const method of ['setItem', 'removeItem', 'clear']) {
      const original = Storage.prototype[method]
      Storage.prototype[method] = function (...args) {
        const result = original.apply(this, args)
        if (this === store && (method === 'clear' || keys.includes(args[0]))) {
          clearTimeout(timer)
          timer = setTimeout(save, 100)
        }
        return result
      }
    }
    window.addEventListener('pagehide', save)
    document.addEventListener('visibilitychange', () => { if (document.hidden) save() })
  } catch (_) { /* unavailable storage must not stop application startup */ }
})
