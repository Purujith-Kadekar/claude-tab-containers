# Claude Tab Containers

A zero-dependency, fully local **Manifest V3** extension for **Chrome and Brave** that gives each browser tab its own isolated session for `claude.ai`, including **"Continue with Google"** sign-in. Run up to nine separate Claude accounts side by side in one window without their session cookies overwriting each other.

- No build step, no npm packages, no remote code.
- Zero network calls from the extension itself (`connect-src 'none'` in its CSP).
- Everything is stored in `chrome.storage.local` on your machine.
- About 700 lines of plain JavaScript you can read in one sitting.

> **Fair use note.** This is a session-isolation tool, comparable to Firefox Multi-Account Containers. It's well suited to keeping, say, a work and a personal account separate. Using many free accounts to get around a service's usage limits may violate Anthropic's terms and could get those accounts restricted. Use it for what the terms allow.

---

## Contents
1. [Does it work on Brave and Chrome?](#does-it-work-on-brave-and-chrome)
2. [Install](#install)
3. [Usage](#usage)
4. [How it works](#how-it-works)
5. [Verify it works (first-run checklist)](#verify-it-works-first-run-checklist)
6. [Troubleshooting](#troubleshooting)
7. [Known limitations](#known-limitations)
8. [Privacy and auditing](#privacy-and-auditing)
9. [Permissions explained](#permissions-explained)
10. [Repository layout](#repository-layout)
11. [Development](#development)
12. [License](#license)

---

## Does it work on Brave and Chrome?

Yes, with the same code, and no Brave-specific changes are needed.

Brave is Chromium-based and ships the same Manifest V3 APIs this extension uses (`declarativeNetRequest`, `webRequest` observation, `webNavigation`, MAIN-world content scripts). The extension needs **Chromium 111 or newer**, which every current Chrome and Brave release satisfies. It also works in other Chromium browsers such as Edge, though that isn't the target.

**Status:** the code is syntax-checked (`scripts/check.sh`), but I have not been able to run it in a live browser. Treat the first run as a test and work through the [checklist](#verify-it-works-first-run-checklist). Reports from real Chrome and Brave versions are welcome.

### Brave-specific notes
Brave Shields and Brave's stricter privacy defaults can interfere with *any* Google sign-in, with or without this extension:

| Brave setting | Effect | What to do |
|---|---|---|
| Shields: "Block cross-site cookies" / third-party cookie blocking | Can break the Google One Tap iframe on claude.ai | Use the full-page **Continue with Google** button, or lower Shields for `claude.ai` and `accounts.google.com` |
| Shields: "Block fingerprinting" (Strict) | Rarely, can disturb Google's sign-in scripts | Set it to Standard for `accounts.google.com` if sign-in loops |
| "Forget me when I close this site" | Doesn't touch this extension's jar (it lives in extension storage), but it will clear the *page* storage of claude.ai | Leave it off for `claude.ai` if you want drafts to persist |
| Extensions in Private windows | Off by default | Not supported here; use normal windows |

Chrome needs no special settings.

---

## Install

The same steps work in both browsers.

1. **Get the code.** Clone this repo or unzip the release.
   ```bash
   git clone <your-repo-url> claude-tab-containers
   ```
2. **Open the extensions page**
   - Chrome: `chrome://extensions`
   - Brave: `brave://extensions`
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the **`extension/`** folder (the one containing `manifest.json`, not the repo root).
5. Pin the extension: puzzle-piece menu, then pin **Claude Tab Containers**.

Keep the folder in place. Chrome and Brave load unpacked extensions from where they are, so moving or deleting it removes the extension. After editing any file, click the reload icon on the extension card.

---

## Usage

1. Click the toolbar icon. You'll see nine containers ("Claude 1" to "Claude 9"), each with a color.
2. Press **Open new tab** on a container. A tab opens at `claude.ai/login` with a numbered, colored badge on the toolbar icon.
3. Sign in with **Continue with Google**. The Google popup or redirect stays inside the same container.
4. Repeat with another container and a different Google account.

Other controls:

| Control | What it does |
|---|---|
| Name field | Rename a container (up to 32 characters) |
| **Open new tab** | New tab bound to that container before its first request |
| **Use this tab** / **Unbind tab** | Bind the current tab to a container (it reloads), or remove the binding |
| **Import Google** | Copies this browser's signed-in Google accounts into the container (see below) |
| **Auto-import** checkbox | Does that automatically for every container the first time you open it |
| **Reset** (click twice) | Wipes that container's cookies and page storage and reloads its tabs |

### Using the Google accounts your browser is already signed into

By default a container is a blank slate, so Google shows a plain sign-in form. To get the same account chooser you see in a normal tab:

1. Make sure the accounts you want are signed into Google in your normal browser profile.
2. In the popup, tick **Auto-import this browser's Google accounts into new containers**, or press **Import Google** on a container that is already open.
3. Open the container and choose **Continue with Google**. The chooser lists your browser's accounts. Pick a different one in each container.

What this does: it reads your browser's `google.com` cookies (`chrome.cookies.getAll`, locally) and copies them into the container's jar. Claude's own session is still created per container, so picking account B in container 2 logs Claude in as B there only.

What to know before using it:

- **These are copies of the same Google sessions.** Signing out of Google in a normal tab or any container invalidates them on Google's side, so every copy stops working and you re-import. Switching accounts *inside* a container changes only that container.
- **Google may ask you to re-verify** if it ties sessions to a device, since newer Chrome versions can bind Google cookies to the device. If that happens, use the plain sign-in form once in that container instead.
- **Every container can see every imported account**, not just the one you picked. Use this for accounts you own, not on a shared computer.
- The copied cookies are stored unencrypted in extension storage, like the rest of the jar.
- The option is **off by default** and only ever copies cookies for `google.com`, never claude.ai.

Tabs opened *from* a container tab (links, `window.open`, Google OAuth popups) inherit its container automatically.

**After a browser restart:** cookies and containers persist, but tab bindings don't, because tab IDs change. Restored tabs are unbound, so open the popup and press **Use this tab** for each one.

---

## How it works

Browser cookies are global, so two accounts in one profile overwrite each other's `sessionKey`. This extension keeps its own cookie jar per container and swaps it in and out at the network layer.

```
 tab bound to container c3
        │
        ▼  outgoing request to *.claude.ai / *.google.com / ...
 declarativeNetRequest session rule (scoped by tabIds)
   └─ SET  Cookie: <container c3's cookies for that site>     (or REMOVE if jar is empty)
        │
        ▼  response
 webRequest.onHeadersReceived (observe only) ── parse Set-Cookie ──► container c3 jar (storage.local)
 declarativeNetRequest response rules
   ├─ REMOVE Set-Cookie            (global jar never sees it)
   └─ APPEND Server-Timing: ctn;desc="c3.0"   (tells the page its container)
        │
        ▼  page loads in the tab
 storage-sandbox.js (MAIN world, document_start, all frames)
   reads Server-Timing, then namespaces localStorage / sessionStorage /
   IndexedDB / BroadcastChannel / document.cookie with the prefix for c3
```

Key points:

- **Cookie jar per container** (`cookie-jar.js`): parses `Set-Cookie`, honors `Domain`, `Path`, `Max-Age` and `Expires`, and builds a `Cookie` header per site group (`claude.ai`, `anthropic.com`, `claudeusercontent.com`, `google.com`).
- **Rules per tab** (`network-router.js`): four cookie rules plus two response rules, with rule id = `tabId * 8 + slot`. Updates are serialized so ids never collide. Only headers are modified, so streaming (SSE) responses and Artifacts load normally.
- **Container discovery for page scripts:** a content script can't ask the background worker for data synchronously at `document_start`, so the container id rides in on the document's own response headers and is read from `performance.getEntriesByType('navigation')[0].serverTiming`.
- **`document.cookie`:** the sandbox keeps a mirror of the container's non-HttpOnly cookies. A small ISOLATED-world `bridge.js` seeds it from the jar and forwards page writes back, so a cookie set by page JavaScript reaches the next request.
- **OAuth inheritance** (`background.js`): `webNavigation.onCreatedNavigationTarget` and `tabs.onCreated` (`openerTabId`) bind new tabs and popups to their parent's container.
- **Reset** bumps a per-container *epoch* that is part of every storage prefix, so old page storage becomes unreachable immediately.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for a step-by-step walkthrough of a Google sign-in.

---

## Verify it works (first-run checklist)

Two behaviors depend on browser internals that I couldn't test in a live browser, so confirm them once:

1. **Isolation.** Open container 1 and sign in as account A. Open container 2: it should show the **logged-out** claude.ai page. Sign in as account B there. Reload container 1: it must still be account A.
2. **Normal tabs untouched.** Open claude.ai in an ordinary tab with no badge. It should behave as it always did, with no container cookies in it.
3. **Cookie capture.** After signing in, the popup should show a non-zero "cookies stored" count for that container.
4. **Page storage.** In container 1, set a draft message and don't send it. Container 2 shouldn't show it.
5. **Streaming.** Send a message in a container tab and confirm the reply streams normally. Open an Artifact and confirm it renders.

If check 1 fails (a new container opens already logged in), the browser isn't applying the `Cookie` header rewrite. See Troubleshooting.

---

## Troubleshooting

**A fresh container opens already logged in.**
The `Cookie` header rewrite isn't taking effect. Check that the extension is enabled with site access allowed (extension details, "Site access" set to "On all sites"), reload the extension, and make sure the tab shows a badge. If it still fails on a current Chrome or Brave, please open an issue with your browser version. DNR header modification of `cookie` is the assumption to examine.

**Sign-in completes but the container stays logged out, and the popup shows 0 cookies.**
The response-side capture may not be seeing headers once DNR has stripped them. Open `extension/network-router.js`, set
```js
export const STRIP_SET_COOKIE = false;
```
and reload the extension. Cookies are then captured from `webRequest` and deleted from the global jar about 500 ms later. Caveat: with this setting, that cleanup can log out a normal (non-container) claude.ai tab.

**After Google sign-in you land on a logged-out page, then it fixes itself or after a reload.**
This is the known redirect race: the cookie from the OAuth callback is stored asynchronously, and the very next redirected request can leave before it's registered. Reload once.

**The Google popup shows the wrong account or a chooser with your other accounts.**
The popup's first request left before its container binding was registered. Close it and click **Continue with Google** again; prefer the full-page redirect flow.

**Google sign-in loops in Brave.**
See the [Brave notes](#brave-specific-notes).

**Imported Google accounts stop working or Google asks you to sign in again.**
The session was probably ended elsewhere (a sign-out, a password change, or Google's device checks). Sign in again in your normal tab and press **Import Google** on the container.

**Tabs lost their badge after restarting the browser.**
Expected; bindings are per session. Use **Use this tab**.

**Where to look for errors.**
`chrome://extensions` (or `brave://extensions`), then **service worker** on the extension card opens the background worker's DevTools console.

---

## Known limitations

- **Redirect race** (see above): one reload may be needed after a sign-in.
- **Shared by all containers:** the HTTP cache, service workers, Cache Storage and storage inside Web Workers. These aren't namespaced.
- **Sites covered:** only `claude.ai`, `anthropic.com`, `claudeusercontent.com` and `google.com`. Cookies for `google.<country>` domains and `youtube.com` are ignored, so some Google cookie-sync steps may behave unusually.
- **Cookie matching is by site group,** not exact host and path. Within one container, a cookie for one subdomain can be sent to a sibling subdomain of the same site group.
- **Name collisions:** if a site group has two cookies with the same name and different paths, only the most specific path is sent.
- **Nine fixed containers.** Change `NUM_CONTAINERS` in `cookie-jar.js` to alter that (delete the `containers` key in extension storage to re-seed).
- **Orphaned data:** reset makes old page storage unreachable but doesn't physically delete it. Clear site data for `claude.ai` if you want the disk space back.
- **Normal windows only;** no incognito support.

---

## Privacy and auditing

The extension never talks to a server. You can verify that yourself:

- **Extension CSP** (`manifest.json`): `connect-src 'none'; script-src 'self'; object-src 'none'`.
- **Static audit:** `scripts/check.sh` fails if any file contains `fetch(`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`, `importScripts`, `eval(` or `new Function`. The only hard-coded URLs are `https://claude.ai/login` (the tab opened by **Open new tab**) and the cookie-purge URL built from a cookie's own domain, which is used only if `STRIP_SET_COOKIE` is `false`.
- **Data at rest:** cookies, including your session tokens, are stored **unencrypted** in `chrome.storage.local` inside your browser profile, the same trust level as Chrome's own cookie store. Anyone with access to your OS user account and profile folder could read them. Don't use this on a shared account.
- **The page world:** `storage-sandbox.js` runs in the page's JavaScript world and `bridge.js` posts `document.cookie` data over `window.postMessage`. Only non-HttpOnly cookies, which the page can already read, cross that boundary. HttpOnly cookies such as `sessionKey` never leave the background worker.

---

## Permissions explained

| Permission | Why |
|---|---|
| `declarativeNetRequest`, `declarativeNetRequestWithHostAccess` | Rewrite `Cookie` / `Set-Cookie` / `Server-Timing` headers per tab |
| `webRequest` | **Observe** (never block) responses to read `Set-Cookie`, including on redirects |
| `cookies` | Reads your browser's Google cookies when you use **Import Google**; also removes captured cookies from the global jar if `STRIP_SET_COOKIE = false` |
| `tabs`, `webNavigation` | Track tab ownership, inherit containers for popups and new tabs, set per-tab badges |
| `storage` | Persist containers (`local`) and tab bindings (`session`) |
| `scripting` | Declared as requested; currently unused (content scripts are declared statically) |
| Host access to `*.claude.ai`, `*.anthropic.com`, `*.claudeusercontent.com`, `*.google.com` | Needed for all of the above; nothing else is touched |

---

## Repository layout

```
claude-tab-containers/
├── README.md
├── LICENSE                  MIT
├── .gitignore
├── docs/
│   └── ARCHITECTURE.md      step-by-step flow of a Google sign-in
├── scripts/
│   ├── check.sh             syntax check + network-code audit
│   └── package.sh           builds dist/claude-tab-containers-<version>.zip
└── extension/               <- load THIS folder in the browser
    ├── manifest.json
    ├── background.js        tab bookkeeping, Set-Cookie capture, popup API
    ├── network-router.js    all declarativeNetRequest rules
    ├── cookie-jar.js        per-container jar, parser, header builder
    ├── storage-sandbox.js   MAIN-world storage / cookie namespacing
    ├── bridge.js            ISOLATED-world document.cookie relay
    ├── popup.html / .css / .js
    └── icons/               16, 32, 48, 128 px
```

---

## Development

```bash
bash scripts/check.sh      # syntax + audit (needs node and python3)
bash scripts/package.sh    # zip of extension/ into dist/
```

There is nothing to install or compile. Edit a file, then press the reload icon on the extension card. Content scripts only pick up changes on pages loaded after the reload.

Ideas for contributions: exact host and path cookie matching, a "bind restored tabs" shortcut, support for more containers, and a diagnostics panel showing which rules are active for the current tab.

---

## License

MIT. See [LICENSE](LICENSE). Not affiliated with or endorsed by Anthropic or Google.
