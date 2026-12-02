<img src="assets/icon.svg" width="72" height="72" alt="">

# Roblox Web

A standalone Chromium app for **Roblox Web Play**: no address bar or tabs, WebGPU on, and a brand-new browser profile on every launch.

## Start

```bash
./start.sh
```

Needs Node.js 20+ and `unzip` (or `python3`). Linux x64.

## What happens on launch

1. **Chromium check.** It finds the current *Stable* Chromium release and downloads the matching official Chromium build into `./chromium/` if yours is older. Nothing is installed system-wide. If you're offline, it uses the copy already there.
2. **Fresh browser.** Chromium starts as an app window with a throwaway profile in `data/profile-*`, which is deleted when you quit (and on the next launch if anything was left behind).
3. **Launcher.** It asks for your `.ROBLOSECURITY` cookie and checks it with Roblox, then shows your display name, @username, avatar, Robux, Premium, friends, followers, join date and user ID. A saved cookie is re-checked every time; if it has expired, you're asked for a new one.
4. **Play.** Enter a Place ID (or paste a game link) and press **Play**. The cookie goes into the browser and the window opens `play.roblox.com` with a valid `wasmJoinId`.

Closing the window (X), pressing Ctrl+C in the terminal or killing the process stops everything: Chromium and all its helper processes, and the profile is wiped.

## Cookie storage

The cookie is saved in `data/session.enc` using AES-256-GCM. The key is derived with scrypt from this machine's `machine-id`, your OS username and this folder's path, so a copied file can't be decrypted somewhere else. If Roblox rotates the cookie while you play, the saved copy is updated. **Log Out** deletes the file.

## Notes

- Roblox only officially allows Web Play in Chrome on Windows, macOS and Android, so by default the app tells Roblox it's Chrome on Windows (user agent and client hints). Turn this off with `"spoofWindows": false` in `config.json`.
- Your account still has to have Web Play access from Roblox's rollout.
- **Window title and icon** are set by the app, not the site. A script injected into every page pins the title to `Roblox Web | <game>` and the favicon to the logo, which is embedded as a `data:` URL. On Linux, Chromium runs through X11/XWayland by default (`"linuxDisplay": "x11"`), because native-Wayland Chromium never gives its window an icon; on X11 the window icon is that favicon. Set `"linuxDisplay": "wayland"` for native Wayland if you don't care about the icon.
- **"To show your cursor, press Esc" notice:** Chromium has no switch to turn this off. It only shows it for a fresh mouse lock; when a page releases the mouse itself and grabs it again, Chromium does it silently. So when a game page opens, the app locks and releases the mouse once during the loading screen, and Roblox's right-click camera locks after that are silent. If you press Esc yourself, the notice can show once more.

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
start.sh            entry point
app/main.mjs        lifecycle, Chromium flags, DevTools pipe, launcher API
app/chromium.mjs    local Chromium download / update
app/vault.mjs       encrypted cookie storage
app/roblox.mjs      Roblox API calls + wasmJoinId
app/ui/             launcher page (served inside the app window)
assets/icon.svg     app logo (icon.png = the same logo, embedded as the window icon)
chromium/           downloaded Chromium (git-ignored)
data/               encrypted session, prefs, temporary profiles (git-ignored)
```
