// Main page only. Session ids, credentials, search history and paths stay in this origin.
((ports, keys, saved) => {
  if (window !== window.top || location.protocol !== 'http:' || location.hostname !== '127.0.0.1' ||
      !ports.includes(Number(location.port)) || !/^\/(?:[sg]\/.*)?$/.test(location.pathname)) return
  try {
    const store = localStorage
    // A reload of this same window already has newer settings than the startup snapshot.
    if (!sessionStorage.getItem('preview.restored')) {
      for (const key of keys) {
        if (typeof saved[key] === 'string') store.setItem(key, saved[key])
        else store.removeItem(key)
      }
      sessionStorage.setItem('preview.restored', '1')
    }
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
