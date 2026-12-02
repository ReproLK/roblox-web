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

`roblox://` with nothing after it, `roblox://navigation/...` and `launchmode:app` just open the app. If you aren't logged in yet, the launcher asks for your cookie first and then joins. Only one copy runs. A link clicked while the app is open goes to that window: if you're in a game, it leaves that game and joins the new one in the same window.

## What happens on launch

1. **Chromium check.** It finds the current *Stable* Chromium release and downloads the matching official Chromium build into `./chromium/` if yours is older. Nothing is installed system-wide. If you're offline, it uses the copy already there.
2. **Fresh browser.** Chromium starts as an app window with a throwaway profile in `data/profile-*`, which is deleted when you quit (and on the next launch if anything was left behind).
3. **Launcher.** It asks for your `.ROBLOSECURITY` cookie and checks it with Roblox, then shows your display name, @username, avatar, Robux, Premium, friends, followers, join date and user ID. A saved cookie is re-checked every time; if it has expired, you're asked for a new one.
4. **Play.** Enter a Place ID (or paste a game link) and press **Play**. The cookie goes into the browser and the window opens `play.roblox.com` with a valid `wasmJoinId`.

When started from the app menu, the log of the last run is in `data/roblox-web.log`. You can also start it from a terminal with `node app/main.mjs [link]`.

Closing the window (X), pressing Ctrl+C in the terminal or killing the process stops everything: Chromium and all its helper processes, and the profile is wiped.

## Cookie storage

The cookie is saved in `data/session.enc` using AES-256-GCM. The key is derived with scrypt from this machine's `machine-id`, your OS username and this folder's path, so a copied file can't be decrypted somewhere else. If Roblox rotates the cookie while you play, the saved copy is updated. **Log Out** deletes the file.

## Notes

- Roblox only officially allows Web Play in Chrome on Windows, macOS and Android, so by default the app tells Roblox it's Chrome on Windows (user agent and client hints). Turn this off with `"spoofWindows": false` in `config.json`.
- Your account still has to have Web Play access from Roblox's rollout.
- **Window title and icon** are set by the app, not the site. A script injected into every page pins the title to `Roblox Web | <game>` and the favicon to the logo, which is embedded as a `data:` URL. On Linux, Chromium runs through X11/XWayland by default (`"linuxDisplay": "x11"`), because native-Wayland Chromium never gives its window an icon; on X11 the window icon is that favicon. Set `"linuxDisplay": "wayland"` for native Wayland if you don't care about the icon.
- **"To show your cursor, press Esc" notice:** Chromium has no switch to turn this off. It shows the notice for 3.8 seconds whenever a page locks the mouse. It skips the notice when the page released the previous lock itself *and* the last notice in that tab stayed up the full 3.8 seconds. A right-click camera drag is usually shorter than that, so Roblox alone never qualifies. So on each game page the app locks the mouse during the loading screen, holds it until the notice times out, and then releases it. After that, Roblox's right-click locks are silent. If you press Esc, the next lock is held until the notice times out, which makes later locks silent again.

## config.json (optional)

```json
{
  "spoofWindows": true,
  "linuxDisplay": "x11",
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
app/main.mjs        lifecycle, Chromium flags, DevTools pipe, launcher API, single instance
app/uri.mjs         roblox:// / roblox-player: / roblox.com link parsing
app/desktop.mjs     app-menu entry + link-handler registration (used by the scripts)
app/chromium.mjs    local Chromium download / update
app/vault.mjs       encrypted cookie storage
app/roblox.mjs      Roblox API calls + wasmJoinId
app/ui/             launcher page (served inside the app window)
assets/icon.svg     app logo (icon.png = the same logo, embedded as the window icon)
chromium/           downloaded Chromium (git-ignored)
data/               encrypted session, prefs, logs, temporary profiles (git-ignored)
roblox-web.desktop  generated by install.sh (git-ignored)
```
