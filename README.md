<img src="assets/icon.svg" width="72" height="72" alt="">

# Roblox Web

A standalone Chromium app for **Roblox Web Play**: no address bar or tabs, WebGPU on, and a brand-new browser profile on every launch.

## Install

```bash
./install.sh
```

Needs Node.js 20+ and `unzip` (or `python3`). Linux x64.

The installer downloads Chromium into `./chromium/`, adds **Roblox Web** to your app menu (under Games), and makes it the handler for Roblox links. Then open it from the menu, or click a Roblox link.

Everything stays in this folder. Outside it, only two things change, both in the places Linux desktops read app registrations from:

- `~/.local/share/applications/roblox-web.desktop`, a symlink to `./roblox-web.desktop`
- `~/.config/mimeapps.list`, which gets `x-scheme-handler/roblox` and `x-scheme-handler/roblox-player` lines

## Uninstall

```bash
./uninstall.sh        # asks first; add -y to skip the question
```

This stops the app if it's running and removes the app-menu entry and the link handler. If another app (such as Sober) handled Roblox links before, it's restored. It also deletes `chromium/` and `data/` (your saved login, preferences and logs). The source files stay; delete the folder if you don't need them.

## Roblox links

Roblox Web handles the same links as the Roblox app and passes them to the web player:

| Link | Example |
|---|---|
| Deep link | `roblox://placeId=1818&launchData=...` |
| App deep link | `roblox://experiences/start?placeId=1818&gameInstanceId=<jobId>` |
| Join / follow a user | `roblox://userId=156` |
| Private server | `roblox://experiences/start?placeId=1818&linkCode=<code>` (or `accessCode`) |
| Website "Play" button | `roblox-player:1+launchmode:play+gameinfo:...+placelauncherurl:...` (RequestGame, RequestGameJob, RequestPrivateGame, RequestFollowUser) |
| Pasted game link | `https://www.roblox.com/games/1818/...` or `.../games/start?placeId=1818` |

`roblox://` with nothing after it, `roblox://navigation/...` and `launchmode:app` just open the app. If you aren't logged in yet, the launcher asks for your cookie first and then joins. Only one copy runs. Opening Roblox Web again brings the existing window to the front. A link clicked while it's open goes to that window: if you're in a game, it leaves that game and joins the new one. The app claims this the moment it starts, before the Chromium update check, so even a launch during a Chromium download can't open a second copy.

## What happens on launch

1. **Chromium check.** It finds the current *Stable* Chromium release and downloads the matching official Chromium build into `./chromium/` if yours is older. Nothing is installed system-wide. If you're offline, it uses the copy already there.
2. **Fresh browser.** Chromium starts as an app window with a throwaway profile in `data/profile-*`, which is deleted when you quit (and on the next launch if anything was left behind).
3. **Launcher.** It asks for your `.ROBLOSECURITY` cookie and checks it with Roblox, then shows your display name, @username, avatar, Robux, Premium, friends, followers, join date and user ID. A saved cookie is re-checked every time; if it has expired, you're asked for a new one.
4. **Play.** Enter a Place ID (or paste a game link) and press **Play**. The cookie goes into the browser and the window opens `play.roblox.com` with a valid `wasmJoinId`.

When started from the app menu, the log of the last run is in `data/roblox-web.log`. You can also start it from a terminal with `node app/main.mjs [link]`.

Closing the window (X), pressing Ctrl+C in the terminal or killing the process stops everything: Chromium and all its helper processes, and the browser data is wiped.

## Fresh browser every launch

Chromium runs with a throwaway profile in `data/profile-*`, and its scratch files (shared-memory fallbacks, the process-singleton socket, crash dumps) go in a private temp dir under the system runtime dir (`$XDG_RUNTIME_DIR/rbxw-*`), pointed at with `TMPDIR`. On exit both are deleted; if a previous run crashed, the leftovers are removed on the next launch. So cookies, cache and history never carry over between sessions — only your encrypted login, preferences, and saved Roblox settings in `data/` persist (see below).

## Settings carry-over

Because the profile is wiped each launch, the launcher also saves and restores the `localStorage` that `play.roblox.com` keeps, to `data/roblox-storage.json`, the same way the cookie is restored into the fresh profile. Volatile keys (the tab lock, crash markers, device probe) are filtered out so a stale one never carries over, and restored values never overwrite anything the live session already changed.

Note: Roblox's own web client currently keeps truly-local toggles like **Volume** only in the engine's in-memory filesystem (a known Web Play beta limitation), so those are discarded by Roblox at the end of every session on every platform and can't be restored from storage. Account-tied settings such as **Game Language** and **Chat Translation** are stored on your Roblox account and already persist through your login. The carry-over covers everything Roblox keeps in browser storage today, and will pick up in-game settings automatically once Roblox stores them there.

## Cookie storage

The cookie is saved in `data/session.enc` using AES-256-GCM. The key is derived with scrypt from this machine's `machine-id`, your OS username and this folder's path, so a copied file can't be decrypted somewhere else. On launch the cookie is put into the browser; the launcher then checks it with Roblox. If Roblox rotates the cookie while you play, the new value (set by Roblox's own servers in the browser) is saved. **Log Out** deletes the file.

## Looking like ordinary Chrome

Every Roblox API call — checking the cookie, reading your profile, looking up a game — is made by the launcher page *inside* Chromium, with the same origin, TLS and headers as Roblox's own play page. Node only holds the cookie, injects it, and starts games; it never talks to Roblox directly, and your cookie never leaves the browser's own requests.

To Roblox the window looks like a normal Google Chrome tab on Windows:
- The User-Agent, `navigator.userAgent`/`platform`, `navigator.userAgentData` (low and high entropy) and the `Sec-CH-UA-*` headers all say Chrome on Windows, in pages, iframes and workers. The brand list is built with Chromium's own algorithm for a Chrome build of this version, so the GREASE brand and ordering match real Chrome.
- `navigator.webdriver` is `false` (via `--disable-blink-features=AutomationControlled`), and no automation or unusual feature flags are exposed — WebGPU runs without experimental extensions, `SharedArrayBuffer` comes from Roblox's own cross-origin isolation rather than a flag, and the DevTools channel uses a pipe (not a visible debugging port).
- `navigator.platform` inside Web Workers is forced to `Win32` by a Chromium byte-patch (it's a compile-time constant on Linux that can't be set through DevTools; see the `workerPlatform` patch (`spoofWindows`) in `app/patch.mjs`).

Residual tell: the WebGL/WebGPU GPU renderer string still reflects the real Linux/Vulkan driver, which a site that deeply fingerprints the GPU could notice. Roblox gates Web Play on the User-Agent/OS, not the GPU string, so this doesn't affect access. Turn all of this off with `"spoofWindows": false`.

## Notes

- Roblox only officially allows Web Play in Chrome on Windows, macOS and Android, so by default the app presents as Chrome on Windows (see *Looking like ordinary Chrome* above).
- Your account still has to have Web Play access from Roblox's rollout.
- **Full speed in the background.** Chromium normally slows down pages that are minimized, unfocused or covered. The app turns that off (`--disable-renderer-backgrounding`, `--disable-backgrounding-occluded-windows`, `--disable-background-timer-throttling`), so the game keeps running smoothly on a second monitor or behind other windows. Set `"keepRunningInBackground": false` to go back to Chromium's default.
- **No background traffic.** Chromium only talks to Roblox: there's no spellcheck dictionary download, no time requests to Google, no Google "AI mode" check and no warm-up connection to the default search engine. Those are turned off with feature flags plus settings written into each fresh profile (spellcheck off, "Preload pages" off). As a safety net, Chromium's own download/update/telemetry hosts can't be looked up at all (`--host-resolver-rules`). Roblox's pages are unaffected. The only other request the app makes is its own Chromium update check, from Node, not the browser.
- **Lighter memory use.** The back-forward cache is off (the app has no Back button, so an old 2–3 GB game page is never kept in memory after you switch games), and so is Chromium's idle pre-started "spare" page process.
- **WebGPU is required.** On launch the app checks for a working hardware WebGPU adapter. If WebGPU is missing, returns no adapter, or only a software renderer (SwiftShader/llvmpipe) is available, the launcher shows a full-screen error that can't be dismissed and won't continue — update your GPU drivers (and on Linux make sure Vulkan works), then start it again. Every game join always includes a valid `wasmJoinId`.
- **Window title and icon** are set by the app, not by changing Roblox's pages. On X11 (the default) a small built-in X11 client (`app/x11.mjs`) sets the window title (`Roblox Web | <game>`) and the icon at 16–128 px, and puts them back whenever Chromium overwrites them — so Roblox's own pages are never touched. Chromium runs through X11/XWayland by default (`"linuxDisplay": "x11"`) because native-Wayland Chromium gives its window no icon at all; under `"linuxDisplay": "wayland"` only the title is set (via a tiny title-only page script) and the icon is left to the desktop.
- **Chromium patches.** No setting turns off Chromium's own notices or its Esc handling, so the app patches the downloaded Chromium (`app/patch.mjs`). Each patch changes a few bytes and has its own option in `config.json`:
  - `patchPointerLockNotice`: no "To show your cursor, press Esc" notice when Roblox locks the mouse (on every right-click). One byte in `PointerLockController::LockPointer` turns the "locked, show notice" state into Chromium's existing "silent lock" state.
  - `patchFullscreenNotice`: no "Press Esc to exit full screen" or any other fullscreen notice. `ExclusiveAccessManager::GetExclusiveAccessExitBubbleType` always answers "no notice". Entering and leaving fullscreen work as normal.
  - `patchEscapeKey`: Esc goes to the game, so Roblox's Esc menu works in fullscreen. `ExclusiveAccessManager::HandleUserKeyEvent` no longer uses Esc to leave fullscreen or release the mouse. Leave fullscreen from Roblox's settings or with F11; Alt+Tab releases the mouse.

  The patcher finds each function by name, using the symbol table that Chromium's snapshot builds include. It only patches when the code looks exactly as expected, and it runs again after every Chromium update. If a future build doesn't match, that patch is skipped, Chromium keeps its normal behaviour for it, and the log says so. Setting an option to `false` undoes that patch.

## Launcher tabs

- **Play:** log in, look up a game, and join it.
- **Settings:** edit the app's options (identity, display backend, window size, Chromium patches, performance, extra Chromium flags). They're saved to `config.json` and apply the next time Roblox Web starts; **Save & restart** relaunches it straight away. Values are checked before saving, and only settings that differ from the defaults are written.
- **Fast Flags:** override the web player's Fast Flags. The list and default values are loaded live from Roblox (`clientsettingscdn.roblox.com`, the same `…WebClientApp` list the web player uses). Search by name or value, flip true/false flags with a switch, edit numbers and strings inline, or add a flag by name. Overrides are saved to `data/fflags.json` and merged into Roblox's flag response the next time you join a game. **Reset** on a flag goes back to Roblox's value.

The bar at the bottom shows debugging info: the Chromium version and revision, display backend, WebGPU adapter, how many Chromium patches are active (hover for the list), the identity shown to Roblox, the number of Fast Flag overrides, the OS and RAM (hover for the CPU), and the app version, Node version and process ID (hover for the current profile).

## config.json (optional)

```json
{
  "spoofWindows": true,
  "linuxDisplay": "x11",
  "patchPointerLockNotice": true,
  "patchFullscreenNotice": true,
  "patchEscapeKey": true,
  "enableUnsafeWebGpu": false,
  "keepRunningInBackground": true,
  "windowWidth": 1440,
  "windowHeight": 900,
  "extraChromiumFlags": []
}
```

Set `RBXWEB_DEBUG=1` to see Chromium's logs and the DevTools traffic.

## Layout

```
install.sh          register the app + download Chromium
uninstall.sh        undo everything install.sh did, delete downloads and data
app/main.mjs        lifecycle, DevTools pipe, launcher API, single instance, data wiping
app/uri.mjs         roblox:// / roblox-player: / roblox.com link parsing
app/desktop.mjs     app-menu entry + link-handler registration (used by the scripts)
app/patch.mjs       Chromium patches (pointer-lock notice, fullscreen notice, Esc key)
app/x11.mjs         sharp window icon + raising the window (minimal X11 client)
app/chromium.mjs    local Chromium download / update
app/vault.mjs       encrypted cookie storage
app/browser.mjs     Chromium command line + the "Chrome on Windows" identity
app/roblox.mjs      cookie normalising + wasmJoinId join-link builder
app/ui/             launcher page (served inside the app window)
assets/icon.svg     app logo (icon.png = the same logo, embedded as the window icon)
chromium/           downloaded Chromium (git-ignored)
data/               encrypted session, prefs, logs, temporary profiles (git-ignored)
roblox-web.desktop  generated by install.sh (git-ignored)
```
