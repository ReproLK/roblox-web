// Roblox web API helpers (run in Node with the user's cookie; the cookie never touches the launcher page JS).
import crypto from 'node:crypto';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

export function normalizeCookie(input) {
  let c = String(input ?? '').trim();
  c = c.replace(/^\.?ROBLOSECURITY\s*=\s*/i, '');
  c = c.replace(/^["']|["']$/g, '');
  c = c.split(';')[0].trim();
  return c;
}

async function rbx(url, cookie, opts = {}) {
  const headers = { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers ?? {}) };
  if (cookie) headers.Cookie = `.ROBLOSECURITY=${cookie}`;
  const r = await fetch(url, { ...opts, headers, signal: AbortSignal.timeout(12000) });
  let body = null;
  const text = await r.text();
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, ok: r.ok, body };
}

/** Returns { status: 'valid'|'invalid'|'error', user?, message? } */
export async function validateCookie(cookie) {
  if (!cookie) return { status: 'invalid', message: 'No cookie' };
  let auth;
  try {
    auth = await rbx('https://users.roblox.com/v1/users/authenticated', cookie);
  } catch (e) {
    return { status: 'error', message: `Couldn't reach Roblox (${e.cause?.code ?? e.message})` };
  }
  if (auth.status === 401 || auth.status === 403) return { status: 'invalid', message: 'This cookie is no longer valid.' };
  if (!auth.ok || typeof auth.body?.id !== 'number') {
    return { status: 'error', message: `Roblox returned HTTP ${auth.status}` };
  }
  const { id, name, displayName } = auth.body;
  const get = (u, c) => rbx(u, c).then((r) => (r.ok ? r.body : null)).catch(() => null);
  const [profile, headshot, currency, premium, friends, followers] = await Promise.all([
    get(`https://users.roblox.com/v1/users/${id}`),
    get(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${id}&size=150x150&format=Png&isCircular=false`),
    get(`https://economy.roblox.com/v1/users/${id}/currency`, cookie),
    get(`https://premiumfeatures.roblox.com/v1/users/${id}/validate-membership`, cookie),
    get(`https://friends.roblox.com/v1/users/${id}/friends/count`, cookie),
    get(`https://friends.roblox.com/v1/users/${id}/followers/count`),
  ]);
  return {
    status: 'valid',
    user: {
      id,
      name,
      displayName,
      description: profile?.description ?? '',
      created: profile?.created ?? null,
      verified: !!profile?.hasVerifiedBadge,
      banned: !!profile?.isBanned,
      headshot: headshot?.data?.[0]?.imageUrl ?? null,
      robux: typeof currency?.robux === 'number' ? currency.robux : null,
      premium: premium === true,
      friends: friends?.count ?? null,
      followers: followers?.count ?? null,
    },
  };
}

export async function placeDetails(placeId, cookie) {
  const get = (u, c) => rbx(u, c).then((r) => (r.ok ? r.body : null)).catch(() => null);
  let universeId = null, name = null, creator = null, verified = false, playable = true, reason = null;

  const details = await get(`https://games.roblox.com/v1/games/multiget-place-details?placeIds=${placeId}`, cookie);
  const d = Array.isArray(details) ? details[0] : null;
  if (d) {
    universeId = d.universeId;
    name = d.name;
    creator = d.builder;
    verified = !!d.hasVerifiedBadge;
    playable = d.isPlayable !== false;
    reason = d.reasonProhibited && d.reasonProhibited !== 'None' ? d.reasonProhibited : null;
  } else {
    const u = await get(`https://apis.roblox.com/universes/v1/places/${placeId}/universe`);
    universeId = u?.universeId ?? null;
  }
  if (!universeId) return null;

  const [games, icon, thumb] = await Promise.all([
    get(`https://games.roblox.com/v1/games?universeIds=${universeId}`, cookie),
    get(`https://thumbnails.roblox.com/v1/games/icons?universeIds=${universeId}&size=256x256&format=Png&isCircular=false`),
    get(`https://thumbnails.roblox.com/v1/games/multiget/thumbnails?universeIds=${universeId}&countPerUniverse=1&size=768x432&format=Png&isCircular=false`),
  ]);
  const g = games?.data?.[0];
  return {
    placeId: String(placeId),
    universeId,
    name: name ?? g?.name ?? `Place ${placeId}`,
    creator: creator ?? g?.creator?.name ?? null,
    verified: verified || !!g?.creator?.hasVerifiedBadge,
    playing: g?.playing ?? null,
    visits: g?.visits ?? null,
    maxPlayers: g?.maxPlayers ?? null,
    playable,
    reason,
    icon: icon?.data?.[0]?.imageUrl ?? null,
    thumbnail: thumb?.data?.[0]?.thumbnails?.[0]?.imageUrl ?? null,
  };
}

/** Same algorithm play.roblox.com uses to verify a web join: "3f" + sha256("wasm-hash-v1:<userId>")[0:16]. */
export function wasmJoinId(userId) {
  return '3f' + crypto.createHash('sha256').update(`wasm-hash-v1:${userId}`).digest('hex').slice(0, 16);
}

/**
 * Builds the play.roblox.com web-player URL. `launch` holds the same parameters the native client
 * accepts: placeId, userId (follow), gameInstanceId, accessCode, linkCode, launchData.
 * `viewerId` is the logged-in user (the wasmJoinId is derived from it).
 */
export function joinUrl(launch, viewerId) {
  const u = new URL('https://play.roblox.com/games/start');
  for (const k of ['placeId', 'userId', 'gameInstanceId', 'accessCode', 'linkCode', 'launchData']) {
    if (launch[k] != null && launch[k] !== '') u.searchParams.set(k, String(launch[k]));
  }
  u.searchParams.set('wasmJoinId', wasmJoinId(viewerId));
  return u.toString();
}
