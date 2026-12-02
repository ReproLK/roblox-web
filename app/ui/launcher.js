(() => {
  const $ = (id) => document.getElementById(id);
  const api = async (route, body) => {
    const r = await fetch(`/__rbxweb/api/${route}`, body === undefined
      ? { cache: 'no-store' }
      : { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return r.json();
  };
  const fmt = (n) => (typeof n === 'number' ? n.toLocaleString() : '–');
  const short = (n) => {
    if (typeof n !== 'number') return '–';
    if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(n);
  };

  // ---------------- Roblox API (called from this page, exactly like Roblox's own play page does)
  const rbx = async (url) => {
    const r = await fetch(url, { credentials: 'include' });
    let body = null;
    try { body = await r.json(); } catch {}
    return { status: r.status, ok: r.ok, body };
  };
  const get = (url) => rbx(url).then((r) => (r.ok ? r.body : null)).catch(() => null);

  /** { status: 'valid'|'invalid'|'error', user?, message? } for the cookie currently in the browser. */
  async function loadUser() {
    let auth;
    try { auth = await rbx('https://users.roblox.com/v1/users/authenticated'); }
    catch { return { status: 'error', message: "Couldn't reach Roblox." }; }
    if (auth.status === 401 || auth.status === 403) return { status: 'invalid' };
    if (!auth.ok || typeof auth.body?.id !== 'number') return { status: 'error', message: `Roblox returned HTTP ${auth.status}.` };
    const { id, name, displayName } = auth.body;
    const [profile, headshot, currency, premium, friends, followers] = await Promise.all([
      get(`https://users.roblox.com/v1/users/${id}`),
      get(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${id}&size=150x150&format=Png&isCircular=false`),
      get(`https://economy.roblox.com/v1/users/${id}/currency`),
      get(`https://premiumfeatures.roblox.com/v1/users/${id}/validate-membership`),
      get(`https://friends.roblox.com/v1/users/${id}/friends/count`),
      get(`https://friends.roblox.com/v1/users/${id}/followers/count`),
    ]);
    return {
      status: 'valid',
      user: {
        id, name, displayName,
        created: profile?.created ?? null,
        verified: !!profile?.hasVerifiedBadge,
        headshot: headshot?.data?.[0]?.imageUrl ?? null,
        robux: typeof currency?.robux === 'number' ? currency.robux : null,
        premium: premium === true,
        friends: friends?.count ?? null,
        followers: followers?.count ?? null,
      },
    };
  }

  async function loadPlace(placeId) {
    let universeId = null, name = null, creator = null, verified = false, playable = true, reason = null;
    const details = await get(`https://games.roblox.com/v1/games/multiget-place-details?placeIds=${placeId}`);
    const d = Array.isArray(details) ? details[0] : null;
    if (d) {
      ({ universeId, name } = d);
      creator = d.builder; verified = !!d.hasVerifiedBadge; playable = d.isPlayable !== false;
      reason = d.reasonProhibited && d.reasonProhibited !== 'None' ? d.reasonProhibited : null;
    } else {
      universeId = (await get(`https://apis.roblox.com/universes/v1/places/${placeId}/universe`))?.universeId ?? null;
    }
    if (!universeId) return null;
    const [games, icon, thumb] = await Promise.all([
      get(`https://games.roblox.com/v1/games?universeIds=${universeId}`),
      get(`https://thumbnails.roblox.com/v1/games/icons?universeIds=${universeId}&size=256x256&format=Png&isCircular=false`),
      get(`https://thumbnails.roblox.com/v1/games/multiget/thumbnails?universeIds=${universeId}&countPerUniverse=1&size=768x432&format=Png&isCircular=false`),
    ]);
    const g = games?.data?.[0];
    return {
      placeId: String(placeId), universeId,
      name: name ?? g?.name ?? `Place ${placeId}`,
      creator: creator ?? g?.creator?.name ?? null,
      verified: verified || !!g?.creator?.hasVerifiedBadge,
      playing: g?.playing ?? null, visits: g?.visits ?? null,
      playable, reason,
      icon: icon?.data?.[0]?.imageUrl ?? null,
      thumbnail: thumb?.data?.[0]?.thumbnails?.[0]?.imageUrl ?? null,
    };
  }
  const userForApp = (u) => u && { id: u.id, name: u.name, displayName: u.displayName };

  function show(view) {
    for (const v of ['nogpu', 'loading', 'signin', 'home']) $(`view-${v}`).hidden = v !== view;
  }
  function alertBox(el, msg, warn = false) {
    el.hidden = !msg;
    el.textContent = msg || '';
    el.classList.toggle('warn', warn);
  }

  // ---------------- WebGPU gate — Roblox Web requires a working (hardware) WebGPU adapter.
  async function requireWebGPU() {
    const chip = $('gpu-chip'), text = $('gpu-text');
    try {
      if (!navigator.gpu) throw { reason: 'WebGPU is not available in this browser build.', detail: 'navigator.gpu is missing' };
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) throw { reason: 'Your system did not provide a WebGPU adapter.', detail: 'requestAdapter() returned null' };
      const info = adapter.info || {};
      const desc = [info.vendor, info.architecture, info.description].filter(Boolean).join(' · ') || 'available';
      if (/swiftshader|llvmpipe|software/i.test(`${info.vendor} ${info.architecture} ${info.description}`)) {
        throw { reason: 'Only a software WebGPU renderer is available, which is too slow to play.', detail: `adapter: ${desc}`, software: true };
      }
      // Make sure a device (with the texture compression Roblox needs) can actually be created.
      try { await adapter.requestDevice(); } catch (e) { throw { reason: "Your GPU's WebGPU support couldn't be initialized.", detail: String(e.message || e) }; }
      chip.classList.add('ok'); text.textContent = 'WebGPU on'; chip.title = `WebGPU adapter: ${desc}`;
      api('gpu', { ok: true, adapter: desc }).catch(() => {});
      return true;
    } catch (e) {
      chip.classList.add('bad'); text.textContent = 'WebGPU off'; chip.title = e.detail || 'WebGPU unavailable';
      $('nogpu-msg').textContent = e.reason || 'WebGPU is unavailable.';
      $('nogpu-detail').textContent = e.detail || '';
      show('nogpu');
      api('gpu', { ok: false, error: e.detail || e.reason, software: !!e.software }).catch(() => {});
      return false;
    }
  }

  // ---------------- session
  let user = null;

  function renderUser(u) {
    user = u;
    $('display-name').textContent = u.displayName;
    $('username').textContent = u.name;
    $('verified').hidden = !u.verified;
    $('premium').hidden = !u.premium;
    $('avatar').src = u.headshot || '/__rbxweb/assets/icon.svg';
    $('top-avatar').src = u.headshot || '/__rbxweb/assets/icon.svg';
    $('top-user').hidden = false;
    $('top-robux').hidden = typeof u.robux !== 'number';
    $('top-robux-n').textContent = short(u.robux);
    $('stat-friends').textContent = fmt(u.friends);
    $('stat-followers').textContent = short(u.followers);
    $('stat-robux').textContent = fmt(u.robux);
    $('stat-joined').textContent = u.created ? new Date(u.created).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '–';
    $('stat-id').textContent = u.id;
  }

  function toSignin(message, warn) {
    user = null;
    $('top-user').hidden = true;
    alertBox($('signin-alert'), message, warn);
    show('signin');
    setTimeout(() => $('cookie-input').focus(), 50);
  }

  // Starts a game: `launch` = { placeId?, userId?, gameInstanceId?, accessCode?, linkCode?, launchData? }.
  async function startGame(launch, place) {
    const auth = await loadUser();
    if (auth.status === 'invalid') {
      await api('session-result', { valid: false });
      toSignin('Your cookie expired. Please enter a new one.', true);
      return false;
    }
    if (auth.status !== 'valid') { alertBox($('play-alert'), auth.message); return false; }
    const r = await api('play', { launch, place: place && { name: place.name, icon: place.icon, creator: place.creator } });
    if (r.error) { alertBox($('play-alert'), r.error); return false; }
    show('loading');
    $('loading-text').textContent = `Joining ${place?.name || r.label || 'game'}…`;
    return true; // the app navigates this window to the game
  }

  // If the app was opened by a roblox:// / roblox-player: link, join it now.
  async function joinPending() {
    let r;
    try { r = await api('pending'); } catch { return false; }
    if (!r || !r.launch) return false;
    const place = r.launch.placeId ? await loadPlace(r.launch.placeId).catch(() => null) : null;
    return startGame(r.launch, place);
  }

  async function checkSession() {
    show('loading');
    $('loading-text').textContent = 'Checking your session…';
    let s;
    try { s = await api('session'); } catch (e) { return toSignin(e.message); }
    if (!s.saved) return toSignin(s.undecryptable ? "Your saved login couldn't be decrypted (moved to another machine?). Please enter your cookie again." : '', !!s.undecryptable);
    const v = await loadUser();
    if (v.status === 'valid') {
      await api('session-result', { valid: true, user: userForApp(v.user) });
      renderUser(v.user);
      if (await joinPending()) return;
      show('home');
      setTimeout(() => $('place-input').focus(), 50);
      return;
    }
    if (v.status === 'invalid') {
      await api('session-result', { valid: false });
      return toSignin('Your saved cookie has expired or was logged out. Please enter a new one.', true);
    }
    toSignin(`${v.message || 'Could not verify your cookie.'} Check your connection and try again.`);
  }

  $('cookie-submit').addEventListener('click', async () => {
    const btn = $('cookie-submit');
    const cookie = $('cookie-input').value.trim();
    if (!cookie) return alertBox($('signin-alert'), 'Paste your .ROBLOSECURITY cookie first.');
    btn.disabled = true; btn.textContent = 'Checking…';
    try {
      const t = await api('cookie-try', { cookie });
      if (t.error) throw new Error(t.error);
      const v = await loadUser();
      await api('cookie-result', { valid: v.status === 'valid', user: userForApp(v.user) });
      if (v.status === 'valid') {
        $('cookie-input').value = '';
        alertBox($('signin-alert'), '');
        renderUser(v.user);
        if (await joinPending()) return;
        show('home');
        $('place-input').focus();
      } else {
        alertBox($('signin-alert'), v.status === 'invalid' ? 'That cookie is not valid.' : v.message);
      }
    } catch (e) {
      alertBox($('signin-alert'), e.message);
    } finally {
      btn.disabled = false; btn.textContent = 'Log In';
    }
  });
  $('cookie-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('cookie-submit').click(); }
  });

  $('signout').addEventListener('click', async () => {
    await api('signout', {});
    toSignin('Logged out. Your saved cookie was deleted.', true);
  });

  // ---------------- place picker
  const parsePlace = (v) => {
    v = String(v || '').trim();
    const m = v.match(/games\/(?:start\?placeId=)?(\d+)/i) || v.match(/placeId=(\d+)/i) || v.match(/^(\d{1,20})$/);
    return m ? m[1] : null;
  };

  let lookupTimer = null, lookupSeq = 0, currentPlace = null;
  async function lookup(raw) {
    const id = parsePlace(raw);
    const seq = ++lookupSeq;
    currentPlace = null;
    $('play').disabled = !id;
    alertBox($('play-alert'), '');
    if (!id) { $('place-preview').hidden = true; return; }
    const p = await loadPlace(id).catch(() => null);
    if (seq !== lookupSeq) return;
    if (!p) {
      $('place-preview').hidden = true;
      alertBox($('play-alert'), "Couldn't find that place.", true);
      currentPlace = { placeId: id };
      return;
    }
    currentPlace = p;
    $('place-name').textContent = p.name;
    $('place-creator').textContent = p.creator ? `By ${p.creator}${p.verified ? ' ✔' : ''}` : '';
    $('place-stats').textContent = [p.playing != null && `${short(p.playing)} playing`, p.visits != null && `${short(p.visits)} visits`].filter(Boolean).join(' · ');
    $('place-icon').src = p.icon || '/__rbxweb/assets/icon.svg';
    $('place-thumb').src = p.thumbnail || p.icon || '';
    $('place-thumb').parentElement.hidden = !(p.thumbnail || p.icon);
    $('place-preview').hidden = false;
    if (p.playable === false) alertBox($('play-alert'), `Roblox says this place isn't playable right now${p.reason ? ` (${p.reason})` : ''}.`, true);
  }

  $('place-input').addEventListener('input', (e) => {
    clearTimeout(lookupTimer);
    lookupTimer = setTimeout(() => lookup(e.target.value), 350);
  });
  $('place-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !$('play').disabled) $('play').click(); });

  $('play').addEventListener('click', async () => {
    const id = parsePlace($('place-input').value);
    if (!id) return;
    const btn = $('play');
    btn.disabled = true; btn.classList.add('loading'); btn.querySelector('span').textContent = 'Joining…';
    try {
      const place = currentPlace && currentPlace.placeId === id && currentPlace.name ? currentPlace : await loadPlace(id).catch(() => null);
      if (await startGame({ placeId: id }, place)) return;
    } catch (e) {
      alertBox($('play-alert'), e.message);
    }
    btn.disabled = false; btn.classList.remove('loading'); btn.querySelector('span').textContent = 'Play';
  });

  function renderRecent(list) {
    const box = $('recent');
    box.replaceChildren();
    $('recent-empty').hidden = list.length > 0;
    for (const g of list) {
      const item = document.createElement('div');
      item.className = 'recent-item';
      item.title = `${g.name} (${g.placeId})`;
      const img = document.createElement(g.icon ? 'img' : 'span');
      if (g.icon) { img.src = g.icon; img.alt = ''; } else img.className = 'ph';
      const label = document.createElement('div');
      label.textContent = g.name;
      item.append(img, label);
      item.addEventListener('click', () => { $('place-input').value = g.placeId; lookup(g.placeId); });
      box.append(item);
    }
  }

  // ---------------- boot
  (async () => {
    // WebGPU is mandatory: if it's missing, show the blocking screen and never continue.
    if (!(await requireWebGPU())) return;
    const info = await api('info').catch(() => ({}));
    if (info.chromium) $('footer-chromium').textContent = `Chromium ${info.chromium.version || ''} (r${info.chromium.revision})`;
    $('footer-spoof').hidden = $('footer-spoof-text').hidden = !info.spoofWindows;
    renderRecent(info.recent || []);
    if (info.lastPlaceId) { $('place-input').value = info.lastPlaceId; lookup(info.lastPlaceId); }
    await checkSession();
  })();
})();
