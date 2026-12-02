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

  function show(view) {
    for (const v of ['loading', 'signin', 'home']) $(`view-${v}`).hidden = v !== view;
  }
  function alertBox(el, msg, warn = false) {
    el.hidden = !msg;
    el.textContent = msg || '';
    el.classList.toggle('warn', warn);
  }

  // ---------------- WebGPU status
  (async () => {
    const chip = $('gpu-chip'), text = $('gpu-text');
    try {
      if (!navigator.gpu) throw new Error('navigator.gpu missing');
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) throw new Error('no adapter');
      const info = adapter.info || {};
      const software = /swiftshader/i.test(`${info.vendor} ${info.architecture}`);
      chip.classList.add(software ? 'bad' : 'ok');
      text.textContent = software ? 'WebGPU (software)' : 'WebGPU on';
      const desc = [info.vendor, info.architecture, info.description].filter(Boolean).join(' · ') || 'available';
      chip.title = `WebGPU adapter: ${desc}`;
      api('gpu', { ok: true, adapter: desc }).catch(() => {});
    } catch (e) {
      chip.classList.add('bad');
      text.textContent = 'WebGPU off';
      chip.title = `WebGPU unavailable: ${e.message}`;
      api('gpu', { ok: false, error: e.message }).catch(() => {});
    }
  })();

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

  // If the app was opened by a roblox:// / roblox-player: link, join it now.
  async function joinPending() {
    let r;
    try { r = await api('pending'); } catch { return false; }
    if (r && r.url) {
      show('loading');
      $('loading-text').textContent = `Joining ${r.label || 'game'}…`;
      location.href = r.url;
      return true;
    }
    if (r && r.error) alertBox($('play-alert'), r.error);
    return false;
  }

  async function checkSession() {
    show('loading');
    $('loading-text').textContent = 'Checking your session…';
    let s;
    try { s = await api('session'); } catch (e) { s = { status: 'error', message: e.message }; }
    if (s.status === 'valid') {
      renderUser(s.user);
      if (await joinPending()) return;
      show('home');
      setTimeout(() => $('place-input').focus(), 50);
      return;
    }
    if (s.status === 'none') return toSignin('');
    if (s.status === 'invalid') return toSignin('Your saved cookie has expired or was logged out. Please enter a new one.', true);
    toSignin(`${s.message || 'Could not verify your cookie.'} Check your connection and try again.`);
  }

  $('cookie-submit').addEventListener('click', async () => {
    const btn = $('cookie-submit');
    const cookie = $('cookie-input').value.trim();
    if (!cookie) return alertBox($('signin-alert'), 'Paste your .ROBLOSECURITY cookie first.');
    btn.disabled = true; btn.textContent = 'Checking…';
    try {
      const s = await api('cookie', { cookie });
      if (s.status === 'valid') {
        $('cookie-input').value = '';
        alertBox($('signin-alert'), '');
        renderUser(s.user);
        if (await joinPending()) return;
        show('home');
        $('place-input').focus();
      } else {
        alertBox($('signin-alert'), s.message || 'That cookie is not valid.');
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
    const p = await api('place', { placeId: id }).catch(() => null);
    if (seq !== lookupSeq) return;
    if (!p || p.error) {
      $('place-preview').hidden = true;
      alertBox($('play-alert'), p?.error || 'Could not look up that place.', true);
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
      const r = await api('play', { placeId: id });
      if (r.url) { location.href = r.url; return; }
      if (r.session && r.session.status === 'invalid') return toSignin('Your cookie expired. Please enter a new one.', true);
      alertBox($('play-alert'), r.error || 'Could not start the game.');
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
    const info = await api('info').catch(() => ({}));
    if (info.chromium) $('footer-chromium').textContent = `Chromium ${info.chromium.version || ''} (r${info.chromium.revision})`;
    $('footer-spoof').hidden = $('footer-spoof-text').hidden = !info.spoofWindows;
    renderRecent(info.recent || []);
    if (info.lastPlaceId) { $('place-input').value = info.lastPlaceId; lookup(info.lastPlaceId); }
    await checkSession();
  })();
})();
