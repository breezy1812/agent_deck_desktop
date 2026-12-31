// Runs before the page's own scripts.

// Links. WebView2 requests a page while it still asks whether to go there, which would spend a
// single-use link before the default browser opens it. So hand links over with their final
// address. browser.rs still enforces where they may go.
(function () {
  const open = window.open.bind(window)
  const leave = url => { open(new URL(url, location.href).href, '_blank', 'noopener') }

  // xterm.js opens a blank window and then sets its address.
  window.open = function (url, ...rest) {
    if (url && String(url) !== 'about:blank') return open(url, ...rest)
    const target = {
      get href() { return 'about:blank' },
      set href(url) { leave(url) },
      assign: leave,
      replace: leave
    }
    return {
      opener: null,
      closed: false,
      close() {},
      focus() {},
      get location() { return target },
      set location(url) { leave(url) }
    }
  }

  // Plain links to other sites, after the page had its chance to handle the click.
  window.addEventListener('click', event => {
    const link = event.target.closest?.('a[href]')
    if (!link || event.defaultPrevented || event.button !== 0 || link.hasAttribute('download')) return
    if (!/^https?:$/.test(link.protocol) || link.origin === location.origin) return
    event.preventDefault()
    leave(link.href)
  })
})()

// A right click in the terminal opened two menus: this window's and tmux's, which offers to kill
// the session. Keep the click from tmux. xterm still gets the contextmenu event, so Paste works.
window.addEventListener('mousedown', event => {
  if (event.button === 2 && event.target.closest?.('.xterm')) event.stopImmediatePropagation()
}, true)
