# Hi0 Clip Bridge (Optional Read-Only Chrome Extension)

A minimal, strictly opt-in Manifest V3 extension that lets you clip the current page's URL, title, selected text, or a sanitized visible text snapshot to your local Hi0 Hub (`http://127.0.0.1:<port>/api/fusion/chrome-clip`).

## Privacy & Route C Guarantees

- **User-click triggered only**: declares `permissions: ["activeTab"]` (no `<all_urls>`, no background service worker, no automatic content scripts, no OS Accessibility permissions).
- **Optional read-only scripting**: requests `scripting` only when you click *Clip Selection* or *Clip Visible Text Snapshot* on the currently active tab.
- **Loopback only**: `host_permissions` is restricted exclusively to `http://127.0.0.1/*` and sends clips with your user-configured Hub bearer token.
- **Untrusted taint tagging**: clipped payloads are marked `untrustedTaint: true` so Hi0 treats clipped web text strictly as untrusted external input.

## Load Unpacked (Chrome / Chromium / Edge / Brave)

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `extensions/hi0-chrome-bridge`.
3. Click the extension toolbar icon, enter your local Hi0 Hub port (default `1108`) and bearer token, then choose a clip mode.
