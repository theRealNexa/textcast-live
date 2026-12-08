const shareBtn = document.getElementById('share-btn');
const statusText = document.getElementById('status-text');
const wsDot = document.getElementById('ws-dot');
const wsLabel = document.getElementById('ws-label');
const serverUrlInput = document.getElementById('server-url');
const tokenInput = document.getElementById('sender-token');
const saveBtn = document.getElementById('save-btn');

let isSharing = false;
let tabId = null;

chrome.storage.local.get(['serverUrl', 'senderToken'], (d) => {
  if (d.serverUrl) serverUrlInput.value = d.serverUrl;
  if (d.senderToken) tokenInput.value = d.senderToken;
});

async function pollStatus() {
  if (tabId === null) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab?.id ?? null;
  }
  if (tabId === null) return;
  chrome.runtime.sendMessage({ type: 'get_status', tabId }, (res) => {
    if (chrome.runtime.lastError || !res) return;
    setUI(res.sharing, res.connected);
  });
}
setInterval(pollStatus, 1000);
pollStatus();

function setUI(sharing, connected) {
  isSharing = sharing;
  wsDot.className = 'ws-dot' + (connected ? ' on' : '');
  wsLabel.textContent = connected ? 'live' : 'off';
  shareBtn.textContent = sharing ? '■ Stop sharing' : '▶ Share this tab';
  shareBtn.classList.toggle('active', sharing);
  statusText.textContent = !sharing ? 'Not sharing' : connected ? 'Broadcasting live' : 'Connecting...';
  statusText.className = 'status-text' + (sharing && connected ? ' live' : '');
}

shareBtn.addEventListener('click', () => {
  if (tabId === null) return;
  chrome.runtime.sendMessage({ type: isSharing ? 'stop_sharing' : 'start_sharing', tabId }, (res) => {
    if (res && res.ok === false) { statusText.textContent = 'Error: ' + res.error; return; }
    setUI(!isSharing, false);
  });
});

saveBtn.addEventListener('click', () => {
  const serverUrl = serverUrlInput.value.trim();
  const senderToken = tokenInput.value.trim();
  if (!serverUrl || !senderToken) return;
  chrome.storage.local.set({ serverUrl, senderToken }, () => {
    saveBtn.textContent = 'Saved ✓';
    setTimeout(() => { saveBtn.textContent = 'Save'; }, 1200);
  });
});