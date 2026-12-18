<p align="center"><img src="assets/icon.svg" width="96" height="96" alt=""></p>

<h1 align="center">Roblox Web</h1>

<p align="center">Play Roblox on Linux through <b>Roblox Web Play</b>, in a standalone app window.</p>

Roblox Web runs Roblox's official web player in its own copy of Chromium. You get an app window with no address bar or tabs, WebGPU on, and a brand-new browser profile on every launch. It has a launcher in the style of roblox.com, keeps you logged in, and opens `roblox://` links like the Roblox app does.

## Features

- **Standalone app.** It has its own window, title (`Roblox Web | <game>`), icon and app-menu entry. Only one copy runs at a time.
- **Launcher.** Log in once, see your profile, then join any game by Place ID or link. It keeps a list of recently played games. Leaving a game takes you back to the launcher.
- **Roblox links.** Clicking Play on roblox.com, joining a friend, private servers and `roblox://` deep links all open in Roblox Web.
- **Fresh browser every time.** Cookies, cache and history are wiped when you quit. Only your encrypted login, your app settings and Roblox's saved settings are kept.
- **Plays well in fullscreen.** There's no "press Esc" notice, and Esc opens Roblox's menu instead of leaving fullscreen.
- **Full speed in the background.** The game isn't slowed down when the window is unfocused, covered or on another monitor.
- **No extra network traffic.** The browser only talks to Roblox. The app's own Chromium update check is the only other request.
- **Fast Flags.** Search Roblox's live flag list and override any flag from the launcher.
- **Self-contained.** It has its own Chromium, kept up to date automatically, and doesn't install anything system-wide.

## Requirements

- Linux x86_64
- Node.js 20 or newer
- `unzip` or `python3` (to unpack Chromium)
- A GPU with working WebGPU, which on Linux means working Vulkan drivers
- A Roblox account with Web Play access (Roblox is rolling it out gradually)

## Install

```bash
git clone https://github.com/ReproLK/roblox-web.git
cd roblox-web
./install.sh
```

The installer downloads Chromium into `./chromium/`, adds **Roblox Web** to your app menu (under Games), and makes it the handler for Roblox links. After that, open it from the app menu or click Play on any game on roblox.com.

You can also run it from a terminal:

```bash
node app/main.mjs                  # open the launcher
node app/main.mjs 'roblox://...'   # open a Roblox link
```

## Uninstall

```bash
./uninstall.sh        # asks first; add -y to skip the question
```

This stops the app and removes the app-menu entry and the link handler. If another app (such as Sober) handled Roblox links before, that app gets them back. It also deletes `chromium/` and `data/`, which hold your saved login, settings and logs. The source files stay; delete the folder too if you don't need them.

## Using it

### First launch

Paste your `.ROBLOSECURITY` cookie into the launcher. To find it, log in at roblox.com in your normal browser, open DevTools (F12) → **Application** → **Cookies** → `https://www.roblox.com`, and copy the `.ROBLOSECURITY` value. The launcher checks the cookie with Roblox and shows your display name, username, avatar, Robux, Premium, friends, followers, join date and user ID.

The cookie is saved encrypted and checked again on every launch. If it has expired, the launcher asks for a new one. **Log Out** deletes it.

### Launcher tabs

| Tab | What it does |
|---|---|
| **Play** | Enter a Place ID or paste a game link, check the preview, and press **Play**. Games you join show up under *Recently played*. |
| **Settings** | Change the app's options: identity, display backend, window size, Chromium patches, performance and extra Chromium flags. Changes are saved to `config.json` and apply on the next start; **Save & restart** applies them straight away. |
| **Fast Flags** | Override the web player's Fast Flags. Default values are loaded live from Roblox. Search by name or value, flip on/off flags with a switch, edit numbers and text inline, or add a flag by name. Overrides apply the next time you join a game, and **Reset** puts a flag back to Roblox's value. |

The bar at the bottom of the launcher shows debugging info:

- the Chromium version, display backend and WebGPU adapter
- the active Chromium patches and the identity shown to Roblox
- the number of Fast Flag overrides
- the OS, RAM and CPU
- the app version, Node version and process ID

Hover over an item for more detail.

### Roblox links

| Link | Example |
|---|---|
| Website **Play** button | `roblox-player:1+launchmode:play+gameinfo:...+placelauncherurl:...` |
| Deep link | `roblox://placeId=1818&launchData=...` |
| App deep link | `roblox://experiences/start?placeId=1818&gameInstanceId=<jobId>` |
| Join a friend | `roblox://userId=156` |
| Private server | `roblox://experiences/start?placeId=1818&linkCode=<code>` (or `accessCode`) |
| Game page | `https://www.roblox.com/games/1818/...` |

A plain `roblox://`, `roblox://navigation/...` or `launchmode:app` link just opens the app. If you aren't logged in yet, the app asks for your cookie first and then joins.

If Roblox Web is already open, opening it again brings its window to the front. A link goes to the open window and switches it to the new game.

### Fullscreen and the mouse

- Press **F11** (or use Roblox's settings) to enter or leave fullscreen.
- **Esc** always goes to the game, so Roblox's Esc menu works in fullscreen.
- **Alt+Tab** releases the mouse.

## Privacy and your data

### What's kept

Everything is kept in the app folder, and all of it is git-ignored:

| File | What's in it |
|---|---|
| `data/session.enc` | Your cookie, encrypted with AES-256-GCM. The key is derived from this machine's `machine-id`, your username and the folder's path, so a copied file can't be decrypted anywhere else. |
| `data/roblox-storage.json` | Settings that Roblox's web player keeps in browser storage, restored into each fresh profile. |
| `data/fflags.json` | Your Fast Flag overrides. |
| `data/prefs.json` | Recently played games. |
| `data/roblox-web.log` | The log of the last run (when started from the app menu). |
| `config.json` | App settings that differ from the defaults. |

If Roblox renews your cookie while you play, the new one is saved.

Roblox's web player currently keeps some in-game settings, such as **Volume**, only in memory, so they reset every session no matter which browser you use. Settings tied to your account, such as language, persist through your login.

### What's wiped

Each launch gets a throwaway Chromium profile (`data/profile-*`) and a private temp folder (`$XDG_RUNTIME_DIR/rbxw-*`). Both are deleted when you quit, and anything left behind by a crash is deleted on the next launch.

Closing the window, pressing Ctrl+C or killing the process stops Chromium and all of its helper processes.

### Network

- **Your cookie and Roblox.** Your cookie is only sent to Roblox, in the browser's own requests. Every Roblox request (checking your login, loading your profile, looking up games) is made from inside Chromium. Node never contacts Roblox itself.
- **Chromium's own traffic.** Chromium's background requests are turned off:
  - spellcheck dictionary downloads
  - network time requests
  - Google's "AI mode" check
  - search-engine preconnects
  - translate, optimisation hints and autofill

  As a safety net, Chromium's update and telemetry hosts can't be looked up at all.
- **The update check.** Apart from Roblox, the only request is the app's own check for a new Chromium release.

### Outside the folder

`install.sh` changes only two things outside the folder, both where Linux desktops look for app registrations:

- `~/.local/share/applications/roblox-web.desktop`, a symlink to `./roblox-web.desktop`
- `~/.config/mimeapps.list`, which gets the `x-scheme-handler/roblox` and `x-scheme-handler/roblox-player` lines

`uninstall.sh` removes both.

## How it works

### Chromium

On every start the app looks up the current **Stable** Chromium release and checks that `./chromium/` has the official Chromium build for it.

- **When an update is available,** the app still opens straight away on the build it has. The launcher shows an **Updating Chromium** screen with a progress bar while the new build downloads, then the app restarts into it. **Continue without updating** lets you play now; the new build is then used from the next launch.
- **If the update check fails** (for example, you're offline or Google's release service doesn't answer), the app uses the build it already has. It never swaps in an unreleased Chromium.
- **On the very first start without any Chromium,** there's no window to show progress in yet, so a desktop notification says Chromium is downloading.

Chromium starts as an app window (`--app`) and is controlled over a DevTools pipe; no debugging port is opened.

The launcher is served inside that window at `play.roblox.com/__rbxweb/`. That address only works for the launcher; Roblox's own pages get a normal 404 there.

### Looking like Chrome on Windows

Roblox only offers Web Play in Chrome on Windows, macOS and Android, so the app presents itself as Google Chrome on Windows:

- **User-Agent and client hints.** Every identity value reports Chrome on Windows: the User-Agent header, `navigator.userAgent`, `navigator.platform`, `navigator.userAgentData` and the `Sec-CH-UA-*` headers. This holds in pages, iframes and workers. The brand list is generated with Chromium's own algorithm, so it matches real Chrome for that version.
- **No automation signs.** `navigator.webdriver` is `false`. Web pages can't see any automation or experimental flag.
- **Workers.** A Chromium patch makes `navigator.platform` inside Web Workers say `Win32`.

The GPU name that WebGL and WebGPU report is still the real Linux driver. Roblox doesn't use it to decide who can play.

Turn the identity off with `"spoofWindows": false`.

### Chromium patches

No Chromium setting removes its on-screen notices or changes what Esc does, so the app patches a few bytes in the downloaded Chromium (`app/patch.mjs`). Each patch has its own option:

| Option | Effect |
|---|---|
| `patchPointerLockNotice` | No "To show your cursor, press Esc" notice when Roblox locks the mouse. |
| `patchFullscreenNotice` | No "Press Esc to exit full screen" notice. |
| `patchEscapeKey` | Esc goes to the game instead of leaving fullscreen or releasing the mouse. |
| `spoofWindows` | Also patches `navigator.platform` in Web Workers to `Win32`. |

How patching works:

- The patcher finds each function by name in the symbol table that official Chromium snapshot builds include.
- It patches a function only if the code is exactly what it expects, and it runs again after every Chromium update.
- If a new build doesn't match, that patch is skipped, Chromium keeps its normal behaviour, and the log says so.
- Turning an option off undoes its patch.

### Window title and icon

On X11, which is the default and also works under Wayland through XWayland, a small built-in X11 client sets the window title and a sharp icon. It sets them again whenever Chromium overwrites them, so Roblox's pages are never changed.

Native Wayland Chromium (`"linuxDisplay": "wayland"`) can't show a window icon, so in that mode only the title is set.

### Performance

- **Background throttling is off.** These flags keep the game at full speed when the window isn't in front:
  - `--disable-renderer-backgrounding`
  - `--disable-backgrounding-occluded-windows`
  - `--disable-background-timer-throttling`
- **Memory.** The back-forward cache is off, so an old game page (2–3 GB) is never kept in memory after you switch games. Chromium's idle "spare" page process is off too.
- **GPU.** The GPU blocklist is ignored, GPU rasterization and zero-copy are on, and on X11 Chromium uses Vulkan.

### WebGPU

The launcher checks for a hardware WebGPU adapter before anything else. If there's none, or only a software renderer (SwiftShader or llvmpipe) is available, it shows a full-screen error that can't be dismissed. Every game join includes a valid `wasmJoinId`.

## config.json

You can change every option from the **Settings** tab, or by editing `config.json` in the app folder. The file is optional and only needs the settings you change. These are the defaults:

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

| Option | Meaning |
|---|---|
| `spoofWindows` | Present as Chrome on Windows (see above). |
| `linuxDisplay` | `x11` (X11/XWayland, with icon and title) or `wayland` (native Wayland). |
| `patchPointerLockNotice`, `patchFullscreenNotice`, `patchEscapeKey` | The Chromium patches (see above). |
| `enableUnsafeWebGpu` | Expose experimental WebGPU features. Not needed, and visible to pages. |
| `keepRunningInBackground` | Full speed when the window is in the background. |
| `windowWidth`, `windowHeight` | Starting window size. |
| `extraChromiumFlags` | Extra Chromium command-line flags, each starting with `--`. |

## Troubleshooting

- **"WebGPU is required".** Update your GPU drivers and make sure Vulkan works (`vulkaninfo --summary`). The bottom bar of the launcher shows which adapter Chromium found.
- **The app won't start, or does nothing.** Look at `data/roblox-web.log`, or run `node app/main.mjs` in a terminal. Set `RBXWEB_DEBUG=1` to also see Chromium's logs and the DevTools traffic.
- **No window icon.** Use `"linuxDisplay": "x11"`, the default.
- **Roblox says Web Play isn't available.** Your account may not be in Roblox's rollout yet.

## Project layout

```
install.sh          register the app and download Chromium
uninstall.sh        undo install.sh, delete downloads and data
app/main.mjs        lifecycle, launcher API, single instance, data wiping
app/cdp.mjs         DevTools protocol client over the pipe
app/chromium.mjs    Chromium download and update
app/browser.mjs     Chromium command line and the Chrome-on-Windows identity
app/patch.mjs       Chromium patches
app/x11.mjs         window title and icon (minimal X11 client)
app/uri.mjs         roblox:// / roblox-player: / roblox.com link parsing
app/roblox.mjs      cookie normalising and the join-link builder
app/vault.mjs       encrypted cookie storage
app/desktop.mjs     app-menu entry and link-handler registration
app/ui/             the launcher page
assets/             app logo (SVG and PNG)
chromium/           downloaded Chromium (git-ignored)
data/               login, settings, logs and temporary profiles (git-ignored)
```
