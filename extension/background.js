// background.js — tracks WHICH tab is being shared and (re)injects content.js into it.
// content.js is NOT auto-injected everywhere: only the tab you explicitly share is ever read.

async function getSharingTab() {
  const { sharingTabId } = await chrome.storage.session.get('sharingTabId');
  return sharingTabId ?? null;
}

async function inject(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  await chrome.tabs.sendMessage(tabId, { type: 'capture_start' });
}

async function startSharing(tabId) {
  const prev = await getSharingTab();
  if (prev !== null && prev !== tabId) {
    chrome.tabs.sendMessage(prev, { type: 'capture_stop' }).catch(() => {});
  }
  await chrome.storage.session.set({ sharingTabId: tabId });
  await inject(tabId);
}

async function stopSharing() {
  const tabId = await getSharingTab();
  await chrome.storage.session.remove('sharingTabId');
  if (tabId !== null) chrome.tabs.sendMessage(tabId, { type: 'capture_stop' }).catch(() => {});
}

// Full page navigations destroy the content script — re-inject on the shared tab only.
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== 'complete') return;
  if ((await getSharingTab()) === tabId) inject(tabId).catch(() => {});
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if ((await getSharingTab()) === tabId) await chrome.storage.session.remove('sharingTabId');
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === 'start_sharing') { await startSharing(msg.tabId); sendResponse({ ok: true }); }
      else if (msg.type === 'stop_sharing') { await stopSharing(); sendResponse({ ok: true }); }
      else if (msg.type === 'get_status') {
        const sharing = (await getSharingTab()) === msg.tabId;
        let connected = false;
        if (sharing) {
          try { connected = (await chrome.tabs.sendMessage(msg.tabId, { type: 'get_ws_status' }))?.connected; } catch {}
        }
        sendResponse({ sharing, connected: !!connected });
      }
    } catch (e) {
      sendResponse({ ok: false, error: e.message });
    }
  })();
  return true; // async response
});