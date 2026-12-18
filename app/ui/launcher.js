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

  // Views: the Play tab shows loading/signin/home; Settings and Fast Flags have their own.
  const VIEWS = ['update', 'nogpu', 'loading', 'signin', 'home', 'settings', 'fflags'];
  const PLAY_VIEWS = ['loading', 'signin', 'home'];
  let activeTab = 'play';
  let playView = 'loading';
  function render(view) {
    for (const v of VIEWS) $(`view-${v}`).hidden = v !== view;
  }
  function show(view) {
    if (PLAY_VIEWS.includes(view)) {
      playView = view;
      if (activeTab !== 'play') return; // remember it; shown when the user goes back to Play
    }
    render(view);
  }
  function switchTab(tab) {
    activeTab = tab;
    for (const b of document.querySelectorAll('#nav .nav-item')) b.classList.toggle('active', b.dataset.tab === tab);
    if (tab === 'play') render(playView);
    else if (tab === 'settings') { render('settings'); loadSettings(); }
    else if (tab === 'fflags') { render('fflags'); loadFlags(); }
  }
  for (const b of document.querySelectorAll('#nav .nav-item')) b.addEventListener('click', () => switchTab(b.dataset.tab));
  function alertBox(el, msg, warn = false) {
    el.hidden = !msg;
    el.textContent = msg || '';
    el.classList.toggle('warn', warn);
  }

  // ---------------- WebGPU gate — Roblox Web requires a working (hardware) WebGPU adapter.
  let gpuDesc = '';
  async function requireWebGPU() {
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
      gpuDesc = desc;
      api('gpu', { ok: true, adapter: desc }).catch(() => {});
      return true;
    } catch (e) {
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

  // ---------------- Settings tab (config.json)
  let settingsFields = [];
  function settingInput(f, value) {
    if (f.type === 'bool') {
      const label = document.createElement('label');
      label.className = 'switch';
      label.innerHTML = '<input type="checkbox"><span></span>';
      label.firstChild.checked = value === true;
      label.firstChild.dataset.key = f.key;
      return label;
    }
    let el;
    if (f.type === 'select') {
      el = document.createElement('select');
      for (const [v, text] of f.options) { const o = document.createElement('option'); o.value = v; o.textContent = text; el.append(o); }
      el.value = value;
    } else if (f.type === 'number') {
      el = document.createElement('input'); el.type = 'number'; el.min = f.min; el.max = f.max; el.step = 1; el.value = value;
    } else {
      el = document.createElement('textarea'); el.rows = 3; el.spellcheck = false; el.value = (value || []).join('\n');
      el.placeholder = '--example-flag';
    }
    el.dataset.key = f.key;
    return el;
  }
  const describeDefault = (f) => f.type === 'bool' ? (f.default ? 'On' : 'Off')
    : f.type === 'select' ? (f.options.find(([v]) => v === f.default)?.[1] ?? f.default)
    : f.type === 'list' ? (f.default.length ? f.default.join(' ') : 'none') : String(f.default);
  function renderSettings(fields, useDefaults = false) {
    const form = $('settings-form');
    form.replaceChildren();
    const groups = new Map();
    for (const f of fields) {
      if (!groups.has(f.group)) {
        const g = document.createElement('div'); g.className = 'settings-group';
        const h = document.createElement('h2'); h.textContent = f.group; g.append(h);
        groups.set(f.group, g); form.append(g);
      }
      const row = document.createElement('div');
      row.className = 'setting' + (f.type === 'list' ? ' wide' : '');
      const text = document.createElement('div'); text.className = 'setting-text';
      const lab = document.createElement('div'); lab.className = 'setting-label'; lab.textContent = f.label; text.append(lab);
      if (f.help) { const h = document.createElement('div'); h.className = 'setting-help'; h.textContent = f.help; text.append(h); }
      const d = document.createElement('div'); d.className = 'setting-default'; d.textContent = `Default: ${describeDefault(f)}`; text.append(d);
      row.append(text, settingInput(f, useDefaults ? f.default : f.value));
      groups.get(f.group).append(row);
    }
  }
  function collectSettings() {
    const values = {};
    for (const f of settingsFields) {
      const el = $('settings-form').querySelector(`[data-key="${f.key}"]`);
      if (!el) continue;
      values[f.key] = f.type === 'bool' ? el.checked : f.type === 'number' ? Number(el.value) : f.type === 'list' ? el.value.split('\n') : el.value;
    }
    return values;
  }
  async function loadSettings() {
    alertBox($('settings-alert'), '');
    const r = await api('config-get').catch(() => null);
    if (!r) return alertBox($('settings-alert'), "Couldn't load the settings.");
    settingsFields = r.fields;
    renderSettings(settingsFields);
    if (r.restartNeeded) { alertBox($('settings-alert'), 'Saved changes are waiting for a restart.', true); }
  }
  async function saveSettings() {
    const r = await api('config-set', { values: collectSettings() }).catch((e) => ({ errors: [e.message] }));
    if (r.errors) { alertBox($('settings-alert'), r.errors.join(' · ')); return false; }
    return true;
  }
  $('settings-save').addEventListener('click', async () => {
    if (!(await saveSettings())) return;
    await loadSettings();
    const box = $('settings-alert');
    alertBox(box, 'Saved. Restart Roblox Web to apply the changes.', true);
  });
  $('settings-restart').addEventListener('click', async () => {
    if (!(await saveSettings())) return;
    const box = $('settings-alert');
    alertBox(box, 'Saved. Restarting Roblox Web…');
    box.classList.add('ok');
    api('restart', {}).catch(() => {});
  });
  $('settings-reset').addEventListener('click', () => {
    renderSettings(settingsFields, true);
    alertBox($('settings-alert'), 'Defaults filled in. Press Save to keep them.', true);
  });

  // ---------------- Fast Flags tab
  let ffDefaults = null;   // { name: value } live from Roblox
  let ffOverrides = {};    // { name: value } saved in the app folder
  let ffPlatform = 'WindowsWebClientApp';
  const ffIsBool = (n) => /^(?:[DS]?FFlag)/.test(n);
  const ffIsInt = (n) => /^(?:[DS]?F(?:Int|Log))/.test(n);
  const FF_NAME = /^(?:[DS]?F(?:Flag|Int|String|Log))[A-Za-z0-9_]{1,200}$/;
  const ffEffective = (n) => (n in ffOverrides ? ffOverrides[n] : ffDefaults?.[n]);

  async function loadFlags() {
    if (ffDefaults) { renderOverrides(); renderResults(); return; }
    alertBox($('ff-alert'), '');
    const saved = await api('fflags-get').catch(() => ({ overrides: {} }));
    ffOverrides = saved.overrides || {};
    ffPlatform = saved.platform || ffPlatform;
    $('ff-source').textContent = `clientsettingscdn.roblox.com · ${ffPlatform}`;
    renderOverrides();
    try {
      const r = await fetch(`https://clientsettingscdn.roblox.com/v2/settings/application/${ffPlatform}`);
      const j = await r.json();
      ffDefaults = j.applicationSettings || {};
      $('ff-total').textContent = Object.keys(ffDefaults).length.toLocaleString();
      $('ff-search').placeholder = `Search ${Object.keys(ffDefaults).length.toLocaleString()} flags by name or value…`;
    } catch (e) {
      ffDefaults = {};
      alertBox($('ff-alert'), `Couldn't load Roblox's flag list (${e.message}). You can still add overrides by name.`, true);
    }
    renderOverrides();
    renderResults();
  }

  async function saveFlags() {
    const r = await api('fflags-set', { overrides: ffOverrides }).catch((e) => ({ error: e.message }));
    if (r.error) alertBox($('ff-alert'), r.error);
    else alertBox($('ff-alert'), '');
    $('dbg-fflags').textContent = `FFlags ${Object.keys(ffOverrides).length} override${Object.keys(ffOverrides).length === 1 ? '' : 's'}`;
    renderOverrides();
    renderResults(false);
  }

  function setFlag(name, value) {
    const def = ffDefaults?.[name];
    if (def !== undefined && String(value).toLowerCase() === String(def).toLowerCase()) delete ffOverrides[name];
    else ffOverrides[name] = String(value);
    saveFlags();
  }

  function flagRow(name) {
    const row = document.createElement('div');
    row.className = 'ff-row' + (name in ffOverrides ? ' overridden' : '');
    const n = document.createElement('div'); n.className = 'ff-name'; n.textContent = name; n.title = name;
    const d = document.createElement('div'); d.className = 'ff-default';
    const def = ffDefaults?.[name];
    d.textContent = def === undefined ? 'not in Roblox list' : `default ${def}`;
    d.title = def === undefined ? '' : String(def);
    row.append(n, d);
    const value = ffEffective(name);
    if (ffIsBool(name)) {
      const sw = document.createElement('label'); sw.className = 'switch';
      sw.innerHTML = '<input type="checkbox"><span></span>';
      sw.firstChild.checked = String(value).toLowerCase() === 'true';
      sw.firstChild.addEventListener('change', (e) => setFlag(name, e.target.checked ? 'True' : 'False'));
      row.append(sw);
    } else {
      const inp = document.createElement('input');
      inp.className = 'ff-value'; inp.spellcheck = false; inp.value = value ?? '';
      const commit = () => {
        const v = inp.value.trim();
        if (ffIsInt(name) && !/^-?\d+$/.test(v)) { alertBox($('ff-alert'), `${name} needs a whole number.`); inp.value = ffEffective(name) ?? ''; return; }
        if (v !== String(ffEffective(name) ?? '')) setFlag(name, v);
      };
      inp.addEventListener('change', commit);
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
      row.append(inp);
    }
    if (name in ffOverrides) {
      const reset = document.createElement('button');
      reset.className = 'btn btn-secondary ff-reset'; reset.type = 'button'; reset.textContent = 'Reset';
      reset.title = 'Remove the override (use Roblox’s value)';
      reset.addEventListener('click', () => { delete ffOverrides[name]; saveFlags(); });
      row.append(reset);
    }
    return row;
  }

  function renderOverrides() {
    const names = Object.keys(ffOverrides).sort();
    $('ff-override-count').textContent = names.length;
    $('ff-overrides-empty').hidden = names.length > 0;
    $('ff-overrides').replaceChildren(...names.map(flagRow));
  }

  const FF_MAX = 150;
  function renderResults() {
    const box = $('ff-results');
    if (!ffDefaults) return;
    const q = $('ff-search').value.trim().toLowerCase();
    if (!q) { box.replaceChildren(); $('ff-results-more').textContent = 'Type to search. Only matching flags are listed.'; return; }
    const matches = Object.keys(ffDefaults).filter((n) => n.toLowerCase().includes(q) || String(ffDefaults[n]).toLowerCase() === q).sort();
    box.replaceChildren(...matches.slice(0, FF_MAX).map(flagRow));
    $('ff-results-more').textContent = matches.length === 0 ? 'No flags match.'
      : matches.length > FF_MAX ? `Showing ${FF_MAX} of ${matches.length.toLocaleString()} matches. Refine your search to see more.`
      : `${matches.length.toLocaleString()} match${matches.length === 1 ? '' : 'es'}.`;
  }
  let ffSearchTimer = null;
  $('ff-search').addEventListener('input', () => { clearTimeout(ffSearchTimer); ffSearchTimer = setTimeout(renderResults, 150); });

  $('ff-add-btn').addEventListener('click', () => {
    const name = $('ff-add-name').value.trim();
    let value = $('ff-add-value').value.trim();
    if (!FF_NAME.test(name)) return alertBox($('ff-alert'), 'Flag names start with FFlag, DFFlag, FInt, DFInt, FString, DFString, FLog or DFLog.');
    if (ffIsBool(name)) {
      if (!value) value = 'True';
      if (!/^(true|false)$/i.test(value)) return alertBox($('ff-alert'), `${name} is a true/false flag: use True or False.`);
      value = /^true$/i.test(value) ? 'True' : 'False';
    } else if (ffIsInt(name) && !/^-?\d+$/.test(value)) return alertBox($('ff-alert'), `${name} needs a whole number.`);
    ffOverrides[name] = value;
    $('ff-add-name').value = ''; $('ff-add-value').value = '';
    saveFlags();
  });

  // ---------------- debug bar
  function renderDebug(info) {
    const d = info.debug || {};
    const set = (id, text, title, cls) => { const el = $(id); el.textContent = text || ''; if (title) el.title = title; el.className = 'dbg' + (cls ? ' ' + cls : ''); };
    if (info.chromium) set('dbg-chromium', `Chromium ${info.chromium.version} r${info.chromium.revision}`, `Chromium ${info.chromium.version} (revision ${info.chromium.revision}, ${info.chromium.channel || 'stable'})`);
    set('dbg-display', d.display);
    set('dbg-gpu', gpuDesc ? `WebGPU ${gpuDesc}` : '', 'WebGPU adapter', 'good');
    if (d.patches) {
      const active = d.patches.filter((p) => p.status === 'active').length;
      const skipped = d.patches.filter((p) => p.status === 'skipped').length;
      set('dbg-patches', `Patches ${active}/${d.patches.length}`, d.patches.map((p) => `${p.status.toUpperCase()}  ${p.what}`).join('\n'), skipped ? 'warn' : '');
    }
    set('dbg-identity', info.spoofWindows ? 'Chrome · Windows' : 'Chromium · Linux', 'Identity presented to Roblox');
    set('dbg-fflags', `FFlags ${d.fflagOverrides ?? 0} override${d.fflagOverrides === 1 ? '' : 's'}`);
    set('dbg-system', d.os ? `${d.os} · ${d.ram}` : '', d.cpu);
    set('dbg-app', d.app ? `App ${d.app} · Node ${d.node} · PID ${d.pid}` : '', d.profile ? `Profile ${d.profile}` : '');
  }

  // ---------------- Chromium update
  // The app starts on the installed Chromium while a newer one downloads. Wait here until it's
  // ready (the app then restarts into it on its own), it fails, or the user skips it (it's then
  // used from the next launch).
  async function waitForChromiumUpdate() {
    let u = await api('update').catch(() => ({}));
    if (!u.status || u.deferred || u.status === 'failed') return;
    show('update');
    const mb = (n) => (n / 1048576).toFixed(0);
    let skipped = false;
    $('update-skip').onclick = () => { skipped = true; api('update-skip', {}).catch(() => {}); };
    while (!skipped) {
      const target = u.version ? `Chromium ${u.version}` : 'the latest Chromium';
      const bar = $('update-bar'), track = bar.parentElement;
      if (u.status === 'downloading') {
        const pct = u.total ? Math.min(100, (u.got / u.total) * 100) : 0;
        $('update-msg').textContent = `Downloading ${target}…`;
        $('update-detail').textContent = u.total ? `${mb(u.got)} / ${mb(u.total)} MB · ${pct.toFixed(0)}%` : u.got ? `${mb(u.got)} MB` : '';
        track.classList.toggle('indeterminate', !u.total);
        bar.style.width = u.total ? `${pct}%` : '';
      } else if (u.status === 'extracting') {
        $('update-msg').textContent = `Installing ${target}…`;
        $('update-detail').textContent = '';
        track.classList.add('indeterminate');
        bar.style.width = '';
      } else if (u.status === 'ready') {
        $('update-msg').textContent = 'Update installed. Restarting Roblox Web…';
        $('update-detail').textContent = '';
        $('update-skip').hidden = true;
        track.classList.remove('indeterminate');
        bar.style.width = '100%';
        return new Promise(() => {}); // the app restarts into the new build
      } else return; // failed: carry on with the installed build
      await new Promise((r) => setTimeout(r, 400));
      u = await api('update').catch(() => u);
    }
  }

  // ---------------- boot
  (async () => {
    await waitForChromiumUpdate();
    // WebGPU is mandatory: if it's missing, show the blocking screen and never continue.
    if (!(await requireWebGPU())) return;
    $('nav').hidden = false;
    const info = await api('info').catch(() => ({}));
    renderDebug(info);
    renderRecent(info.recent || []);
    if (info.lastPlaceId) { $('place-input').value = info.lastPlaceId; lookup(info.lastPlaceId); }
    await checkSession();
  })();
})();
