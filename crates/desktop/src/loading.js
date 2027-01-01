// Main page only. Says that the page is still loading instead of leaving the window empty, and
// offers to reload when it takes longer than `limit` milliseconds.
((ports, limit, dark) => {
  if (window !== window.top || location.protocol !== 'http:' || location.hostname !== '127.0.0.1' ||
      !ports.includes(Number(location.port)) || !/^\/(?:[sg]\/.*)?$/.test(location.pathname)) return
  const started = Date.now()
  const timer = setInterval(step, 100)
  let cover, text, button

  function step() {
    if (document.body && document.body.innerText.trim()) {
      clearInterval(timer)
      if (cover) cover.remove()
      return
    }
    const elapsed = Date.now() - started
    // Most pages are faster than this. Do not flash a message.
    if (elapsed < 300 || !document.head) return
    if (!cover) build()
    if (elapsed > limit && button.hidden) {
      text.textContent = '載入時間比平常久。可以再等一下，或重新載入。'
      button.hidden = false
    }
  }

  function build() {
    cover = document.createElement('div')
    cover.dataset.previewLoading = ''
    cover.setAttribute('role', 'status')
    Object.assign(cover.style, {
      position: 'fixed', inset: '0', zIndex: '2147483647', display: 'flex', flexDirection: 'column',
      alignItems: 'center', justifyContent: 'center', gap: '16px',
      font: '15px/1.6 "Segoe UI", "Microsoft JhengHei UI", sans-serif',
      background: dark ? '#1a1b26' : '#ffffff', color: dark ? '#c0caf5' : '#343b58'
    })
    text = document.createElement('div')
    text.textContent = 'Agent Deck 載入中…'
    button = document.createElement('button')
    button.textContent = '重新載入'
    button.hidden = true
    Object.assign(button.style, {
      font: 'inherit', color: 'inherit', background: 'transparent', padding: '6px 18px',
      border: '1px solid currentColor', borderRadius: '6px', cursor: 'pointer'
    })
    button.addEventListener('click', () => location.reload())
    cover.append(text, button)
    // Outside body, which belongs to the page and decides when this is no longer needed.
    document.documentElement.append(cover)
  }
})
