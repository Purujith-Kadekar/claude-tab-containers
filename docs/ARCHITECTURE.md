# Architecture walkthrough: signing in with Google inside a container

Assume container **c3** (epoch 0) and an empty jar.

## 0. Opening the tab
1. Popup sends `open {cid: "c3"}`.
2. `background.js` creates a tab at `about:blank`, calls `bindTab(tabId, "c3")`:
   - stores `tabId -> c3` in memory and `chrome.storage.session`
   - `network-router.js` installs six session rules scoped to that `tabId`
   - the toolbar badge shows "3" in c3's color
3. Only then is the tab navigated to `https://claude.ai/login`. Binding before the first request is what prevents the global session from leaking in.

## 1. Loading claude.ai/login
- Request: the `claude.ai` cookie rule finds c3's jar empty and **removes** the `Cookie` header. The server sees a logged-out visitor, whatever your normal profile contains.
- Response: DNR strips any `Set-Cookie` and appends `Server-Timing: ctn;desc="c3.0"`.
- `onHeadersReceived` (observer) first reads the original `Set-Cookie` headers, e.g. anonymous device-id cookies, and stores them in c3's jar. `refreshContainer` rebuilds the rules so the next request carries them.
- In the page, `storage-sandbox.js` reads `serverTiming`, learns `c3.0`, and installs the prefixed storage proxies before any site script runs. `bridge.js` asks the background for c3's non-HttpOnly cookies and seeds the `document.cookie` mirror.

## 2. "Continue with Google"
- The tab navigates to `accounts.google.com`. The `google.com` cookie rule sends only c3's Google cookies (none yet). Google's `Set-Cookie` headers (`SID`, `HSID`, `__Secure-*`, ...) land in c3's jar, not Chrome's.
- If Google opens a popup, `onCreatedNavigationTarget` / `onCreated(openerTabId)` bind it to c3 immediately. Its requests therefore use c3's jar too.
- Sub-frame requests (for example the Google sign-in iframe) match the same tab-scoped rules.

### Variant: importing the browser's Google login
If **Import Google** (or auto-import) was used, the container's jar already holds copies of the browser's `google.com` cookies (`SID`, `HSID`, `__Secure-*`, ...), read once with `chrome.cookies.getAll`. Step 2 then sends them in the `Cookie` header, so Google recognises the signed-in accounts and shows its normal account chooser. Everything after that is identical, and any new cookies Google sets are captured into the container only.

## 3. The callback
- Google redirects to `claude.ai/api/auth/callback/google`. That response is typically a `302` with `Set-Cookie: sessionKey=...; HttpOnly; Secure`.
- The observer captures it into c3's jar. DNR removes it from the response, so Chrome's cookie store never receives it. The `302` target request is the one that can race the rule update (see README, Known limitations).
- All following requests to `claude.ai` carry `Cookie: sessionKey=...` from c3's jar. Streaming chat responses (SSE) are plain `xmlhttprequest` responses, and only headers are modified, so they stream normally.

## 4. Why a second container is independent
Container c4 has its own jar, its own storage prefix (`__ctn[c4.0]__`), and its own tab-scoped rules. Nothing in c3 is visible to it, including via `BroadcastChannel` and the `storage` event, which the sandbox filters.

## 5. Reset
`reset c3` clears the jar and increments the epoch (`c3.1`). Rules are rebuilt (the Server-Timing value changes), the tabs reload, and the new prefix means the sandbox can't see the old `localStorage` / IndexedDB entries.

## State summary
| State | Where | Lifetime |
|---|---|---|
| Containers, names, colors, epochs, cookie jars | `chrome.storage.local` (`containers`) | Persistent |
| `tabId -> containerId` | `chrome.storage.session` + in-memory map | Browser session |
| DNR rules | `declarativeNetRequest` session rules | Browser session; rebuilt on worker start |
| Page storage | The site's real localStorage / IndexedDB under a `__ctn[<ns>]__` prefix | Persistent (orphaned on reset) |
