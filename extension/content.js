// content.js — injected on demand into the one tab being shared. Holds the WebSocket.
if (!window.__textcastLoaded) {
  window.__textcastLoaded = true;

  let ws = null, interval = null, lastText = '', sharing = false, retryTimer = null;

  async function getConfig() {
    const { serverUrl, senderToken } = await chrome.storage.local.get(['serverUrl', 'senderToken']);
    // Accept "ws://host:3000", "wss://host" or legacy "...?role=sender"
    const base = (serverUrl || 'ws://localhost:3000').split('?')[0].replace(/\/+$/, '');
    return { url: `${base}/?role=sender`, token: senderToken || '' };
  }

  async function connectWS() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    const { url, token } = await getConfig();
    if (!token) { console.warn('[TextCast] No sender token set in popup'); return; }
    ws = new WebSocket(url);
    let authed = false;

    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token }));
    ws.onmessage = (e) => {
      try {
        if (JSON.parse(e.data).type === 'auth_ok') { authed = true; lastText = ''; sendText(); }
      } catch {}
    };
    ws.onclose = (e) => {
      ws = null;
      if (e.code === 4403) { console.warn('[TextCast] Token rejected — check it in the popup'); sharing = false; return; }
      if (sharing) retryTimer = setTimeout(connectWS, 2000);
    };
    ws.onerror = () => {};
    ws._isAuthed = () => authed;
  }

  function disconnectWS() {
    clearTimeout(retryTimer);
    if (ws) { ws.onclose = null; ws.close(); ws = null; }
  }

  function getPageText() {
    // innerText on the live body respects rendering (skips script/style/hidden) and ignores user-select:none
    return (document.body?.innerText || '')
      .split('\n').map(l => l.trim()).filter(Boolean).join('\n')
      .replace(/\n{3,}/g, '\n\n').trim();
  }

  function sendText() {
    if (!ws || ws.readyState !== WebSocket.OPEN || !ws._isAuthed()) return;
    const text = getPageText();
    if (!text || text === lastText) return;
    lastText = text;
    ws.send(JSON.stringify({ type: 'text', text, url: location.href }));
  }

  function startSharing() {
    sharing = true;
    connectWS();
    clearInterval(interval);
    interval = setInterval(sendText, 5000);
  }

  function stopSharing() {
    sharing = false;
    clearInterval(interval); interval = null;
    disconnectWS();
    lastText = '';
  }

  chrome.runtime.onMessage.addListener((msg, _s, sendResponse) => {
    if (msg.type === 'capture_start') { startSharing(); sendResponse({ ok: true }); }
    else if (msg.type === 'capture_stop') { stopSharing(); sendResponse({ ok: true }); }
    else if (msg.type === 'get_ws_status') {
      sendResponse({ connected: !!(ws && ws.readyState === WebSocket.OPEN && ws._isAuthed()) });
    }
  });

  // SPA route changes: force a resend
  let lastUrl = location.href;
  new MutationObserver(() => {
    if (location.href !== lastUrl) { lastUrl = location.href; lastText = ''; setTimeout(sendText, 500); }
  }).observe(document, { subtree: true, childList: true });
}