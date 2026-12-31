/* Hi0 Clip Bridge — strictly opt-in, user-click-triggered, loopback-only clipper. */
(() => {
  const STORAGE_PORT_KEY = 'hi0.chromeBridge.port';
  const STORAGE_TOKEN_KEY = 'hi0.chromeBridge.token';
  const DEFAULT_HUB_PORT = 1108;
  const MAX_SNAPSHOT_CHARS = 24_000;
  const HIDDEN_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

  const portInput = document.getElementById('hubPort');
  const tokenInput = document.getElementById('hubToken');
  const statusEl = document.getElementById('status');

  const savedPort = window.localStorage.getItem(STORAGE_PORT_KEY);
  const savedToken = window.localStorage.getItem(STORAGE_TOKEN_KEY);
  if (savedPort) portInput.value = savedPort;
  if (savedToken) tokenInput.value = savedToken;

  function setStatus(message, isError = false) {
    statusEl.textContent = message;
    statusEl.style.color = isError ? '#b91c1c' : '#166534';
  }

  function resolveLoopbackEndpoint() {
    const port = Number.parseInt(String(portInput.value || DEFAULT_HUB_PORT), 10);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error('Port must be an integer between 1024 and 65535.');
    }
    const token = String(tokenInput.value || '').trim();
    if (!token) {
      throw new Error('Enter your local Hi0 Hub bearer token first.');
    }
    window.localStorage.setItem(STORAGE_PORT_KEY, String(port));
    window.localStorage.setItem(STORAGE_TOKEN_KEY, token);
    return {
      endpoint: `http://127.0.0.1:${port}/api/fusion/chrome-clip`,
      token,
    };
  }

  function sanitizeText(raw) {
    return String(raw || '')
      .replace(HIDDEN_UNICODE_RE, '')
      .replace(/\s+\n/g, '\n')
      .trim()
      .slice(0, MAX_SNAPSHOT_CHARS);
  }

  async function ensureScriptingPermission() {
    if (!chrome.permissions) return Boolean(chrome.scripting);
    const has = await chrome.permissions.contains({ permissions: ['scripting'] });
    if (has) return true;
    return chrome.permissions.request({ permissions: ['scripting'] });
  }

  async function extractTabText(tabId, includeVisibleSnapshot) {
    const granted = await ensureScriptingPermission();
    if (!granted || !chrome.scripting) {
      throw new Error('Optional scripting permission was not granted for this tab.');
    }
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      args: [includeVisibleSnapshot, MAX_SNAPSHOT_CHARS],
      func: (withSnapshot, maxChars) => {
        const selected = window.getSelection ? String(window.getSelection() || '') : '';
        let visibleText = '';
        if (withSnapshot && document.body) {
          visibleText = String(document.body.innerText || '').slice(0, maxChars);
        }
        return { selected, visibleText };
      },
    });
    return results && results[0] && results[0].result
      ? results[0].result
      : { selected: '', visibleText: '' };
  }

  async function clipActiveTab(mode) {
    try {
      setStatus('Clipping active tab...');
      const { endpoint, token } = resolveLoopbackEndpoint();
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      if (!tab || !tab.id || !tab.url) {
        throw new Error('No active browser tab available to clip.');
      }
      if (!/^https?:\/\//i.test(tab.url)) {
        throw new Error('Only http:// and https:// pages can be clipped.');
      }

      let selectedText = '';
      let visibleTextSnapshot = '';
      if (mode === 'selection' || mode === 'snapshot') {
        const extracted = await extractTabText(tab.id, mode === 'snapshot');
        selectedText = sanitizeText(extracted.selected);
        visibleTextSnapshot = sanitizeText(extracted.visibleText);
      }

      const payload = {
        source: 'hi0-chrome-bridge',
        mode,
        url: tab.url,
        title: sanitizeText(tab.title || ''),
        selectedText: selectedText || undefined,
        visibleTextSnapshot: visibleTextSnapshot || undefined,
        clippedAt: Date.now(),
        untrustedTaint: true,
      };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        throw new Error(`Local Hi0 Hub returned HTTP ${res.status}.`);
      }
      setStatus('Clipped to local Hi0 Hub.');
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), true);
    }
  }

  document
    .getElementById('clipSelectionBtn')
    .addEventListener('click', () => void clipActiveTab('selection'));
  document
    .getElementById('clipSnapshotBtn')
    .addEventListener('click', () => void clipActiveTab('snapshot'));
  document
    .getElementById('clipUrlBtn')
    .addEventListener('click', () => void clipActiveTab('url'));
})();
