// Agent Deck Desktop - appearance settings (theme, accent colour, fonts, text and terminal sizes).
// adk_proxy.py loads this synchronously in <head>, so the saved look applies before the first paint
// (no flash of the default theme). desktop.js builds the 外觀 panel on top of window.__adkAppearance.
// Settings live in this window's own browser profile (localStorage 'adk.appearance').
(function () {
  'use strict'
  if (window.__adkAppearance) return
  // adk_proxy.py loads web fonts as print styles, which do not keep the page blank. Use them once they arrive.
  document.querySelectorAll('link[data-adk-font]').forEach(function (link) {
    function use() { link.media = 'all' }
    if (link.sheet) use()
    else link.addEventListener('load', use)
  })
  var KEY = 'adk.appearance'
  var root = document.documentElement

  var DEFAULTS = {
    simple: true,         // fewer controls: see the 簡潔版面 rules in desktop.css
    theme: 'dark',        // dark | light | system
    accent: '',           // '' = agent-deck's own (its Tweaks panel), or #rrggbb
    uiFont: '',           // key of UI_FONTS, or 'custom'
    uiFontCustom: '',
    monoFont: '',         // key of MONO_FONTS, or 'custom' (UI code / paths and the terminals)
    monoFontCustom: '',
    chatSize: 13.5,       // Chat (Markdown) and 成品 previews, px
    termSize: 13,         // terminal font, px
    termLine: 1,          // terminal line height
    termTheme: '',        // key of TERM_THEMES ('' = agent-deck's)
    termCursor: 'block',  // block | bar | underline
    hiddenTabs: ['conductor', 'watchers'],   // agent-deck top tabs to hide (web placeholders by default)
    showUsage: true,      // Claude / Codex quota in the status bar
    termPick: true,       // Alt+click an inline-code span in a terminal pastes it into the input line
    pickColor: 153,       // the 256-colour palette index Claude Code draws inline code with
    blockSuspend: true,   // Ctrl+Z in a terminal is swallowed (it would suspend Claude Code to the shell's background)
    pendAnim: true,       // 待處理: drop / hop animations, the face following the pointer, small moods
    pendTab: true,        // the sidebar gets a second tab, 待處理, with only the sessions that need you
    localSeen: true,      // a waiting local session that was read in this window is drawn idle (agent-deck's web view never records it)
    fastPaste: true,      // Ctrl+V in a terminal pastes the clipboard text (not a raw Ctrl+V for the program to handle)
  }
  // hidden while the user has not chosen any: web placeholders, and with 簡潔版面 also what Alt+K reaches
  var HIDE_FULL = DEFAULTS.hiddenTabs
  var HIDE_SIMPLE = ['command-center', 'mcp', 'skills', 'conductor', 'watchers', 'costs']
  function hiddenFor(simple) { return (simple ? HIDE_SIMPLE : HIDE_FULL).slice() }
  function sameTabs(a, b) { return a.slice().sort().join() === b.slice().sort().join() }
  var TABS = [
    ['command-center', 'Command Center'], ['fleet', 'Fleet'], ['mcp', 'MCPs'], ['skills', 'Skills'],
    ['conductor', 'Conductor'], ['watchers', 'Watchers'], ['costs', 'Costs'], ['search', 'Search'], ['archived', 'Archived'],
  ]

  var CJK = '"Microsoft JhengHei UI", "Microsoft JhengHei", "PingFang TC", "Noto Sans TC", sans-serif'
  var UI_FONTS = [
    ['', '預設（Inter）', ''],
    ['jhenghei', '微軟正黑體', '"Microsoft JhengHei UI", "Microsoft JhengHei", "Segoe UI", sans-serif'],
    ['segoe', 'Segoe UI', '"Segoe UI", ' + CJK],
    ['noto', 'Noto Sans TC（思源黑體，需安裝）', '"Noto Sans TC", "Source Han Sans TC", ' + CJK],
    ['system', '系統字型', 'system-ui, ' + CJK],
  ]
  var MONO_FONTS = [
    ['', '預設', ''],
    ['cascadia-mono', 'Cascadia Mono', '"Cascadia Mono"'],
    ['cascadia-code', 'Cascadia Code（連字）', '"Cascadia Code"'],
    ['consolas', 'Consolas', 'Consolas'],
    ['jetbrains', 'JetBrains Mono', '"JetBrains Mono"'],
    ['sarasa', '更紗黑體 Sarasa Mono TC（中英等寬，需安裝）', '"Sarasa Mono TC", "Sarasa Term TC"'],
  ]
  // ANSI palettes for xterm (keys: background, foreground, cursor, selectionBackground, the 16 colours)
  function pal(bg, fg, cursor, sel, c) {
    var names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
      'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite']
    var t = { background: bg, foreground: fg, cursor: cursor, cursorAccent: bg, selectionBackground: sel }
    names.forEach(function (n, i) { if (c && c[i]) t[n] = c[i] })
    return t
  }
  var TERM_THEMES = [
    ['', '預設（agent-deck）', pal('#0b0f1a', '#d9e2ec', '#9ecbff', 'rgba(122, 162, 247, 0.3)')],
    ['tokyo', 'Tokyo Night', pal('#1a1b26', '#c0caf5', '#c0caf5', '#33467c', ['#15161e', '#f7768e', '#9ece6a', '#e0af68', '#7aa2f7', '#bb9af7', '#7dcfff', '#a9b1d6', '#414868', '#f7768e', '#9ece6a', '#e0af68', '#7aa2f7', '#bb9af7', '#7dcfff', '#c0caf5'])],
    ['onedark', 'One Dark', pal('#282c34', '#abb2bf', '#528bff', '#3e4451', ['#282c34', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#abb2bf', '#5c6370', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#ffffff'])],
    ['dracula', 'Dracula', pal('#282a36', '#f8f8f2', '#f8f8f2', '#44475a', ['#21222c', '#ff5555', '#50fa7b', '#f1fa8c', '#bd93f9', '#ff79c6', '#8be9fd', '#f8f8f2', '#6272a4', '#ff6e6e', '#69ff94', '#ffffa5', '#d6acff', '#ff92df', '#a4ffff', '#ffffff'])],
    ['campbell', 'Campbell（Windows Terminal）', pal('#0c0c0c', '#cccccc', '#ffffff', '#264f78', ['#0c0c0c', '#c50f1f', '#13a10e', '#c19c00', '#0037da', '#881798', '#3a96dd', '#cccccc', '#767676', '#e74856', '#16c60c', '#f9f1a5', '#3b78ff', '#b4009e', '#61d6d6', '#f2f2f2'])],
    ['solarized-dark', 'Solarized Dark', pal('#002b36', '#839496', '#93a1a1', '#073642', ['#073642', '#dc322f', '#859900', '#b58900', '#268bd2', '#d33682', '#2aa198', '#eee8d5', '#002b36', '#cb4b16', '#586e75', '#657b83', '#839496', '#6c71c4', '#93a1a1', '#fdf6e3'])],
    ['github-light', 'GitHub Light（淺色）', pal('#ffffff', '#24292f', '#0969da', 'rgba(9, 105, 218, 0.2)', ['#24292f', '#cf222e', '#116329', '#4d2d00', '#0969da', '#8250df', '#1b7c83', '#6e7781', '#57606a', '#a40e26', '#1a7f37', '#633c01', '#218bff', '#a475f9', '#3192aa', '#8c959f'])],
    ['solarized-light', 'Solarized Light（淺色）', pal('#fdf6e3', '#657b83', '#586e75', '#eee8d5', ['#073642', '#dc322f', '#859900', '#b58900', '#268bd2', '#d33682', '#2aa198', '#eee8d5', '#002b36', '#cb4b16', '#586e75', '#657b83', '#839496', '#6c71c4', '#93a1a1', '#fdf6e3'])],
  ]
  var ACCENTS = [
    ['', '跟隨 agent-deck'], ['#7aa2f7', '藍'], ['#e0af68', '琥珀'], ['#73daca', '青綠'], ['#bb9af7', '紫'],
    ['#f7768e', '玫瑰'], ['#ff9e64', '橘'], ['#7dcfff', '天藍'], ['#9ece6a', '萊姆'],
  ]
  var TERM_DEFAULT_FONT = 'IBM Plex Mono, Menlo, Consolas, monospace'   // agent-deck's own terminal font

  function num(v, d, lo, hi) { v = Number(v); return isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d }
  function find(list, key) { for (var i = 0; i < list.length; i++) if (list[i][0] === key) return list[i]; return null }
  function cleanFont(s) { return String(s || '').replace(/[;{}<>\\]/g, '').trim().slice(0, 120) }

  function load() {
    var a = {}
    try { a = JSON.parse(localStorage.getItem(KEY) || '{}') || {} } catch (e) { a = {} }
    var o = {}
    for (var k in DEFAULTS) o[k] = (a[k] === undefined || a[k] === null) ? DEFAULTS[k] : a[k]
    o.simple = o.simple !== false
    if (!Array.isArray(a.hiddenTabs)) o.hiddenTabs = null
    o.theme = o.theme === 'light' || o.theme === 'system' ? o.theme : 'dark'
    o.accent = /^#[0-9a-fA-F]{6}$/.test(o.accent) ? o.accent : ''
    o.chatSize = num(o.chatSize, 13.5, 11, 20)
    o.termSize = num(o.termSize, 13, 9, 28)
    o.termLine = num(o.termLine, 1, 1, 1.8)
    o.termCursor = /^(block|bar|underline)$/.test(o.termCursor) ? o.termCursor : 'block'
    if (o.termTheme && !find(TERM_THEMES, o.termTheme)) o.termTheme = ''
    o.hiddenTabs = Array.isArray(o.hiddenTabs) ? o.hiddenTabs.filter(function (t) { return !!find(TABS, t) }) : hiddenFor(o.simple)
    o.showUsage = o.showUsage !== false
    o.fastPaste = o.fastPaste !== false
    o.blockSuspend = o.blockSuspend !== false
    o.localSeen = o.localSeen !== false
    o.pendTab = o.pendTab !== false
    o.pendAnim = o.pendAnim !== false
    o.termPick = o.termPick !== false
    o.pickColor = (typeof o.pickColor === 'number' && o.pickColor >= 0 && o.pickColor <= 255 && o.pickColor % 1 === 0) ? o.pickColor : 153
    o.uiFontCustom = cleanFont(o.uiFontCustom)
    o.monoFontCustom = cleanFont(o.monoFontCustom)
    return o
  }
  function save(o) {
    var out = {}
    for (var k in DEFAULTS) if (k === 'hiddenTabs' ? !sameTabs(o[k], hiddenFor(o.simple)) : JSON.stringify(o[k]) !== JSON.stringify(DEFAULTS[k])) out[k] = o[k]
    try { localStorage.setItem(KEY, JSON.stringify(out)) } catch (e) { /* private mode */ }
  }
  // tabs that the user never chose follow the layout
  function setSimple(o, simple) {
    if (sameTabs(o.hiddenTabs, hiddenFor(o.simple))) o.hiddenTabs = hiddenFor(simple)
    o.simple = simple
  }
  function quoteFont(s) { return /[",]/.test(s) || /^[\w-]+$/.test(s) ? s : '"' + s + '"' }
  function uiStack(o) {
    if (o.uiFont === 'custom') return o.uiFontCustom ? quoteFont(o.uiFontCustom) + ', ' + CJK : ''
    var f = find(UI_FONTS, o.uiFont)
    return f ? f[2] : ''
  }
  function monoName(o) {
    if (o.monoFont === 'custom') return o.monoFontCustom ? quoteFont(o.monoFontCustom) : ''
    var f = find(MONO_FONTS, o.monoFont)
    return f ? f[2] : ''
  }
  // CJK falls back to 微軟正黑體; ASCII falls back to Consolas (so a missing font stays monospaced)
  function monoStack(o) {
    var m = monoName(o)
    return m ? m + (m === 'Consolas' ? '' : ', Consolas') + ', "Microsoft JhengHei", monospace' : ''
  }
  function termTheme(o) { return (find(TERM_THEMES, o.termTheme) || TERM_THEMES[0])[2] }
  function isLight(o) {
    if (o.theme === 'light') return true
    if (o.theme === 'system') { try { return window.matchMedia('(prefers-color-scheme: light)').matches } catch (e) { return false } }
    return false
  }
  function hexRgb(h) { return [1, 3, 5].map(function (i) { return parseInt(h.substr(i, 2), 16) }).join(', ') }

  function setVar(name, value) {
    if (value) { if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value) }
    else if (root.style.getPropertyValue(name)) root.style.removeProperty(name)
  }

  // everything that is plain CSS (the terminals themselves are updated by desktop.js)
  function apply(o) {
    o = o || load()
    var light = isLight(o)
    var saved = ''
    try { saved = localStorage.getItem('theme') || '' } catch (e) { /* ignore */ }
    if (light) {
      root.setAttribute('data-theme', 'light')
      root.classList.remove('dark')
      if (saved !== 'light') { try { localStorage.setItem('theme', 'light') } catch (e) { /* ignore */ } }
    } else if (root.getAttribute('data-theme') === 'light' || saved === 'light') {
      // back to agent-deck's own (dark) look, with its own rule for the `dark` class
      root.removeAttribute('data-theme')
      if (saved === 'light') { try { localStorage.removeItem('theme') } catch (e) { /* ignore */ } }
      var dark = false
      try { dark = window.matchMedia('(prefers-color-scheme: dark)').matches } catch (e) { /* ignore */ }
      root.classList.toggle('dark', dark)
    }
    setVar('--accent', o.accent)
    setVar('--accent-soft', o.accent ? 'rgba(' + hexRgb(o.accent) + ', 0.16)' : '')
    var ui = uiStack(o)
    setVar('--font-sans', ui)
    setVar('--sans', ui)
    var mono = monoStack(o)
    setVar('--font-mono', mono)
    setVar('--mono', mono)
    setVar('--adk-chat-fs', o.chatSize !== DEFAULTS.chatSize ? o.chatSize + 'px' : '')
    var tt = o.termTheme ? termTheme(o) : null
    setVar('--adk-term-bg', tt ? tt.background : '')
    root.classList.toggle('adk-termtheme', !!tt)
    var hide = o.hiddenTabs.join(' ')
    if (root.getAttribute('data-adk-hide') !== hide) root.setAttribute('data-adk-hide', hide)
    root.classList.toggle('adk-no-usage', !o.showUsage)
    root.classList.toggle('adk-simple', o.simple)
  }

  window.__adkAppearance = {
    KEY: KEY, DEFAULTS: DEFAULTS, TABS: TABS, UI_FONTS: UI_FONTS, MONO_FONTS: MONO_FONTS, TERM_THEMES: TERM_THEMES, ACCENTS: ACCENTS,
    TERM_DEFAULT_FONT: TERM_DEFAULT_FONT, load: load, save: save, setSimple: setSimple, apply: apply, monoStack: monoStack, termTheme: termTheme,
  }
  // 簡潔版面 starts without the right rail. Once only: afterwards agent-deck remembers the user's choice.
  try {
    if (load().simple && !localStorage.getItem('adk.railOnce')) {
      localStorage.setItem('adk.railOnce', '1')
      localStorage.setItem('agentdeck.rail', '"hidden"')
    }
  } catch (e) { /* private mode */ }
  try { apply(load()) } catch (e) { /* never block the page */ }
  try {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', function () {
      if (load().theme === 'system') apply()
    })
  } catch (e) { /* ignore */ }
})()
