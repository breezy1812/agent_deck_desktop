// Agent Deck Desktop - extras injected into the agent-deck web UI by adk_proxy.py.
//  1. "並排" (split) button next to Terminal | Chat: terminal and the markdown chat side by side,
//     with a draggable divider.
//  2. Command channel: the Windows tray app asks this window to open a session
//     (clicking a "waiting" notification) -> switch to it without reloading.
//  3. Small hints, e.g. how to turn on the Chat view when recall is off.
//  4. REMOTES in the sidebar with a terminal (SSH) and Chat for remote sessions.
//  5. Keyboard session switcher (Alt+`), Alt+W, Alt+1/2/3.
//  6. 成品 panel: preview files the agent produced (Ctrl+click in a terminal, Alt+O).
//  7. 外觀 (Alt+,), conversation search (Ctrl+Shift+F), quota in the status bar, tables → Markdown / Excel.
//  8. Discoverability: Desktop hints in the status bar, F1 cheat sheet, extra rows in agent-deck's Ctrl+K.
// Everything degrades quietly: if agent-deck's markup changes, the page works as before.

// The session picker uses server IDs when available and the static list otherwise.
Promise.all([import('/static/app/modelCatalog.js'), import('/static/app/state.js')])
  .then(function ([catalog, state]) {
    const additions = {
      codex: [
        ['gpt-6.3-astra', 'GPT-6.3 Astra'],
        ['gpt-6.2-astra', 'GPT-6.2 Astra'],
        ['gpt-6.2-sol', 'GPT-6.2 Sol'],
        ['gpt-6.1-terra', 'GPT-6.1 Terra'],
        ['gpt-6.1-sol', 'GPT-6.1 Sol']
      ],
      claude: [
        ['claude-opus-5-6', 'Claude Opus 5.6'],
        ['claude-sonnet-5-6', 'Claude Sonnet 5.6'],
        ['claude-fable-5-2', 'Claude Fable 5.2'],
        ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
        ['claude-haiku-5-5', 'Claude Haiku 5.5']
      ]
    }
    for (const [tool, rows] of Object.entries(additions)) {
      const options = catalog.MODEL_ID_CATALOG[tool]
      const known = new Set(options.map(option => option.value))
      options.unshift(...rows.filter(([id]) => !known.has(id)).map(([value, label]) => ({ value, label })))
    }
    const signal = state.modelCatalogSignal
    signal.subscribe(function (current) {
      const next = { ...current }
      let changed = false
      for (const [tool, rows] of Object.entries(additions)) {
        const entry = next[tool]
        if (!entry || !Array.isArray(entry.models) || !entry.models.length) continue
        const missing = rows.map(([id]) => id).filter(id => !entry.models.includes(id))
        if (!missing.length) continue
        next[tool] = { ...entry, models: missing.concat(entry.models) }
        changed = true
      }
      if (changed) signal.value = next
    })
  }).catch(function () {});
(function () {
  'use strict'
  if (window.__adkDesktop) return
  window.__adkDesktop = true

  var root = document.documentElement
  // our version = the ?v= of the script tag the proxy injected (the Windows package's VERSION file)
  var VERSION = (function () {
    try {
      var m = (document.currentScript && document.currentScript.src || '').match(/[?&]v=([^&#]+)/)
      return m ? decodeURIComponent(m[1]) : 'dev'
    } catch (e) { return 'dev' }
  })()
  var serverVersion = VERSION
  root.classList.add('adk-desktop')

  function lsGet(key, fallback) {
    try { var v = localStorage.getItem(key); return v === null ? fallback : v } catch (e) { return fallback }
  }
  function lsSet(key, value) {
    try { localStorage.setItem(key, value) } catch (e) { /* private mode etc. */ }
  }

  // agent-deck's service worker kept copies of /__adk/* (live data) before 1.6.0; the proxy now tells it to
  // leave them alone. Drop what an older version left in its cache.
  try {
    if (window.caches && caches.keys) {
      caches.keys().then(function (keys) {
        keys.forEach(function (k) {
          caches.open(k).then(function (c) {
            return c.keys().then(function (reqs) { reqs.forEach(function (r) { if (r.url.indexOf('/__adk/') >= 0) c.delete(r) }) })
          }).catch(function () { /* ignore */ })
        })
      }).catch(function () { /* ignore */ })
    }
  } catch (e) { /* no Cache API */ }

  // ------------------------------------------------------------------ split view
  var SPLIT_KEY = 'adk.split'
  var RATIO_KEY = 'adk.splitRatio'

  function splitOn() { return lsGet(SPLIT_KEY, '0') === '1' }

  function applyRatio(r) {
    r = Math.min(0.8, Math.max(0.2, Number(r) || 0.5))
    root.style.setProperty('--adk-split-cols',
      'minmax(0, ' + r.toFixed(3) + 'fr) minmax(0, ' + (1 - r).toFixed(3) + 'fr)')
    return r
  }

  function nativeButtons(group) {
    return Array.prototype.filter.call(group.querySelectorAll('button'), function (b) {
      return !b.classList.contains('adk-split-btn') && !b.classList.contains('adk-hist-btn')
    })
  }

  function chatButton(group) {
    return nativeButtons(group).filter(function (b) { return /chat/i.test(b.textContent || '') })[0]
  }

  function syncButtons() {
    var on = splitOn()
    root.classList.toggle('adk-split', on)
    var groups = document.querySelectorAll('.session-view-toggle')
    for (var i = 0; i < groups.length; i++) {
      var btn = groups[i].querySelector('.adk-split-btn')
      var chat = chatButton(groups[i])
      var want = (on && !!chat && chat.getAttribute('aria-pressed') === 'true') ? 'true' : 'false'
      // only touch the attribute when it changes, or the MutationObserver would loop
      if (btn && btn.getAttribute('aria-pressed') !== want) btn.setAttribute('aria-pressed', want)
    }
    syncHist()
  }

  // ---- 紀錄: the conversation history (chat.html) shown inside the window, over the terminal / chat area
  function curSessionId() {
    var m = location.pathname.match(/^\/s\/([^/]+)$/)
    return m ? decodeURIComponent(m[1]) : ''
  }
  function histPane() { return document.querySelector('.term-wrap > .adk-hist') }
  function histClose() {
    var p = histPane()
    if (p) p.remove()
    var w = document.querySelector('.term-wrap')
    if (w) w.classList.remove('adk-hist-on')
    syncHist()
    setTimeout(function () { window.dispatchEvent(new Event('resize')) }, 60)
  }
  function histToggle() {
    if (histPane()) { histClose(); return }
    var wrap = document.querySelector('.term-wrap')
    var id = curSessionId()
    if (!wrap || !id) { toast('找不到目前的 session'); return }
    var p = document.createElement('div')
    p.className = 'adk-hist'
    p.setAttribute('data-id', id)
    var f = document.createElement('iframe')
    f.title = '對話紀錄'
    f.src = '/__adk/chat?embed=1&theme=' + (root.getAttribute('data-theme') === 'light' ? 'light' : 'dark') + '&id=' + encodeURIComponent(id)
    p.appendChild(f)
    wrap.classList.add('adk-hist-on')
    wrap.appendChild(p)
    var tg = wrap.querySelector('.session-view-toggle')
    if (tg) p.style.top = (tg.offsetTop + tg.offsetHeight + 8) + 'px'
    syncHist()
  }
  // keep the 紀錄 button honest: the pane goes away when the session changed or the view was rebuilt
  function syncHist() {
    var p = histPane()
    if (p && p.getAttribute('data-id') !== curSessionId()) {
      p.remove(); p = null
      var w = document.querySelector('.term-wrap')
      if (w) w.classList.remove('adk-hist-on')
    }
    var bs = document.querySelectorAll('.session-view-toggle .adk-hist-btn')
    for (var i = 0; i < bs.length; i++) {
      var want = p ? 'true' : 'false'
      if (bs[i].getAttribute('aria-pressed') !== want) bs[i].setAttribute('aria-pressed', want)
    }
  }

  function setSplit(on) {
    lsSet(SPLIT_KEY, on ? '1' : '0')
    syncButtons()
    // let xterm re-measure once the layout settled
    setTimeout(function () { window.dispatchEvent(new Event('resize')) }, 60)
  }

  function enhanceToggle(group) {
    if (group.querySelector('.adk-split-btn')) return
    if (!chatButton(group)) return
    var btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'adk-split-btn'
    btn.textContent = '並排'
    btn.title = 'Terminal 與 Chat（Markdown）並排顯示，中間的分隔線可以拖曳'
    btn.setAttribute('aria-pressed', 'false')
    btn.addEventListener('click', function (e) {
      e.preventDefault()
      var chat = chatButton(group)
      if (chat && chat.getAttribute('aria-pressed') !== 'true') chat.click()
      setSplit(true)
    })
    group.appendChild(btn)
    var hb = document.createElement('button')
    hb.type = 'button'
    hb.className = 'adk-hist-btn'
    hb.textContent = '紀錄'
    hb.title = '這個 session 的對話紀錄：依日期、逐次來回'
    hb.setAttribute('aria-pressed', 'false')
    hb.addEventListener('click', function (e) { e.preventDefault(); histToggle() })
    group.appendChild(hb)
    if (!group.__adkListening) {
      group.__adkListening = true
      // Terminal / Chat chosen directly -> leave split mode
      group.addEventListener('click', function (e) {
        var b = e.target && e.target.closest && e.target.closest('button')
        var isHist = !!b && b.classList.contains('adk-hist-btn')
        if (b && !isHist) histClose()
        if (b && !isHist && !b.classList.contains('adk-split-btn')) setSplit(false)
        if (b && /chat/i.test(b.textContent || '') && !b.classList.contains('adk-split-btn')) focusChatSoon()
      }, true)
    }
    syncButtons()
  }

  // draggable divider: the chat pane's left edge
  var drag = null
  function chatPane() {
    var remote = document.querySelector('.adk-remote-view .adk-rv-panes[data-mode="split"] > .adk-rv-chat')
    if (remote) return remote
    return root.classList.contains('adk-split') ? document.querySelector('.term-wrap > .session-chat') : null
  }
  function nearDivider(e) {
    var chat = chatPane()
    if (!chat) return null
    var r = chat.getBoundingClientRect()
    if (e.clientY < r.top || e.clientY > r.bottom) return null
    return Math.abs(e.clientX - r.left) <= 7 ? chat : null
  }
  document.addEventListener('pointermove', function (e) {
    if (drag) {
      var ratio = (e.clientX - drag.left) / drag.width
      drag.ratio = applyRatio(ratio)
      e.preventDefault()
      return
    }
    root.classList.toggle('adk-resize-hover', !!nearDivider(e))
  }, true)
  document.addEventListener('pointerdown', function (e) {
    if (e.button !== 0) return
    var chat = nearDivider(e)
    if (!chat) return
    var wrap = chat.parentElement.getBoundingClientRect()
    drag = { left: wrap.left, width: wrap.width, ratio: null }
    root.classList.add('adk-resizing')
    e.preventDefault()
    e.stopPropagation()
  }, true)
  function endDrag() {
    if (!drag) return
    if (drag.ratio !== null) lsSet(RATIO_KEY, String(drag.ratio))
    drag = null
    root.classList.remove('adk-resizing')
    window.dispatchEvent(new Event('resize'))
  }
  document.addEventListener('pointerup', endDrag, true)
  window.addEventListener('blur', endDrag)

  // ------------------------------------------------------------------ hints
  function addHints() {
    var notes = document.querySelectorAll('.session-chat > p[role="status"]')
    for (var i = 0; i < notes.length; i++) {
      var p = notes[i]
      var next = p.nextElementSibling
      if (next && next.classList.contains('adk-hint')) continue
      if (!/recall/i.test(p.textContent || '')) continue
      var hint = document.createElement('p')
      hint.className = 'adk-hint'
      hint.textContent = p.closest('.adk-remote-view')
        ? '遠端 session 的 Chat 需要「本機」和「這台 server」兩邊都開啟 recall：在 Windows 系統匣的 Agent Deck 圖示按右鍵 →「啟用 Chat 檢視（recall）…」→ 選【是】（本機＋遠端 server）。完成後視窗會自動重新整理。'
        : 'Chat 檢視需要開啟 agent-deck 的 recall：在 Windows 系統匣的 Agent Deck 圖示按右鍵 →「啟用 Chat 檢視（recall）…」。完成後視窗會自動重新整理。'
      p.parentNode.insertBefore(hint, p.nextSibling)
    }
  }

  // ------------------------------------------------------------------ layout fix: Command Center input bar
  // agent-deck pins it to the whole window bottom (left/right/bottom 0), so it covers the sidebar's
  // last rows and the status bar. Keep it inside the main column instead (desktop.css uses these).
  var layoutObserver = null
  function setVar(name, value) {
    if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value)
  }
  function layoutVars() {
    var main = document.querySelector('.app .main')
    if (!main) return
    var r = main.getBoundingClientRect()
    var foot = document.querySelector('.app .footer')
    setVar('--adk-main-left', Math.round(r.left) + 'px')
    setVar('--adk-main-right', Math.max(0, Math.round(document.documentElement.clientWidth - r.right)) + 'px')
    setVar('--adk-foot-h', (foot ? Math.round(foot.getBoundingClientRect().height) : 0) + 'px')
  }
  function watchLayout() {
    var main = document.querySelector('.app .main')
    if (!main) return
    if (layoutObserver && layoutObserver.__main === main) return
    if (layoutObserver) layoutObserver.disconnect()
    layoutObserver = new ResizeObserver(layoutVars)
    layoutObserver.__main = main
    layoutObserver.observe(main)
    var foot = document.querySelector('.app .footer')
    if (foot) layoutObserver.observe(foot)
    layoutVars()
  }
  window.addEventListener('resize', layoutVars)

  // ------------------------------------------------------------------ version badge (bottom bar)
  function versionBadge() {
    var footer = document.querySelector('.app .footer')
    if (!footer) return
    var badge = footer.querySelector(':scope > .adk-ver')
    var apBtn = footer.querySelector(':scope > .adk-ap-btn')
    if (!apBtn && window.__adkAppearance) {
      apBtn = document.createElement('button')
      apBtn.type = 'button'
      apBtn.className = 'fkbd adk-ap-btn'
      apBtn.textContent = 'Aa 外觀'
      apBtn.title = '字型、字體大小、主題、終端機配色（Alt+,）'
      apBtn.addEventListener('click', function () { if (typeof apToggle === 'function') apToggle() })
    }
    if (!badge) {
      badge = document.createElement('span')
      badge.className = 'fkbd adk-ver'
    }
    if (apBtn && (apBtn.parentNode !== footer || apBtn.nextElementSibling !== badge)) footer.appendChild(apBtn)
    if (footer.lastElementChild !== badge) footer.appendChild(badge)
    var stale = serverVersion !== VERSION
    var text = stale ? 'desktop v' + VERSION + ' → v' + serverVersion + '（按 F5）' : 'desktop v' + VERSION
    if (badge.textContent !== text) badge.textContent = text
    var title = 'Agent Deck Desktop 畫面增強 v' + VERSION + (stale ? '；伺服器端已更新為 v' + serverVersion + '，重新整理即可套用' : '')
    if (badge.title !== title) badge.title = title
    badge.classList.toggle('adk-stale', stale)
  }

  // ------------------------------------------------------------------ watch the DOM
  var scheduled = false
  function scan() {
    scheduled = false
    var groups = document.querySelectorAll('.session-view-toggle')
    for (var i = 0; i < groups.length; i++) enhanceToggle(groups[i])
    syncButtons()
    addHints()
    if (typeof scanRemotes === 'function') scanRemotes()
    if (typeof pvScan === 'function') pvScan()
    if (typeof tagTabs === 'function') { tagTabs(); tbScanChat(); if (us.chip && !us.chip.parentNode) usRender() }
    chatKeys()
    versionBadge()
    footHints()
    palScan()
    watchLayout()
  }
  new MutationObserver(function () {
    if (!scheduled) { scheduled = true; requestAnimationFrame(scan) }
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-pressed'] })

  applyRatio(lsGet(RATIO_KEY, '0.5'))
  root.classList.toggle('adk-split', splitOn())

  // ------------------------------------------------------------------ Chat: keys scroll the conversation
  // agent-deck turns j / k / ↑ / ↓ / Enter / n / r into sidebar shortcuts while nothing has focus, so reading
  // the Chat with the keyboard jumped between sessions. The Chat takes focus (click, Alt+2, the Chat button)
  // and keeps those keys: ↑ ↓ PageUp PageDown Space Home End scroll, j / k too.
  function chatKeys() {
    var cs = document.querySelectorAll('section.session-chat:not([data-adk-keys])')
    for (var i = 0; i < cs.length; i++) {
      var c = cs[i]
      c.setAttribute('data-adk-keys', '1')
      if (!c.hasAttribute('tabindex')) c.tabIndex = -1
      c.addEventListener('keydown', function (e) {
        if (e.ctrlKey || e.metaKey || e.altKey || e.key === 'Tab' || e.key === 'Escape' || /^F\d+$/.test(e.key)) return
        var t = e.target
        if (t !== e.currentTarget && t && /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t.tagName)) return
        e.stopPropagation()
        if (e.key === 'j' || e.key === 'k') { e.preventDefault(); e.currentTarget.scrollBy({ top: (e.key === 'j' ? 1 : -1) * 60 }) }
      })
    }
  }
  function focusChat() {
    var c = document.querySelector('.adk-remote-view') && remoteView
      ? document.querySelector('.adk-remote-view .adk-rv-chat section.session-chat')
      : document.querySelector('.term-wrap section.session-chat')
    if (!c || c.offsetParent === null) return false
    chatKeys()
    c.focus({ preventScroll: true })
    return true
  }
  function focusChatSoon() {
    var n = 0
    var go = function () { if (!focusChat() && ++n < 6) setTimeout(go, 150) }
    setTimeout(go, 60)
  }

  // ------------------------------------------------------------------ remote sessions (other servers)
  // agent-deck's web sidebar lists local sessions only; remotes appear just as Fleet cards.
  // Add a REMOTES section to the sidebar (from /api/remotes) and a read-only Chat view for a
  // remote session (agent-deck's own SessionChat on /api/remotes/<name>/sessions/<id>/timeline).
  var REMOTES_OPEN_KEY = 'adk.remotesOpen'
  var REMOTE_VIEW_KEY = 'adk.remoteView'
  var remotes = { data: null, timer: null, error: '' }
  var remoteView = null          // { name, id } while a remote session is shown
  var chat = { mods: null, key: '', body: null }
  var openState = {}
  try { openState = JSON.parse(lsGet(REMOTES_OPEN_KEY, '{}')) || {} } catch (e) { openState = {} }

  function el(tag, cls, text) {
    var e = document.createElement(tag)
    if (cls) e.className = cls
    if (text !== undefined && text !== null) e.textContent = text
    return e
  }
  function isOpen(key) { return openState[key] !== false }
  function toggleOpen(key) {
    openState[key] = !isOpen(key)
    lsSet(REMOTES_OPEN_KEY, JSON.stringify(openState))
    renderRemotes()
  }
  // agent-deck 1.16 reports "running" while background jobs outlive the answer (substate background-work). Usually the
  // session waits for them, or for another agent, and goes on by itself: bgWait. If only services are left, which never
  // end, it is your turn: waiting, and bgWork because agent-deck still draws it as running.
  function jobsOf(s) { return (bgJobs && bgJobs[s.id]) || [] }
  function answered(s) {
    if (!s || s.status !== 'running' || s.substate !== 'background-work') return s
    var jobs = jobsOf(s)
    if (jobs.length && jobs.every(function (x) { return x.service })) { s.status = 'waiting'; s.bgWork = true }
    else s.bgWait = true
    return s
  }
  function bgTitle(s) {
    var jobs = jobsOf(s).filter(function (x) { return !x.service })
    return '已經答完，正在等背景工作或其他 agent，完成後會自己繼續' +
      jobs.map(function (x) { return '\n• ' + Math.max(1, Math.round(x.age / 60)) + ' 分鐘：' + x.cmd.slice(0, 120) }).join('')
  }
  function liveSessions(r) {
    return (r && Array.isArray(r.sessions) ? r.sessions : []).filter(function (s) { return s && !s.archived }).map(answered)
  }
  function findRemote(name, id) {
    var rs = remotes.data && Array.isArray(remotes.data.remotes) ? remotes.data.remotes : []
    for (var i = 0; i < rs.length; i++) {
      if (rs[i].name !== name) continue
      var ss = liveSessions(rs[i])
      for (var j = 0; j < ss.length; j++) if (ss[j].id === id) return { remote: rs[i], session: ss[j] }
      return { remote: rs[i], session: null }
    }
    return null
  }

  // "Seen": agent-deck turns a waiting session into idle once somebody looked at it, but only its own TUI records
  // that (neither `remote attach` nor the CLI does), so a remote session that finished stays "waiting" (blinking)
  // forever. Remember here which waiting sessions this window has shown: they are drawn as idle until the session
  // leaves "waiting" (it ran again) or its last_activity_at changes. Display only; nothing is written to the server.
  var SEEN_KEY = 'adk.remoteSeen'
  var seen = {}
  try { seen = JSON.parse(lsGet(SEEN_KEY, '{}')) || {} } catch (e) { seen = {} }
  function effStatus(name, s) {
    var st = (s && s.status) || 'idle'
    return st === 'waiting' && seen[name + '/' + s.id] ? 'idle' : st
  }
  function updateSeen() {
    var rs = remotes.data && Array.isArray(remotes.data.remotes) ? remotes.data.remotes : []
    var changed = false
    var onScreen = winFocused()                                 // a minimized / unfocused window has not shown anything
    var now = Date.now()
    rs.forEach(function (r) {
      var present = {}
      liveSessions(r).forEach(function (s) {
        var key = r.name + '/' + s.id, act = String(s.last_activity_at || '')
        present[key] = true
        if (s.status !== 'waiting') {
          if (seen[key]) { delete seen[key]; changed = true }
          return
        }
        if (seen[key] && seen[key].act !== act) { delete seen[key]; changed = true }       // new activity since it was seen
        if (!seen[key] && onScreen && remoteView && remoteView.name === r.name && remoteView.id === s.id) {
          seen[key] = { at: Date.now(), act: act }; changed = true                          // it is on screen right now
        }
      })
      if (r.online && !r.stale) {                                                           // forget sessions that no longer exist
        Object.keys(seen).forEach(function (key) {
          if (key.indexOf(r.name + '/') === 0 && !present[key]) { delete seen[key]; changed = true }
        })
      }
    })
    var names = {}
    rs.forEach(function (r) { names[r.name] = true })
    Object.keys(seen).forEach(function (key) {
      var i = key.indexOf('/'), expired = now - ((seen[key] && seen[key].at) || 0) > 30 * 86400000
      if (expired || (rs.length && !names[key.slice(0, i)])) { delete seen[key]; changed = true }
    })
    if (changed) lsSet(SEEN_KEY, JSON.stringify(seen))
    return changed
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && updateSeen()) { renderRemotes(); if (remoteView) updateRemoteView() }
  })
  window.addEventListener('storage', function (e) {
    if (e.key !== SEEN_KEY) return
    try { seen = JSON.parse(e.newValue || '{}') || {} } catch (err) { seen = {} }
    renderRemotes(); if (remoteView) updateRemoteView()
  })

  // The same idea for the LOCAL sessions. agent-deck's web view never records "seen" for a visit, so a finished local
  // session stayed yellow after it had been read. A waiting local session counts as seen once it has been the open
  // session of a focused window for a moment; it is drawn idle (sidebar dot, header chip, Fleet counters) until it
  // leaves "waiting" or its latest prompt changes. Display only, and only where agent-deck's own markup shows it.
  var LSEEN_KEY = 'adk.localSeen'
  var lseen = {}
  try { lseen = JSON.parse(lsGet(LSEEN_KEY, '{}')) || {} } catch (e) { lseen = {} }
  var SEEN_DWELL = 1500
  var viewSince = { id: '', at: 0 }
  function seenOn() { return !AP || AP.load().localSeen !== false }
  function winFocused() { return document.visibilityState === 'visible' && document.hasFocus() }
  // "Something happened since it was seen" is last_activity_at, which only the CLI (via the proxy's /__adk/chat/sessions)
  // has: /api/menu has no such field, and its latestPrompt comes and goes. Without it nothing is marked as seen.
  var lastAct = {}
  function lAct(s) { return (s && lastAct[s.id]) || '' }
  function loadLastAct() {
    if (document.visibilityState !== 'visible') return
    fetch('/__adk/chat/sessions', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null })
      .then(function (d) {
        if (!d || !Array.isArray(d.sessions)) return
        var m = {}
        d.sessions.forEach(function (x) { if (x && x.id && x.last) m[x.id] = String(x.last) })
        lastAct = m
        updateLocalSeen(); applyLocalSeen()
      })
      .catch(function () { /* keep the last values */ })
  }
  loadLastAct()
  setInterval(loadLastAct, 10000)
  window.addEventListener('focus', loadLastAct)
  // Background jobs: agent-deck calls a session idle / waiting when the agent only started a background process
  // (dev server, training run, watcher). The proxy looks at the process tree under the session's tmux pane
  // (/__adk/bgjobs); such a session is shown in the 待處理 tab's top row like a running one, labelled 等背景.
  var bgJobs = {}
  function loadBgJobs() {
    if (document.visibilityState !== 'visible') return
    fetch('/__adk/bgjobs', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null })
      .then(function (d) {
        if (!d || !d.jobs || typeof d.jobs !== 'object') return
        bgJobs = d.jobs
        renderPend()
      })
      .catch(function () { /* keep the last values */ })
  }
  setTimeout(loadBgJobs, 1500)
  setInterval(loadBgJobs, 10000)
  window.addEventListener('focus', loadBgJobs)
  function effLocal(s) {
    var st = (s && s.status) || 'idle'
    return st === 'waiting' && seenOn() && lseen[s.id] ? 'idle' : st
  }
  function updateLocalSeen() {
    var changed = false, now = Date.now(), byId = {}
    localSessions.forEach(function (s) {
      byId[s.id] = s
      if (s.status !== 'waiting') { if (lseen[s.id]) { delete lseen[s.id]; changed = true } return }
      if (lseen[s.id] && lAct(s) && lseen[s.id].act !== lAct(s)) { delete lseen[s.id]; changed = true }
    })
    var id = remoteView ? '' : curSessionId()
    var s = id && byId[id]
    if (s && s.status === 'waiting' && !lseen[id] && lAct(s) && winFocused()) {
      if (viewSince.id !== id) viewSince = { id: id, at: now }
      else if (now - viewSince.at >= SEEN_DWELL) { lseen[id] = { at: now, act: lAct(s) }; changed = true }
    } else if (!s || !winFocused()) viewSince = { id: '', at: 0 }
    if (localSessions.length) {
      Object.keys(lseen).forEach(function (k) {
        if (!byId[k] || now - ((lseen[k] && lseen[k].at) || 0) > 30 * 86400000) { delete lseen[k]; changed = true }
      })
    }
    if (changed) lsSet(LSEEN_KEY, JSON.stringify(lseen))
    return changed
  }
  // set a number the page rendered, remembering the page's own value so a re-render is not mistaken for ours
  function fleetRaw(node) {
    if (!node) return NaN
    var shown = node.getAttribute('data-adk-shown')
    return (shown !== null && node.textContent === shown) ? parseInt(node.getAttribute('data-adk-raw'), 10) : parseInt(node.textContent, 10)
  }
  function fleetNum(node, delta) {
    var raw = fleetRaw(node)
    if (isNaN(raw)) return
    var out = String(Math.max(0, raw + delta))
    if (delta === 0) {
      node.removeAttribute('data-adk-shown'); node.removeAttribute('data-adk-raw')
      if (node.textContent !== String(raw)) node.textContent = String(raw)
      return
    }
    node.setAttribute('data-adk-raw', String(raw)); node.setAttribute('data-adk-shown', out)
    if (node.textContent !== out) node.textContent = out
  }
  function applyLocalSeen() {
    var on = seenOn(), byId = {}, n = 0, nr = 0, lw = 0, bw = 0
    localSessions.forEach(function (s) {
      byId[s.id] = s
      if (s.bgWork) bw++      // agent-deck counts and draws these as running
      if (s.status === 'waiting') { if (!s.bgWork) lw++; if (on && lseen[s.id]) n++ }
    })
    if (on) {
      var rs = remotes.data && Array.isArray(remotes.data.remotes) ? remotes.data.remotes : []
      rs.forEach(function (r) {
        liveSessions(r).forEach(function (s) { if (s.status === 'waiting' && seen[r.name + '/' + s.id]) nr++ })
      })
    }
    var drawn = function (node, s) {
      return ['waiting', 'idle'].concat(s.bgWork ? 'running' : []).filter(function (c) { return node.classList.contains(c) })[0] || ''
    }
    // For agent-deck nothing changes between background-work and really running, so it never redraws our colour
    var restore = function (node, s) {
      if (!node.hasAttribute('data-adk-bg') || s.bgWork) return false
      node.removeAttribute('data-adk-bg')
      var from = s.status === 'running' && ['waiting', 'idle'].filter(function (c) { return node.classList.contains(c) })[0]
      if (from) setCls(node, from, 'running')
      return !!from
    }
    // still running for agent-deck, drawn as a ring here
    var hold = function (node, s) {
      if (node.hasAttribute('data-adk-hold') !== !!s.bgWait) node.toggleAttribute('data-adk-hold', !!s.bgWait)
      if (s.bgWait) { var t = bgTitle(s); if (node.title !== t) node.title = t } else if (/^已經答完/.test(node.title)) node.removeAttribute('title')
    }
    var setCls = function (node, from, want) {
      if (!node || from === want) return
      node.classList.remove(from); node.classList.add(want)
    }
    var dots = document.querySelectorAll('.sidebar .sess:not(.adk-rsess)[data-row-key^="s:"] .titleline > .dot')
    Array.prototype.forEach.call(dots, function (d) {
      var row = d.closest('.sess'), s = row && byId[row.getAttribute('data-row-key').slice(2)]
      if (s) { restore(d, s); hold(d, s) }
      if (!s || s.status !== 'waiting') return
      var cur = drawn(d, s)
      if (s.bgWork) d.setAttribute('data-adk-bg', '')
      if (cur) setCls(d, cur, effLocal(s))
    })
    var chip = document.querySelector('.work-head .status-chip')
    var cs = !remoteView && byId[curSessionId()]
    if (chip && cs) hold(chip, cs)
    else if (chip) chip.removeAttribute('data-adk-hold')
    if (chip && cs && restore(chip, cs) && chip.lastChild && chip.lastChild.nodeType === 3) chip.lastChild.nodeValue = 'running'
    if (chip && cs && cs.status === 'waiting') {
      var cc = drawn(chip, cs)
      if (cs.bgWork) chip.setAttribute('data-adk-bg', '')
      var want = effLocal(cs)
      if (cc && cc !== want) {
        setCls(chip, cc, want)
        if (chip.lastChild && chip.lastChild.nodeType === 3) chip.lastChild.nodeValue = want
      }
    }
    // the Fleet counters sometimes count the remote sessions too (more waiting than the local list has): then
    // the remote ones that were seen come off as well
    var wNode = document.querySelector('.fleet-stats [data-testid="fleet-stat-waiting"] .num')
    var drop = n + (fleetRaw(wNode) > lw ? nr : 0)
    fleetNum(wNode, bw - drop)
    fleetNum(document.querySelector('.fleet-stats [data-testid="fleet-stat-running"] .num'), -bw)
    fleetNum(document.querySelector('.fleet-stats [data-testid="fleet-stat-idle"] .num'), drop)
    renderPend()
  }
  function tickLocalSeen() {
    var a = false, b = false
    if (winFocused()) { a = updateLocalSeen(); b = updateSeen() }
    if (a || b) { applyLocalSeen(); if (b) { renderRemotes(); if (remoteView) updateRemoteView() } }
  }
  setInterval(tickLocalSeen, 1000)
  window.addEventListener('blur', function () { viewSince = { id: '', at: 0 } })

  function loadRemotes() {
    clearTimeout(remotes.timer)
    fetch('/api/remotes', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) {
        // 404 = agent-deck too old for remotes, 503 = no remote configured: stay quiet
        remotes.error = (r.ok || r.status === 404 || r.status === 503) ? '' : 'HTTP ' + r.status
        return r.ok ? r.json() : null
      })
      .then(function (d) { if (d || !remotes.error) remotes.data = d })
      .catch(function (e) { remotes.error = String(e && e.message || e) })
      .then(function () {
        updateSeen()
        renderRemotes()
        if (remoteView) updateRemoteView()
        remotes.timer = setTimeout(loadRemotes, document.visibilityState === 'visible' ? 10000 : 30000)
      })
  }

  // "↻ 全部重啟": agent-deck remote <name> session restart <id> for every session of one server
  // (e.g. after the server rebooted and its tmux sessions are gone). Run by the proxy, one result per session.
  var restarting = {}
  function restartRemote(r) {
    var ids = liveSessions(r).map(function (s) { return s.id })
    if (!ids.length || restarting[r.name]) return
    if (!window.confirm('重啟 ' + r.name + ' 上的全部 ' + ids.length + ' 個 session？\n\n執行中的 session 會被中斷，已結束的會重新啟動。')) return
    restarting[r.name] = true
    renderRemotes()
    var okN = 0, fails = []
    function finish(note) {
      restarting[r.name] = false
      toast(note, 5000)
      renderRemotes()
      setTimeout(loadRemotes, 2000)
    }
    fetch('/__adk/remote/restart?remote=' + encodeURIComponent(r.name), {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: ids })
    }).then(function (res) {
      if (!res.ok || !res.body) throw new Error('HTTP ' + res.status)
      var reader = res.body.getReader(), dec = new TextDecoder(), buf = ''
      function line(l) {
        if (!l.trim()) return
        var m; try { m = JSON.parse(l) } catch (e) { return }
        if (m.ok) okN++
        else fails.push((titleOf(r, m.id)) + '：' + (m.error || '失敗'))
        toast(r.name + '：已處理 ' + (okN + fails.length) + ' / ' + ids.length, 1200)
      }
      function pump() {
        return reader.read().then(function (x) {
          if (x.done) { buf.split('\n').forEach(line); return }
          buf += dec.decode(x.value, { stream: true })
          var parts = buf.split('\n'); buf = parts.pop()
          parts.forEach(line)
          return pump()
        })
      }
      return pump()
    }).then(function () {
      finish(fails.length
        ? r.name + '：' + okN + ' 個已重啟，' + fails.length + ' 個失敗：' + fails.slice(0, 3).join('；')
        : r.name + '：已重啟 ' + okN + ' 個 session')
    }).catch(function (e) {
      finish(r.name + ' 重啟失敗：' + String(e && e.message || e))
    })
  }
  // "＋ New": create a session on one server. The path is one an existing session of that server uses, or a path typed
  // in after choosing 自訂路徑… (the server only checks its shape; agent-deck reports a folder that does not exist);
  // the tools come from that server's own agent-deck.
  var newDlg = null
  function closeNewDlg() { if (newDlg) newDlg.remove(); newDlg = null }
  function newRemoteSession(r) {
    closeNewDlg()
    var paths = []
    ;(r.sessions || []).forEach(function (s) { if (s && s.path && paths.indexOf(s.path) < 0) paths.push(s.path) })

    var overlay = el('div', 'adk-newdlg-bg')
    var box = el('div', 'adk-newdlg')
    box.setAttribute('role', 'dialog')
    box.appendChild(el('h3', '', '在 ' + r.name + ' 建立新 session'))
    function row(label, node) {
      var d = el('label', 'adk-newdlg-row')
      d.appendChild(el('span', '', label))
      d.appendChild(node)
      box.appendChild(d)
      return node
    }
    var pathSel = row('專案路徑', el('select'))
    paths.forEach(function (p) { var o = el('option', '', p); o.value = p; pathSel.appendChild(o) })
    var CUSTOM = '__custom__'
    var customOpt = el('option', '', '自訂路徑…'); customOpt.value = CUSTOM; pathSel.appendChild(customOpt)
    if (!paths.length) pathSel.value = CUSTOM
    var customIn = el('input'); customIn.type = 'text'; customIn.maxLength = 1024
    customIn.placeholder = '/home/user/project'; customIn.spellcheck = false
    var customRow = row('自訂專案路徑（server 上的絕對路徑）', customIn).parentNode
    function syncCustom() {
      var on = pathSel.value === CUSTOM
      customRow.style.display = on ? '' : 'none'
      if (on) customIn.focus()
    }
    pathSel.addEventListener('change', syncCustom)
    customRow.style.display = pathSel.value === CUSTOM ? '' : 'none'
    var titleIn = row('標題（選填，預設用資料夾名稱）', el('input'))
    titleIn.type = 'text'; titleIn.maxLength = 100
    var toolSel = row('工具', el('select'))
    function setTools(list, def) {
      toolSel.replaceChildren()
      list.forEach(function (t) { var o = el('option', '', t); o.value = t; if (t === def) o.selected = true; toolSel.appendChild(o) })
    }
    setTools(['claude', 'codex'], 'claude')
    toolSel.disabled = true
    fetch('/__adk/remote/capabilities?remote=' + encodeURIComponent(r.name), { credentials: 'same-origin', cache: 'no-store' })
      .then(function (res) { return res.json() })
      .then(function (d) {
        if (newDlg !== overlay) return                                    // closed (or replaced) while waiting
        if (d && d.ok && d.tools && d.tools.length) setTools(d.tools, d.default && d.tools.indexOf(d.default) >= 0 ? d.default : d.tools[0])
        else throw new Error('no tools')
      })
      .catch(function () {
        if (newDlg === overlay) msg.textContent = '無法取得 ' + r.name + ' 的工具清單，先列出 claude / codex，工具不存在時建立會失敗'
      })
      .then(function () { if (newDlg === overlay) toolSel.disabled = false })
    var groupIn = row('群組（選填，預設沿用路徑所屬群組）', el('input'))
    groupIn.type = 'text'; groupIn.maxLength = 200
    var startBox = el('input'); startBox.type = 'checkbox'; startBox.checked = true
    var startRow = el('label', 'adk-newdlg-check')
    startRow.appendChild(startBox); startRow.appendChild(el('span', '', '建立後立刻啟動並打開'))
    box.appendChild(startRow)
    var msg = el('div', 'adk-newdlg-msg')
    box.appendChild(msg)
    var btns = el('div', 'adk-newdlg-btns')
    var cancel = el('button', 'adk-rv-btn', '取消'); cancel.type = 'button'
    var ok = el('button', 'adk-rv-btn adk-newdlg-ok', '建立'); ok.type = 'button'
    btns.appendChild(cancel); btns.appendChild(ok)
    box.appendChild(btns)
    overlay.appendChild(box)
    document.body.appendChild(overlay)
    newDlg = overlay
    if (pathSel.value === CUSTOM) customIn.focus(); else pathSel.focus()

    cancel.addEventListener('click', closeNewDlg)
    overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) closeNewDlg() })
    overlay.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeNewDlg() }
      else if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type === 'text' && !e.isComposing) { e.preventDefault(); ok.click() }
    })
    ok.addEventListener('click', function () {
      if (ok.disabled) return
      var chosen = pathSel.value === CUSTOM ? customIn.value.trim() : pathSel.value
      if (!chosen || chosen.charAt(0) !== '/' || /(^|\/)\.\.(\/|$)/.test(chosen)) {
        msg.className = 'adk-newdlg-msg err'; msg.textContent = '請輸入 server 上的絕對路徑（以 / 開頭，不含 ..）'
        customIn.focus(); return
      }
      ok.disabled = true; cancel.disabled = true
      msg.className = 'adk-newdlg-msg'; msg.textContent = '建立中…'
      var wantStart = startBox.checked
      fetch('/__adk/remote/create', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ remote: r.name, path: chosen, title: titleIn.value, tool: toolSel.value, group: groupIn.value, start: wantStart })
      }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status)
        return res.json()
      }).then(function (d) {
        if (!d.ok) throw new Error(d.message || '建立失敗')
        closeNewDlg()
        if (d.warn) toast(r.name + '：' + d.warn, 8000)                  // created, but it did not start
        else toast(r.name + '：已建立 session', 4000)
        loadRemotes()
        if (wantStart && d.started) setTimeout(function () { openRemote(r.name, d.id) }, 1500)
      }).catch(function (e) {
        ok.disabled = false; cancel.disabled = false
        msg.className = 'adk-newdlg-msg err'; msg.textContent = String(e && e.message || e)
      })
    })
  }
  function titleOf(r, id) {
    var ss = liveSessions(r)
    for (var i = 0; i < ss.length; i++) if (ss[i].id === id) return ss[i].title || id
    return id
  }

  // Same icons as agent-deck's own row buttons (its ICONS), so remote rows look like local ones.
  var ICON = {
    play: 'M6 4l14 8-14 8V4z', stop: 'M6 6h12v12H6z',
    restart: 'M4 4v5h5 M20 20v-5h-5 M20 9a8 8 0 00-14-3 M4 15a8 8 0 0014 3',
    fork: 'M6 3v6a3 3 0 003 3h6a3 3 0 013 3v3 M6 3v0 M6 21v-6 M18 21v0 M6 21v0 M6 9v0'
  }
  function svgIcon(d) {
    var NS = 'http://www.w3.org/2000/svg'
    var svg = document.createElementNS(NS, 'svg')
    svg.setAttribute('width', '12'); svg.setAttribute('height', '12'); svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '2')
    svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round')
    var path = document.createElementNS(NS, 'path')
    path.setAttribute('d', d)
    svg.appendChild(path)
    return svg
  }
  // a process is alive (so it can be stopped) unless stopped / failed; agent-deck's own rows only offered Stop for
  // running / waiting, which left an idle session with a Start button
  function isAlive(status) { return status !== 'stopped' && status !== 'error' && status !== 'offline' && status !== 'unknown' }

  // Start / Stop / Restart / Fork of ONE remote session, from the buttons in the remote view header
  // (same four verbs and the same place as agent-deck's own header for local sessions).
  var remoteActionBusy = {}
  function remoteAction(r, s, action) {
    var key = r.name + '/' + s.id, title = ''
    if (remoteActionBusy[key]) return
    // like the local rows: no confirmation; Fork is named "<title>-fork"
    if (action === 'fork') title = String(s.title || s.id).slice(0, 90) + '-fork'
    var label = { start: '啟動', stop: '停止', restart: '重新啟動', fork: 'Fork' }[action]
    remoteActionBusy[key] = true
    updateRemoteView()
    toast(label + '中：' + (s.title || s.id), 2500)
    fetch('/__adk/remote/action', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ remote: r.name, id: s.id, action: action, title: title })
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status)
      return res.json()
    }).then(function (data) {
      if (!data.ok) throw new Error(data.message || '操作失敗')
      toast(label + '：' + (data.message || '指令已完成'), 6000)
    }).catch(function (e) {
      toast(label + '失敗：' + String(e && e.message || e), 7000)
    }).then(function () {
      delete remoteActionBusy[key]
      updateRemoteView()
      setTimeout(loadRemotes, 1000)
    })
  }
  function groupHead(key, depth, name, badge, extra) {
    var h = el('div', 'side-group-head adk-rhead')
    h.style.setProperty('--depth', String(depth))
    var chev = el('button', 'chev', isOpen(key) ? '▾' : '▸')
    chev.type = 'button'
    h.appendChild(chev)
    h.appendChild(el('span', 'name', name))
    if (extra) h.appendChild(extra)
    h.appendChild(el('span', 'badge', badge))
    h.addEventListener('click', function (e) { e.stopPropagation(); toggleOpen(key) })
    return h
  }

  function sessionRow(r, s, depth) {
    var sel = remoteView && remoteView.name === r.name && remoteView.id === s.id
    var row = el('div', 'sess adk-rsess' + (sel ? ' sel' : ''))
    row.style.setProperty('--depth', String(Math.max(0, depth - 1)))
    row.title = r.name + (s.path ? ' · ' + s.path : '')
    row.appendChild(el('span', 'sig', '›'))
    var line = el('div', 'titleline')
    var dot = el('span', 'dot ' + effStatus(r.name, s))
    dot.style.width = '7px'
    dot.style.height = '7px'
    line.appendChild(dot)
    line.appendChild(el('span', 'tt', s.title || s.id))
    row.appendChild(line)
    var meta = el('div', 'meta')
    if (s.tool) meta.appendChild(el('span', 'tag', s.tool))
    row.appendChild(meta)
    var acts = el('div', 'actions')
    acts.addEventListener('click', function (e) { e.stopPropagation() })
    function mini(cls, title, icon, act) {
      var b = el('button', 'mini' + (cls ? ' ' + cls : ''))
      b.type = 'button'
      b.title = title
      b.appendChild(svgIcon(icon))
      b.disabled = !r.online || !!remoteActionBusy[r.name + '/' + s.id]
      b.addEventListener('click', function (e) { e.stopPropagation(); remoteAction(r, s, act) })
      acts.appendChild(b)
    }
    if (isAlive(effStatus(r.name, s))) mini('', 'Stop', ICON.stop, 'stop')
    else mini('good', 'Start', ICON.play, 'start')
    mini('good', 'Restart', ICON.restart, 'restart')
    if (s.canFork !== false) mini('fork', 'Fork', ICON.fork, 'fork')
    row.appendChild(acts)
    row.addEventListener('click', function (e) { e.stopPropagation(); openRemote(r.name, s.id) })
    return row
  }

  function sideFilter() {
    var input = document.querySelector('.sidebar .side-filter input')
    return input ? (input.value || '').trim().toLowerCase() : ''
  }

  function renderRemotes() {
    var list = document.querySelector('.sidebar .side-list')
    if (!list) return
    var sec = list.querySelector(':scope > .adk-remotes')
    var rs = remotes.data && Array.isArray(remotes.data.remotes) ? remotes.data.remotes : []
    if (!rs.length && remotes.error) {
      if (!sec) sec = el('div', 'adk-remotes')
      if (list.lastElementChild !== sec) list.appendChild(sec)
      var errFrag = document.createDocumentFragment()
      errFrag.appendChild(groupHead('remotes', 0, 'REMOTES', ''))
      errFrag.appendChild(el('div', 'adk-rempty', '無法讀取遠端清單（' + remotes.error + '），請按 F5 重新整理'))
      sec.replaceChildren(errFrag)
      return
    }
    if (!rs.length) { if (sec) sec.remove(); return }
    if (!sec) sec = el('div', 'adk-remotes')
    if (list.lastElementChild !== sec) list.appendChild(sec)   // stay below the local groups

    var filter = sideFilter()
    var frag = document.createDocumentFragment()
    var total = 0
    rs.forEach(function (r) { total += liveSessions(r).length })
    frag.appendChild(groupHead('remotes', 0, 'REMOTES', '(' + total + ')'))
    if (isOpen('remotes')) {
      rs.forEach(function (r) {
        var ss = liveSessions(r)
        if (filter) {
          ss = ss.filter(function (s) {
            return ((s.title || '') + ' ' + (s.group || '') + ' ' + (s.tool || '')).toLowerCase().indexOf(filter) >= 0
          })
        }
        var info = el('span', 'adk-rstate ' + (r.online ? 'online' : 'offline'),
          r.stale ? 'stale' : r.online ? (r.latencyMs ? r.latencyMs + 'ms' : 'online') : 'offline')
        var waiting = ss.filter(function (s) { return effStatus(r.name, s) === 'waiting' }).length
        var extra = el('span', 'adk-rextra')
        extra.appendChild(info)
        if (waiting) extra.appendChild(el('span', 'adk-rwait', '◐ ' + waiting))
        var all = liveSessions(r)
        if (r.online) {
          var nb = el('button', 'adk-rrestart adk-rnew', '＋ New')
          nb.type = 'button'
          nb.title = '在 ' + r.name + ' 上建立新 session（路徑從現有 session 選）'
          nb.addEventListener('click', function (e) { e.stopPropagation(); newRemoteSession(r) })
          extra.appendChild(nb)
        }
        if (r.online && all.length) {
          var rb = el('button', 'adk-rrestart' + (restarting[r.name] ? ' busy' : ''), restarting[r.name] ? '重啟中…' : '↻ 全部重啟')
          rb.type = 'button'
          rb.title = '重啟 ' + r.name + ' 上所有 session（agent-deck remote ' + r.name + ' session restart）'
          rb.disabled = !!restarting[r.name]
          rb.addEventListener('click', function (e) { e.stopPropagation(); restartRemote(r) })
          extra.appendChild(rb)
        }
        var key = 'r:' + r.name
        frag.appendChild(groupHead(key, 1, r.name, '(' + ss.length + ')', extra))
        if (!isOpen(key)) return
        if (!ss.length) {
          frag.appendChild(el('div', 'adk-rempty', r.online ? (filter ? '（沒有符合的 session）' : '（沒有 session）') : '無法連線' + (r.issue ? '：' + r.issue : '')))
          return
        }
        var groups = []
        var byGroup = {}
        ss.forEach(function (s) {
          var g = s.group || 'default'
          if (!byGroup[g]) { byGroup[g] = []; groups.push(g) }
          byGroup[g].push(s)
        })
        if (groups.length === 1) {
          ss.forEach(function (s) { frag.appendChild(sessionRow(r, s, 2)) })
        } else {
          groups.forEach(function (g) {
            var gkey = key + '/' + g
            frag.appendChild(groupHead(gkey, 2, g, '(' + byGroup[g].length + ')'))
            if (isOpen(gkey)) byGroup[g].forEach(function (s) { frag.appendChild(sessionRow(r, s, 3)) })
          })
        }
      })
    }
    sec.replaceChildren(frag)
  }

  // ---- the remote session view (covers the main pane): Terminal | Chat | 並排
  // Terminal = `agent-deck remote attach` over SSH, run by adk_proxy.py (/__adk/term) and shown with
  // the xterm.js that agent-deck already ships. Chat = agent-deck's own SessionChat on the remote timeline.
  var REMOTE_MODE_KEY = 'adk.remoteMode'
  var REMOTE_MODES = [['terminal', 'Terminal'], ['chat', 'Chat'], ['split', '並排']]
  var rterm = { key: '', name: '', id: '', el: null, term: null, fit: null, ws: null, ro: null, closed: false, mods: null, cols: 0, rows: 0 }
  var textEncoder = new TextEncoder()

  function remoteMode() {
    var m = lsGet(REMOTE_MODE_KEY, 'terminal')
    return (m === 'chat' || m === 'split') ? m : 'terminal'
  }

  function copyText(text, btn) {
    var done = function () { var t = btn.textContent; btn.textContent = '已複製'; setTimeout(function () { btn.textContent = t }, 1200) }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () {})
  }

  function attachCommand(name, title) {
    return 'agent-deck remote attach ' + name + ' "' + String(title || '').replace(/(["\\$`])/g, '\\$1') + '"'
  }

  function ensureView() {
    var main = document.querySelector('.app .main')
    if (!main) return null
    var view = main.querySelector(':scope > .adk-remote-view')
    if (view) return view
    view = el('div', 'adk-remote-view')
    var head = el('div', 'work-head adk-rv-head')
    var path = el('div', 'path')
    path.appendChild(el('span', 'kind adk-rv-kind', 'REMOTE'))
    path.appendChild(el('span', 'seg adk-rv-server'))
    path.appendChild(el('span', 'seg adk-rv-group'))
    path.appendChild(el('span', 'cur adk-rv-title'))
    head.appendChild(path)
    var chip = el('span', 'status-chip adk-rv-status')
    chip.appendChild(el('span', 'd'))
    chip.appendChild(el('span', 'adk-rv-status-text'))
    head.appendChild(chip)
    head.appendChild(el('div', 'adk-rv-fill'))
    ;[['stop', '□ Stop'], ['restart', '↻ Restart'], ['start', '▶ Start'], ['fork', '⑂ Fork']].forEach(function (a) {
      var ab = el('button', 'adk-rv-btn adk-rv-act', a[1])
      ab.type = 'button'
      ab.setAttribute('data-act', a[0])
      ab.addEventListener('click', function () {
        var f = remoteView && findRemote(remoteView.name, remoteView.id)
        if (f && f.session) remoteAction(f.remote, f.session, a[0])
      })
      head.appendChild(ab)
    })
    var copy = el('button', 'adk-rv-btn', '複製 attach 指令')
    copy.type = 'button'
    copy.title = '在 WSL 終端機貼上執行，也能接到這個遠端 session'
    copy.addEventListener('click', function () {
      var f = remoteView && findRemote(remoteView.name, remoteView.id)
      if (f && f.session) copyText(attachCommand(f.remote.name, f.session.title || f.session.id), copy)
    })
    head.appendChild(copy)
    var close = el('button', 'adk-rv-btn', '✕ 關閉')
    close.type = 'button'
    close.addEventListener('click', closeRemote)
    head.appendChild(close)
    view.appendChild(head)

    var bar = el('div', 'adk-rv-bar')
    var toggle = el('div', 'adk-rv-toggle')
    toggle.setAttribute('role', 'group')
    REMOTE_MODES.forEach(function (m) {
      var b = el('button', 'adk-rv-mode', m[1])
      b.type = 'button'
      b.setAttribute('data-mode', m[0])
      b.title = m[1] + '（Alt+' + (REMOTE_MODES.indexOf(m) + 1) + '）'
      b.addEventListener('click', function () { setRemoteMode(m[0]) })
      toggle.appendChild(b)
    })
    bar.appendChild(toggle)
    bar.appendChild(el('span', 'adk-rv-note'))
    view.appendChild(bar)

    var panes = el('div', 'adk-rv-panes')
    var termPane = el('div', 'adk-rv-term')
    termPane.appendChild(el('div', 'adk-rterm'))
    panes.appendChild(termPane)
    panes.appendChild(el('div', 'adk-rv-chat'))
    view.appendChild(panes)
    main.appendChild(view)
    chat.key = ''
    return view
  }

  function updateRemoteView() {
    if (!remoteView) return
    var view = ensureView()
    if (!view) return
    var f = findRemote(remoteView.name, remoteView.id)
    var s = f && f.session
    view.querySelector('.adk-rv-server').textContent = remoteView.name + ' /'
    view.querySelector('.adk-rv-group').textContent = (s && s.group ? s.group : 'default') + ' /'
    view.querySelector('.adk-rv-title').textContent = s ? (s.title || s.id) : remoteView.id
    var chip = view.querySelector('.adk-rv-status')
    var status = s ? effStatus(remoteView.name, s) : (f && f.remote && !f.remote.online ? 'offline' : 'unknown')
    chip.className = 'status-chip adk-rv-status ' + status
    view.querySelector('.adk-rv-status-text').textContent = status + (s && s.tool ? ' · ' + s.tool : '')
    // like the local header: a stopped / failed session offers Start, a live one offers Stop + Restart; Fork always
    var down = !!s && !isAlive(status)
    Array.prototype.forEach.call(view.querySelectorAll('.adk-rv-act'), function (b) {
      var act = b.getAttribute('data-act')
      b.hidden = !s || (act === 'start' ? !down : act === 'fork' ? false : down)
      b.disabled = !(f && f.remote && f.remote.online) || !!remoteActionBusy[remoteView.name + '/' + remoteView.id]
    })
    view.querySelector('.adk-rv-note').textContent =
      'SSH → ' + remoteView.name + '　·　終端機內按 Ctrl+Q 會中斷連線（session 仍在 server 上執行）'
    applyRemoteMode(view)
  }

  function applyRemoteMode(view) {
    if (!remoteView) return
    var mode = remoteMode()
    view.querySelector('.adk-rv-panes').setAttribute('data-mode', mode)
    Array.prototype.forEach.call(view.querySelectorAll('.adk-rv-mode'), function (b) {
      var want = b.getAttribute('data-mode') === mode ? 'true' : 'false'
      if (b.getAttribute('aria-pressed') !== want) b.setAttribute('aria-pressed', want)
    })
    if (mode !== 'chat') ensureTerminal(view.querySelector('.adk-rterm'), remoteView.name, remoteView.id)
    if (mode !== 'terminal') mountChat(view.querySelector('.adk-rv-chat'), remoteView.name, remoteView.id)
    setTimeout(fitTerminal, 60)
  }

  function setRemoteMode(mode) {
    lsSet(REMOTE_MODE_KEY, mode)
    var view = document.querySelector('.adk-remote-view')
    if (view && remoteView) applyRemoteMode(view)
    if (mode !== 'chat') setTimeout(focusRemoteTerminal, 80)
    else focusChatSoon()
  }

  function mountChat(body, name, id) {
    var key = name + '/' + id
    if (chat.key === key && chat.body === body && body.firstChild) return
    chat.key = key
    chat.body = body
    if (!chat.mods) chat.mods = Promise.all([import('htm/preact'), import('/static/app/SessionChat.js')])
    chat.mods.then(function (m) {
      if (!remoteView || chat.key !== key) return
      var p = m[0]
      var SessionChat = m[1].SessionChat
      p.render(null, body)
      p.render(p.html`<${SessionChat} key=${key} sessionId=${id} remoteName=${name} active=${true}/>`, body)
    }).catch(function (err) {
      chat.mods = null
      chat.key = ''
      body.textContent = ''
      body.appendChild(el('p', 'adk-hint', '無法載入 Chat 元件（' + (err && err.message) + '）。這個 agent-deck 版本可能太舊，請在 WSL 執行 agent-deck update。'))
    })
  }

  function unmountChat() {
    var body = chat.body
    chat.key = ''
    chat.body = null
    if (body && chat.mods) chat.mods.then(function (m) { m[0].render(null, body) }).catch(function () {})
  }

  // ---- remote terminal
  function ensureTerminal(frame, name, id) {
    var key = name + '/' + id
    if (rterm.key === key && rterm.el === frame) return
    closeTerminal()
    rterm.key = key
    rterm.name = name
    rterm.id = id
    rterm.el = frame
    frame.textContent = ''
    if (!rterm.mods) rterm.mods = Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')])
    rterm.mods.then(function (m) {
      if (rterm.key !== key || rterm.el !== frame) return
      var opts = apTermOptions()     // same look as agent-deck's terminal, or the 外觀 settings
      opts.cursorBlink = true
      opts.scrollback = 10000
      opts.linkHandler = pvOscHandler(function () { return pvRemoteCtx(name, id) })
      var term = new m[0].Terminal(opts)
      term.__adkRemote = true
      var fit = new m[1].FitAddon()
      term.loadAddon(fit)
      term.open(frame)
      pvInstallLinks(term, function () { return pvRemoteCtx(name, id) })
      remoteTermKeys(term, frame)
      tbHookTerm(term)
      rterm.term = term
      rterm.fit = fit
      term.onData(termInput)
      rterm.ro = new ResizeObserver(function () { fitTerminal() })
      rterm.ro.observe(frame)
      fitTerminal()
      connectTerminal()
      if (remoteMode() !== 'chat') term.focus()
    }).catch(function (err) {
      rterm.mods = null
      frame.textContent = '無法載入終端機元件（' + (err && err.message) + '）。這個 agent-deck 版本可能太舊，請在 WSL 執行 agent-deck update。'
    })
  }

  // Type in the remote terminal exactly like in agent-deck's own (local) one:
  //   Shift+Enter -> \n (Ctrl+J): a new line in Claude Code / Codex instead of sending the message
  //   copy on select, agent-deck's paste fix, and OSC 52 copies from the agent / tmux.
  // Ctrl+V in a browser terminal reaches the program as a raw 0x16. Claude Code answers that by reading the system
  // clipboard itself (to look for an image), which on WSL takes ~0.6 s before anything shows up; a native terminal
  // (Windows Terminal) never sends it, it pastes the text as a bracketed paste. So: keep the key away from xterm, let
  // the browser paste (agent-deck's own paste handler -> terminal.paste(text), ~15 ms). If the clipboard has no text
  // but a file / image, send the 0x16 after all, so the program can still take the image. Setting: Aa 外觀.
  function fastPasteOn() { return !AP || AP.load().fastPaste !== false }
  function installFastPaste(term, fallbackHost) {
    var host = (term && term.element) || fallbackHost
    if (!host || host.__adkFastPaste) return
    host.__adkFastPaste = true
    var zToast = 0
    host.addEventListener('keydown', function (e) {   // Ctrl+Z would suspend Claude Code ("Run fg"), which a browser terminal cannot recover
      if (e.isComposing || !e.ctrlKey || e.shiftKey || e.altKey || e.metaKey || e.key !== 'z') return
      if (AP && AP.load().blockSuspend === false) return
      e.preventDefault()
      e.stopImmediatePropagation()
      if (e.repeat || Date.now() - zToast < 4000) return
      zToast = Date.now()
      toast('Ctrl+Z 已停用：它會把 Claude Code 丟到背景暫停。要還原輸入請用 Ctrl+_（可在 Aa 外觀 → 終端機重新開啟）')
    }, true)
    var armed = 0                           // when Ctrl+V was last pressed: only that paste may fall back to a raw Ctrl+V
    host.addEventListener('keydown', function (e) {
      if (e.isComposing || !e.ctrlKey || e.shiftKey || e.altKey || e.metaKey || e.key !== 'v') return
      if (!fastPasteOn()) return
      armed = Date.now()
      e.stopImmediatePropagation()          // not preventDefault: the browser still performs the paste
    }, true)
    host.addEventListener('paste', function (e) {
      var fromCtrlV = Date.now() - armed < 1500       // not Ctrl+Shift+V, the context menu or Shift+Insert
      armed = 0
      var cd = e.clipboardData
      if (!fromCtrlV || !cd || !fastPasteOn() || cd.getData('text/plain')) return
      var types = Array.prototype.slice.call(cd.types || [])
      if (types.indexOf('Files') < 0 && !/image\//.test(types.join(' '))) return
      e.preventDefault()
      e.stopPropagation()                   // xterm's own paste would add an empty bracketed paste after it
      try { term.input('\x16', true) } catch (err) { /* ignore */ }
    }, true)
  }

  // Alt+click on an inline-code span in a terminal (Claude Code draws `like this` in one palette colour, 153 by
  // default) pastes that span into the input line. Only the clicked line is looked at. Anything unexpected -> do
  // nothing and let xterm handle the click as usual; the paste never presses Enter.
  function pickCfg() {
    var o = AP ? AP.load() : {}
    return { on: o.termPick !== false, color: (typeof o.pickColor === 'number') ? o.pickColor : 153 }
  }
  function pickRun(buf, y, x, color) {
    var cell = buf.getNullCell()
    function hit(line, cx, strict) {
      var c = line.getCell(cx, cell)
      if (!c) return false
      if (c.getWidth() === 0) return !strict && cx > 0 && hit(line, cx - 1, false)    // second half of a wide character
      return c.isFgPalette() && c.getFgColor() === color && !c.isInverse() && c.isBgDefault()
    }
    // the coloured run around column x of one line: [from, to, last column holding text], or null
    function span(line, cx) {
      var last = line.length - 1
      if (cx > 0) { var c0 = line.getCell(cx, cell); if (c0 && c0.getWidth() === 0) cx-- }   // clicked the right half of a wide character
      if (!hit(line, cx, true)) return null
      var from = cx, to = cx
      while (from > 0 && hit(line, from - 1, false)) from--
      while (to < last && hit(line, to + 1, false)) to++
      return { from: from, to: to }
    }
    function used(line) {                                                      // columns up to the last non-blank
      for (var c = line.length - 1; c >= 0; c--) { var k = line.getCell(c, cell); var ch = k && k.getChars(); if (ch && ch !== ' ') return c + 1 }
      return 0
    }
    function firstText(line) { var t = line.translateToString(false); return t.length - t.replace(/^s+/, '').length }
    var line = buf.getLine(y)
    if (!line) return ''
    var sp = span(line, x)
    if (!sp) return ''
    var parts = [line.translateToString(false, sp.from, sp.to + 1)]
    // Claude Code wraps long text itself, so a long path / command can continue on the next line (indented):
    // follow it only when the line is nearly full and the next line starts with the same colour
    var cur = line, from = sp.from, to = sp.to, n = 0
    while (n++ < 3 && used(cur) - 1 === to && to >= cur.length - 14) {
      var nxt = buf.getLine(y + n)
      if (!nxt) break
      var ft = firstText(nxt)
      var s2 = span(nxt, ft)
      if (!s2 || s2.from !== ft) break
      parts.push(nxt.translateToString(false, s2.from, s2.to + 1))
      cur = nxt; to = s2.to
    }
    n = 0
    cur = line
    while (n++ < 3 && from === firstText(cur) && y - n >= 0) {
      var prv = buf.getLine(y - n)
      if (!prv || used(prv) < prv.length - 14) break
      var s3 = span(prv, used(prv) - 1)
      if (!s3 || s3.to !== used(prv) - 1) break
      parts.unshift(prv.translateToString(false, s3.from, s3.to + 1))
      cur = prv; from = s3.from
      if (from !== firstText(prv)) break
    }
    return parts.join('').trim()
  }
  function pickText(term, host, e, color) {
    var scr = host.querySelector('.xterm-screen') || host
    var r = scr.getBoundingClientRect()
    if (!term.cols || !term.rows || r.width <= 0 || r.height <= 0) return ''
    var col = Math.floor((e.clientX - r.left) / (r.width / term.cols))
    var row = Math.floor((e.clientY - r.top) / (r.height / term.rows))
    if (col < 0 || row < 0 || col >= term.cols || row >= term.rows) return ''
    var buf = term.buffer.active
    var text = pickRun(buf, buf.viewportY + row, col, color)
    if (text.length < 2 || text.length > 200 || /…$/.test(text)) return ''
    // the status line / usage counters share the colour: 442.8k tok, 45%, $1.20, 1.2k/200k
    if (/^[\d.,]+\s?[kKmM]?(\s?tok(en)?s?)?$|^[\d.,]+\s?%$|^\$[\d.,]+$|^[\d.,]+[kKmM]?\/[\d.,]+[kKmM]?$/.test(text)) return ''
    return text
  }
  function installTermPick(term, fallbackHost) {
    var host = (term && term.element) || fallbackHost
    if (!host) return
    host.__adkPickTerm = term                    // the frame may be reused by a new terminal: always act on the latest
    if (host.__adkPick) return
    host.__adkPick = true
    host.addEventListener('mousedown', function (e) {
      var term = host.__adkPickTerm
      if (e.button !== 0 || !e.altKey || e.ctrlKey || e.shiftKey || e.metaKey) return
      try {
        var cfg = pickCfg()
        if (!cfg.on) return
        var text = pickText(term, host, e, cfg.color)
        if (!text) return
        e.preventDefault()
        e.stopImmediatePropagation()
        term.paste(text)
        term.focus()
      } catch (err) { /* never get in the way of the terminal's own mouse handling */ }
    }, true)
  }

  function remoteTermKeys(term, frame) {
    installFastPaste(term, frame)
    installTermPick(term, frame)
    term.attachCustomKeyEventHandler(function (e) {
      if (e.type === 'keydown' && !e.isComposing && e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        termInput('\n')
        e.preventDefault()          // also stops the keypress that would send \r
        return false
      }
      return true
    })
    term.onSelectionChange(function () {
      var text = term.getSelection()
      if (text && navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(function () {})
    })
    Promise.all([import('/static/app/terminalPaste.js'), import('/static/app/terminalClipboard.js')]).then(function (m) {
      if (rterm.term !== term) return
      ;(term.element || frame).addEventListener('paste', m[0].createPasteHandler(term), true)
      m[1].registerOsc52Handler(term)
    }).catch(function () { /* older agent-deck: xterm's own paste still works */ })
  }

  function fitTerminal() {
    var t = rterm.term
    if (!t || !rterm.fit || !rterm.el || rterm.el.offsetParent === null) return   // hidden (Chat mode)
    try { rterm.fit.fit() } catch (e) { return }
    if (t.cols !== rterm.cols || t.rows !== rterm.rows) {
      rterm.cols = t.cols
      rterm.rows = t.rows
      if (rterm.ws && rterm.ws.readyState === 1) rterm.ws.send(JSON.stringify({ type: 'resize', cols: t.cols, rows: t.rows }))
    }
  }

  function connectTerminal() {
    var t = rterm.term
    if (!t) return
    rterm.closed = false
    var url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/__adk/term' +
      '?remote=' + encodeURIComponent(rterm.name) + '&session=' + encodeURIComponent(rterm.id) +
      '&cols=' + (t.cols || 120) + '&rows=' + (t.rows || 32)
    t.write('\x1b[90m透過 SSH 連線到 ' + rterm.name + ' …\x1b[0m\r\n')
    var ws
    try { ws = new WebSocket(url) } catch (e) { endTerminal(null, null, null, e.message); return }
    ws.binaryType = 'arraybuffer'
    rterm.ws = ws
    ws.onopen = function () {   // the size may have changed while connecting
      rterm.cols = t.cols
      rterm.rows = t.rows
      ws.send(JSON.stringify({ type: 'resize', cols: t.cols, rows: t.rows }))
    }
    // flow control: a program printing very fast (yes, a big cat, a build log) must not pile up megabytes
    // that xterm still has to draw (Ctrl+C would take minutes to show). Past ~512 KB not yet drawn, ask the
    // proxy to stop reading; resume once it is drawn.
    var pend = 0, held = false
    ws.onmessage = function (ev) {
      if (rterm.ws !== ws) return
      if (typeof ev.data === 'string') {
        var msg = {}
        try { msg = JSON.parse(ev.data) } catch (e) { /* ignore */ }
        if (msg.type === 'exit') endTerminal(ws, msg.code)
        return
      }
      var bytes = new Uint8Array(ev.data)
      pend += bytes.length
      t.write(bytes, function () {
        pend -= bytes.length
        if (held && pend < 65536 && rterm.ws === ws && ws.readyState === 1) { held = false; ws.send(JSON.stringify({ type: 'resume' })) }
      })
      if (!held && pend > 524288 && ws.readyState === 1) { held = true; ws.send(JSON.stringify({ type: 'pause' })) }
    }
    ws.onclose = function (ev) { if (rterm.ws === ws) endTerminal(ws, null, ev) }
  }

  function endTerminal(ws, code, ev, err) {
    if (rterm.ws !== ws || !rterm.term) return
    rterm.ws = null
    rterm.closed = true
    var why = ''
    if (err) why = '：' + err
    else if (ev && code == null && ev.code === 1006) why = '（無法建立連線：請重新整理視窗；若仍失敗，確認 agent-deck 能用 SSH 連到這台 server）'
    rterm.term.write('\r\n\x1b[33m[連線已結束' + (code != null ? '，代碼 ' + code : '') + why + '　按 Enter 重新連線]\x1b[0m\r\n')
    try { if (ws) ws.close() } catch (e) { /* ignore */ }
  }

  function termInput(data) {
    if (rterm.closed) {
      if (data.indexOf('\r') >= 0) { rterm.term.write('\r\n'); connectTerminal() }
      return
    }
    if (rterm.ws && rterm.ws.readyState === 1) rterm.ws.send(textEncoder.encode(data))
  }

  function closeTerminal() {
    var ws = rterm.ws
    rterm.ws = null
    if (ws) { ws.onclose = null; try { ws.close() } catch (e) { /* ignore */ } }
    if (rterm.ro) rterm.ro.disconnect()
    if (rterm.term) { try { rterm.term.dispose() } catch (e) { /* ignore */ } }
    rterm.key = ''
    rterm.el = null
    rterm.term = null
    rterm.fit = null
    rterm.ro = null
    rterm.cols = 0
    rterm.rows = 0
  }

  function focusRemoteTerminal() {
    if (rterm.term && remoteMode() !== 'chat') rterm.term.focus()
  }

  function openRemote(name, id) {
    remoteView = { name: name, id: id }
    try { sessionStorage.setItem(REMOTE_VIEW_KEY, JSON.stringify(remoteView)) } catch (e) { /* ignore */ }
    root.classList.add('adk-remote-open')
    if (typeof touchMru === 'function') touchMru('r:' + name + '/' + id)
    updateSeen()
    updateRemoteView()
    renderRemotes()
  }

  function closeRemote() {
    if (!remoteView) return
    remoteView = null
    try { sessionStorage.removeItem(REMOTE_VIEW_KEY) } catch (e) { /* ignore */ }
    root.classList.remove('adk-remote-open')
    closeTerminal()
    unmountChat()
    var view = document.querySelector('.adk-remote-view')
    if (view) view.remove()
    renderRemotes()
  }

  // leave the remote view when the user goes back to local things
  document.addEventListener('click', function (e) {
    if (!remoteView || !e.target || !e.target.closest) return
    var t = e.target
    if (t.closest('.adk-remotes') || t.closest('.adk-remote-view') || t.closest('.top-tab[data-adk-tab="search"]')) return
    if (t.closest('.sidebar .sess') || t.closest('.sidebar .side-group-head') ||
        t.closest('.top-tab') || t.closest('.top-search') || t.closest('.mob-tabs')) closeRemote()
  }, true)
  var pushState = history.pushState
  history.pushState = function () {
    var out = pushState.apply(this, arguments)
    if (remoteView) closeRemote()     // the app selected a local session / group
    if (typeof noteLocation === 'function') noteLocation()
    return out
  }
  // typing in the sidebar filter also filters the remote rows
  document.addEventListener('input', function (e) {
    if (e.target && e.target.closest && e.target.closest('.sidebar .side-filter')) renderRemotes()
  }, true)
  // Fleet page: remote session tiles open the same view
  document.addEventListener('click', function (e) {
    var tile = e.target && e.target.closest && e.target.closest('.fleet-remote-card .fleet-remote-session-tile')
    if (!tile) return
    var card = tile.closest('.fleet-remote-card')
    var name = card && card.getAttribute('data-remote-name')
    var id = tile.getAttribute('data-session-id')
    if (name && id) { e.stopPropagation(); openRemote(name, id) }
  }, true)

  // agent-deck's own row shows Start (not Stop) for an idle session, although its process is alive. Show Stop there,
  // like running / waiting sessions, and make the click stop it.
  function syncIdleStop() {
    var btns = document.querySelectorAll('.sidebar .sess:not(.adk-rsess) .actions [data-testid="session-start-btn"]')
    Array.prototype.forEach.call(btns, function (b) {
      var row = b.closest('.sess'), path = b.querySelector('path')
      if (!row || !path) return
      var idle = !!row.querySelector('.dot.idle')
      if (idle) {
        if (!b.hasAttribute('data-adk-orig')) b.setAttribute('data-adk-orig', path.getAttribute('d') || ICON.play)
        if (path.getAttribute('d') !== ICON.stop) path.setAttribute('d', ICON.stop)
        b.title = 'Stop'; b.classList.remove('good'); b.setAttribute('data-adk-stop', '1')
      } else if (b.hasAttribute('data-adk-stop')) {
        path.setAttribute('d', b.getAttribute('data-adk-orig') || ICON.play)
        b.title = 'Start'; b.classList.add('good'); b.removeAttribute('data-adk-stop')
      }
    })
  }
  document.addEventListener('click', function (e) {
    var b = e.target && e.target.closest && e.target.closest('.sidebar .sess:not(.adk-rsess) .actions [data-adk-stop]')
    if (!b) return
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation()
    var row = b.closest('.sess'), tt = row.querySelector('.tt'), title = tt ? tt.textContent : ''
    fetch('/api/sessions', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json() })
      .then(function (d) {
        var key = row.getAttribute('data-row-key') || ''
        var c = ((d && d.sessions) || []).filter(function (x) {
          return x.title === title && (!x.archivedAt || String(x.archivedAt).indexOf('0001') === 0)
        })
        if (c.length > 1) c = c.filter(function (x) { return key.indexOf(x.id) >= 0 })
        if (c.length !== 1) throw new Error('找不到唯一符合的 session')
        return fetch('/api/sessions/' + encodeURIComponent(c[0].id) + '/stop', { method: 'POST', credentials: 'same-origin' })
      })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status) })
      .catch(function (err) { toast('停止失敗：' + String(err && err.message || err), 5000) })
  }, true)

  function scanRemotes() {
    syncIdleStop()
    applyLocalSeen()
    var list = document.querySelector('.sidebar .side-list')
    if (list && remotes.data) {
      var sec = list.querySelector(':scope > .adk-remotes')
      if (!sec || list.lastElementChild !== sec) renderRemotes()
    }
    if (remoteView && !document.querySelector('.app .main > .adk-remote-view')) updateRemoteView()
  }

  try {
    var saved = JSON.parse(sessionStorage.getItem(REMOTE_VIEW_KEY) || 'null')
    if (saved && saved.name && saved.id) {
      remoteView = saved
      root.classList.add('adk-remote-open')
    }
  } catch (e) { /* ignore */ }
  loadRemotes()

  // ------------------------------------------------------------------ keyboard: session switcher & friends
  //   Alt+`          open the switcher (hold Alt like Alt+Tab; tap ` again to move; release Alt to switch)
  //   Alt+Shift+`    move backwards;  1–9 pick directly;  ↑↓ move;  Enter switch;  Esc cancel
  //   Alt+W          jump to the next session waiting for you
  //   Alt+1 / 2 / 3  Terminal / Chat / 並排 for the current session
  // Alt+Tab itself belongs to Windows, so ` (the key right above Tab) stands in for it.
  var MRU_KEY = 'adk.mru'
  var STATUS_RANK = { waiting: 0, running: 1, error: 2, starting: 3, idle: 4, stopped: 5 }
  var mru = []
  try { mru = JSON.parse(lsGet(MRU_KEY, '[]')) || [] } catch (e) { mru = [] }
  var localSessions = []
  var sw = { open: false, items: [], idx: 0, el: null }

  function touchMru(key) {
    if (!key) return
    mru = [key].concat(mru.filter(function (k) { return k !== key })).slice(0, 60)
    lsSet(MRU_KEY, JSON.stringify(mru))
  }
  function currentKey() {
    if (remoteView) return 'r:' + remoteView.name + '/' + remoteView.id
    var m = location.pathname.match(/^\/s\/([^/]+)$/)
    return m ? 'l:' + decodeURIComponent(m[1]) : ''
  }
  function noteLocation() {
    var k = currentKey()
    if (k && k.charAt(0) === 'l') touchMru(k)
  }
  window.addEventListener('popstate', function () { setTimeout(noteLocation, 0) })

  function loadLocal() {
    fetch('/api/menu', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null })
      .then(function (d) {
        if (!d || !Array.isArray(d.items)) return
        localSessions = d.items.filter(function (it) { return it && it.type === 'session' && it.session }).map(function (it) { return answered(it.session) })
        if (sw.open) refreshSwitcherStatus()
        updateLocalSeen(); applyLocalSeen()
      })
      .catch(function () { /* keep the last list */ })
  }

  function allEntries() {
    var list = []
    localSessions.forEach(function (s) {
      list.push({ key: 'l:' + s.id, kind: 'local', id: s.id, title: s.title || s.id, status: effLocal(s), rawStatus: s.status || 'idle',
        tool: s.tool || '', group: s.groupPath || '', where: '本機',
        bg: !!s.bgWait || (s.status !== 'running' && jobsOf(s).some(function (x) { return !x.service })), bgTitle: bgTitle(s),
        bgAge: Math.round(jobsOf(s).reduce(function (m, x) { return x.service ? m : Math.max(m, x.age) }, 0) / 60) })
    })
    var rs = remotes.data && Array.isArray(remotes.data.remotes) ? remotes.data.remotes : []
    rs.forEach(function (r) {
      liveSessions(r).forEach(function (s) {
        list.push({ key: 'r:' + r.name + '/' + s.id, kind: 'remote', name: r.name, id: s.id, title: s.title || s.id,
          status: effStatus(r.name, s), rawStatus: s.status || 'idle', tool: s.tool || '', group: s.group || '', where: r.name, bg: !!s.bgWait, bgTitle: bgTitle({}) })
      })
    })
    return list
  }

  // current session first, then most recently used, then the rest (waiting first)
  function orderedEntries() {
    var cur = currentKey()
    var rank = {}
    mru.forEach(function (k, i) { rank[k] = i })
    var srank = function (e) { return STATUS_RANK[e.status] !== undefined ? STATUS_RANK[e.status] : 9 }
    return allEntries().sort(function (a, b) {
      if (a.key === cur) return -1
      if (b.key === cur) return 1
      var ra = rank[a.key] !== undefined ? rank[a.key] : 1e6
      var rb = rank[b.key] !== undefined ? rank[b.key] : 1e6
      if (ra !== rb) return ra - rb
      if (srank(a) !== srank(b)) return srank(a) - srank(b)
      return (a.where + a.title).localeCompare(b.where + b.title)
    })
  }

  function toast(text, ms) {
    var t = el('div', 'adk-toast', text)
    document.body.appendChild(t)
    ms = ms || (text.length > 30 ? 3200 : 1400)
    setTimeout(function () { t.classList.add('out') }, ms)
    setTimeout(function () { t.remove() }, ms + 400)
  }

  function openSwitcher(dir) {
    sw.items = orderedEntries()
    if (!sw.items.length) { toast('還沒有可以切換的 session'); return }
    sw.open = true
    var hasCurrent = sw.items[0].key === currentKey()
    sw.idx = dir < 0 ? sw.items.length - 1 : (hasCurrent && sw.items.length > 1 ? 1 : 0)
    renderSwitcher()
    loadLocal()
  }

  function refreshSwitcherStatus() {
    var fresh = {}
    allEntries().forEach(function (e) { fresh[e.key] = e })
    sw.items = sw.items.map(function (e) { return fresh[e.key] || e })   // keep the order while it is open
    renderSwitcher()
  }

  function renderSwitcher() {
    if (!sw.open) return
    if (!sw.el) {
      sw.el = el('div', 'adk-switcher')
      sw.el.addEventListener('mousedown', function (e) { if (e.target === sw.el) closeSwitcher() })
      document.body.appendChild(sw.el)
    }
    var box = el('div', 'adk-sw-box')
    box.setAttribute('role', 'dialog')
    box.setAttribute('aria-label', '切換 session')
    box.appendChild(el('div', 'adk-sw-head', '切換 SESSION（' + sw.items.length + '）'))
    var list = el('div', 'adk-sw-list')
    var selRow = null
    sw.items.forEach(function (it, i) {
      var row = el('div', 'adk-sw-row ' + it.status + (i === sw.idx ? ' sel' : ''))
      row.appendChild(el('span', 'adk-sw-num', i < 9 ? String(i + 1) : ''))
      var dot = el('span', 'dot ' + it.status)
      dot.style.width = '8px'
      dot.style.height = '8px'
      row.appendChild(dot)
      row.appendChild(el('span', 'adk-sw-title', it.title))
      row.appendChild(el('span', 'adk-sw-meta', [it.status === 'waiting' ? '等待回覆' : it.status, it.tool, it.group].filter(Boolean).join(' · ')))
      row.appendChild(el('span', 'adk-sw-where' + (it.kind === 'remote' ? ' remote' : ''), it.where))
      row.addEventListener('mouseenter', function () { if (sw.idx !== i) { sw.idx = i; markSelection() } })
      row.addEventListener('click', function () { commitSwitcher(i) })
      if (i === sw.idx) selRow = row
      list.appendChild(row)
    })
    box.appendChild(list)
    var foot = el('div', 'adk-sw-foot')
    foot.innerHTML = '<kbd>Alt</kbd>+<kbd>`</kbd> 下一個　<kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>`</kbd> 上一個　放開 <kbd>Alt</kbd> 切換　<kbd>1</kbd>–<kbd>9</kbd> 直接選　<kbd>Esc</kbd> 取消<br>' +
      '<kbd>Alt</kbd>+<kbd>W</kbd> 下一個等待回覆的 session　<kbd>Alt</kbd>+<kbd>1</kbd>/<kbd>2</kbd>/<kbd>3</kbd> Terminal / Chat / 並排　<kbd>Alt</kbd>+<kbd>O</kbd> 成品面板　<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> 搜尋對話　<kbd>F1</kbd> 全部快捷鍵'
    box.appendChild(foot)
    sw.el.replaceChildren(box)
    if (selRow) selRow.scrollIntoView({ block: 'nearest' })
  }

  function markSelection() {
    if (!sw.el) return
    Array.prototype.forEach.call(sw.el.querySelectorAll('.adk-sw-row'), function (r, i) { r.classList.toggle('sel', i === sw.idx) })
    var sel = sw.el.querySelector('.adk-sw-row.sel')
    if (sel) sel.scrollIntoView({ block: 'nearest' })
  }

  function moveSwitcher(d) {
    if (!sw.items.length) return
    sw.idx = (sw.idx + d + sw.items.length) % sw.items.length
    markSelection()
  }

  function closeSwitcher() {
    sw.open = false
    if (sw.el) { sw.el.remove(); sw.el = null }
  }

  function commitSwitcher(i) {
    var it = sw.items[i === undefined ? sw.idx : i]
    closeSwitcher()
    if (it && it.key !== currentKey()) goTo(it)
    else if (it) focusCurrent()
  }

  function focusLocalTerminal() {
    var ta = document.querySelector('.term-wrap .session-terminal .xterm-helper-textarea')
    if (ta) ta.focus()
  }
  function focusCurrent() {
    if (remoteView) focusRemoteTerminal(); else focusLocalTerminal()
  }

  function goTo(it) {
    if (it.kind === 'remote') {
      openRemote(it.name, it.id)
      setTimeout(focusRemoteTerminal, 250)
      return
    }
    if (remoteView) closeRemote()
    openSession(it.id)
    touchMru(it.key)
    setTimeout(focusLocalTerminal, 300)
  }

  function nextWaiting() {
    var list = allEntries().filter(function (e) { return e.status === 'waiting' })
    if (!list.length) { toast('目前沒有等待回覆的 session'); return }
    list.sort(function (a, b) { return (a.where + a.title).localeCompare(b.where + b.title) })
    var cur = currentKey()
    var at = -1
    list.forEach(function (e, i) { if (e.key === cur) at = i })
    var it = list[(at + 1) % list.length]
    if (it.key === cur) { toast('只有目前這個 session 在等待回覆'); return }
    toast('→ ' + it.title + '（' + it.where + '）')
    goTo(it)
  }

  // ------------------------------------------------------------------ 待處理: a second sidebar tab
  // Seen is a display status; pending capsules remain until explicitly dismissed.
  // Persist the activity that was dismissed so a new response can bring it back.
  var PEND_TAB_KEY = 'adk.sideTab'
  var PEND_ITEMS_KEY = 'adk.pendingItems'
  var pendingItems = {}
  try { pendingItems = JSON.parse(lsGet(PEND_ITEMS_KEY, '{}')) || {} } catch (e) { pendingItems = {} }
  var pend = { tab: lsGet(PEND_TAB_KEY, 'all') === 'pend' ? 'pend' : 'all', els: {}, gh: {}, fly: {}, first: {}, sig: '', n: 0, tabs: null, panel: null }
  function pendOn() { return !AP || AP.load().pendTab !== false }
  function entryActivity(e) {
    var raw = e.kind === 'remote' ? ((findRemote(e.name, e.id) || {}).session || {}).last_activity_at : lastAct[e.id]
    return raw ? String(raw) : ''
  }
  function entryAt(e) {
    var t = Date.parse(entryActivity(e))
    if (isNaN(t)) t = pend.first[e.key] || (pend.first[e.key] = Date.now())
    return t
  }
  function isRun(e) { return e.rawStatus === 'running' || !!e.bg }
  function pendEntries() {
    var changed = false, es = [], landed = [], top = Date.now()
    allEntries().forEach(function (e) {
      var item = pendingItems[e.key], act = entryActivity(e), resurfaced = false
      if (isRun(e)) {
        if (!item) item = pendingItems[e.key] = { kept: false, act: act }
        if (!item.ran) { item.ran = true; changed = true }
        es.push(e)
        return
      }
      if (e.rawStatus === 'waiting') {
        if (!item) { item = pendingItems[e.key] = { kept: true, act: act }; changed = true }
        else if (!item.kept && (item.ran || (act && item.act && act !== item.act))) {
          item.kept = true; item.act = act; resurfaced = true; changed = true
        } else if (!item.act && act) { item.act = act; changed = true }
      }
      // agent-deck may keep an old "read" mark, mostly for codex: the answer then ends in idle without ever being waiting
      if (item && !item.kept && item.ran) {
        if (e.rawStatus === 'idle') { item.kept = true; item.act = act; changed = true }
        else if (e.rawStatus === 'stopped') { item.ran = false; changed = true }
      }
      if (!item || !item.kept) return
      e.at = entryAt(e)
      e.pending = true
      es.push(e)
      if (item.ran || resurfaced) { landed.push(e); item.ran = false }
      else if (!item.pileAt && !isNaN(Date.parse(act))) { item.pileAt = e.at; changed = true }
      e.pileAt = item.pileAt || e.at
      top = Math.max(top, e.pileAt)
    })
    // Activity timestamps can lag the status update. A returning capsule joins the
    // top of the existing pile, and later timestamps must not move it underneath.
    landed.sort(function (a, b) { return a.at - b.at })
    landed.forEach(function (e) {
      e.pileAt = pendingItems[e.key].pileAt = ++top
      changed = true
    })
    if (changed) lsSet(PEND_ITEMS_KEY, JSON.stringify(pendingItems))
    return es
  }
  window.addEventListener('storage', function (e) {
    if (e.key !== PEND_ITEMS_KEY) return
    try { pendingItems = JSON.parse(e.newValue || '{}') || {} } catch (err) { pendingItems = {} }
    pend.sig = ''; renderPend()
  })
  // The look: soft clay capsules with a dark face cut out of the body. Colours are the UI's own accents (yellow = waiting,
  // teal = running and red = error stay free). The face (eyes, mouth) and the shape come from the session's name, so a
  // session always looks the same. Faces are drawn in a 44 x 30 box with currentColor.
  var CLAY_COLORS = ['var(--tn-blue, #7aa2f7)', 'var(--tn-purple, #bb9af7)', 'var(--tn-lime, #9ece6a)']
  var CLAY_EYES = [[3.5, 5.4, 16], [4.2, 4.2, 15], [2.8, 6.2, 16.5], [3, 3, 14], [4.6, 5, 16]]
  var CLAY_MOUTHS = ['smile', 'cat', 'dot', 'flat']
  var CLAY_ST = ' fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2.2"'
  function clayEye(cx, cy, rx, ry) {
    return '<ellipse cx="' + cx + '" cy="' + cy + '" rx="' + rx + '" ry="' + ry + '" fill="currentColor"/><circle cx="' + (cx - rx * .35) + '" cy="' + (cy - ry * .4) + '" r="' + Math.max(.9, rx * .34) + '" fill="#fff" opacity=".9"/>'
  }
  function clayHash(s) { var h = 0; for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h }
  function clayRng(seed) { return function () { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 } }
  function clayPersona(key) {
    var r = clayRng(clayHash(key) || 1), E = CLAY_EYES[Math.floor(r() * CLAY_EYES.length)], px = function (a, b) { return (a + r() * b).toFixed(0) + 'px' }
    return { rx: E[0], ry: E[1], gap: E[2], mouth: CLAY_MOUTHS[Math.floor(r() * CLAY_MOUTHS.length)],
      rad: px(12, 7) + ' ' + px(13, 7) + ' ' + px(12, 7) + ' ' + px(13, 7) + ' / ' + px(13, 6) + ' ' + px(12, 6) + ' ' + px(14, 6) + ' ' + px(12, 6),
      v: r().toFixed(2), rot: ((r() - .5) * 1.4).toFixed(2) + 'deg', inset: Math.round(r() * 22) + 'px', al: r() < .5 ? 'flex-start' : 'flex-end' }
  }
  function clayFace(kind, p) {
    var a = 22 - p.gap, b = 22 + p.gap, cy = 13, rx = p.rx, ry = p.ry, ST = CLAY_ST
    var M = { smile: '<path d="M19 23 Q22 25.6 25 23"' + ST + '/>', cat: '<path d="M18.5 22.5 Q20.3 25.3 22 22.8 Q23.7 25.3 25.5 22.5"' + ST + ' stroke-width="1.9"/>',
      dot: '<circle cx="22" cy="23.6" r="1.6" fill="currentColor"/>', flat: '<path d="M19.5 23.5 H24.5"' + ST + '/>' }[p.mouth]
    var L = function (inner) { return '<g class="adk-look">' + inner + '</g>' }
    var cheeks = '<ellipse cx="' + (a - 1) + '" cy="21.5" rx="3.2" ry="2" fill="#ff7d96" opacity=".55"/><ellipse cx="' + (b + 1) + '" cy="21.5" rx="3.2" ry="2" fill="#ff7d96" opacity=".55"/>'
    var arc = function (cx, w) { return '<path d="M' + (cx - 4.5) + ' 16 Q' + cx + ' ' + (16 - w) + ' ' + (cx + 4.5) + ' 16"' + ST + ' stroke-width="2.5"/>' }
    switch (kind) {
      case 'attentive': return L('<g class="adk-eyes">' + clayEye(a, cy, rx, ry) + clayEye(b, cy, rx, ry) + '</g>' + M)
      case 'thinking': return L('<g class="adk-eyes">' + clayEye(a, 12, rx * .85, ry * .8) + clayEye(b, 12, rx * .85, ry * .8) + '</g><path d="M' + (b - 4.5) + ' 5.6 Q' + b + ' 3 ' + (b + 5) + ' 5.8"' + ST + ' stroke-width="1.8"/><path d="M19 23 H25"' + ST + '/>')
      case 'sleepy': return L('<path d="M' + (a - 4) + ' 14 H' + (a + 4) + ' a4 3.6 0 0 1 -8 0 Z" fill="currentColor"/><path d="M' + (b - 4) + ' 14 H' + (b + 4) + ' a4 3.6 0 0 1 -8 0 Z" fill="currentColor"/><path d="M19.5 24 H24.5"' + ST + '/><text class="adk-z" x="36" y="9">z</text>')
      case 'asleep': return L('<path d="M' + (a - 4.5) + ' 15 Q' + a + ' 20 ' + (a + 4.5) + ' 15"' + ST + '/><path d="M' + (b - 4.5) + ' 15 Q' + b + ' 20 ' + (b + 4.5) + ' 15"' + ST + '/><circle cx="22" cy="24" r="1.7" fill="currentColor"/><text class="adk-z" x="35" y="10">z</text><text class="adk-z" x="30" y="5" style="animation-delay:.8s">z</text>')
      case 'surprised': return L('<g class="adk-eyes">' + clayEye(a, 13, rx + 1, ry * .95 + .5) + clayEye(b, 13, rx + 1, ry * .95 + .5) + '</g><ellipse cx="22" cy="24" rx="2.7" ry="3.4" fill="currentColor"/>')
      case 'blush': return L('<g class="adk-eyes">' + clayEye(a, cy, rx, ry) + clayEye(b, cy, rx, ry) + '</g>' + M + cheeks)
      case 'wink': return L(clayEye(a, cy, rx, ry) + '<path d="M' + (b - 4) + ' 15 Q' + b + ' 9.5 ' + (b + 4) + ' 15"' + ST + ' stroke-width="2.4"/>' + M)
      case 'curious': return L(clayEye(a, cy, rx * .85, ry * .85) + clayEye(b, cy - 1, rx * 1.15, ry * 1.15) + '<path d="M' + (b - 4.5) + ' 4.4 Q' + b + ' 1.4 ' + (b + 4.5) + ' 4.2"' + ST + ' stroke-width="1.8"/><path d="M19.5 23.6 H24.5"' + ST + '/>')
      case 'smile': return L(arc(a, 7) + arc(b, 7) + '<path d="M18 21.5 Q22 26.5 26 21.5"' + ST + '/>')
      case 'happy': return L(arc(a, 8) + arc(b, 8) + '<path d="M16.5 21 Q22 29 27.5 21 Z" fill="currentColor"/>' + cheeks)
    }
    return ''
  }
  function clayEl(kind, p) {
    var s = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    s.setAttribute('class', 'adk-face'); s.setAttribute('viewBox', '0 0 44 30'); s.setAttribute('aria-hidden', 'true')
    s.p = p; setClayFace(s, kind); return s
  }
  function setClayFace(svg, kind) { if (svg.getAttribute('data-k') === kind) return; svg.setAttribute('data-k', kind); svg.innerHTML = clayFace(kind, svg.p) }
  // waiting longer = sleepier: awake, then drowsy, then asleep (30 minutes in all)
  var PEND_LIFE = 30 * 60 * 1000
  function clayKind(e) {
    if (isRun(e)) return 'thinking'
    var age = (Date.now() - e.at) / PEND_LIFE
    return age > .66 ? 'asleep' : age > .36 ? 'sleepy' : 'attentive'
  }
  function clayColor(e) { return CLAY_COLORS[clayHash(e.where + '/' + (e.group || '')) % CLAY_COLORS.length] }
  // ---- motion: a drop with a squash, a happy hop out, a face that follows the pointer, small moods now and then.
  // Everything here is skipped for reduced motion / the "動畫" setting; the timers idle while the window is not focused
  // or the 待處理 tab is not shown.
  function pendAnimOn() {
    var reduce = false
    try { reduce = matchMedia('(prefers-reduced-motion: reduce)').matches } catch (e) {}
    return !reduce && (!AP || AP.load().pendAnim !== false)
  }
  function pAnim(node, frames, opt) { return (pendAnimOn() && node.animate) ? node.animate(frames, opt) : null }
  function pendLive() { return pend.panel && pend.tab === 'pend' && winFocused() && pendAnimOn() }
  function pendDrop(b, pile) {
    var dist = Math.max(120, pile.clientHeight - 20)
    var a = pAnim(b, [{ transform: 'translateY(-' + dist + 'px)', easing: 'cubic-bezier(.5,0,.9,.6)' }, { transform: 'none', offset: .58, easing: 'ease-out' },
      { transform: 'scale(1.1,.78)', offset: .66, easing: 'ease-out' }, { transform: 'translateY(-9px) scale(.95,1.1)', offset: .8, easing: 'ease-in-out' },
      { transform: 'scale(1.04,.96)', offset: .91, easing: 'ease-out' }, { transform: 'none' }], { duration: 680 })
    if (!a) return
    setClayFace(b.fc, 'surprised')
    setTimeout(function () { if (b.isConnected) setClayFace(b.fc, clayKind(b._e)) }, 430)
  }
  // A capsule you answered dissolves into sparks that drift up along random paths (blue like the capsule, turning teal like the
  // thinking block), each with a comet tail; they converge on the block, which pops in just before the last of them lands.
  function pendWarp(g, from) {
    var to = g.getBoundingClientRect()
    if (!pendAnimOn() || !to.width || !from.w) return
    g.style.visibility = 'hidden'
    var last = 0, N = 12, TAIL = 5, tint = from.c ? 'color-mix(in srgb,' + from.c + ' 65%,#fff)' : '#9bbcff', teal = 'var(--status-running,#73daca)'
    var cx = to.left + to.width * .5, cy = to.top + to.height / 2
    for (var k = 0; k < N; k++) {
      var sx = from.x + Math.random() * from.w, sy = from.y + from.h * (.2 + Math.random() * .6)
      var ex = cx + (Math.random() - .5) * 50, ey = cy + (Math.random() - .5) * 8
      var dy = ey - sy, pts = [], sc = [1.5]
      for (var j = 1; j <= 3; j++) {
        var f = j / 4, spread = 90 * (1 - f * .8)       // wander widely at first, narrow towards the target
        pts.push([sx + (ex - sx) * f + (Math.random() - .5) * spread, sy + dy * f + (Math.random() - .5) * 26 * (1 - f * .7)])
        sc.push(.8 + Math.random() * .5)
      }
      var dur = 900 + Math.random() * 200, dl = Math.random() * 120
      for (var q = 0; q <= TAIL; q++) {
        var m = q === 0 ? 1 : .6 * Math.pow(.7, q - 1), z = q === 0 ? 7 : 6 * Math.pow(.8, q), s = document.createElement('div')
        s.style.cssText = 'position:fixed;left:0;top:0;width:' + z.toFixed(1) + 'px;height:' + z.toFixed(1) + 'px;margin:-' + (z / 2).toFixed(2) + 'px;border-radius:50%;pointer-events:none;z-index:9999;background:' + (q === 0 ? '#fff' : tint) +
          ';box-shadow:0 0 ' + (q === 0 ? 14 : 6) + 'px ' + (q === 0 ? 3 : 1) + 'px ' + (q === 0 ? teal : tint)
        var kf = [{ transform: 'translate(' + sx + 'px,' + sy + 'px) scale(' + sc[0] + ')', opacity: m, background: q === 0 ? '#fff' : tint }]
        for (var i = 0; i < 3; i++) kf.push({ transform: 'translate(' + pts[i][0] + 'px,' + pts[i][1] + 'px) scale(' + sc[i + 1].toFixed(2) + ')', opacity: m, offset: (i + 1) / 4 * .85 })
        kf.push({ transform: 'translate(' + ex + 'px,' + ey + 'px) scale(.7)', opacity: m, offset: .85 })     // full strength until nearly there, then dissolve into the block
        kf.push({ transform: 'translate(' + ex + 'px,' + ey + 'px) scale(.2)', opacity: 0, background: teal })
        var lag = q * 40
        last = Math.max(last, dur + dl + lag)
        var an = s.animate(kf, { duration: dur, delay: dl + lag, easing: 'cubic-bezier(.3,0,.2,1)', fill: 'both' })
        document.body.appendChild(s)
        an.onfinish = (function (n) { return function () { n.remove() } })(s)
      }
    }
    setTimeout(function () {
      g.style.visibility = ''
      if (g.isConnected) pAnim(g, [{ opacity: 0, transform: 'scale(.96)', filter: 'brightness(1)' }, { opacity: 1, transform: 'scale(1.03)', filter: 'brightness(1.7)', offset: .5 }, { opacity: 1, transform: 'none', filter: 'none' }], { duration: 300, easing: 'ease-out' })
    }, Math.max(0, last - 300 - TAIL * 40))
    setTimeout(function () { g.style.visibility = '' }, last + 600)   // never leave it hidden
  }
  // The edge of a thinking block bursts into fine radial hair-lines (like an audio spectrum) on one sliding stretch at a time,
  // with a few specks drifting off the tips. One canvas per block, one shared ~12fps timer; at most two blocks burst at once.
  var SPEC_PAD = 10, SPEC_STEP = 2.5, specs = []
  function specGeom(b) {
    var w = b.w, h = b.h, r = Math.min(13, h / 2), P = [], seg = [
      { l: w - 2 * r, f: function (t) { return [r + t, 0, 0, -1] } }, { l: Math.PI * r / 2, f: function (t) { var a = -Math.PI / 2 + t / r; return [w - r + r * Math.cos(a), r + r * Math.sin(a), Math.cos(a), Math.sin(a)] } },
      { l: h - 2 * r, f: function (t) { return [w, r + t, 1, 0] } }, { l: Math.PI * r / 2, f: function (t) { var a = t / r; return [w - r + r * Math.cos(a), h - r + r * Math.sin(a), Math.cos(a), Math.sin(a)] } },
      { l: w - 2 * r, f: function (t) { return [w - r - t, h, 0, 1] } }, { l: Math.PI * r / 2, f: function (t) { var a = Math.PI / 2 + t / r; return [r + r * Math.cos(a), h - r + r * Math.sin(a), Math.cos(a), Math.sin(a)] } },
      { l: h - 2 * r, f: function (t) { return [0, h - r - t, -1, 0] } }, { l: Math.PI * r / 2, f: function (t) { var a = Math.PI + t / r; return [r + r * Math.cos(a), r + r * Math.sin(a), Math.cos(a), Math.sin(a)] } }]
    seg.forEach(function (s) { for (var t = 0; t < s.l; t += SPEC_STEP) P.push(s.f(t)) })
    b.pts = P; b.N = P.length
    b.lines = P.map(function () { return { base: 2 + Math.random() * 3, big: Math.random() < .15, cur: 0, warm: Math.random() < .09 } })
    var d = window.devicePixelRatio || 1
    b.cv.width = Math.round((w + 2 * SPEC_PAD) * d); b.cv.height = Math.round((h + 2 * SPEC_PAD) * d)
    b.cv.style.width = (w + 2 * SPEC_PAD) + 'px'; b.cv.style.height = (h + 2 * SPEC_PAD) + 'px'
    b.cx.setTransform(d, 0, 0, d, 0, 0)
  }
  function specDraw(b, now, bursting) {
    var cx = b.cx, W = b.w + 2 * SPEC_PAD, H = b.h + 2 * SPEC_PAD
    cx.clearRect(0, 0, W, H)
    if (b.st === 'rest') { if (now >= b.next && bursting < 2) { b.st = 'burst'; b.t0 = now; b.life = 1900 + Math.random() * 2300; b.c0 = Math.random() * b.N; b.spd = (Math.random() < .5 ? -1 : 1) * (8 + Math.random() * 8); b.hw = b.N * (.075 + Math.random() * .05); b.dots = [] } else return false }
    var age = now - b.t0, e = age < 250 ? age / 250 : age > b.life - 400 ? Math.max(0, (b.life - age) / 400) : 1
    if (age >= b.life) { b.st = 'rest'; b.next = now + 800 + Math.random() * 2400; return false }
    var cen = b.c0 + b.spd * age / 1000, buckets = [[], [], [], []], warm = [], hw = Math.round(b.hw)
    for (var i = -hw; i <= hw; i++) {
      var k = (((Math.round(cen) + i) % b.N) + b.N) % b.N, L = b.lines[k], p = b.pts[k], env = Math.pow(Math.cos(Math.PI / 2 * Math.abs(i) / hw), 2)
      var tgt = (L.base * (.5 + .5 * env) + env * (L.big ? 6 : 2.2)) * (.4 + .6 * Math.random()) * e
      L.cur += (tgt - L.cur) * .6
      if (L.cur < .6) continue
      var x0 = SPEC_PAD + p[0] + p[2] * .5, y0 = SPEC_PAD + p[1] + p[3] * .5, lc = L.cur
      if (L.warm) warm.push([x0, y0, x0 + p[2] * lc, y0 + p[3] * lc])
      else { buckets[0].push([x0, y0, x0 + p[2] * lc * .4, y0 + p[3] * lc * .4]); buckets[1].push([x0 + p[2] * lc * .4, y0 + p[3] * lc * .4, x0 + p[2] * lc * .75, y0 + p[3] * lc * .75]); buckets[2].push([x0 + p[2] * lc * .75, y0 + p[3] * lc * .75, x0 + p[2] * lc, y0 + p[3] * lc]) }
      if (L.big && b.dots.length < 14 && Math.random() < .22) b.dots.push({ x: x0 + p[2] * lc, y: y0 + p[3] * lc, nx: p[2], ny: p[3], t: now, life: 400 + Math.random() * 300, r: .8 + Math.random() * .6, v: 8 + Math.random() * 7, ph: Math.random() * 6, warm: Math.random() < .17 })
    }
    cx.lineWidth = 1; cx.lineCap = 'round'
    ;[['rgba(190,255,240,.85)', 0], ['rgba(140,240,222,.5)', 1], ['rgba(115,218,202,.2)', 2]].forEach(function (c) {
      cx.strokeStyle = c[0]; cx.beginPath(); buckets[c[1]].forEach(function (s) { cx.moveTo(s[0], s[1]); cx.lineTo(s[2], s[3]) }); cx.stroke()
    })
    cx.strokeStyle = 'rgba(255,158,100,.7)'; cx.beginPath(); warm.forEach(function (s) { cx.moveTo(s[0], s[1]); cx.lineTo(s[2], s[3]) }); cx.stroke()
    b.dots = b.dots.filter(function (d) {
      var u = (now - d.t) / d.life; if (u >= 1) return false
      var x = d.x + d.nx * (1.5 + d.v * u * d.life / 1000) - d.ny * Math.sin(d.ph + u * 6) * 1.2, y = d.y + d.ny * (1.5 + d.v * u * d.life / 1000) + d.nx * Math.sin(d.ph + u * 6) * 1.2
      cx.fillStyle = (d.warm ? 'rgba(255,158,100,' : 'rgba(150,245,228,') + (.6 * (1 - u)).toFixed(2) + ')'
      cx.beginPath(); cx.arc(x, y, d.r * (1 - u * .4), 0, 6.3); cx.fill(); return true
    })
    return true
  }
  setInterval(function () {
    var live = pendLive() && !document.hidden, now = performance.now(), bursting = 0
    specs = specs.filter(function (b) { return b.g.isConnected || !b.seen })
    specs.forEach(function (b) { if (b.st === 'burst') bursting++ })
    specs.forEach(function (b) {
      if (!b.g.isConnected) return
      b.seen = true
      if (!live) { if (b.st === 'burst') { b.st = 'rest'; b.cx.clearRect(0, 0, b.cv.width, b.cv.height); b.next = now + 600 } return }
      var w = b.g.offsetWidth, h = b.g.offsetHeight
      if (!w || !h) return
      if (w !== b.w || h !== b.h) { b.w = w; b.h = h; specGeom(b) }
      if (specDraw(b, now, bursting) && b.st === 'burst' && now - b.t0 < 20) bursting++
    })
  }, 83)
  function pendJit(g) {
    var cv = document.createElement('canvas'); cv.className = 'adk-spec'; g.appendChild(cv)
    specs.push({ g: g, cv: cv, cx: cv.getContext('2d'), w: 0, h: 0, st: 'rest', next: performance.now() + 500 + Math.random() * 2500, dots: [], seen: false })
  }
  function pendFlip(pile, fn) {
    var before = new Map()
    Array.prototype.forEach.call(pile.children, function (c) { before.set(c, c.getBoundingClientRect().top) })
    fn()
    Array.prototype.forEach.call(pile.children, function (c) {
      if (!before.has(c)) return
      var d = before.get(c) - c.getBoundingClientRect().top
      if (d) pAnim(c, [{ transform: 'translateY(' + d + 'px)' }, { transform: 'none' }], { duration: 380, easing: 'cubic-bezier(.34,1.3,.64,1)' })
    })
  }
  function pendStars(b) {
    var w = b.getBoundingClientRect().width
    for (var k = 0; k < 5; k++) {
      var st = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      st.setAttribute('class', 'adk-star'); st.setAttribute('viewBox', '-8 -8 16 16')
      st.innerHTML = '<path d="M0 -7 L2 -2 L7 0 L2 2 L0 7 L-2 2 L-7 0 L-2 -2 Z"/>'
      st.style.left = (24 + k * (w - 48) / 4) + 'px'; st.style.top = '4px'
      b.appendChild(st)
      var dx = (Math.random() - .5) * 30, dy = -14 - Math.random() * 18
      var a = st.animate([{ transform: 'translate(0,6px) scale(.2) rotate(0)', opacity: 0 }, { transform: 'translate(' + dx * .5 + 'px,' + dy * .6 + 'px) scale(1.1) rotate(90deg)', opacity: 1, offset: .4 },
        { transform: 'translate(' + dx + 'px,' + dy + 'px) scale(.4) rotate(180deg)', opacity: 0 }], { duration: 650, delay: k * 40, easing: 'ease-out', fill: 'forwards' })
      a.onfinish = (function (n) { return function () { n.remove() } })(st)
    }
  }
  // A manual bye gets the happy hop; other removals just fade.
  function pendLeave(n, pile, happy) {
    n.classList.add('adk-leaving'); n.style.pointerEvents = 'none'
    var done = function () { pendFlip(pile, function () { n.remove() }) }
    if (!pendAnimOn()) { done(); return }
    var fade = function () {
      var a = pAnim(n, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.85)' }], { duration: 220, easing: 'ease-in', fill: 'forwards' })
      if (a) a.onfinish = done; else done()
    }
    if (happy) {
      setClayFace(n.fc, 'happy'); pendStars(n)
      pAnim(n, [{ transform: 'none' }, { transform: 'translateY(-12px) scale(.96,1.07)', offset: .35 }, { transform: 'scale(1.06,.93)', offset: .6 }, { transform: 'translateY(-5px)', offset: .8 }, { transform: 'none' }], { duration: 480, easing: 'ease-out' })
      setTimeout(fade, 520)
    } else fade()
  }
  function pendAim(b, dx, dy) {
    var len = Math.hypot(dx, dy) || 1, k = Math.min(1, len / 120), t = b.firstChild
    b.style.setProperty('--fx', (dx / len * k * 3).toFixed(2)); b.style.setProperty('--fy', (dy / len * k * 2.2).toFixed(2))
    t.style.setProperty('--ry', (Math.max(-1, Math.min(1, dx / 220)) * 5).toFixed(1) + 'deg')
    t.style.setProperty('--rx', (Math.max(-1, Math.min(1, -dy / 70)) * 7).toFixed(1) + 'deg')
  }
  var pendPtr = { raf: 0, x: 0, y: 0, at: 0 }
  document.addEventListener('pointermove', function (e) {
    if (!pendLive()) return
    pendPtr.x = e.clientX; pendPtr.y = e.clientY; pendPtr.at = Date.now()
    if (pendPtr.raf) return
    pendPtr.raf = requestAnimationFrame(function () {
      pendPtr.raf = 0
      Object.keys(pend.els).forEach(function (k) { var b = pend.els[k], r = b.getBoundingClientRect(); pendAim(b, pendPtr.x - (r.left + 30), pendPtr.y - (r.top + r.height / 2)) })
    })
  })
  setInterval(function () {            // nobody is pointing: glance around now and then
    if (!pendLive() || Date.now() - pendPtr.at < 3000) return
    Object.keys(pend.els).forEach(function (k) { if (Math.random() < .45) pendAim(pend.els[k], (Math.random() - .3) * 90, (Math.random() - .5) * 40) })
  }, 2300)
  var CLAY_QUIRKS = ['wink', 'curious', 'smile', 'blush']
  setInterval(function () {            // a small mood now and then, only while wide awake
    var now = Date.now()
    Object.keys(pend.els).forEach(function (k) {
      var b = pend.els[k]
      if (!pendLive() || !b._e || b.hov || b.quirk || now < (b.nq || 0) || clayKind(b._e) !== 'attentive') return
      b.nq = now + 2800 + Math.random() * 5200
      var q = CLAY_QUIRKS[Math.floor(Math.random() * CLAY_QUIRKS.length)]
      b.quirk = true; setClayFace(b.fc, q)
      setTimeout(function () { b.quirk = false; if (b.isConnected && !b.hov && b._e) setClayFace(b.fc, clayKind(b._e)) }, q === 'wink' ? 650 : 1100 + Math.random() * 600)
    })
  }, 700)
  // waiting longer = sleepier
  setInterval(function () {
    if (!pend.panel) return
    Object.keys(pend.els).forEach(function (k) {
      var b = pend.els[k]; if (!b._e || b.hov || b.quirk) return
      var kind = clayKind(b._e); setClayFace(b.fc, kind); b.classList.toggle('adk-asleep', kind === 'asleep')
    })
  }, 15000)
  document.addEventListener('pointerover', function (e) {       // pointing at one makes it smile
    var b = e.target.closest && e.target.closest('.adk-pb')
    if (!b || b.hov || !b._e || !pendAnimOn() || clayKind(b._e) === 'asleep') return
    b.hov = true; setClayFace(b.fc, 'smile')
  })
  document.addEventListener('pointerout', function (e) {
    var b = e.target.closest && e.target.closest('.adk-pb')
    if (!b || !b.hov || (e.relatedTarget && b.contains(e.relatedTarget))) return
    b.hov = false; if (b._e && b.isConnected) setClayFace(b.fc, clayKind(b._e))
  })
  // more waiting than fits: say how many are scrolled out of sight above
  function pendMore() {
    var panel = pend.panel; if (!panel) return
    var pile = panel.querySelector('.adk-pp'), more = panel.querySelector('.adk-more'), top = pile.getBoundingClientRect().top, n = 0
    Object.keys(pend.els).forEach(function (k) { if (pend.els[k].getBoundingClientRect().bottom <= top + 4) n++ })
    if (!more) {
      more = el('button', 'adk-more'); more.type = 'button'
      more.addEventListener('click', function () { pile.scrollTo({ top: -1e6, behavior: 'smooth' }) })
      panel.appendChild(more)
      pile.addEventListener('scroll', pendMore)
    }
    more.hidden = n === 0
    more.textContent = '↑ 還有 ' + n + ' 個'
    more.style.top = (pile.offsetTop + 6) + 'px'
  }

  function setTab(t) {
    pend.tab = t === 'pend' ? 'pend' : 'all'
    lsSet(PEND_TAB_KEY, pend.tab)
    pend.sig = ''
    renderPend()
  }
  function ensurePend() {
    var sb = document.querySelector('.sidebar'), head = sb && sb.querySelector(':scope > .side-head')
    if (!pendOn() || !sb || !head) {
      root.classList.remove('adk-pend-on')
      if (pend.tabs) { pend.tabs.remove(); pend.tabs = null }
      if (pend.panel) { pend.panel.remove(); pend.panel = null; pend.els = {}; pend.gh = {}; pend.sig = '' }
      return false
    }
    if (!pend.tabs || !pend.tabs.isConnected) {
      var tabs = el('div', 'adk-tabs')
      tabs.setAttribute('role', 'tablist')
      ;[['all', '全部'], ['pend', '待處理']].forEach(function (d) {
        var b = el('button', 'adk-tab', d[1])
        b.type = 'button'; b.setAttribute('role', 'tab'); b.setAttribute('data-t', d[0])
        if (d[0] === 'pend') b.appendChild(el('span', 'adk-badge', '0'))
        b.addEventListener('click', function () { setTab(d[0]) })
        tabs.appendChild(b)
      })
      head.after(tabs); pend.tabs = tabs
    }
    if (!pend.panel || !pend.panel.isConnected) {
      var p = el('div', 'adk-pend')
      p.appendChild(el('div', 'adk-air')); p.appendChild(el('div', 'adk-pp'))
      var em = el('div', 'adk-pempty'), go = el('button', '', '到「全部」找別的')
      go.type = 'button'; go.addEventListener('click', function () { setTab('all') })
      em.appendChild(el('span', '', '沒有等你的 session')); em.appendChild(go); p.appendChild(em)
      sb.appendChild(p); pend.panel = p; pend.els = {}; pend.gh = {}; pend.sig = ''
    }
    root.classList.toggle('adk-pend-on', pend.tab === 'pend')
    Array.prototype.forEach.call(pend.tabs.children, function (b) { b.setAttribute('aria-selected', String(b.getAttribute('data-t') === pend.tab)) })
    return true
  }
  function renderPend() {
    if (!ensurePend()) return
    var es = pendEntries(), w = es.filter(function (e) { return e.pending && !isRun(e) }), run = es.filter(isRun)
    var badge = pend.tabs.querySelector('.adk-badge')
    if (badge && badge.textContent !== String(w.length)) {
      badge.textContent = String(w.length)
      badge.classList.toggle('on', w.length > 0)
      if (w.length > pend.n) { badge.classList.remove('bump'); void badge.offsetWidth; badge.classList.add('bump') }
    }
    pend.n = w.length
    w.sort(function (a, b) { return a.pileAt - b.pileAt })
    run.sort(function (a, b) { return a.title.localeCompare(b.title) })
    var sig = w.map(function (e) { return e.key + '|' + e.title + '|' + e.rawStatus + '|' + e.at }).join(',') + '#' + run.map(function (e) { return e.key + '|' + e.title + '|' + (e.bg ? 'bg' + (e.bgAge || '') + e.bgTitle : '') }).join(',')
    if (sig === pend.sig) return
    pend.sig = sig
    var pile = pend.panel.querySelector('.adk-pp'), air = pend.panel.querySelector('.adk-air')
    var first = !pend.ready, running = {}
    run.forEach(function (e) { running[e.key] = true })
    // A bye animation can still be in the DOM when the same session starts running.
    Array.prototype.forEach.call(pile.children, function (n) {
      if (n.classList.contains('adk-leaving') && running[n._key]) n.remove()
    })
    var sync = function (box, map, list, make, isPile) {
      var keep = {}
      list.forEach(function (e) { keep[e.key] = true })
      // Mark departing capsules before ordering survivors, so they stay in place during their exit.
      Object.keys(map).forEach(function (k) {
        if (keep[k]) return
        var n = map[k]; delete map[k]
        if (isPile && running[k]) {
          var rc = n.getBoundingClientRect()
          pend.fly[k] = { x: rc.left, y: rc.top, w: rc.width, h: rc.height, c: n.style.getPropertyValue('--c') }
          pendFlip(pile, function () { n.remove() })
        }
        else if (isPile) pendLeave(n, pile, !!n._bye); else n.remove()
      })
      list.forEach(function (e, i) {
        var n = map[e.key], isNew = false
        if (!n) { n = make(e); map[e.key] = n; isNew = true }
        n._e = e; n._key = e.key
        if (isPile) {
          var kind = clayKind(e)
          n.classList.toggle('adk-asleep', kind === 'asleep')
          if (!n.hov && !n.quirk) setClayFace(n.fc, kind)
        }
        n.querySelector('.adk-nm').textContent = e.title
        var meta = n.querySelector('.adk-meta')
        if (meta && !n.classList.contains('adk-pg')) meta.textContent = [e.tool, e.where === '本機' ? '' : e.where].filter(Boolean).join(' · ')
        else if (meta) { var lbl = e.bg ? '等背景' + (e.bgAge ? ' ' + e.bgAge + ' 分' : '') : '思考中'; if (meta.textContent !== lbl) meta.textContent = lbl; n.title = e.bg ? e.bgTitle : '' }
        var kids = Array.prototype.filter.call(box.children, function (c) { return !c.classList.contains('adk-leaving') })
        if (kids[i] !== n) box.insertBefore(n, kids[i] || null)
        if (isNew && isPile && !first) pendDrop(n, pile)
        if (isNew && !isPile && !first && pend.fly[e.key]) pendWarp(n, pend.fly[e.key])
        if (!isPile) delete pend.fly[e.key]
      })
    }
    sync(pile, pend.els, w, function (e) {
      var b = el('div', 'adk-pb'), p = clayPersona(e.where + '/' + e.title), t = el('button', 'adk-tilt')
      t.type = 'button'
      b.style.setProperty('--c', clayColor(e)); b.style.setProperty('--v', p.v); b.style.setProperty('--rad', p.rad)
      b.style.setProperty('--rot', p.rot); b.style.setProperty('--inset', p.inset); b.style.alignSelf = p.al
      b.fc = clayEl(clayKind(e), p)
      t.appendChild(b.fc); t.appendChild(el('span', 'adk-nm')); t.appendChild(el('span', 'adk-meta'))
      b.appendChild(t)
      var bye = el('button', 'adk-bye', 'bye'); bye.type = 'button'
      bye.setAttribute('aria-label', '將 ' + e.title + ' 移出待處理')
      bye.title = '移出待處理'
      b.appendChild(bye)
      b.classList.toggle('adk-asleep', b.fc.getAttribute('data-k') === 'asleep')
      t.addEventListener('click', function () { goTo(b._e) })
      bye.addEventListener('click', function () {
        var item = pendingItems[b._e.key]
        if (!item) return
        item.kept = false; item.act = entryActivity(b._e); item.ran = isRun(b._e)
        lsSet(PEND_ITEMS_KEY, JSON.stringify(pendingItems))
        b._bye = true; pend.sig = ''; renderPend()
      })
      return b
    }, true)
    sync(air, pend.gh, run, function (e) {
      var g = el('button', 'adk-pg')
      g.type = 'button'; g.title = '點擊查看 ' + e.title
      // random timings so the flicker of each block is out of step with its neighbours
      g.style.setProperty('--dj', (.9 + Math.random() * .9).toFixed(2) + 's'); g.style.setProperty('--dl', '-' + (Math.random() * 3).toFixed(2) + 's')
      g.appendChild(clayEl('thinking', clayPersona(e.where + '/' + e.title)))
      g.appendChild(el('span', 'adk-nm')); g.appendChild(el('span', 'adk-meta', '思考中'))
      g.addEventListener('click', function () { goTo(g._e) })
      pendJit(g)
      return g
    }, false)
    pend.ready = true
    pend.panel.classList.toggle('adk-empty', !w.length && !run.length)
    pendMore()
  }

  function setView(mode) {
    if (remoteView) { setRemoteMode(mode); return }
    var group = document.querySelector('.term-wrap .session-view-toggle')
    if (!group) return
    var btn = null
    if (mode === 'split') btn = group.querySelector('.adk-split-btn')
    else btn = nativeButtons(group).filter(function (b) { return (mode === 'chat') === /chat/i.test(b.textContent || '') })[0]
    if (btn) btn.click()
    if (mode !== 'chat') setTimeout(focusLocalTerminal, 120)
    else focusChatSoon()
  }

  function plainAlt(e) { return e.altKey && !e.ctrlKey && !e.metaKey }
  window.addEventListener('keydown', function (e) {
    if (plainAlt(e) && e.code === 'Backquote') {
      e.preventDefault()
      e.stopPropagation()
      if (!sw.open) openSwitcher(e.shiftKey ? -1 : 1); else moveSwitcher(e.shiftKey ? -1 : 1)
      return
    }
    if (sw.open) {
      if (e.key === 'Escape') closeSwitcher()
      else if (e.key === 'Enter') commitSwitcher()
      else if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) moveSwitcher(1)
      else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) moveSwitcher(-1)
      else if (/^Digit[1-9]$/.test(e.code)) {
        var n = Number(e.code.slice(5)) - 1
        if (n < sw.items.length) commitSwitcher(n)
      }
      e.preventDefault()       // nothing reaches the page or the terminal while the switcher is open
      e.stopPropagation()
      return
    }
    if (plainAlt(e) && !e.shiftKey) {
      if (e.code === 'KeyW') { e.preventDefault(); e.stopPropagation(); nextWaiting(); return }
      if (e.code === 'Digit1' || e.code === 'Digit2' || e.code === 'Digit3') {
        e.preventDefault()
        e.stopPropagation()
        setView(REMOTE_MODES[Number(e.code.slice(5)) - 1][0])
      }
    }
  }, true)
  window.addEventListener('keyup', function (e) {
    if (sw.open && e.key === 'Alt') { e.preventDefault(); e.stopPropagation(); commitSwitcher() }
  }, true)
  window.addEventListener('blur', function () { if (sw.open) closeSwitcher() })

  noteLocation()
  loadLocal()
  setInterval(function () { if (document.visibilityState === 'visible') loadLocal() }, 5000)

  // ------------------------------------------------------------------ 成品 panel: open what the agent produced
  // A panel docked right of the terminal. Ways in: Ctrl+click a file name in a terminal (local or remote),
  // click a `path` in Chat, or Alt+O for the files this session mentioned. adk_proxy.py reads the files
  // (/__adk/fs/*): from WSL, or over SSH from the remote the session runs on.
  var PV_W_KEY = 'adk.pvWidth'
  var PV_GRID_KEY = 'adk.pvGrid'
  var PV_EXT = 'png|jpe?g|gif|webp|bmp|svg|avif|ico|tiff?|exr|hdr|mp4|m4v|webm|mov|mkv|ogv|avi|mp3|wav|ogg|oga|flac|m4a|aac|' +
    'pdf|html?|md|markdown|rst|txt|log|csv|tsv|json|jsonl|ndjson|ya?ml|toml|ini|cfg|conf|xml|py|pyi|ipynb|sh|bash|zsh|' +
    'ps1|bat|js|mjs|cjs|ts|tsx|jsx|go|rs|java|kt|c|h|cc|cpp|cxx|hpp|cs|rb|php|lua|swift|scala|sql|css|scss|less|vue|' +
    'svelte|diff|patch|tex|bib|usda?|usdc|usdz|obj|mtl|ply|stl|glb|gltf|fbx|urdf|sdf|npy|npz|pt|pth|ckpt|onnx|' +
    'safetensors|pkl|h5|hdf5|parquet|zip|tar|gz|tgz|whl|docx?|xlsx?|pptx?'
  var PV_SEG = '[A-Za-z0-9_.+@%~\\-]+'
  var PV_RE = new RegExp('(?<![A-Za-z0-9_.+@%~\\-/:\\\\])(?:file://)?((?:~|\\.{1,2})?/?(?:' + PV_SEG + '/)*' + PV_SEG +
    '/?)(?::(\\d+)(?::\\d+)?)?(?![A-Za-z0-9_+@%~\\-/]|\\.[A-Za-z0-9_])', 'g')
  var PV_EXT_RE = new RegExp('\\.(' + PV_EXT + ')$', 'i')
  var PV_HOST_RE = /^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|org|net|io|dev|ai|co|edu|gov|app|cloud|tw|cn|jp|uk|de)$/i
  var PV_NOISE_RE = /^([A-Z][a-z0-9]*|node|next|vue|nuxt|three|chart|d3|express|react|angular|deno|bun|p5|socket\.io)\.js$/i
  var PV_KINDS = [
    ['image', /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i], ['video', /\.(mp4|m4v|webm|mov|ogv|mkv)$/i],
    ['audio', /\.(mp3|wav|ogg|oga|flac|m4a|aac)$/i], ['pdf', /\.pdf$/i], ['html', /\.html?$/i],
    ['markdown', /\.(md|markdown)$/i], ['csv', /\.(csv|tsv)$/i], ['json', /\.json$/i], ['notebook', /\.ipynb$/i],
    ['binary', /\.(tiff?|exr|hdr|avi|usdc|usdz|glb|fbx|npy|npz|pt|pth|ckpt|onnx|safetensors|pkl|h5|hdf5|parquet|zip|tar|gz|tgz|whl|docx?|xlsx?|pptx?|stl)$/i],
  ]
  var PV_LANG = { py: 'py', pyi: 'py', ipynb: 'json', js: 'js', mjs: 'js', cjs: 'js', ts: 'js', tsx: 'js', jsx: 'js', go: 'go',
    rs: 'rust', sh: 'sh', bash: 'sh', zsh: 'sh', sql: 'sql', yaml: 'yaml', yml: 'yaml', toml: 'yaml', json: 'json',
    jsonl: 'json', diff: 'diff', patch: 'diff', java: 'js', kt: 'js', c: 'js', h: 'js', cc: 'js', cpp: 'js', hpp: 'js', cs: 'js', swift: 'js' }
  var PV_TEXT_MAX = 2 * 1024 * 1024

  var pv = {
    el: null, open: false, view: null, history: [], seq: 0, items: [], sel: 0, filter: '',
    listKey: '', listTimer: null, dirCache: {}, mods: null, localTerms: [], vnode: null,
  }

  function pvTok(m) {
    var path = m[1]
    if (!/[A-Za-z]/.test(path) || path.length < 3 || /^(~|\.+)\/?$/.test(path) || /^\/(dev|proc|sys)\//.test(path)) return null
    var bare = path.replace(/\/+$/, '')
    var segs = bare.split('/').filter(Boolean)
    if (!segs.length || /^\.+$/.test(segs[segs.length - 1])) return null
    var anchored = /^(~|\.{1,2})?\//.test(path)
    if (!anchored && PV_HOST_RE.test(segs[0])) return null
    var dir = /\/$/.test(path)
    var ext = PV_EXT_RE.test(bare)
    if (!dir && !ext && !(anchored && segs.length >= 2) && segs.length < 3) return null
    return { path: path, line: m[2] ? Number(m[2]) : 0, dir: dir, text: m[0] }
  }
  function pvFindAll(text) {
    var out = []
    if (!text || text.length > 20000 || !/[./]/.test(text)) return out
    PV_RE.lastIndex = 0
    var m
    while ((m = PV_RE.exec(text))) {
      var t = pvTok(m)
      if (t) { t.index = m.index; out.push(t) }
    }
    return out
  }
  function pvBase(p) { var s = String(p).replace(/\/+$/, ''); return s.slice(s.lastIndexOf('/') + 1) || s }
  function pvDirname(p) { var i = String(p).lastIndexOf('/'); return i > 0 ? p.slice(0, i) : '/' }
  function pvKind(name) {
    for (var i = 0; i < PV_KINDS.length; i++) if (PV_KINDS[i][1].test(name)) return PV_KINDS[i][0]
    return 'text'
  }
  function pvExt(name) { var m = /\.([A-Za-z0-9]+)$/.exec(name || ''); return m ? m[1].toLowerCase() : '' }
  function pvSize(n) {
    if (!(n >= 0)) return ''
    if (n < 1024) return n + ' B'
    var u = ['KB', 'MB', 'GB', 'TB'], i = -1
    do { n /= 1024; i++ } while (n >= 1024 && i < u.length - 1)
    return n.toFixed(n < 10 ? 1 : 0) + ' ' + u[i]
  }
  function pvTime(t) {
    if (!t) return ''
    var d = new Date(t * 1000), z = function (n) { return (n < 10 ? '0' : '') + n }
    return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate()) + ' ' + z(d.getHours()) + ':' + z(d.getMinutes())
  }
  function pvNat(a, b) { return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }) }
  function pvWith(url, k, v) { return url + (url.indexOf('?') >= 0 ? '&' : '?') + k + '=' + encodeURIComponent(v) }

  // ---- which session / where its files live
  function pvRemoteCtx(name, id) {
    var f = findRemote(name, id)
    var s = f && f.session
    return { loc: name, cwd: (s && s.path) || '', where: name, title: s ? (s.title || s.id) : id, key: 'r:' + name + '/' + id,
      remote: name, id: id }
  }
  function pvLocalCtx(id) {
    var s = null
    localSessions.forEach(function (x) { if (x.id === id) s = x })
    return { loc: '_local', cwd: (s && s.projectPath) || '', where: '本機', title: s ? (s.title || s.id) : id, key: 'l:' + id, id: id }
  }
  function pvCtx() {
    if (remoteView) return pvRemoteCtx(remoteView.name, remoteView.id)
    var m = location.pathname.match(/^\/s\/([^/]+)$/)
    return m ? pvLocalCtx(decodeURIComponent(m[1])) : null
  }

  // ---- terminal links: plain file names (any terminal) + OSC 8 file:// links
  function pvFileUrl(uri) {
    try {
      var u = new URL(String(uri))
      if (u.protocol !== 'file:') return ''
      var p = decodeURIComponent(u.pathname)
      return /[\u0000-\u001f]/.test(p) ? '' : p
    } catch (e) { return '' }
  }
  function pvOscHandler(ctxFn) {
    return {
      allowNonHttpProtocols: true,
      hoveredLink: '',
      activate: function (ev, uri) {
        var p = pvFileUrl(uri)
        if (p) { pvOpenPath({ path: p, line: 0 }, ctxFn()); return }
        if (!/^https?:\/\//i.test(String(uri))) return
        if (!window.confirm('開啟這個連結？\n\n' + uri)) return     // same caution as agent-deck's terminal
        var w = window.open()
        if (w) { try { w.opener = null } catch (e) { /* ignore */ } w.location.href = uri }
      },
      hover: function (ev, uri) { this.hoveredLink = uri },
      leave: function (ev, uri) { if (this.hoveredLink === uri) this.hoveredLink = '' },
    }
  }
  // one logical line (wrapped rows joined) with a map from string index -> [col, row, width]
  function pvLine(term, y) {
    var buf = term.buffer.active
    var start = y - 1
    while (start > 0) { var l = buf.getLine(start); if (!l || !l.isWrapped) break; start-- }
    var text = '', map = [], cell
    for (var row = start; row < buf.length && row < start + 30; row++) {
      var line = buf.getLine(row)
      if (!line || (row > start && !line.isWrapped)) break
      for (var x = 0; x < line.length; x++) {
        cell = line.getCell(x, cell)
        if (!cell) break
        var w = cell.getWidth()
        if (!w) continue
        var ch = cell.getChars() || ' '
        for (var k = 0; k < ch.length; k++) { text += ch[k]; map.push([x, row + 1, w]) }
      }
    }
    return { text: text, map: map, first: start + 1 }
  }
  function pvInstallLinks(term, ctxFn) {
    if (!term || term.__adkLinks || !term.registerLinkProvider) return
    term.__adkLinks = true
    var hovered = null
    term.registerLinkProvider({
      provideLinks: function (y, cb) {
        var links = []
        try {
          var ln = pvLine(term, y)
          pvFindAll(ln.text).forEach(function (t) {
            var s = ln.map[t.index], e = ln.map[t.index + t.text.length - 1]
            if (!s || !e || e[1] < y || s[1] > y) return
            links.push({
              text: t.text,
              range: { start: { x: s[0] + 1, y: s[1] }, end: { x: e[0] + e[2], y: e[1] } },
              decorations: { pointerCursor: true, underline: true },
              activate: function (ev) { if (ev && (ev.ctrlKey || ev.metaKey)) pvOpenPath(t, ctxFn()) },
              hover: function () { hovered = t },
              leave: function () { if (hovered === t) hovered = null },
            })
          })
        } catch (e) { /* never break the terminal */ }
        cb(links.length ? links : undefined)
      },
    })
    // Ctrl+click while the program captures the mouse (tmux `mouse on`): xterm would hand the click to
    // the program, so take it first (same idea as agent-deck's own Ctrl+click for links).
    var host = term.element
    if (!host) return
    var pressed = null, swallowing = false
    var osc = function () { var h = term.options && term.options.linkHandler; return h && h.hoveredLink }
    var stop = function (ev) { ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation() }
    host.addEventListener('mousedown', function (ev) {
      swallowing = false
      var link = hovered || (term.__adkRemote && osc() ? { osc: osc() } : null)
      if (!link || ev.button !== 0 || !(ev.ctrlKey || ev.metaKey) || ev.altKey || ev.shiftKey) return
      swallowing = true
      pressed = ev.detail > 1 ? null : link
      stop(ev)
    }, true)
    host.addEventListener('mouseup', function (ev) {
      if (!swallowing || ev.button !== 0) return
      stop(ev)
      var link = pressed
      pressed = null
      if (!link) return
      if (link.osc) { term.options.linkHandler.activate(ev, link.osc) }
      else if (hovered === link) pvOpenPath(link, ctxFn())
    }, true)
    host.addEventListener('click', function (ev) { if (swallowing) { swallowing = false; stop(ev) } }, true)
  }
  // agent-deck's own terminals: hook every xterm Terminal it opens (same module instance via the import map)
  function pvHookLocal(term) {
    if (term.__adkHooked || term.__adkRemote) return
    term.__adkHooked = true
    var m = location.pathname.match(/^\/s\/([^/]+)$/)
    var sid = m ? decodeURIComponent(m[1]) : ''
    term.__adkSession = sid
    var ctxFn = function () {
      var cur = location.pathname.match(/^\/s\/([^/]+)$/)
      return pvLocalCtx(term.__adkSession || (cur ? decodeURIComponent(cur[1]) : ''))
    }
    pv.localTerms = pv.localTerms.filter(function (t) { return t.element && document.contains(t.element) }).concat([term])
    pvInstallLinks(term, ctxFn)
    installFastPaste(term, null)
    installTermPick(term, null)
    if (typeof apApplyTerm === 'function') apApplyTerm(term, false)
    if (typeof tbHookTerm === 'function') tbHookTerm(term)
    var h = term.options && term.options.linkHandler
    if (h && !h.__adk && typeof h.activate === 'function') {
      var orig = h.activate
      h.activate = function (ev, uri) {           // file:// links -> the panel instead of "path copied"
        var p = pvFileUrl(uri)
        if (p) { pvOpenPath({ path: p, line: 0 }, ctxFn()); return }
        return orig.apply(this, arguments)
      }
      h.__adk = true
    }
  }
  import('@xterm/xterm').then(function (m) {
    var P = m && m.Terminal && m.Terminal.prototype
    if (!P || P.__adkPatched) return
    P.__adkPatched = true
    var open = P.open, write = P.write
    P.open = function () {
      var out = open.apply(this, arguments)
      try { pvHookLocal(this) } catch (e) { /* ignore */ }
      return out
    }
    P.write = function () {   // a terminal opened before this patch: hook it at its next output
      if (!this.__adkHooked && !this.__adkRemote && this.element) { try { pvHookLocal(this) } catch (e) { /* ignore */ } }
      return write.apply(this, arguments)
    }
  }).catch(function () { /* no xterm: nothing to hook */ })

  // Chat: `path` code spans become clickable
  function pvMarkChat() {
    var codes = document.querySelectorAll('.session-chat code:not([data-adk-p])')
    for (var i = 0; i < codes.length && i < 400; i++) {
      var c = codes[i]
      var hit = c.closest('pre') ? null : pvFindAll((c.textContent || '').trim())[0]
      var ok = hit && hit.text.length === (c.textContent || '').trim().length
      c.setAttribute('data-adk-p', ok ? '1' : '0')
      if (ok) c.title = '點擊在成品面板開啟'
    }
  }
  document.addEventListener('click', function (e) {
    var c = e.target && e.target.closest && e.target.closest('.session-chat code[data-adk-p="1"]')
    if (!c) return
    var t = pvFindAll((c.textContent || '').trim())[0]
    var ctx = c.closest('.adk-remote-view') && remoteView ? pvRemoteCtx(remoteView.name, remoteView.id) : pvCtx()
    if (t && ctx) { e.preventDefault(); pvOpenPath(t, ctx) }
  })

  // ---- talking to the proxy
  function pvStat(loc, path, cwd) {
    var url = '/__adk/fs/stat?loc=' + encodeURIComponent(loc) + '&path=' + encodeURIComponent(path) +
      (cwd ? '&cwd=' + encodeURIComponent(cwd) : '')
    return fetch(url, { credentials: 'same-origin', cache: 'no-store' }).then(function (r) {
      if (r.status === 404) return { ok: false, error: 'old-proxy' }
      if (r.status === 401) return { ok: false, error: 'auth' }
      return r.json()
    }).catch(function (e) { return { ok: false, error: 'network', detail: e && e.message } })
  }
  function pvDir(loc, path) {
    var key = loc + '\n' + path
    var c = pv.dirCache[key]
    if (c && Date.now() - c.at < 15000) return c.p
    var p = pvStat(loc, path, '')
    pv.dirCache[key] = { at: Date.now(), p: p }
    return p
  }
  function pvLoadMods() {
    if (!pv.mods) {
      pv.mods = Promise.all([import('htm/preact'), import('/static/app/miniMarkdown.js'), import('/static/app/codeHighlight.js')])
        .then(function (m) { return { p: m[0], md: m[1].renderMarkdown, hl: m[2].highlightCode } })
      pv.mods.catch(function () { pv.mods = null })
    }
    return pv.mods
  }

  // ---- the panel
  function pvWidth() {
    var w = Number(lsGet(PV_W_KEY, ''))
    if (!w) {   // first time: a share of the terminal column, so the terminal stays usable
      var main = document.querySelector('.app .main'), rail = document.querySelector('.app > .rightrail')
      var room = (main ? main.getBoundingClientRect().width : window.innerWidth * 0.6) + (rail ? rail.getBoundingClientRect().width : 0)
      w = Math.min(760, Math.round(room * 0.45))
    }
    return Math.max(320, Math.min(Math.round(window.innerWidth * 0.75), w))
  }
  function pvApplyWidth(w) { root.style.setProperty('--adk-pv-w', Math.round(w) + 'px') }
  function pvButton(text, title, fn, cls) {
    var b = el('button', 'adk-pv-btn' + (cls ? ' ' + cls : ''), text)
    b.type = 'button'
    b.title = title
    b.addEventListener('click', function (e) { e.preventDefault(); fn() })
    return b
  }
  function pvEnsure() {
    var app = document.querySelector('.app')
    if (!app) return null
    if (pv.el && pv.el.parentNode === app) return pv.el
    if (!pv.el) {
      var a = el('aside', 'adk-pv')
      a.tabIndex = -1
      a.setAttribute('aria-label', '成品預覽')
      var grip = el('div', 'adk-pv-grip')
      grip.title = '拖曳調整寬度（雙擊：放大／還原）'
      a.appendChild(grip)
      var head = el('div', 'adk-pv-head')
      head.appendChild(pvButton('←', '返回（Backspace）', pvBack, 'adk-pv-back'))
      head.appendChild(el('span', 'adk-pv-kicker', '成品'))
      head.appendChild(el('span', 'adk-pv-loc'))
      head.appendChild(el('span', 'adk-pv-fill'))
      head.appendChild(pvButton('清單', '這個 session 提到的檔案（Alt+O）', function () { pvShowList(true) }, 'adk-pv-tolist'))
      head.appendChild(pvButton('資料夾', '所在資料夾（Alt+↑）', pvUp, 'adk-pv-up'))
      head.appendChild(pvButton('↻', '重新載入（F5 只重新整理這裡：Ctrl+R）', pvReload))
      head.appendChild(pvButton('下載', '下載到 Windows 的「下載」資料夾', pvDownload, 'adk-pv-dl'))
      head.appendChild(pvButton('⧉', '在新視窗開啟', pvPopout, 'adk-pv-pop'))
      head.appendChild(pvButton('✕', '關閉（Esc；面板內按 Alt+O）', function () { pvClose(true) }))
      a.appendChild(head)
      a.appendChild(el('div', 'adk-pv-title'))
      var sub = el('div', 'adk-pv-sub')
      var path = el('span', 'adk-pv-path')
      path.title = '點擊複製路徑'
      path.addEventListener('click', function () {
        var t = path.getAttribute('data-path') || ''
        if (t && navigator.clipboard) navigator.clipboard.writeText(t).then(function () { toast('已複製路徑') }, function () {})
      })
      sub.appendChild(path)
      a.appendChild(sub)
      var fbar = el('div', 'adk-pv-filterbar')
      var input = el('input', 'adk-pv-filter')
      input.type = 'text'
      input.spellcheck = false
      input.placeholder = '篩選…　↑↓ 選擇　Enter 開啟　Esc 關閉'
      input.addEventListener('input', function () { pv.filter = input.value; pv.sel = 0; pvRenderRows() })
      fbar.appendChild(input)
      a.appendChild(fbar)
      a.appendChild(el('div', 'adk-pv-body'))
      a.appendChild(el('div', 'adk-pv-foot'))
      a.addEventListener('keydown', pvKey)
      pvGrip(grip)
      pv.el = a
    }
    app.appendChild(pv.el)
    return pv.el
  }
  function pvGrip(grip) {
    var drag = null
    grip.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return
      drag = { x: e.clientX, w: pv.el.getBoundingClientRect().width }
      grip.setPointerCapture(e.pointerId)
      root.classList.add('adk-pv-resizing')
      e.preventDefault()
    })
    grip.addEventListener('pointermove', function (e) {
      if (!drag) return
      var w = Math.max(320, Math.min(window.innerWidth * 0.8, drag.w + (drag.x - e.clientX)))
      pvApplyWidth(w)
    })
    var end = function () {
      if (!drag) return
      drag = null
      root.classList.remove('adk-pv-resizing')
      lsSet(PV_W_KEY, String(Math.round(pv.el.getBoundingClientRect().width)))
      window.dispatchEvent(new Event('resize'))
    }
    grip.addEventListener('pointerup', end)
    grip.addEventListener('pointercancel', end)
    grip.addEventListener('dblclick', function () {
      var wide = Math.round(window.innerWidth * 0.66)
      var w = pv.el.getBoundingClientRect().width < wide - 20 ? wide : Math.round(window.innerWidth * 0.36)
      pvApplyWidth(w)
      lsSet(PV_W_KEY, String(w))
      window.dispatchEvent(new Event('resize'))
    })
  }
  function pvOpenPanel() {
    if (!pvEnsure()) return false
    if (!pv.open) {
      pv.open = true
      pvApplyWidth(pvWidth())
      root.classList.add('adk-pv-open')
      setTimeout(function () { window.dispatchEvent(new Event('resize')) }, 60)
    }
    return true
  }
  function pvClose(refocus) {
    if (!pv.open) return
    pv.open = false
    root.classList.remove('adk-pv-open')
    clearInterval(pv.listTimer)
    pvUnmount()
    var body = pv.el && pv.el.querySelector('.adk-pv-body')
    if (body) body.replaceChildren()
    pv.view = null
    pv.history = []
    setTimeout(function () { window.dispatchEvent(new Event('resize')) }, 60)
    if (refocus) setTimeout(focusCurrent, 80)
  }
  function pvFocused() { var a = document.activeElement; return !!(pv.el && a && pv.el.contains(a)) }
  // A previewed HTML page (sandboxed iframe) swallows keys; the proxy adds a tiny script that passes Esc, F1,
  // Alt+… and Ctrl+Shift+F up here. Replay them on the iframe so the panel and the shortcuts see them.
  window.addEventListener('message', function (e) {
    var k = e.data && e.data.adkKey
    if (!k || typeof k !== 'object' || (k.type !== 'keydown' && k.type !== 'keyup')) return
    var fr = pv.el && pv.el.querySelector('iframe.adk-pv-frame')
    if (!fr || e.source !== fr.contentWindow) return
    var key = String(k.key || ''), code = String(k.code || '')
    if (!(key === 'Escape' || key === 'F1' || key === 'Alt' || k.altKey || ((k.ctrlKey || k.metaKey) && k.shiftKey && code === 'KeyF'))) return
    fr.dispatchEvent(new KeyboardEvent(k.type, { key: key, code: code, altKey: !!k.altKey, ctrlKey: !!k.ctrlKey,
      shiftKey: !!k.shiftKey, metaKey: !!k.metaKey, bubbles: true, cancelable: true }))
  })
  function pvFocus() {
    if (!pv.el) return
    var input = pv.el.querySelector('.adk-pv-filter')
    if (pv.view && (pv.view.kind === 'list' || pv.view.kind === 'dir')) input.focus()
    else pv.el.focus()
  }
  function pvUnmount() {
    if (pv.vnode && pv.mods) {
      var node = pv.vnode
      pv.mods.then(function (m) { m.p.render(null, node) }).catch(function () {})
    }
    pv.vnode = null
  }
  function pvSetHead(o) {
    var a = pv.el
    a.querySelector('.adk-pv-title').textContent = o.title || ''
    a.querySelector('.adk-pv-loc').textContent = o.loc || ''
    var path = a.querySelector('.adk-pv-path')
    path.textContent = o.path ? '\u200e' + o.path + '\u200e' : ''    // LRM: keep the leading / in place (rtl ellipsis)
    path.setAttribute('data-path', o.path || '')
    a.setAttribute('data-view', o.kind)
    a.querySelector('.adk-pv-back').disabled = !pv.history.length && o.kind === 'list'
    if (o.kind === 'list' || o.kind === 'dir') {   // every newly shown list starts unfiltered
      a.querySelector('.adk-pv-filter').value = ''
      pv.filter = ''
    }
  }
  function pvBody() {
    pvUnmount()
    var body = pv.el.querySelector('.adk-pv-body')
    body.replaceChildren()
    body.scrollTop = 0
    return body
  }
  function pvFoot(nodes) {
    var foot = pv.el.querySelector('.adk-pv-foot')
    foot.replaceChildren()
    ;(nodes || []).forEach(function (n) { if (n) foot.appendChild(typeof n === 'string' ? el('span', '', n) : n) })
  }
  function pvLocName(loc) { return loc === '_local' ? '本機（WSL）' : loc }
  function pvGo(view, push) {
    if (push && pv.view) pv.history.push(pv.view)
    if (pv.history.length > 50) pv.history.shift()
    pv.view = view
    clearInterval(pv.listTimer)
    if (view.kind === 'list') renderList(view)
    else if (view.kind === 'dir') renderDir(view)
    else if (view.kind === 'file') renderFile(view)
    else if (view.kind === 'error') renderError(view)
    else if (view.kind === 'loading') renderLoading(view)
  }
  function pvBack() {
    if (!pv.history.length) { if (pv.view && pv.view.kind !== 'list') pvShowList(false); return }
    pv.seq++
    pvGo(pv.history.pop(), false)
    pvFocus()
  }

  // open a path the agent mentioned: resolve it (relative paths against the session's folder), then show it
  function pvOpenPath(t, ctx, opts) {
    if (!ctx) { toast('先選擇一個 session'); return }
    if (!pvOpenPanel()) return
    opts = opts || {}
    var p = String(t.path || '').replace(/^file:\/\//, '')
    var seq = ++pv.seq
    pvGo({ kind: 'loading', ctx: ctx, path: p, sibs: opts.sibs, idx: opts.idx }, opts.push !== false && !!pv.view && pv.view.kind !== 'loading')
    pvStat(ctx.loc, p, ctx.cwd).then(function (res) {
      if (seq !== pv.seq || !pv.open) return
      if (!res.ok) { pvGo({ kind: 'error', ctx: ctx, res: res, want: p }, false); return }
      if (res.type === 'dir') pvGo({ kind: 'dir', ctx: ctx, res: res }, false)
      else pvGo({ kind: 'file', ctx: ctx, res: res, line: t.line || 0, sibs: opts.sibs, idx: opts.idx }, false)
      if (opts.focus) pvFocus()
    })
  }
  function renderLoading(v) {
    pvSetHead({ kind: 'loading', title: pvBase(v.path), loc: pvLocName(v.ctx.loc), path: v.path })
    var body = pvBody()
    body.appendChild(el('div', 'adk-pv-empty', v.ctx.loc === '_local' ? '讀取中…' : '透過 SSH 向 ' + v.ctx.loc + ' 讀取中…'))
    pvFoot([])
  }
  function renderError(v) {
    var res = v.res, ctx = v.ctx
    pvSetHead({ kind: 'error', title: pvBase(v.want), loc: pvLocName(ctx.loc), path: res.path || v.want })
    var body = pvBody()
    var box = el('div', 'adk-pv-msg')
    var msg = {
      notfound: '找不到這個檔案或資料夾。',
      private: '這個位置可能含有金鑰或密碼（.ssh、.aws、金鑰檔…），為了安全不在面板裡開啟。',
      denied: '沒有讀取權限。',
      timeout: '讀取逾時。',
      ssh: '無法透過 SSH 讀取 ' + ctx.loc + '。',
      exec: '無法讀取檔案。',
      'unknown-remote': 'agent-deck 的 remote 設定裡找不到 ' + ctx.loc + '。',
      'old-proxy': '面板需要新版的 Agent Deck Desktop 背景程式：請在系統匣圖示按右鍵 →「重新啟動」。',
      auth: '登入已失效：請從系統匣重新開啟 Agent Deck 視窗。',
      network: '連不到 Agent Deck Desktop 背景程式。',
    }[res.error] || ('無法開啟（' + (res.error || '未知錯誤') + '）')
    box.appendChild(el('p', 'adk-pv-msg-t', msg))
    if (res.detail) box.appendChild(el('pre', 'adk-pv-msg-d', res.detail))
    if (res.error === 'notfound') {
      if (!/^(\/|~)/.test(v.want)) box.appendChild(el('p', '', '相對路徑是以 session 的工作目錄為準：' + (ctx.cwd || '（未知，改用家目錄）')))
      if (res.candidates && res.candidates.length) {
        box.appendChild(el('p', '', '找到幾個可能的檔案：'))
        res.candidates.forEach(function (c) {
          var b = pvButton(c, '開啟', function () { pvOpenPath({ path: c }, ctx) }, 'adk-pv-cand')
          box.appendChild(b)
        })
      }
      if (ctx.cwd) box.appendChild(pvButton('瀏覽工作目錄', ctx.cwd, function () { pvOpenPath({ path: ctx.cwd }, ctx) }))
    }
    body.appendChild(box)
    pvFoot([])
  }

  // ---- 成品 list: files the session mentioned (terminal output + Chat history), newest first
  function pvTermsFor(ctx) {
    if (ctx.remote) return rterm.term && rterm.key === ctx.remote + '/' + ctx.id ? [rterm.term] : []
    pv.localTerms = pv.localTerms.filter(function (t) { return t.element && document.contains(t.element) })
    return pv.localTerms.filter(function (t) { return !t.__adkSession || t.__adkSession === ctx.id })
  }
  function pvScanTerm(term, add) {
    var buf = term.buffer.active
    var y = buf.length, stopAt = Math.max(0, buf.length - 4000)
    while (y > stopAt) {
      var end = y, text = ''
      while (y > stopAt) {
        var line = buf.getLine(y - 1)
        if (!line) break
        text = line.translateToString(true) + text
        y--
        if (!line.isWrapped) break
      }
      if (end === y) y--
      var hits = pvFindAll(text)
      for (var i = hits.length - 1; i >= 0; i--) add(hits[i], 'term')
    }
  }
  function pvTimeline(ctx) {
    var url = (ctx.remote ? '/api/remotes/' + encodeURIComponent(ctx.remote) : '/api') + '/sessions/' +
      encodeURIComponent(ctx.id) + '/timeline?tail=150'
    return fetch(url, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null })
      .then(function (d) { return d && Array.isArray(d.turns) ? d.turns : null })
      .catch(function () { return null })
  }
  function pvCollect(ctx) {
    var items = [], seen = {}
    var add = function (t, src) {
      var key = t.path.replace(/^file:\/\//, '').replace(/\/+$/, '')
      if (!t.dir && t.path.indexOf('/') < 0 && PV_NOISE_RE.test(t.path)) return
      if (seen[key]) { if (seen[key].src.indexOf(src) < 0) seen[key].src.push(src); return }
      var it = { path: t.path.replace(/^file:\/\//, ''), line: t.line, dir: t.dir, src: [src] }
      seen[key] = it
      if (items.length < 300) items.push(it)
    }
    pvTermsFor(ctx).forEach(function (term) { try { pvScanTerm(term, add) } catch (e) { /* ignore */ } })
    return pvTimeline(ctx).then(function (turns) {
      if (turns) {
        for (var i = turns.length - 1; i >= 0; i--) {
          var r = turns[i] || {}
          ;[r.body, r.summary, r.title].forEach(function (text) {
            if (typeof text !== 'string') return
            var hits = pvFindAll(text.length > 20000 ? text.slice(-20000) : text)
            for (var k = hits.length - 1; k >= 0; k--) add(hits[k], 'chat')
          })
        }
      }
      return { items: items, chat: !!turns }
    })
  }
  function pvShowList(focus) {
    var ctx = pvCtx()
    if (!ctx) { toast('先選擇一個 session，再按 Alt+O'); return }
    if (!pvOpenPanel()) return
    pv.seq++
    pvGo({ kind: 'list', ctx: ctx }, !!pv.view && pv.view.kind !== 'list' && pv.view.kind !== 'loading')
    if (focus) pvFocus()
  }
  function renderList(v) {
    var ctx = v.ctx
    pvSetHead({ kind: 'list', title: '這個 session 提到的檔案', loc: ctx.where + ' · ' + ctx.title, path: ctx.cwd })
    if (!pv.items.length || pv.listKey !== ctx.key) { pv.items = []; pv.sel = 0; pvBody().appendChild(el('div', 'adk-pv-empty', '整理中…')) }
    else pvRenderRows()
    var refresh = function () {
      var seq = pv.seq
      pvCollect(ctx).then(function (r) {
        if (seq !== pv.seq || !pv.open || pv.view !== v) return
        var key = ctx.key + '|' + r.chat + '|' + r.items.map(function (i) { return i.path + ':' + i.src.join('') }).join('\n')
        if (key === v.sig) return
        v.sig = key
        v.chat = r.chat
        var cur = pv.items[pv.sel]
        pv.items = r.items
        pv.listKey = ctx.key
        if (cur) { pv.items.forEach(function (it, i) { if (it.path === cur.path) pv.sel = i }) }
        pvRenderRows()
      })
    }
    refresh()
    pv.listTimer = setInterval(function () { if (document.visibilityState === 'visible') refresh() }, 5000)
  }
  function pvTag(name, dir) {
    if (dir) return 'DIR'
    var e = pvExt(name)
    return e ? e.toUpperCase().slice(0, 5) : 'FILE'
  }
  function pvRows() {
    var v = pv.view
    if (!v) return []
    var f = pv.filter.trim().toLowerCase()
    var rows
    if (v.kind === 'list') {
      rows = pv.items.map(function (it) { return { label: pvBase(it.path), sub: it.path, dir: it.dir, item: it, src: it.src } })
      if (v.ctx.cwd) rows.unshift({ label: '工作目錄', sub: v.ctx.cwd, dir: true, item: { path: v.ctx.cwd, dir: true }, src: [] })
    } else if (v.kind === 'dir') {
      var res = v.res
      rows = (res.entries || []).slice().sort(function (a, b) {
        if ((a.type === 'dir') !== (b.type === 'dir')) return a.type === 'dir' ? -1 : 1
        return pvNat(a.name, b.name)
      }).map(function (e) {
        return { label: e.name, sub: e.type === 'dir' ? '' : pvSize(e.size) + '　' + pvTime(e.mtime), dir: e.type === 'dir', entry: e }
      })
      if (res.path !== '/') rows.unshift({ label: '..', sub: '上一層', dir: true, up: true })
    } else return []
    if (f) rows = rows.filter(function (r) { return (r.label + ' ' + (r.sub || '')).toLowerCase().indexOf(f) >= 0 })
    return rows
  }
  function pvRenderRows() {
    var v = pv.view
    if (!v || (v.kind !== 'list' && v.kind !== 'dir')) return
    var rows = pvRows()
    v.rows = rows
    if (pv.sel >= rows.length) pv.sel = Math.max(0, rows.length - 1)
    var body = pvBody()
    var grid = v.kind === 'dir' && lsGet(PV_GRID_KEY, '0') === '1'
    var list = el('div', 'adk-pv-rows' + (grid ? ' grid' : ''))
    var selEl = null
    rows.forEach(function (r, i) {
      var row = el('div', 'adk-pv-row' + (i === pv.sel ? ' sel' : '') + (r.dir ? ' dir' : ''))
      if (grid && !r.dir && pvKind(r.label) === 'image' && v.res.base) {
        var img = el('img', 'adk-pv-thumb')
        img.loading = 'lazy'
        img.decoding = 'async'
        img.alt = ''
        img.src = v.res.base + encodeURIComponent(r.label)
        row.appendChild(img)
      } else {
        row.appendChild(el('span', 'adk-pv-tag' + (r.dir ? ' dir' : ' k-' + pvKind(r.label)), r.up ? '↑' : pvTag(r.label, r.dir)))
      }
      var txt = el('span', 'adk-pv-rtxt')
      txt.appendChild(el('span', 'adk-pv-rname', r.label))
      if (r.sub) txt.appendChild(el('span', 'adk-pv-rsub', r.sub))
      row.appendChild(txt)
      if (r.src && r.src.length) row.appendChild(el('span', 'adk-pv-src', r.src.map(function (s) { return s === 'term' ? '終端機' : 'Chat' }).join('·')))
      row.addEventListener('click', function () { pv.sel = i; pvActivate() })
      if (i === pv.sel) selEl = row
      list.appendChild(row)
    })
    if (!rows.length) {
      var empty = v.kind === 'list'
        ? (pv.filter ? '沒有符合的檔案' : '還沒有找到檔案名稱。agent 在終端機或 Chat 提到檔案路徑後，會出現在這裡。' +
          (v.chat === false ? '\n（開啟 recall 後也會從 Chat 紀錄找；系統匣 →「啟用 Chat 檢視（recall）…」）' : ''))
        : (pv.filter ? '沒有符合的項目' : '空的資料夾')
      body.appendChild(el('div', 'adk-pv-empty', empty))
    }
    body.appendChild(list)
    if (selEl) selEl.scrollIntoView({ block: 'nearest' })
    var foot = []
    if (v.kind === 'dir') {
      foot.push((v.res.entries || []).length + ' 個項目' + (v.res.truncated ? '（只列前 2000 個）' : ''))
      foot.push(pvButton(grid ? '清單' : '縮圖', '切換縮圖／清單（G）', function () { lsSet(PV_GRID_KEY, grid ? '0' : '1'); pvRenderRows() }))
    } else {
      foot.push(el('span', 'adk-pv-hint', 'Ctrl+點擊終端機裡的檔名也能開啟　·　Alt+O：開啟面板／移到面板／關閉'))
    }
    pvFoot(foot)
  }
  function pvMark() {
    if (!pv.el) return
    var rows = pv.el.querySelectorAll('.adk-pv-row')
    for (var i = 0; i < rows.length; i++) rows[i].classList.toggle('sel', i === pv.sel)
    if (rows[pv.sel]) rows[pv.sel].scrollIntoView({ block: 'nearest' })
  }
  function pvActivate() {
    var v = pv.view
    var r = v && v.rows && v.rows[pv.sel]
    if (!r) return
    if (v.kind === 'list') { pvOpenPath(r.item, v.ctx, { focus: true }); return }
    if (r.up) { pvUp(); return }
    var p = (v.res.path === '/' ? '' : v.res.path) + '/' + r.label
    pvOpenPath({ path: p }, v.ctx, { focus: true })
  }
  function renderDir(v) {
    var res = v.res
    pvSetHead({ kind: 'dir', title: pvBase(res.path) + '/', loc: pvLocName(res.loc), path: res.path })
    pv.sel = res.path === '/' ? 0 : (v.sel || 0)
    pvRenderRows()
  }
  function pvUp() {
    var v = pv.view
    if (!v || !v.ctx) return
    var path = v.kind === 'dir' ? pvDirname(v.res.path) : v.kind === 'file' ? pvDirname(v.res.path) : (v.ctx.cwd || '')
    if (!path) return
    var from = v.kind === 'dir' ? pvBase(v.res.path) : v.kind === 'file' ? v.res.name : ''
    pvStat(v.ctx.loc, path, '').then(function (res) {
      if (!res.ok || res.type !== 'dir') { pvOpenPath({ path: path }, v.ctx); return }
      var view = { kind: 'dir', ctx: v.ctx, res: res }
      pvGo(view, true)
      if (from) {
        var rows = pvRows()
        rows.forEach(function (r, i) { if (r.label === from) pv.sel = i })
        pvMark()
      }
      pvFocus()
    })
  }

  // ---- viewers
  function renderFile(v) {
    var res = v.res
    var kind = pvKind(res.name)
    v.kindName = kind
    pvSetHead({ kind: 'file', title: res.name, loc: pvLocName(res.loc), path: res.path })
    pv.el.setAttribute('data-kind', kind)
    var body = pvBody()
    var src = pvWith(res.url, 't', res.mtime + '.' + (v.bust || 0))
    var info = [pvSize(res.size), pvTime(res.mtime)]
    var foot = []
    if (kind === 'image') {
      var wrap = el('div', 'adk-pv-img' + (v.actual ? ' actual' : ''))
      var img = el('img')
      img.alt = res.name
      img.src = src
      img.addEventListener('load', function () {
        var dims = pv.el.querySelector('.adk-pv-dims')
        if (dims) dims.textContent = img.naturalWidth + '×' + img.naturalHeight
      })
      img.addEventListener('error', function () { wrap.replaceChildren(el('div', 'adk-pv-empty', '圖片無法顯示（' + res.ctype + '）')) })
      wrap.addEventListener('click', function () { v.actual = !v.actual; wrap.classList.toggle('actual', v.actual) })
      wrap.title = '點擊切換：符合大小／原始大小'
      wrap.appendChild(img)
      body.appendChild(wrap)
      foot.push(el('span', 'adk-pv-dims', ''))
      foot.push(el('span', 'adk-pv-seq', ''))
      pvSiblings(v)
    } else if (kind === 'video') {
      var vid = el('video', 'adk-pv-video')
      vid.controls = true
      vid.autoplay = true
      vid.muted = true
      vid.playsInline = true
      vid.src = src
      body.appendChild(vid)
      foot.push(el('span', 'adk-pv-seq', ''))
      pvSiblings(v)
    } else if (kind === 'audio') {
      var au = el('audio', 'adk-pv-audio')
      au.controls = true
      au.src = src
      body.appendChild(au)
    } else if (kind === 'pdf') {
      var pf = el('iframe', 'adk-pv-frame')
      pf.src = src
      pf.title = res.name
      body.appendChild(pf)
    } else if (kind === 'html' && !v.source) {
      var hf = el('iframe', 'adk-pv-frame white')
      hf.setAttribute('sandbox', 'allow-scripts allow-popups allow-forms allow-modals')
      hf.setAttribute('referrerpolicy', 'no-referrer')
      hf.src = src
      hf.title = res.name
      body.appendChild(hf)
      foot.push(pvButton('原始碼', '顯示 HTML 原始碼', function () { v.source = true; renderFile(v) }))
    } else if (kind === 'binary') {
      var box = el('div', 'adk-pv-msg')
      box.appendChild(el('p', 'adk-pv-msg-t', '這種檔案（' + (pvExt(res.name) || '?').toUpperCase() + '）沒辦法在面板裡預覽。'))
      box.appendChild(el('p', '', '可以按右上角「下載」存到 Windows，再用對應的程式開啟。'))
      body.appendChild(box)
    } else {
      pvText(v, body, src, kind)
      if (kind === 'html') foot.push(pvButton('預覽', '顯示網頁', function () { v.source = false; renderFile(v) }))
      if (kind === 'markdown' || kind === 'notebook' || kind === 'csv') {
        foot.push(pvButton(v.source ? '預覽' : '原始碼', '切換預覽／原始碼', function () { v.source = !v.source; renderFile(v) }))
      }
      if (kind === 'csv' && !v.source) {
        foot.push(pvButton('複製 Markdown', '整張表複製成 Markdown 表格（中英文欄位對齊）', function () { pvCsvCopy(v, 'md') }))
        foot.push(pvButton('複製到 Excel', '用 Tab 分欄，貼進 Excel／Google 試算表會自動分欄', function () { pvCsvCopy(v, 'tsv') }))
      }
    }
    foot.push(el('span', 'adk-pv-info', info.filter(Boolean).join('　·　')))
    pvFoot(foot)
  }
  function pvSiblings(v) {
    var res = v.res
    var kind = pvKind(res.name)
    pvDir(res.loc, pvDirname(res.path)).then(function (dir) {
      if (pv.view !== v || !dir || !dir.ok || dir.type !== 'dir') return
      var names = (dir.entries || []).filter(function (e) { return e.type !== 'dir' && pvKind(e.name) === kind })
        .map(function (e) { return e.name }).sort(pvNat)
      v.sibs = names
      v.idx = names.indexOf(res.name)
      pvSeqText(v)
    })
  }
  function pvSeqText(v) {
    var names = v.sibs || []
    var s = pv.el.querySelector('.adk-pv-seq')
    if (s && names.length > 1 && v.idx >= 0) s.textContent = (v.idx + 1) + ' / ' + names.length + '　← →'
  }
  function pvStep(d) {   // also works while the previous step is still loading, so held keys keep moving
    var v = pv.view
    if (!v || (v.kind !== 'file' && v.kind !== 'loading') || !v.sibs || !(v.idx >= 0) || v.sibs.length < 2) return
    var i = (v.idx + d + v.sibs.length) % v.sibs.length
    var dir = pvDirname(v.kind === 'file' ? v.res.path : v.path)
    pvOpenPath({ path: (dir === '/' ? '' : dir) + '/' + v.sibs[i] }, v.ctx, { push: false, sibs: v.sibs, idx: i })
  }
  function pvText(v, body, src, kind) {
    var res = v.res
    var holder = el('div', 'adk-pv-empty', '讀取中…')
    body.appendChild(holder)
    var big = res.size > PV_TEXT_MAX
    var req = fetch(src, { credentials: 'same-origin', cache: 'no-store', headers: big ? { Range: 'bytes=0-' + (PV_TEXT_MAX - 1) } : {} })
      .then(function (r) { if (!r.ok && r.status !== 206) throw new Error('HTTP ' + r.status); return r.arrayBuffer() })
    Promise.all([req, pvLoadMods()]).then(function (all) {
      if (pv.view !== v) return
      var bytes = new Uint8Array(all[0])
      var m = all[1]
      var head = bytes.subarray(0, 8192)
      for (var i = 0; i < head.length; i++) {
        if (head[i] === 0) { holder.textContent = '這看起來是二進位檔，沒辦法用文字顯示。可以按「下載」。'; return }
      }
      var text = new TextDecoder('utf-8').decode(bytes)
      body.replaceChildren()
      var node = el('div', 'adk-pv-vroot')
      body.appendChild(node)
      pv.vnode = node
      var p = m.p
      var vn = null
      if (!v.source && kind === 'markdown') {
        vn = p.html`<div class="cc-md adk-pv-md">${m.md(text)}</div>`
      } else if (!v.source && kind === 'csv') {
        vn = pvCsv(p, text, pvExt(res.name) === 'tsv' ? '\t' : ',', v)
      } else if (!v.source && kind === 'notebook') {
        vn = pvNotebook(p, m, text)
      }
      if (!vn) {
        var lang = PV_LANG[pvExt(res.name)] || ''
        if (kind === 'json' && text.length < 3000000) {
          try { text = JSON.stringify(JSON.parse(text), null, 2) } catch (e) { /* show as is */ }
          lang = 'json'
        }
        vn = pvCode(p, m, text, lang)
      }
      p.render(vn, node)
      if (big) body.insertBefore(el('div', 'adk-pv-note', '檔案很大（' + pvSize(res.size) + '），只顯示前 2 MB。'), node)
      if (v.line > 0) pvJump(body, v.line)
    }).catch(function (e) {
      if (pv.view === v) holder.textContent = '讀取失敗：' + (e && e.message)
    })
  }
  function pvCode(p, m, text, lang) {
    var lines = text.split('\n')
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
    var nums = lines.map(function (_, i) { return i + 1 }).join('\n')
    var code = lang && text.length <= 20000 ? m.hl(text, lang) : text
    return p.html`<div class="adk-pv-code"><pre class="adk-pv-ln" aria-hidden="true">${nums}</pre><pre class="adk-pv-src"><code>${code}</code></pre></div>`
  }
  function pvJump(body, line) {
    var src = body.querySelector('.adk-pv-src')
    if (!src) return
    var lh = parseFloat(getComputedStyle(src).lineHeight) || 18
    var mark = el('div', 'adk-pv-lmark')
    mark.style.top = (8 + (line - 1) * lh) + 'px'
    mark.style.height = lh + 'px'
    src.parentNode.appendChild(mark)
    body.scrollTop = Math.max(0, (line - 1) * lh - body.clientHeight / 3)
  }
  function pvCsvRows(text, sep, max) {
    var rows = [], row = [], cell = '', q = false
    for (var i = 0; i < text.length && rows.length < max; i++) {
      var c = text[i]
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++ } else q = false } else cell += c
      } else if (c === '"' && cell === '') q = true
      else if (c === sep) { row.push(cell); cell = '' }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++
        row.push(cell); rows.push(row); row = []; cell = ''
      } else cell += c
    }
    if ((cell || row.length) && rows.length < max) { row.push(cell); rows.push(row) }
    return rows
  }
  function pvCsv(p, text, sep, v) {
    var rows = pvCsvRows(text, sep, 1001)
    if (!rows.length) return null
    var head = rows[0], rest = rows.slice(1, 1001)
    if (v) v.table = { head: head, rows: rest, more: rows.length > 1000 }
    return p.html`<div class="adk-pv-table"><table><thead><tr>${head.map(function (h) { return p.html`<th>${h}</th>` })}</tr></thead>
      <tbody>${rest.map(function (r) { return p.html`<tr>${r.map(function (c) { return p.html`<td>${c}</td>` })}</tr>` })}</tbody></table>
      ${rows.length > 1000 ? p.html`<div class="adk-pv-note">只顯示前 1000 列</div>` : null}</div>`
  }
  function pvCsvCopy(v, how) {
    var t = v.table
    if (!t) { toast('表格還在讀取'); return }
    var cols = t.head.length
    var tt = { head: t.head, align: [], rows: t.rows.map(function (r) { r = r.slice(0, cols); while (r.length < cols) r.push(''); return r }) }
    tbCopy(how === 'md' ? tbMarkdown(tt) : tbTsv(tt, true), (how === 'md' ? '已複製 Markdown 表格' : '已複製，可以直接貼進 Excel') +
      '（' + cols + ' 欄 × ' + tt.rows.length + ' 列' + (t.more ? '，只含前 1000 列' : '') + '）')
  }
  function pvNotebook(p, m, text) {
    var nb
    try { nb = JSON.parse(text) } catch (e) { return null }
    if (!nb || !Array.isArray(nb.cells)) return null
    var lang = ((nb.metadata && (nb.metadata.kernelspec || {}).language) || 'python').toLowerCase()
    var join = function (s) { return Array.isArray(s) ? s.join('') : String(s || '') }
    var cells = nb.cells.slice(0, 400).map(function (c) {
      var src = join(c.source)
      if (c.cell_type === 'markdown') return p.html`<div class="adk-nb-md cc-md">${m.md(src)}</div>`
      if (c.cell_type !== 'code') return p.html`<pre class="adk-nb-raw">${src}</pre>`
      var outs = (c.outputs || []).slice(0, 20).map(function (o) {
        var d = o.data || {}
        if (d['image/png']) return p.html`<img class="adk-nb-img" src=${'data:image/png;base64,' + join(d['image/png']).replace(/\s/g, '')}/>`
        if (d['image/jpeg']) return p.html`<img class="adk-nb-img" src=${'data:image/jpeg;base64,' + join(d['image/jpeg']).replace(/\s/g, '')}/>`
        if (o.output_type === 'stream') return p.html`<pre class="adk-nb-out">${join(o.text).slice(0, 20000)}</pre>`
        if (o.output_type === 'error') return p.html`<pre class="adk-nb-out err">${(o.ename || '') + ': ' + (o.evalue || '')}</pre>`
        if (d['text/plain']) return p.html`<pre class="adk-nb-out">${join(d['text/plain']).slice(0, 20000)}</pre>`
        return null
      })
      var n = c.execution_count
      return p.html`<div class="adk-nb-cell"><div class="adk-nb-in"><span class="adk-nb-n">[${n == null ? ' ' : n}]</span>
        <pre class="adk-nb-code">${src.length <= 20000 ? m.hl(src, lang) : src}</pre></div>${outs}</div>`
    })
    return p.html`<div class="adk-nb">${cells}</div>`
  }

  // ---- header buttons
  function pvCurUrl() { var v = pv.view; return v && v.kind === 'file' ? v.res.url : '' }
  function pvReload() {
    var v = pv.view
    if (!v) return
    pv.dirCache = {}
    if (v.kind === 'file') { pvOpenPath({ path: v.res.path, line: v.line }, v.ctx, { push: false }); return }
    if (v.kind === 'dir') { pvOpenPath({ path: v.res.path }, v.ctx, { push: false }); return }
    if (v.kind === 'list') { v.sig = ''; pvGo(v, false) }
  }
  function pvDownload() {
    var url = pvCurUrl()
    if (!url) { toast('先開啟一個檔案'); return }
    var a = el('a')
    a.href = pvWith(url, 'dl', '1')
    a.download = pv.view.res.name
    document.body.appendChild(a)
    a.click()
    a.remove()
  }
  function pvPopout() {
    var url = pvCurUrl()
    if (!url) { toast('先開啟一個檔案'); return }
    var w = window.open(url, '_blank', 'noopener')
    if (!w) toast('瀏覽器擋下了新視窗')
  }

  // ---- keyboard
  function pvKey(e) {
    var v = pv.view
    if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) return    // agent-deck's palette
    e.stopPropagation()             // agent-deck's single-key shortcuts (j/k/Enter/…) must not fire from here
    if (!v) return
    var tag = e.target && e.target.tagName
    if ((tag === 'VIDEO' || tag === 'AUDIO') && e.key !== 'Escape') return
    var inInput = e.target && e.target.classList && e.target.classList.contains('adk-pv-filter')
    if (e.key === 'Escape') {
      e.preventDefault()
      if (inInput && pv.filter) { e.target.value = ''; pv.filter = ''; pv.sel = 0; pvRenderRows(); return }
      pvClose(true)
      return
    }
    if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); pvUp(); return }
    if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); pvBack(); return }
    if (v.kind === 'list' || v.kind === 'dir') {
      if (e.key === 'ArrowDown') { e.preventDefault(); pv.sel = Math.min((v.rows || []).length - 1, pv.sel + 1); pvMark() }
      else if (e.key === 'ArrowUp') { e.preventDefault(); pv.sel = Math.max(0, pv.sel - 1); pvMark() }
      else if (e.key === 'PageDown') { e.preventDefault(); pv.sel = Math.min((v.rows || []).length - 1, pv.sel + 10); pvMark() }
      else if (e.key === 'PageUp') { e.preventDefault(); pv.sel = Math.max(0, pv.sel - 10); pvMark() }
      else if (e.key === 'Enter') { e.preventDefault(); pvActivate() }
      else if (e.key === 'Backspace' && (!inInput || !pv.filter)) { e.preventDefault(); if (v.kind === 'dir') pvUp(); else pvBack() }
      else if ((e.key === 'g' || e.key === 'G') && e.ctrlKey && v.kind === 'dir') { e.preventDefault(); lsSet(PV_GRID_KEY, lsGet(PV_GRID_KEY, '0') === '1' ? '0' : '1'); pvRenderRows() }
      return
    }
    if (inInput) return
    if (v.kind === 'loading') v.kindName = pvKind(v.path)
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown' && v.kindName === 'image') { if (v.sibs) { e.preventDefault(); pvStep(1) } }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' && v.kindName === 'image') { if (v.sibs) { e.preventDefault(); pvStep(-1) } }
    else if (e.key === 'Backspace') { e.preventDefault(); pvBack() }
    else if (e.key === 'r' && e.ctrlKey) { e.preventDefault(); pvReload() }
    else if (e.key === 'Enter' && v.kindName === 'image') { e.preventDefault(); v.actual = !v.actual; var w = pv.el.querySelector('.adk-pv-img'); if (w) w.classList.toggle('actual', v.actual) }
  }
  window.addEventListener('keydown', function (e) {
    if (!(e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyO')) return
    if (sw.open) return
    e.preventDefault()
    e.stopPropagation()
    if (!pv.open) { pvShowList(true); return }
    if (pvFocused()) { pvClose(true); return }
    var ctx = pvCtx()      // showing another session's files: switch to this one's
    if (ctx && pv.view && pv.view.ctx && pv.view.ctx.key !== ctx.key && pv.view.ctx.key !== 'search') { pvShowList(true); return }
    pvFocus()
  }, true)

  // ------------------------------------------------------------------ 外觀 panel: theme, accent, fonts, sizes
  // The CSS side (theme, accent, fonts, Chat size) is applied by appearance.js before the page paints;
  // here: the panel (footer「Aa 外觀」or Alt+,) and the terminals (agent-deck's local ones + the remote one).
  var AP = window.__adkAppearance || null
  var ap = { el: null }

  function apTermOptions(o) {
    o = o || (AP ? AP.load() : null)
    var opts = { fontFamily: 'IBM Plex Mono, Menlo, Consolas, monospace', fontSize: 13, lineHeight: 1, cursorStyle: 'block',
      theme: { background: '#0b0f1a', foreground: '#d9e2ec', cursor: '#9ecbff' } }
    if (!AP || !o) return opts
    opts.fontFamily = AP.monoStack(o) || AP.TERM_DEFAULT_FONT
    opts.fontSize = o.termSize
    opts.lineHeight = o.termLine
    opts.cursorStyle = o.termCursor
    opts.theme = AP.termTheme(o)
    return opts
  }
  function apTermCustom(o) {
    var d = AP.DEFAULTS
    return o.monoFont !== d.monoFont || o.termSize !== d.termSize || o.termLine !== d.termLine ||
      o.termTheme !== d.termTheme || o.termCursor !== d.termCursor
  }
  // force=false: leave agent-deck's terminal exactly as it is unless something was customised
  function apApplyTerm(term, force) {
    if (!AP || !term || !term.options) return false
    var o = AP.load()
    if (!force && !apTermCustom(o)) return false
    var opts = apTermOptions(o)
    var changed = false
    Object.keys(opts).forEach(function (k) {
      var cur = term.options[k]
      if (k === 'theme' ? JSON.stringify(cur || {}) !== JSON.stringify(opts[k]) : cur !== opts[k]) {
        try { term.options[k] = opts[k]; changed = true } catch (e) { /* option not supported */ }
      }
    })
    return changed
  }
  function apUpdateTerms() {
    var any = false
    pv.localTerms = pv.localTerms.filter(function (t) { return t.element && document.contains(t.element) })
    pv.localTerms.forEach(function (t) { if (apApplyTerm(t, true)) any = true })
    if (rterm.term && apApplyTerm(rterm.term, true)) setTimeout(fitTerminal, 30)
    // agent-deck refits its terminal (and tells tmux the new size) on window resize
    if (any) setTimeout(function () { window.dispatchEvent(new Event('resize')) }, 30)
  }
  function apSet(key, value, quiet) {   // quiet: keep the panel as it is (typing, dragging a slider)
    var o = AP.load()
    if (key === 'simple') AP.setSimple(o, value)
    else o[key] = value
    AP.save(o)
    AP.apply(AP.load())
    if (/^(monoFont|monoFontCustom|termSize|termLine|termTheme|termCursor)$/.test(key)) apUpdateTerms()
    if (!quiet) apRender()
  }

  function apRow(label, control, note) {
    var row = el('div', 'adk-ap-row')
    row.appendChild(el('label', 'adk-ap-label', label))
    var box = el('div', 'adk-ap-ctl')
    ;(Array.isArray(control) ? control : [control]).forEach(function (c) { if (c) box.appendChild(c) })
    if (note) box.appendChild(el('div', 'adk-ap-note', note))
    row.appendChild(box)
    return row
  }
  function apSeg(key, items, cur) {
    var g = el('div', 'adk-ap-seg')
    items.forEach(function (it) {
      var b = el('button', it[0] === cur ? 'on' : '', it[1])
      b.type = 'button'
      b.addEventListener('click', function () { apSet(key, it[0]) })
      g.appendChild(b)
    })
    return g
  }
  function apSelect(key, items, cur) {
    var s = el('select', 'adk-ap-select')
    items.forEach(function (it) {
      var op = el('option', '', it[1])
      op.value = it[0]
      if (it[0] === cur) op.selected = true
      s.appendChild(op)
    })
    s.addEventListener('change', function () { apSet(key, s.value) })
    return s
  }
  function apText(key, cur, placeholder) {
    var i = el('input', 'adk-ap-input')
    i.type = 'text'
    i.value = cur || ''
    i.placeholder = placeholder
    i.spellcheck = false
    var t = null
    i.addEventListener('input', function () { clearTimeout(t); t = setTimeout(function () { apSet(key, i.value, true) }, 400) })
    return i
  }
  function apRange(key, cur, min, max, step, unit) {
    var wrap = el('div', 'adk-ap-range')
    var r = el('input')
    r.type = 'range'
    r.min = min; r.max = max; r.step = step; r.value = cur
    var fmt = function (v) { return (step < 1 && unit !== 'px' ? Number(v).toFixed(2) : v) + (unit || '') }
    var out = el('span', 'adk-ap-val', fmt(cur))
    var t = null
    r.addEventListener('input', function () {      // live preview while dragging (or pressing ← →)
      out.textContent = fmt(r.value)
      clearTimeout(t)
      t = setTimeout(function () { apSet(key, Number(r.value), true) }, 120)
    })
    wrap.appendChild(r)
    wrap.appendChild(out)
    return wrap
  }
  function apSection(title) { return el('div', 'adk-ap-sec', title) }

  function apRender() {
    if (!ap.el || !AP) return
    var o = AP.load()
    var body = el('div', 'adk-ap-body')
    body.appendChild(apRow('版面', apSeg('simple', [[true, '簡潔'], [false, '完整']], o.simple),
      '簡潔：收起少用的分頁、按鈕和狀態列資訊；連線中斷時仍會提示'))
    body.appendChild(apRow('主題', apSeg('theme', [['dark', '深色'], ['light', '淺色'], ['system', '跟隨 Windows']], o.theme)))
    var sw = el('div', 'adk-ap-swatches')
    AP.ACCENTS.forEach(function (a) {
      var b = el('button', 'adk-ap-swatch' + (a[0] === o.accent ? ' on' : '') + (a[0] ? '' : ' auto'))
      b.type = 'button'
      b.title = a[1]
      if (a[0]) b.style.background = a[0]
      else b.textContent = 'A'
      b.addEventListener('click', function () { apSet('accent', a[0]) })
      sw.appendChild(b)
    })
    var pick = el('input', 'adk-ap-color')
    pick.type = 'color'
    pick.title = '自訂顏色'
    pick.value = o.accent || '#7aa2f7'
    pick.addEventListener('change', function () { apSet('accent', pick.value) })
    sw.appendChild(pick)
    body.appendChild(apRow('強調色', sw))
    var uiSel = apSelect('uiFont', AP.UI_FONTS.concat([['custom', '自訂…']]), o.uiFont)
    body.appendChild(apRow('介面字型', [uiSel, o.uiFont === 'custom' ? apText('uiFontCustom', o.uiFontCustom, '字型名稱，例如 Microsoft JhengHei UI') : null]))
    var monoSel = apSelect('monoFont', AP.MONO_FONTS.concat([['custom', '自訂…']]), o.monoFont)
    body.appendChild(apRow('等寬字型', [monoSel, o.monoFont === 'custom' ? apText('monoFontCustom', o.monoFontCustom, '字型名稱，例如 Cascadia Mono') : null],
      '終端機、程式碼與路徑都用這個字型；字型要先安裝在 Windows 上'))
    body.appendChild(apRow('Chat／預覽文字', apRange('chatSize', o.chatSize, 11, 20, 0.5, 'px')))
    body.appendChild(apSection('終端機'))
    body.appendChild(apRow('字體大小', apRange('termSize', o.termSize, 9, 28, 1, 'px')))
    body.appendChild(apRow('行高', apRange('termLine', o.termLine, 1, 1.8, 0.05, '')))
    body.appendChild(apRow('配色', apSelect('termTheme', AP.TERM_THEMES, o.termTheme),
      o.termTheme && /light/.test(o.termTheme) ? '淺色配色時，可在 Claude Code 用 /config 把 Theme 改成 Light，文字比較清楚' : ''))
    body.appendChild(apRow('游標', apSeg('termCursor', [['block', '方塊'], ['bar', '直線'], ['underline', '底線']], o.termCursor)))
    body.appendChild(apSection('上方分頁與狀態列'))
    var tabsBox = el('div', 'adk-ap-checks')
    AP.TABS.forEach(function (t) {
      var lab = el('label', 'adk-ap-check')
      var cb = el('input')
      cb.type = 'checkbox'
      cb.checked = o.hiddenTabs.indexOf(t[0]) < 0
      cb.addEventListener('change', function () {
        var cur = AP.load().hiddenTabs.filter(function (x) { return x !== t[0] })
        if (!cb.checked) cur.push(t[0])
        apSet('hiddenTabs', cur, true)
      })
      lab.appendChild(cb)
      lab.appendChild(document.createTextNode(' ' + t[1] + (t[0] === 'search' ? '（對話搜尋）' : '')))
      tabsBox.appendChild(lab)
    })
    body.appendChild(apRow('顯示的分頁', tabsBox, 'Conductor、Watchers 在網頁版只有說明頁（要用指令或終端機版），預設隱藏'))
    var usLab = el('label', 'adk-ap-check')
    var usCb = el('input')
    usCb.type = 'checkbox'
    usCb.checked = o.showUsage
    usCb.addEventListener('change', function () { apSet('showUsage', usCb.checked, true); if (usCb.checked) usLoad(true) })
    usLab.appendChild(usCb)
    usLab.appendChild(document.createTextNode(' 顯示 Claude／Codex 訂閱用量'))
    body.appendChild(apRow('狀態列', usLab))
    var lsLab = el('label', 'adk-ap-check')
    var lsCb = el('input')
    lsCb.type = 'checkbox'
    lsCb.checked = o.localSeen
    lsCb.addEventListener('change', function () { apSet('localSeen', lsCb.checked, true); setTimeout(applyLocalSeen, 0) })
    lsLab.appendChild(lsCb)
    lsLab.appendChild(document.createTextNode(' 看過的 session 不再亮黃燈（本機）'))
    var ptLab = el('label', 'adk-ap-check')
    var ptCb = el('input')
    ptCb.type = 'checkbox'
    ptCb.checked = o.pendTab
    ptCb.addEventListener('change', function () { apSet('pendTab', ptCb.checked, true); setTimeout(renderPend, 0) })
    ptLab.appendChild(ptCb)
    ptLab.appendChild(document.createTextNode(' 側欄加一個「待處理」分頁'))
    var paLab = el('label', 'adk-ap-check')
    var paCb = el('input')
    paCb.type = 'checkbox'
    paCb.checked = o.pendAnim
    paCb.addEventListener('change', function () { apSet('pendAnim', paCb.checked, true) })
    paLab.appendChild(paCb)
    paLab.appendChild(document.createTextNode(' 「待處理」的動畫與互動（落下、跳走、臉跟著游標）'))
    var ptBox = el('div', 'adk-ap-checks')
    ptBox.appendChild(ptLab); ptBox.appendChild(paLab)
    body.appendChild(apRow('側欄', ptBox,'側欄頂端多一個「全部｜待處理」切換。「待處理」列出等你回覆和執行中的 session。看過的積木會保留，按 bye 才會離開；要找其他閒置的 session，切回「全部」。'))
    body.appendChild(apRow('燈號', lsLab, 'agent-deck 的網頁版不會記錄「已讀」，session 回完話就一直是黃燈。開啟時，視窗有焦點、停留在該 session 約 1.5 秒就算看過，改顯示成灰燈（側邊欄、標題列、Fleet 計數）；它再次執行或有新的提示才會回到黃燈。只改顯示，不會寫回 agent-deck；agent-deck 自己的通知與 TUI 仍會把它當作等待中。遠端 session 也採同樣規則。'))
    var fpLab = el('label', 'adk-ap-check')
    var fpCb = el('input')
    fpCb.type = 'checkbox'
    fpCb.checked = o.fastPaste
    fpCb.addEventListener('change', function () { apSet('fastPaste', fpCb.checked, true) })
    fpLab.appendChild(fpCb)
    fpLab.appendChild(document.createTextNode(' Ctrl+V 直接貼上文字（較快）'))
    var bzLab = el('label', 'adk-ap-check')
    var bzCb = el('input')
    bzCb.type = 'checkbox'
    bzCb.checked = o.blockSuspend
    bzCb.addEventListener('change', function () { apSet('blockSuspend', bzCb.checked, true) })
    bzLab.appendChild(bzCb)
    bzLab.appendChild(document.createTextNode(' 停用 Ctrl+Z（避免 Claude Code 被暫停）'))
    body.appendChild(apRow('終端機', bzLab, '在終端機按 Ctrl+Z 會讓 Claude Code 暫停並退回 shell（出現「Run fg」），網頁終端機很難救回來。開啟時 Desktop 直接吃掉這個按鍵，不會送給程式。vim 等需要 Ctrl+Z 的程式請關閉。'))
    var tpLab = el('label', 'adk-ap-check')
    var tpCb = el('input')
    tpCb.type = 'checkbox'
    tpCb.checked = o.termPick
    tpCb.addEventListener('change', function () { apSet('termPick', tpCb.checked, true) })
    tpLab.appendChild(tpCb)
    tpLab.appendChild(document.createTextNode(' Alt+點 終端機裡的行內程式碼，貼進輸入列'))
    var pcIn = el('input')
    pcIn.type = 'number'
    pcIn.min = '0'
    pcIn.max = '255'
    pcIn.step = '1'
    pcIn.value = String(o.pickColor)
    pcIn.style.width = '4.5em'
    pcIn.title = '行內程式碼的顏色編號（256 色），預設 153'
    pcIn.addEventListener('change', function () { var v = Math.round(Number(pcIn.value)); if (v >= 0 && v <= 255) apSet('pickColor', v, true) })
    tpLab.appendChild(document.createTextNode('　顏色編號 '))
    tpLab.appendChild(pcIn)
    body.appendChild(apRow('', tpLab, '按住 Alt 點 Claude 回覆裡用反引號標出的詞（淺藍色），就會貼進輸入列，不會按 Enter。點到別的地方則照常運作。若換了 Claude Code 主題而點不到，改右邊的顏色編號（256 色，預設 153）。狀態列上同色的數字不會被取。'))
    body.appendChild(apRow('', fpLab, '關閉時，Ctrl+V 會原封不動送給 Claude Code，由它自己讀剪貼簿（在 WSL 約慢半秒，但可貼圖片）。開啟時剪貼簿裡是圖片仍會交給它處理。'))
    body.appendChild(apSection('其他'))
    var tips = el('div', 'adk-ap-tips')
    tips.innerHTML = '整體縮放（整個視窗放大縮小）：<kbd>Ctrl</kbd> + 滑鼠滾輪，或 <kbd>Ctrl</kbd>+<kbd>+</kbd>／<kbd>Ctrl</kbd>+<kbd>−</kbd>／<kbd>Ctrl</kbd>+<kbd>0</kbd>，Edge 會記住。'
    body.appendChild(tips)
    var tw = el('button', 'adk-ap-btn2', 'agent-deck 的密度、右側欄…')
    tw.type = 'button'
    tw.title = '開啟 agent-deck 內建的 Tweaks'
    tw.addEventListener('click', function () {
      var b = document.querySelector('.topbar button[aria-label="Tweaks"]')
      if (b) { apClose(false); b.click() } else toast('找不到 agent-deck 的 Tweaks 按鈕')
    })
    var reset = el('button', 'adk-ap-btn2 warn', '全部還原預設')
    reset.type = 'button'
    reset.addEventListener('click', function () {
      try { localStorage.removeItem(AP.KEY) } catch (e) { /* ignore */ }
      AP.apply(AP.load())
      apUpdateTerms()
      apRender()
      toast('已還原預設外觀')
    })
    var act = el('div', 'adk-ap-actions')
    act.appendChild(tw)
    act.appendChild(reset)
    body.appendChild(act)
    var old = ap.el.querySelector('.adk-ap-body')
    var scroll = old ? old.scrollTop : 0
    var CTRLS = 'button, input, select'
    var at = old && old.contains(document.activeElement) ? Array.prototype.indexOf.call(old.querySelectorAll(CTRLS), document.activeElement) : -1
    if (old) old.replaceWith(body); else ap.el.appendChild(body)
    body.scrollTop = scroll
    if (at >= 0) (body.querySelectorAll(CTRLS)[at] || ap.el).focus({ preventScroll: true })   // Esc keeps working
  }
  function apOpen() {
    if (!AP) { toast('外觀設定需要新版的背景程式：系統匣 →「重新啟動」'); return }
    closeOverlays('ap')
    if (!ap.el) {
      ap.el = el('div', 'adk-ap')
      ap.el.setAttribute('role', 'dialog')
      ap.el.setAttribute('aria-label', '外觀設定')
      ap.el.tabIndex = -1
      var head = el('div', 'adk-ap-head')
      head.appendChild(el('span', 'adk-ap-title', 'Aa 外觀'))
      head.appendChild(el('span', 'adk-ap-hint', '改了馬上套用，會自動記住'))
      var x = el('button', 'adk-ap-x', '✕')
      x.type = 'button'
      x.title = '關閉（Esc／Alt+,）'
      x.addEventListener('click', function () { apClose(true) })
      head.appendChild(x)
      ap.el.appendChild(head)
      ap.el.addEventListener('keydown', function (e) {
        if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) return
        e.stopPropagation()                 // keep agent-deck's single-key shortcuts out of the panel (Esc: see escLayer)
      })
      document.body.appendChild(ap.el)
    }
    apRender()
    ap.el.hidden = false
    var first = ap.el.querySelector('.adk-ap-seg button.on') || ap.el
    first.focus()
  }
  function apClose(refocus) {
    if (!ap.el || ap.el.hidden) return
    ap.el.hidden = true
    if (refocus) setTimeout(focusCurrent, 50)
  }
  function apToggle() { if (ap.el && !ap.el.hidden) apClose(true); else apOpen() }
  window.addEventListener('keydown', function (e) {
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'Comma' && !sw.open) {
      e.preventDefault()
      e.stopPropagation()
      apToggle()
    }
  }, true)

  // ------------------------------------------------------------------ top tabs: tag them so 外觀 can hide some
  var TAB_IDS = { 'command center': 'command-center', fleet: 'fleet', terminal: 'terminal', mcps: 'mcp', skills: 'skills',
    conductor: 'conductor', watchers: 'watchers', costs: 'costs', search: 'search', archived: 'archived' }
  function tagTabs() {
    var tabs = document.querySelectorAll('.top-tabs > .top-tab:not([data-adk-tab])')
    for (var i = 0; i < tabs.length; i++) {
      var label = (tabs[i].textContent || '').replace(/\d+\s*$/, '').trim().toLowerCase()
      if (TAB_IDS[label]) tabs[i].setAttribute('data-adk-tab', TAB_IDS[label])
    }
  }
  // the Search tab opens the conversation search instead of agent-deck's title filter
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest && e.target.closest('.top-tab[data-adk-tab="search"]')
    if (!t) return
    e.preventDefault()
    e.stopPropagation()
    srOpen()
  }, true)

  // ------------------------------------------------------------------ conversation search (Ctrl+Shift+F)
  // `agent-deck recall search` on this machine and on every remote (one request each, shown as they
  // arrive), plus a literal search of the transcript files for CJK words (the index splits on spaces).
  var sr = { el: null, q: '', seq: 0, results: {}, items: [], sel: 0, timer: null, locs: [], ctl: null }
  function srLocs() {
    var out = [{ loc: '_local', label: '本機' }]
    var rs = remotes.data && Array.isArray(remotes.data.remotes) ? remotes.data.remotes : []
    rs.forEach(function (r) { if (r && r.name) out.push({ loc: r.name, label: r.name, offline: !r.online }) })
    return out
  }
  function srAgo(t) {
    if (!t) return ''
    var d = Date.now() / 1000 - t
    if (d < 90) return '剛剛'
    if (d < 3600) return Math.round(d / 60) + ' 分鐘前'
    if (d < 86400) return Math.round(d / 3600) + ' 小時前'
    if (d < 86400 * 30) return Math.round(d / 86400) + ' 天前'
    return pvTime(t).slice(0, 10)
  }
  function srTerms(q) {
    return (q.match(/"[^"]+"|\S+/g) || []).map(function (w) { return w.replace(/^"|"$/g, '').replace(/\*$/, '') })
      .filter(function (w) { return w && !/^(AND|OR|NOT)$/.test(w) })
  }
  function srMark(text, terms) {
    var frag = document.createDocumentFragment()
    if (!terms.length) { frag.appendChild(document.createTextNode(text)); return frag }
    var re = new RegExp('(' + terms.map(function (t) { return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }).join('|') + ')', 'ig')
    var last = 0, m
    while ((m = re.exec(text))) {
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)))
      frag.appendChild(el('mark', '', m[0]))
      last = m.index + m[0].length
      if (!m[0].length) re.lastIndex++
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)))
    return frag
  }
  function srLive(loc, deck) {
    if (!deck) return null
    if (loc === '_local') {
      for (var i = 0; i < localSessions.length; i++) if (localSessions[i].id === deck) return { kind: 'local', id: deck, key: 'l:' + deck }
      return null
    }
    var f = findRemote(loc, deck)
    return f && f.session ? { kind: 'remote', name: loc, id: deck, key: 'r:' + loc + '/' + deck } : null
  }
  function srOpen() {
    closeOverlays('sr')
    if (!sr.el) {
      sr.el = el('div', 'adk-search')
      sr.el.addEventListener('mousedown', function (e) { if (e.target === sr.el) srClose(false) })
      var box = el('div', 'adk-sr-box')
      box.setAttribute('role', 'dialog')
      box.setAttribute('aria-label', '搜尋對話')
      var head = el('div', 'adk-sr-head')
      var input = el('input', 'adk-sr-input')
      input.type = 'search'
      input.spellcheck = false
      input.placeholder = '搜尋所有對話（本機＋遠端）：檔名、函式、錯誤訊息、中文關鍵字…'
      var kick = function () {
        clearTimeout(sr.timer)
        sr.timer = setTimeout(function () { srSearch(input.value) }, 450)
      }
      input.addEventListener('input', function (e) { if (!e.isComposing) kick() })   // 注音／倉頡: wait for the word
      input.addEventListener('compositionend', kick)
      head.appendChild(input)
      box.appendChild(head)
      box.appendChild(el('div', 'adk-sr-status'))
      box.appendChild(el('div', 'adk-sr-list'))
      var foot = el('div', 'adk-sr-foot')
      foot.innerHTML = '<kbd>↑</kbd><kbd>↓</kbd> 選擇　<kbd>Enter</kbd> 跳到 session　<kbd>Shift</kbd>+<kbd>Enter</kbd> 跳過去並切到 Chat　<kbd>Esc</kbd> 關閉' +
        '<br>英文詞、檔名、錯誤訊息用 agent-deck 的對話索引；含中文時另外逐字比對對話紀錄。'
      box.appendChild(foot)
      box.addEventListener('keydown', srKey)
      sr.el.appendChild(box)
    }
    if (!sr.el.parentNode) document.body.appendChild(sr.el)
    var input2 = sr.el.querySelector('.adk-sr-input')
    input2.focus()
    input2.select()
    if (input2.value.trim().length >= 2 && input2.value.trim() !== sr.q) srSearch(input2.value)   // closed mid-search
    else srRender()
  }
  function srOpenWith(q) {
    srOpen()
    sr.el.querySelector('.adk-sr-input').value = q
    clearTimeout(sr.timer)
    srSearch(q)
  }
  function srClose(refocus) {
    if (!sr.el || !sr.el.parentNode) return
    if (sr.ctl) {            // stop the search on every machine (closing the request ends it in the proxy)
      try { sr.ctl.abort() } catch (e) { /* ignore */ }
      sr.ctl = null
      sr.seq++
      sr.q = ''
    }
    clearTimeout(sr.timer)
    sr.el.remove()
    if (refocus) setTimeout(focusCurrent, 60)
  }
  function srSearch(q) {
    q = String(q || '').trim()
    if (sr.ctl) { try { sr.ctl.abort() } catch (e) { /* ignore */ } sr.ctl = null }
    sr.q = q
    var seq = ++sr.seq
    sr.results = {}
    sr.sel = 0
    sr.locs = srLocs()
    if (q.length < 2) { srRender(); return }
    var want = []
    sr.locs.forEach(function (L) {
      if (L.offline) sr.results[L.loc] = { state: 'error', error: '離線' }
      else { sr.results[L.loc] = { state: 'busy' }; want.push(L.loc) }
    })
    srRender()
    if (!want.length) return
    var ctl = typeof AbortController === 'function' ? new AbortController() : null
    sr.ctl = ctl
    var fail = function (msg) {
      if (seq !== sr.seq) return
      Object.keys(sr.results).forEach(function (k) { if (sr.results[k].state === 'busy') sr.results[k] = { state: 'error', error: msg } })
      srRender()
    }
    // one request for every machine; each machine's answer is one JSON line, shown as it arrives
    fetch('/__adk/recall?q=' + encodeURIComponent(q) + '&locs=' + encodeURIComponent(want.join(',')),
      { credentials: 'same-origin', cache: 'no-store', signal: ctl ? ctl.signal : undefined })
      .then(function (r) {
        if (r.status === 401) throw new Error('登入已失效：請從系統匣重新開啟視窗')
        if (r.status === 404) throw new Error('需要新版的背景程式（系統匣 →「重新啟動」）')
        if (!r.ok || !r.body) throw new Error('HTTP ' + r.status)
        var reader = r.body.getReader(), dec = new TextDecoder(), buf = ''
        var line = function (text) {
          if (!text.trim() || seq !== sr.seq) return
          var d
          try { d = JSON.parse(text) } catch (e) { return }
          if (!d || !d.loc) return
          sr.results[d.loc] = { state: d.ok ? 'done' : 'error', hits: d.hits || [], error: d.error || '', ms: d.elapsed_ms,
            exact: d.exact, partial: d.partial }
          srRender()
        }
        var pump = function () {
          return reader.read().then(function (x) {
            if (x.done) { line(buf); return }
            buf += dec.decode(x.value, { stream: true })
            var i
            while ((i = buf.indexOf('\n')) >= 0) { line(buf.slice(0, i)); buf = buf.slice(i + 1) }
            return pump()
          })
        }
        return pump()
      })
      .then(function () { if (sr.ctl === ctl) sr.ctl = null; fail('沒有回應') })
      .catch(function (e) {
        if (sr.ctl === ctl) sr.ctl = null
        if (e && e.name === 'AbortError') return
        fail(String(e && e.message || e))
      })
  }
  function srErrText(err) {
    if (/recall/i.test(err) && /(disabled|enabled = false|not enabled)/i.test(err)) return 'recall 未開啟'
    if (/predates|unknown recall|unknown command/i.test(err)) return 'agent-deck 版本太舊'
    if (/permission denied|ssh|timeout/i.test(err)) return '連不上'
    return err.slice(0, 60)
  }
  function srRender() {
    if (!sr.el) return
    var status = sr.el.querySelector('.adk-sr-status')
    var list = sr.el.querySelector('.adk-sr-list')
    status.replaceChildren()
    var items = []
    ;(sr.locs.length ? sr.locs : srLocs()).forEach(function (L) {
      var r = sr.results[L.loc]
      if (!r) return
      var chip = el('span', 'adk-sr-chip ' + r.state)
      var n = r.hits ? r.hits.length : 0
      chip.textContent = L.label + (r.state === 'busy' ? ' …' : r.state === 'done' ? ' ' + n + (r.partial ? '+' : '') : ' ✕')
      chip.title = r.state === 'error' ? (r.error || '失敗') : r.state === 'done' ? n + ' 個結果' + (r.ms ? '，' + r.ms + ' ms' : '') + (r.exact ? '（含逐字比對）' : '') : '搜尋中…'
      if (r.state === 'error') chip.textContent += ' ' + srErrText(r.error || '')
      if (r.partial) chip.title += '；結果可能不完整'
      status.appendChild(chip)
      ;(r.hits || []).forEach(function (h) { items.push({ loc: L.loc, label: L.label, h: h }) })
    })
    if (Object.keys(sr.results).some(function (k) { return sr.results[k].partial })) {
      status.appendChild(el('span', 'adk-sr-partial', '結果可能不完整：對話紀錄很多，逐字比對沒有全部看完（換個更長、更特別的詞會更準）'))
    }
    items.sort(function (a, b) {
      if (a.h.card_hit !== b.h.card_hit) return a.h.card_hit ? -1 : 1
      return (b.h.ended_at || 0) - (a.h.ended_at || 0)
    })
    sr.items = items
    if (sr.sel >= items.length) sr.sel = Math.max(0, items.length - 1)
    list.replaceChildren()
    var terms = srTerms(sr.q)
    if (!items.length) {
      var busy = Object.keys(sr.results).some(function (k) { return sr.results[k].state === 'busy' })
      list.appendChild(el('div', 'adk-sr-empty', sr.q.length < 2 ? '輸入至少 2 個字開始搜尋' : busy ? '搜尋中…' : '沒有找到。可以換個關鍵字，例如檔名或英文詞。'))
      return
    }
    items.forEach(function (it, i) {
      var h = it.h
      var live = srLive(it.loc, h.deck_id)
      var row = el('div', 'adk-sr-row' + (i === sr.sel ? ' sel' : '') + (live ? '' : ' gone'))
      var top = el('div', 'adk-sr-top')
      top.appendChild(el('span', 'adk-sr-title', h.title || (h.cwd ? pvBase(h.cwd) : '(未命名)')))
      top.appendChild(el('span', 'adk-sr-where' + (it.loc === '_local' ? '' : ' remote'), it.label))
      var meta = [h.harness, srAgo(h.ended_at), h.card_hit ? '標題／標記符合' : '', h.body_hits ? h.body_hits + ' 則訊息' : '',
        h.exact ? '逐字' : '', live ? '' : 'session 已不在']
      top.appendChild(el('span', 'adk-sr-meta', meta.filter(Boolean).join(' · ')))
      row.appendChild(top)
      if (h.snippet) { var sn = el('div', 'adk-sr-snip'); sn.appendChild(srMark(h.snippet, terms)); row.appendChild(sn) }
      if (h.cwd) row.appendChild(el('div', 'adk-sr-cwd', h.cwd))
      row.addEventListener('mouseenter', function () { if (sr.sel !== i) { sr.sel = i; srMarkSel() } })
      row.addEventListener('click', function (e) { sr.sel = i; srGo(e.shiftKey) })
      list.appendChild(row)
    })
    srMarkSel()
  }
  function srMarkSel() {
    var rows = sr.el ? sr.el.querySelectorAll('.adk-sr-row') : []
    for (var i = 0; i < rows.length; i++) rows[i].classList.toggle('sel', i === sr.sel)
    if (rows[sr.sel]) rows[sr.sel].scrollIntoView({ block: 'nearest' })
  }
  function srGo(chat) {
    var it = sr.items[sr.sel]
    if (!it) return
    var live = srLive(it.loc, it.h.deck_id)
    srClose(false)
    if (live) {
      goTo(live)
      if (chat) setTimeout(function () { setView('chat') }, 400)
      return
    }
    toast('這段對話的 session 已經不在了' + (it.h.cwd ? '，改開它的工作目錄' : ''))
    if (it.h.cwd) pvOpenPath({ path: it.h.cwd }, { loc: it.loc, cwd: '', where: it.label, title: it.h.title || '', key: 'search', id: '' })
  }
  function srKey(e) {
    if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) return
    e.stopPropagation()
    if (e.isComposing || e.keyCode === 229) return       // the IME's own Enter / arrows
    if (e.key === 'Escape') { e.preventDefault(); srClose(true) }
    else if (e.key === 'ArrowDown') { e.preventDefault(); sr.sel = Math.min(sr.items.length - 1, sr.sel + 1); srMarkSel() }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sr.sel = Math.max(0, sr.sel - 1); srMarkSel() }
    else if (e.key === 'Enter') {
      e.preventDefault()
      var input = sr.el.querySelector('.adk-sr-input')
      if (input.value.trim() !== sr.q) { clearTimeout(sr.timer); srSearch(input.value); return }
      srGo(e.shiftKey)
    }
  }
  window.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.code === 'KeyF') {
      e.preventDefault()
      e.stopPropagation()
      if (sr.el && sr.el.parentNode) srClose(true); else srOpen()
    }
  }, true)

  // ------------------------------------------------------------------ quota in the status bar (Claude / Codex)
  var us = { data: null, timer: null, chip: null, pop: null }
  function usLoad(refresh) {
    clearTimeout(us.timer)
    if (!AP || !AP.load().showUsage) { us.timer = setTimeout(function () { usLoad(false) }, 60000); return }
    fetch('/__adk/usage' + (refresh ? '?refresh=1' : ''), { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null })
      .then(function (d) { if (d && d.machines) { us.data = d; usRender() } })
      .catch(function () { /* keep the last numbers */ })
      .then(function () { us.timer = setTimeout(function () { usLoad(false) }, document.visibilityState === 'visible' ? 60000 : 300000) })
  }
  // per provider: the freshest snapshot among all machines (a subscription is per account, not per machine)
  function usBest() {
    var best = {}
    var now = (us.data && us.data.now) || Date.now() / 1000
    ;(us.data ? us.data.machines : []).forEach(function (m) {
      (m.providers || []).forEach(function (p) {
        if (!p || !p.id || !p.windows || !p.windows.length) return
        if (!best[p.id] || (p.updated_at || 0) > (best[p.id].p.updated_at || 0)) best[p.id] = { p: p, loc: m.loc }
      })
    })
    return { best: best, now: now }
  }
  function usPct(w, now) { return w.resets_at && w.resets_at <= now ? 0 : Math.round(w.used_percentage || 0) }
  function usLevel(p) { return p >= 90 ? 'high' : p >= 70 ? 'warn' : 'ok' }
  function usIn(sec) {
    if (sec <= 0) return '已重置'
    var d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60)
    return (d ? d + ' 天 ' : '') + (h ? h + ' 小時 ' : '') + (!d ? m + ' 分' : '') + '後重置'
  }
  function usRender() {
    var footer = document.querySelector('.app .footer')
    if (!footer || !AP) return
    if (!us.chip) {
      us.chip = el('button', 'fkbd adk-usage')
      us.chip.type = 'button'
      us.chip.addEventListener('click', function (e) { e.stopPropagation(); usToggle() })
    }
    var ap = footer.querySelector(':scope > .adk-ap-btn')
    if (us.chip.parentNode !== footer || (ap && us.chip.nextElementSibling !== ap)) footer.insertBefore(us.chip, ap || footer.querySelector(':scope > .adk-ver'))
    var b = usBest()
    var ids = Object.keys(b.best).sort(function (x, y) { return (x === 'claude' ? 0 : x === 'codex' ? 1 : 2) - (y === 'claude' ? 0 : y === 'codex' ? 1 : 2) })
    us.chip.replaceChildren()
    var worst = 0
    if (!ids.length) {
      us.chip.appendChild(el('span', 'adk-us-none', us.data ? '用量 —' : '用量 …'))
    }
    var notes = []
    ids.forEach(function (id, i) {
      var p = b.best[id].p, loc = b.best[id].loc
      if (i) us.chip.appendChild(el('span', 'adk-us-sep', '｜'))
      us.chip.appendChild(el('span', 'adk-us-name' + (p.stale ? ' stale' : ''), p.label || id))
      p.windows.slice(0, 2).forEach(function (w) {
        var pct = usPct(w, b.now)
        worst = Math.max(worst, pct)
        us.chip.appendChild(el('span', 'adk-us-win ' + usLevel(pct), (w.label || '') + ' ' + pct + '%'))
      })
      if (loc !== '_local') us.chip.appendChild(el('span', 'adk-us-src', '@' + loc))
      var diff = usDiff(id, b.best[id], b.now)
      if (diff) { us.chip.appendChild(el('span', 'adk-us-warn', '⚠')); notes.push(diff) }
    })
    us.chip.title = ids.length ? '訂閱方案的用量（點一下看各機器的詳細資料與重置時間）' : '還沒有用量資料，點一下看怎麼開啟'
    if (notes.length) us.chip.title += '\n⚠ ' + notes.join('\n⚠ ')
    us.chip.setAttribute('data-level', usLevel(worst))
    if (us.pop) usPopRender()
  }
  // two machines with fresh numbers that disagree a lot: probably signed in to different accounts
  function usDiff(id, best, now) {
    var out = ''
    ;(us.data ? us.data.machines : []).forEach(function (m) {
      (m.providers || []).forEach(function (p) {
        if (out || !p || p.id !== id || p === best.p || p.stale || best.p.stale) return
        if (now - (p.updated_at || 0) > 1800 || now - (best.p.updated_at || 0) > 1800) return
        var a = best.p.windows[0], w = null
        ;(p.windows || []).forEach(function (x) { if (!w && a && x.kind === a.kind) w = x })
        if (!a || !w) return
        var pa = usPct(a, now), pb = usPct(w, now)
        if (Math.abs(pa - pb) > 15) {
          var name = function (l) { return l === '_local' ? '本機' : l }
          out = (best.p.label || id) + '：' + name(best.loc) + ' ' + pa + '%、' + name(m.loc) + ' ' + pb + '%，可能登入了不同帳號（狀態列顯示 ' + name(best.loc) + ' 的）'
        }
      })
    })
    return out
  }
  function usClose() { if (us.pop) { us.pop.remove(); us.pop = null } }
  function usToggle() {
    if (us.pop) { usClose(); return }
    closeOverlays('us')
    us.pop = el('div', 'adk-us-pop')
    us.pop.addEventListener('click', function (e) { e.stopPropagation() })
    document.body.appendChild(us.pop)
    usPopRender()
    usLoad(true)
  }
  document.addEventListener('click', function () { if (us.pop) { us.pop.remove(); us.pop = null } })
  function usPopRender() {
    var pop = us.pop
    if (!pop) return
    pop.replaceChildren()
    var head = el('div', 'adk-us-head')
    head.appendChild(el('span', 'adk-us-ptitle', '訂閱用量'))
    var rf = el('button', 'adk-us-btn', '↻')
    rf.type = 'button'
    rf.title = '重新讀取'
    rf.addEventListener('click', function () { usLoad(true) })
    head.appendChild(rf)
    pop.appendChild(head)
    var now = (us.data && us.data.now) || Date.now() / 1000
    var any = false
    var shown = usBest().best
    ;(us.data ? us.data.machines : []).forEach(function (m) {
      var sec = el('div', 'adk-us-machine')
      sec.appendChild(el('div', 'adk-us-mname', m.loc === '_local' ? '本機（WSL）' : m.loc))
      if (!m.providers || !m.providers.length) {
        sec.appendChild(el('div', 'adk-us-empty', m.error ? '讀不到：' + m.error : '沒有資料'))
      }
      ;(m.providers || []).forEach(function (p) {
        any = true
        var isShown = shown[p.id] && shown[p.id].p === p
        var pr = el('div', 'adk-us-prov' + (isShown ? ' shown' : ''))
        var pn = el('div', 'adk-us-pname', (p.label || p.id) + (p.plan ? '（' + p.plan + '）' : '') + '　' + srAgo(p.updated_at) + '更新' + (p.stale ? '（較舊）' : ''))
        if (isShown) pn.appendChild(el('span', 'adk-us-shown', '狀態列'))
        pr.appendChild(pn)
        p.windows.forEach(function (w) {
          var pct = usPct(w, now)
          var line = el('div', 'adk-us-line')
          line.appendChild(el('span', 'adk-us-wl', w.label || w.kind))
          var bar = el('span', 'adk-us-bar')
          var fill = el('span', 'adk-us-fill ' + usLevel(pct))
          fill.style.width = Math.min(100, pct) + '%'
          bar.appendChild(fill)
          line.appendChild(bar)
          line.appendChild(el('span', 'adk-us-pct', pct + '%'))
          line.appendChild(el('span', 'adk-us-reset', w.resets_at ? usIn(w.resets_at - now) : ''))
          pr.appendChild(line)
        })
        sec.appendChild(pr)
      })
      pop.appendChild(sec)
    })
    var help = el('div', 'adk-us-help')
    help.innerHTML = (any ? '' : '<b>還沒有用量資料。</b><br>') +
      'Claude：在跑 Claude Code 的那台機器（WSL 或 server）執行一次 <code>agent-deck hooks install</code>，之後 Claude Code 每次更新狀態列就會記錄。<br>' +
      'Codex：自動讀取最近 7 天的 Codex 對話紀錄，不用設定。<br>同一個帳號在多台機器上時，狀態列顯示最新的那一筆。'
    pop.appendChild(help)
  }

  // ------------------------------------------------------------------ tables: copy as Markdown / Excel
  // Agents' tables look right in the terminal (box drawing) but copy badly; the Markdown source looks bad
  // in the terminal. Keep the terminal look and convert when copying: terminal selections of a box table,
  // Chat tables, or Alt+M on whatever table text is in the clipboard.
  function tbWidth(str) {
    var w = 0
    for (var i = 0; i < str.length; i++) {
      var c = str.codePointAt(i)
      if (c > 0xffff) i++
      if ((c >= 0x300 && c <= 0x36f) || c === 0x200b || c === 0xfe0f || (c >= 0x200c && c <= 0x200f)) continue
      if ((c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
          (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) ||
          (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd) ||
          [0x231a, 0x231b, 0x23e9, 0x23ea, 0x23eb, 0x23ec, 0x23f0, 0x23f3, 0x25fd, 0x25fe, 0x2614, 0x2615, 0x26a1, 0x26aa, 0x26ab,
            0x26bd, 0x26be, 0x26c4, 0x26c5, 0x26d4, 0x26ea, 0x26f2, 0x26f3, 0x26f5, 0x26fa, 0x26fd, 0x2705, 0x270a, 0x270b,
            0x2728, 0x274c, 0x274e, 0x2753, 0x2754, 0x2755, 0x2757, 0x2795, 0x2796, 0x2797, 0x27b0, 0x27bf, 0x2b1b, 0x2b1c,
            0x2b50, 0x2b55].indexOf(c) >= 0) w += 2
      else w += 1
    }
    return w
  }
  var TB_BORDER = /^[\s─━═\-+┌┐└┘├┤┬┴┼╭╮╰╯╞╡╪╒╕╘╛╓╖╙╜╟╢╫╤╧┏┓┗┛┣┫┳┻╋:|│┃║]*$/
  // box-drawing (│ ┼ ─), ASCII (+---+ / | a |) or Markdown pipe tables -> { head, rows, align }
  function tbParse(text) {
    var lines = String(text || '').replace(/\r/g, '').split('\n').map(function (l) { return l.replace(/\s+$/, '') }).filter(function (l) { return l.trim() })
    if (lines.length < 2) return null
    var sepRe = /[│┃║|]/
    var dataLines = 0
    lines.forEach(function (l) { if (!TB_BORDER.test(l) && sepRe.test(l)) dataLines++ })
    if (dataLines < 2 && !(dataLines >= 1 && lines.some(function (l) { return /[─━═]/.test(l) }))) return null
    var groups = [], cur = null, between = 0, pending = false, align = null
    lines.forEach(function (l) {
      if (TB_BORDER.test(l)) {
        if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(l) && !align) {   // Markdown alignment row
          align = l.trim().replace(/^\||\|$/g, '').split('|').map(function (c) {
            c = c.trim()
            return /^:-+:$/.test(c) ? 'center' : /-+:$/.test(c) ? 'right' : /^:-+/.test(c) ? 'left' : ''
          })
        }
        if (cur) { groups.push(cur); cur = null; pending = true }
        return
      }
      if (!sepRe.test(l)) return
      var body = l.trim()
      var cells = /[│┃║]/.test(body)
        ? body.replace(/^[│┃║]/, '').replace(/[│┃║]$/, '').split(/[│┃║]/)
        : body.replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/)
      cells = cells.map(function (c) { return c.trim().replace(/\\\|/g, '|') })
      if (!cur) { cur = []; if (pending) between++ }
      pending = false
      cur.push(cells)
    })
    if (cur) groups.push(cur)
    if (!groups.length) return null
    // Box tables that draw a line between every row: the lines of one group are one row whose cells
    // wrapped. Otherwise only the header is ruled off and every line is a row.
    var everyRow = groups.length >= 3 && between >= groups.length - 1
    var rows = []
    groups.forEach(function (g, gi) {
      var merge = g.length > 1 && (everyRow || (gi === 0 && groups.length > 1))
      if (!merge) { g.forEach(function (c) { rows.push(c) }); return }
      var n = Math.max.apply(null, g.map(function (c) { return c.length }))
      var merged = []
      for (var i = 0; i < n; i++) {
        var parts = g.map(function (c) { return c[i] || '' }).filter(Boolean)
        merged.push(parts.reduce(function (a, b) {
          if (!a) return b
          return /[　-鿿＀-￯]$/.test(a) || /^[　-鿿＀-￯]/.test(b) ? a + b : a + ' ' + b
        }, ''))
      }
      rows.push(merged)
    })
    var cols = Math.max.apply(null, rows.map(function (r) { return r.length }))
    if (cols < 2 || rows.length < 2) return null
    rows = rows.map(function (r) { while (r.length < cols) r.push(''); return r })
    return { head: rows[0], rows: rows.slice(1), align: align || [] }
  }
  function tbMarkdown(t) {
    var all = [t.head].concat(t.rows).map(function (r) { return r.map(function (c) { return String(c).replace(/\|/g, '\\|').replace(/\n/g, '<br>') }) })
    var widths = t.head.map(function (_, i) { return Math.max(3, Math.max.apply(null, all.map(function (r) { return tbWidth(r[i] || '') }))) })
    var pad = function (s, i) {
      var gap = widths[i] - tbWidth(s), a = t.align[i]
      if (a === 'right') return ' '.repeat(gap) + s
      if (a === 'center') return ' '.repeat(Math.floor(gap / 2)) + s + ' '.repeat(Math.ceil(gap / 2))
      return s + ' '.repeat(gap)
    }
    var line = function (r) { return '| ' + r.map(pad).join(' | ') + ' |' }
    var sep = '| ' + widths.map(function (w, i) {
      var a = t.align[i]
      return a === 'center' ? ':' + '-'.repeat(w - 2) + ':' : a === 'right' ? '-'.repeat(w - 1) + ':' : a === 'left' ? ':' + '-'.repeat(w - 1) : '-'.repeat(w)
    }).join(' | ') + ' |'
    return [line(all[0]), sep].concat(all.slice(1).map(line)).join('\n')
  }
  function tbTsv(t, raw) {
    return [t.head].concat(t.rows).map(function (r) {
      return r.map(function (c) { c = raw ? String(c) : String(c).replace(/[`*~]/g, ''); return /[\t\n"]/.test(c) ? '"' + c.replace(/"/g, '""') + '"' : c }).join('\t')
    }).join('\n')
  }
  function tbCopy(text, msg) {
    if (!navigator.clipboard || !navigator.clipboard.writeText) { toast('這個視窗不能寫入剪貼簿'); return }
    navigator.clipboard.writeText(text).then(function () { toast(msg) }, function () { toast('無法寫入剪貼簿') })
  }
  // Chat: a small toolbar on every rendered table (cells keep `code`, **bold**, links)
  function tbCellMd(node) {
    var out = ''
    node.childNodes.forEach(function (n) {
      if (n.nodeType === 3) { out += n.nodeValue; return }
      if (n.nodeType !== 1) return
      var tag = n.tagName.toLowerCase(), inner = tbCellMd(n)
      if (tag === 'code') out += '`' + n.textContent + '`'
      else if (tag === 'strong' || tag === 'b') out += '**' + inner + '**'
      else if (tag === 'em' || tag === 'i') out += '*' + inner + '*'
      else if (tag === 'del' || tag === 's') out += '~~' + inner + '~~'
      else if (tag === 'a') out += '[' + inner + '](' + (n.getAttribute('href') || '') + ')'
      else if (tag === 'br') out += '<br>'
      else out += inner
    })
    return out.replace(/\s+/g, ' ').trim()
  }
  function tbFromDom(table) {
    var head = [], align = [], rows = []
    var ths = table.querySelectorAll('thead th')
    ths.forEach(function (th) { head.push(tbCellMd(th)); align.push(th.style.textAlign || '') })
    table.querySelectorAll('tbody tr').forEach(function (tr) {
      var r = []
      tr.querySelectorAll('td').forEach(function (td) { r.push(tbCellMd(td)) })
      rows.push(r)
    })
    if (!head.length && rows.length) head = rows.shift()
    var cols = head.length
    rows = rows.map(function (r) { while (r.length < cols) r.push(''); return r.slice(0, cols) })
    return cols ? { head: head, rows: rows, align: align } : null
  }
  function tbScanChat() {
    var wraps = document.querySelectorAll('.session-chat .markdown-table-scroll:not([data-adk-tb]), .adk-pv-md .markdown-table-scroll:not([data-adk-tb])')
    for (var i = 0; i < wraps.length && i < 200; i++) {
      var w = wraps[i]
      w.setAttribute('data-adk-tb', '1')
      var bar = el('div', 'adk-tb-bar')
      var md = el('button', 'adk-tb-btn', '複製 Markdown')
      var xl = el('button', 'adk-tb-btn', '複製到 Excel')
      md.type = xl.type = 'button'
      md.title = '標準 Markdown 表格，中英文欄位自動對齊'
      xl.title = '用 Tab 分欄，貼進 Excel／Google 試算表會自動分成欄位'
      ;(function (wrap) {
        md.addEventListener('click', function (e) { e.stopPropagation(); var t = tbFromDom(wrap.querySelector('table')); if (t) tbCopy(tbMarkdown(t), '已複製 Markdown 表格（' + t.head.length + ' 欄 × ' + t.rows.length + ' 列）') })
        xl.addEventListener('click', function (e) { e.stopPropagation(); var t = tbFromDom(wrap.querySelector('table')); if (t) tbCopy(tbTsv(t), '已複製，可以直接貼進 Excel') })
      })(w)
      bar.appendChild(md)
      bar.appendChild(xl)
      w.parentNode.insertBefore(bar, w)
    }
  }
  // terminals: selecting a box table (xterm selection, or tmux copy mode via OSC 52) offers the conversion
  var tb = { el: null, text: '', x: 0, y: 0, timer: null }
  document.addEventListener('mouseup', function (e) { tb.x = e.clientX; tb.y = e.clientY }, true)
  function tbOffer(text) {
    var t = tbParse(text)
    if (!t) { tbHide(); return }
    tb.text = text
    if (!tb.el) {
      tb.el = el('div', 'adk-tb-float')
      var md = el('button', 'adk-tb-btn', '複製成 Markdown 表格')
      var xl = el('button', 'adk-tb-btn', '複製到 Excel')
      md.type = xl.type = 'button'
      md.addEventListener('mousedown', function (e) { e.preventDefault(); e.stopPropagation() })
      xl.addEventListener('mousedown', function (e) { e.preventDefault(); e.stopPropagation() })
      md.addEventListener('click', function () { var x = tbParse(tb.text); if (x) tbCopy(tbMarkdown(x), '已轉成 Markdown 表格（' + x.head.length + ' 欄 × ' + x.rows.length + ' 列），可以貼上了'); tbHide() })
      xl.addEventListener('click', function () { var x = tbParse(tb.text); if (x) tbCopy(tbTsv(x), '已複製，可以直接貼進 Excel'); tbHide() })
      tb.el.appendChild(el('span', 'adk-tb-label', '偵測到表格'))
      tb.el.appendChild(md)
      tb.el.appendChild(xl)
    }
    if (!tb.el.parentNode) document.body.appendChild(tb.el)
    var x = Math.min(window.innerWidth - 360, Math.max(8, (tb.x || window.innerWidth / 2) - 120))
    var y = Math.min(window.innerHeight - 50, Math.max(8, (tb.y || window.innerHeight / 2) + 14))
    tb.el.style.left = x + 'px'
    tb.el.style.top = y + 'px'
    clearTimeout(tb.timer)
    tb.timer = setTimeout(tbHide, 12000)
  }
  function tbHide() { clearTimeout(tb.timer); if (tb.el && tb.el.parentNode) tb.el.remove() }
  document.addEventListener('mousedown', function (e) { if (tb.el && !tb.el.contains(e.target)) setTimeout(tbHide, 0) }, true)
  function tbHookTerm(term) {
    if (!term || term.__adkTb) return
    term.__adkTb = true
    var t = null
    term.onSelectionChange(function () {
      clearTimeout(t)
      t = setTimeout(function () { var s = term.getSelection(); if (s && s.indexOf('\n') > 0) tbOffer(s) }, 150)
    })
    // registered after agent-deck's own OSC 52 handler (it is added later in the same setup), so ours runs first
    setTimeout(function () { tbOsc(term) }, 0)
  }
  function tbOsc(term) {
    try {
      term.parser.registerOscHandler(52, function (data) {     // tmux copy mode -> clipboard; let the others run too
        try {
          var b64 = String(data).split(';').pop()
          if (b64 && b64 !== '?') {
            var bytes = Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0) })
            var text = new TextDecoder().decode(bytes)
            if (text.indexOf('\n') > 0) setTimeout(function () { tbOffer(text) }, 50)
          }
        } catch (e) { /* not base64 */ }
        return false
      })
    } catch (e) { /* older xterm */ }
  }
  // Alt+M: convert the table text in the clipboard (copied from anywhere). Nothing new there: copy the
  // current conversation's newest table instead; pressing again within a few seconds goes to older ones.
  var tbm = { last: '', at: 0, idx: 0, key: '' }
  function tbMdTables(text) {        // Markdown tables inside an answer
    var out = [], block = []
    var flush = function () {
      if (block.length >= 3 && block.some(function (l) { return /^\s*\|?\s*:?-{3,}/.test(l) })) { var t = tbParse(block.join('\n')); if (t) out.push(t) }
      block = []
    }
    String(text || '').split('\n').forEach(function (l) { if (/^\s*\|.*\|\s*$/.test(l)) block.push(l); else flush() })
    flush()
    return out
  }
  function tbChatTables() {          // newest first
    var ctx = pvCtx()
    var scope = remoteView ? document.querySelector('.adk-remote-view .adk-rv-chat') : document.querySelector('.term-wrap')
    var doms = scope ? scope.querySelectorAll('.session-chat .markdown-table-scroll table') : []
    if (doms.length) {
      var list = []
      for (var i = doms.length - 1; i >= 0; i--) { var t = tbFromDom(doms[i]); if (t) list.push(t) }
      return Promise.resolve({ list: list, key: (ctx ? ctx.key : '') + '|dom|' + doms.length })
    }
    if (!ctx) return Promise.resolve({ list: [], key: '' })
    var url = (ctx.remote ? '/api/remotes/' + encodeURIComponent(ctx.remote) : '/api') + '/sessions/' + encodeURIComponent(ctx.id) + '/timeline?tail=40'
    return fetch(url, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null })
      .then(function (d) {
        var list = [], turns = d && Array.isArray(d.turns) ? d.turns : []
        for (var i = turns.length - 1; i >= 0; i--) {
          var r = turns[i]
          if (!r || r.kind !== 'assistant' || typeof r.body !== 'string') continue
          var ts = tbMdTables(r.body)
          for (var k = ts.length - 1; k >= 0; k--) list.push(ts[k])
        }
        return { list: list, key: ctx.key + '|tl|' + list.length }
      })
      .catch(function () { return { list: [], key: '' } })
  }
  function tbFromChat() {
    tbChatTables().then(function (r) {
      if (!r.list.length) { toast('剪貼簿和目前的對話裡都沒有表格（在終端機選取框線表格後，再按 Alt+M）'); return }
      var again = Date.now() - tbm.at < 8000 && tbm.key === r.key
      tbm.idx = again ? (tbm.idx + 1) % r.list.length : 0
      tbm.key = r.key
      var t = r.list[tbm.idx]
      var md = tbMarkdown(t)
      tbm.last = md
      tbm.at = Date.now()
      tbCopy(md, '已複製對話中' + (tbm.idx ? '倒數第 ' + (tbm.idx + 1) + ' 個' : '最新的') + '表格（' + t.head.length + ' 欄 × ' + t.rows.length + ' 列）' +
        (r.list.length > 1 ? '　再按 Alt+M：更早的表格' : ''))
    })
  }
  window.addEventListener('keydown', function (e) {
    if (!(e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyM') || sw.open) return
    e.preventDefault()
    e.stopPropagation()
    if (!navigator.clipboard || !navigator.clipboard.readText) { tbFromChat(); return }
    navigator.clipboard.readText().then(function (text) {
      var t = tbParse(text)
      if (!t || text.replace(/\s+$/, '') === tbm.last) { tbFromChat(); return }
      var md = tbMarkdown(t)
      tbm.last = md
      tbm.at = 0
      tbCopy(md, '剪貼簿已轉成 Markdown 表格（' + t.head.length + ' 欄 × ' + t.rows.length + ' 列）')
    }, function () { tbFromChat() })
  }, true)

  // ------------------------------------------------------------------ one layer at a time, one Esc rule
  // Search, 外觀, the quota popover and the F1 sheet replace each other. Esc closes the topmost Desktop layer
  // and nothing else (it used to also reach the terminal, or close the remote view).
  function closeOverlays(keep) {
    if (keep !== 'sr') srClose(false)
    if (keep !== 'ap') apClose(false)
    if (keep !== 'us') usClose()
    if (keep !== 'ks') ksClose(false)
    tbHide()
  }
  window.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || e.isComposing || sw.open) return
    var a = document.activeElement
    var inTerm = !!(a && a.closest && a.closest('.xterm'))
    var stop = function () { e.preventDefault(); e.stopPropagation() }
    if (tb.el && tb.el.parentNode) { tbHide(); stop(); return }
    if (ks.el && ks.el.parentNode) { ksClose(true); stop(); return }
    if (us.pop && !inTerm) { usClose(); stop(); return }
    if (sr.el && sr.el.parentNode) { srClose(true); stop(); return }
    if (ap.el && !ap.el.hidden && (!a || a === document.body || ap.el.contains(a))) { apClose(true); stop(); return }
    // the 成品 panel handles its own Esc (clear the filter first); in a terminal Esc goes to the agent
  }, true)

  // ------------------------------------------------------------------ F1: every Desktop shortcut on one sheet
  var ks = { el: null }
  var KS = [
    ['切換與檢視', [
      ['Alt+`', '切換 session：按住 Alt，再按 ` 移動，放開 Alt 切換'],
      ['Alt+Shift+`', '反方向移動'],
      ['Alt+W', '跳到下一個等待回覆的 session'],
      ['Alt+1／2／3', 'Terminal／Chat／並排'],
      ['Alt+點', '終端機裡 Claude 用反引號標出的詞（淺藍色）：貼進輸入列'],
      ['Alt+K', '指令面板：session、遠端 session、搜尋對話（終端機外也可以按 Ctrl+K）'],
    ]],
    ['找東西', [
      ['Ctrl+Shift+F', '搜尋所有對話（本機＋遠端，中文也行）'],
      ['Alt+O', '成品面板：這個 session 提到的檔案；再按一次移到面板，面板內再按就關閉'],
      ['Ctrl+點擊', '終端機裡的檔名、Chat 裡的路徑 → 在成品面板開啟'],
    ]],
    ['終端機、Chat 與表格', [
      ['Shift+Enter', '終端機內換行（不送出）'],
      ['選取文字', '自動複製；選到框線表格時可以轉成 Markdown／Excel'],
      ['Alt+M', '剪貼簿裡的表格轉成 Markdown；剪貼簿沒有時，複製目前對話最新的表格（連按＝更早的）'],
      ['↑ ↓ j k', '在 Chat 裡捲動（先點一下 Chat，或用 Alt+2 切過去）'],
    ]],
    ['成品面板內', [
      ['↑ ↓ ／ Enter', '選擇／開啟'],
      ['Backspace／Alt+←', '返回上一個畫面'],
      ['Alt+↑', '上一層資料夾'],
      ['← →', '同資料夾的上一張／下一張（圖片、影片）'],
      ['Ctrl+R', '重新載入'],
    ]],
    ['其他', [
      ['Alt+,', '外觀：主題、字型、字體大小、終端機配色'],
      ['Esc', '關閉最上層的面板或浮動視窗'],
      ['F1', '開關這張表'],
      ['Ctrl+滾輪', '整個視窗放大縮小'],
    ]],
    ['agent-deck 本身（焦點不在終端機或輸入框時）', [
      ['/', '篩選 session'],
      ['j／k、↑／↓', '在側欄移動，Enter 開啟'],
      ['n', '新增 session'],
      ['r', '重新命名'],
      ['Shift+D', '關閉 session（保留紀錄）'],
      ['Ctrl+Z', '復原刪除（30 秒內）'],
      [']', '右側欄'],
    ]],
  ]
  function ksKeys(text) {
    var frag = document.createDocumentFragment()
    String(text).split(/(\+|／|、|\s+)/).forEach(function (part) {
      if (/^(\+|／|、|\s+)$/.test(part)) frag.appendChild(document.createTextNode(part))
      else if (part) frag.appendChild(el('kbd', '', part))
    })
    return frag
  }
  function ksOpen() {
    closeOverlays('ks')
    if (!ks.el) {
      ks.el = el('div', 'adk-ks')
      ks.el.addEventListener('mousedown', function (e) { if (e.target === ks.el) ksClose(true) })
      var box = el('div', 'adk-ks-box')
      box.setAttribute('role', 'dialog')
      box.setAttribute('aria-label', '快捷鍵')
      box.tabIndex = -1
      var head = el('div', 'adk-ks-head')
      head.appendChild(el('span', 'adk-ks-title', '快捷鍵'))
      head.appendChild(el('span', 'adk-ks-ver', 'Agent Deck Desktop v' + VERSION))
      var x = el('button', 'adk-ap-x', '✕')
      x.type = 'button'
      x.title = '關閉（Esc／F1）'
      x.addEventListener('click', function () { ksClose(true) })
      head.appendChild(x)
      box.appendChild(head)
      var grid = el('div', 'adk-ks-grid')
      KS.forEach(function (sec) {
        var col = el('div', 'adk-ks-sec')
        col.appendChild(el('div', 'adk-ks-st', sec[0]))
        sec[1].forEach(function (row) {
          var r = el('div', 'adk-ks-row')
          var k = el('span', 'adk-ks-k')
          if (/^[^A-Za-z]*[一-鿿]/.test(row[0])) k.textContent = row[0]; else k.appendChild(ksKeys(row[0]))
          r.appendChild(k)
          r.appendChild(el('span', 'adk-ks-d', row[1]))
          col.appendChild(r)
        })
        grid.appendChild(col)
      })
      box.appendChild(grid)
      box.addEventListener('keydown', function (e) {
        if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) return
        e.stopPropagation()
      })
      ks.el.appendChild(box)
    }
    document.body.appendChild(ks.el)
    ks.el.querySelector('.adk-ks-box').focus()
  }
  function ksClose(refocus) {
    if (!ks.el || !ks.el.parentNode) return
    ks.el.remove()
    if (refocus) setTimeout(focusCurrent, 50)
  }
  function ksToggle() { if (ks.el && ks.el.parentNode) ksClose(true); else ksOpen() }
  window.addEventListener('keydown', function (e) {
    if (e.key !== 'F1' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || sw.open) return
    e.preventDefault()          // also keeps Edge's help page closed
    e.stopPropagation()
    ksToggle()
  }, true)

  // the status bar: Desktop's keys instead of agent-deck's (which show ⌘ and miss the Desktop ones)
  function footHints() {
    var footer = document.querySelector('.app .footer')
    if (!footer) return
    var h = footer.querySelector(':scope > .adk-hints')
    if (!h) {
      h = el('button', 'fkbd adk-hints')
      h.type = 'button'
      h.title = '所有快捷鍵（F1）'
      ;[['Alt+K', '指令'], ['Alt+`', '切換'], ['Ctrl+Shift+F', '搜尋'], ['Alt+O', '成品'], ['F1', '快捷鍵']].forEach(function (x) {
        var part = el('span', 'adk-hk')
        part.appendChild(el('span', 'k', x[0]))
        part.appendChild(document.createTextNode(' ' + x[1]))
        h.appendChild(part)
      })
      h.addEventListener('click', function (e) { e.stopPropagation(); ksToggle() })
    }
    // 簡潔版面 hides the healthy connection state only
    var ws = footer.querySelector(':scope > .fseg')
    if (ws) {
      var ok = /connected$/.test(ws.textContent) && !/disconnected$/.test(ws.textContent)
      if (ws.hasAttribute('data-adk-alert') === ok) ws.toggleAttribute('data-adk-alert', !ok)
    }
    var first = footer.querySelector(':scope > .adk-usage, :scope > .adk-ap-btn, :scope > .adk-ver')
    if (h.parentNode !== footer || (first && h.nextElementSibling !== first)) footer.insertBefore(h, first)
  }

  // ------------------------------------------------------------------ Ctrl+K: Desktop rows in agent-deck's palette
  var pal = { q: null, rows: [], sel: 0 }
  // Conversation history: a separate page (not the terminal) with every turn of this session, grouped by day
  function chatOpen() {
    if (remoteView) { toast('對話紀錄目前只支援本機的 session，遠端 session 請先切回本機的 session'); return }
    var m = location.pathname.match(/^\/s\/([^/]+)$/)
    // in a session: show it inside the window (the 紀錄 button); elsewhere open the full page with the session list
    if (m && document.querySelector('.term-wrap .adk-hist-btn')) { histToggle(); return }
    window.open('/__adk/chat' + (m ? '?id=' + encodeURIComponent(decodeURIComponent(m[1])) : ''), 'adk-chat')
  }
  var PAL_CMDS = [
    ['對話紀錄（這個 session 的每一次來回，依日期）', '', 'chat history conversation log transcript 對話 紀錄 歷史 日期 筆記', function () { chatOpen() }],
    ['在所有對話中搜尋…', 'Ctrl+Shift+F', 'search find conversation 搜尋 對話 recall', function () { srOpen() }, true],
    ['成品面板（這個 session 的檔案）', 'Alt+O', 'artifact files output 成品 檔案 預覽', function () { pvShowList(true) }],
    ['下一個等待回覆的 session', 'Alt+W', 'waiting next 等待 回覆', function () { nextWaiting() }],
    ['外觀設定', 'Alt+,', 'appearance theme font size 外觀 主題 字型 字體', function () { apOpen() }],
    ['Desktop 快捷鍵', 'F1', 'help shortcuts keys 快捷鍵 說明', function () { ksOpen() }],
  ]
  // Alt+K: agent-deck's palette from anywhere. Its Ctrl+K never reaches it from a terminal (the terminal keeps
  // Ctrl+K: delete to the end of the line), so hand it the key as if pressed outside.
  window.addEventListener('keydown', function (e) {
    if (!(e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyK') || sw.open) return
    e.preventDefault()
    e.stopPropagation()
    if (document.querySelector('.overlay > .cmdk')) return
    closeOverlays('')
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur()
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true, cancelable: true }))
  }, true)
  function palRun(row) {
    var ov = document.querySelector('.overlay > .cmdk')
    if (ov) ov.parentNode.click()             // agent-deck closes its palette on a backdrop click
    setTimeout(row.run, 30)
  }
  function palRender(cmdk, input) {
    pal.q = input.value
    var q = input.value.trim(), lq = q.toLowerCase()
    var rows = []
    if (q) rows.push({ sec: 'DESKTOP', label: '在所有對話中搜尋「' + q + '」', tool: 'Ctrl+Enter', run: function () { srOpenWith(q) } })
    PAL_CMDS.forEach(function (c) {
      if (q && c[4]) return
      if (!q || (c[0] + ' ' + c[2]).toLowerCase().indexOf(lq) >= 0) rows.push({ sec: 'DESKTOP', label: c[0], tool: c[1], run: c[3] })
    })
    if (q) {
      allEntries().filter(function (it) { return it.kind === 'remote' && (it.title + ' ' + it.where + ' ' + it.group).toLowerCase().indexOf(lq) >= 0 })
        .slice(0, 8).forEach(function (it) {
          rows.push({ sec: 'REMOTE SESSIONS', label: it.title, tool: it.where + (it.status === 'waiting' ? ' · 等待回覆' : ''), run: function () { goTo(it) } })
        })
    }
    pal.rows = rows
    pal.sel = 0
    var box = cmdk.querySelector(':scope > .adk-pal')
    if (!box) { box = el('div', 'adk-pal'); cmdk.appendChild(box) }
    box.replaceChildren()
    var lastSec = ''
    rows.forEach(function (r, i) {
      if (r.sec !== lastSec) { box.appendChild(el('div', 'sec', r.sec)); lastSec = r.sec }
      var row = el('div', 'row adk-pal-row')
      row.setAttribute('data-adk-i', String(i))
      row.appendChild(el('span', '', r.label))
      row.appendChild(el('span', 'tool', r.tool))
      row.addEventListener('mousedown', function (e) { e.preventDefault() })
      row.addEventListener('click', function (e) { e.stopPropagation(); palRun(r) })
      box.appendChild(row)
    })
    palMark(cmdk)
  }
  function palMark(cmdk) {
    // agent-deck's own rows take ↑ ↓ Enter; ours do when nothing of agent-deck's matches
    var empty = !!cmdk.querySelector('[data-testid="palette-empty"]')
    var rows = cmdk.querySelectorAll('.adk-pal-row')
    for (var i = 0; i < rows.length; i++) rows[i].classList.toggle('f', empty && i === pal.sel)
    if (empty && rows[pal.sel]) rows[pal.sel].scrollIntoView({ block: 'nearest' })
  }
  function palScan() {
    var cmdk = document.querySelector('.overlay > .cmdk')
    if (!cmdk) { pal.q = null; return }
    var input = cmdk.querySelector('input[data-testid="palette-input"]') || cmdk.querySelector('.inp input')
    if (!input) return
    if (!input.__adk) {
      input.__adk = true
      pal.q = null
      input.addEventListener('input', function () { setTimeout(function () { palRender(cmdk, input) }, 0) })
    }
    if (!cmdk.querySelector(':scope > .adk-pal') || pal.q !== input.value) palRender(cmdk, input)
    else palMark(cmdk)
  }
  document.addEventListener('keydown', function (e) {
    var t = e.target
    if (!t || t.tagName !== 'INPUT' || !t.closest || !t.closest('.overlay > .cmdk')) return
    if (e.isComposing || e.keyCode === 229) return
    var cmdk = t.closest('.cmdk')
    var stop = function () { e.preventDefault(); e.stopPropagation() }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { var q = t.value.trim(); if (q) { stop(); palRun({ run: function () { srOpenWith(q) } }) } return }
    if (!cmdk.querySelector('[data-testid="palette-empty"]') || !pal.rows.length) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { stop(); pal.sel = (pal.sel + (e.key === 'ArrowDown' ? 1 : -1) + pal.rows.length) % pal.rows.length; palMark(cmdk) }
    else if (e.key === 'Enter') { stop(); palRun(pal.rows[pal.sel] || pal.rows[0]) }
  }, true)

  // ------------------------------------------------------------------ once per new version: what changed
  var NEWS = '「待處理」的積木看過後會繼續留著，按積木上的 bye 才會笑著離開；' +
    '同一個 session 再有新回覆時，積木會再出現。'
  function versionNews() {
    if (VERSION === 'dev') return
    var seen = lsGet('adk.seenVersion', '')
    if (seen === VERSION) return
    lsSet('adk.seenVersion', VERSION)
    var card = el('div', 'adk-news')
    card.setAttribute('role', 'status')
    card.appendChild(el('div', 'adk-news-t', seen ? 'Agent Deck Desktop 已更新到 v' + VERSION : 'Agent Deck Desktop v' + VERSION))
    card.appendChild(el('div', 'adk-news-b', seen ? NEWS : '狀態列右邊是常用的快捷鍵，按 F1 看全部。'))
    var act = el('div', 'adk-news-a')
    var close = function () { if (card.parentNode) card.remove() }
    var keys = el('button', 'adk-pv-btn', '看快捷鍵（F1）')
    keys.type = 'button'
    keys.addEventListener('click', function () { close(); ksOpen() })
    var ok = el('button', 'adk-pv-btn', '知道了')
    ok.type = 'button'
    ok.addEventListener('click', close)
    act.appendChild(keys)
    act.appendChild(ok)
    card.appendChild(act)
    document.body.appendChild(card)
    setTimeout(close, 20000)
  }
  setTimeout(versionNews, 1500)

  // for troubleshooting from DevTools (F12): __adkDebug()
  try { Object.defineProperty(window, '__adkDebug', { value: function () { return { pv: pv, rterm: rterm, version: VERSION } } }) } catch (e) { /* ignore */ }

  // keep the panel attached (agent-deck re-renders its shell) and follow session switches
  var pvLastCtx = ''
  function pvScan() {
    pvMarkChat()
    var ctx = pvCtx()
    var key = ctx ? ctx.key : ''
    var changed = key !== pvLastCtx
    pvLastCtx = key
    if (!pv.open) return
    var app = document.querySelector('.app')
    if (app && pv.el && pv.el.parentNode !== app) app.appendChild(pv.el)
    // another session was selected: show its files (the file that was open stays one step back: ← / Backspace)
    if (changed && ctx && pv.view && pv.view.ctx && pv.view.ctx.key !== key && pv.view.kind !== 'loading') pvShowList(false)
  }

  // ------------------------------------------------------------------ open-session channel
  var cid = Math.random().toString(36).slice(2) + Date.now().toString(36)
  var since = -1
  var timer = null
  var POLL_MS = 1500

  function openSession(id) {
    var target = '/s/' + encodeURIComponent(id)
    if (location.pathname !== target) {
      history.pushState(null, '', target)
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }))
    }
    root.classList.remove('adk-flash')
    void root.offsetWidth
    root.classList.add('adk-flash')
    setTimeout(function () { root.classList.remove('adk-flash') }, 1200)
  }

  // The Windows side was updated (new files, new proxy) while this page kept the old script:
  // reload once so the new version takes over. Guarded so it can never loop.
  function maybeReloadForUpdate() {
    if (serverVersion === VERSION || VERSION === 'dev') return
    var key = 'adk.reloadedFor'
    var done = ''
    try { done = sessionStorage.getItem(key) || '' } catch (e) { /* ignore */ }
    if (done === serverVersion) return
    try { sessionStorage.setItem(key, serverVersion) } catch (e) { return }
    setTimeout(function () { location.reload() }, 300)
  }

  function poll() {
    clearTimeout(timer)
    fetch('/__adk/poll?cid=' + cid + '&since=' + since, { cache: 'no-store', credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null })
      .then(function (data) {
        if (!data) return
        var cmds = data.cmds || []
        for (var i = 0; i < cmds.length; i++) {
          if (cmds[i].type === 'open' && cmds[i].id) openSession(cmds[i].id)
          if (cmds[i].type === 'reload') { location.reload(); return }
        }
        since = data.seq
        if (data.version && data.version !== serverVersion) {
          serverVersion = data.version
          versionBadge()
          maybeReloadForUpdate()
        }
      })
      .catch(function () { /* proxy restarting; try again later */ })
      .then(function () { timer = setTimeout(poll, POLL_MS) })
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') poll()
  })
  window.addEventListener('focus', poll)
  window.addEventListener('pagehide', function () {
    try { navigator.sendBeacon('/__adk/bye?cid=' + cid) } catch (e) { /* ignore */ }
  })
  poll()
  usLoad(false)
})()
