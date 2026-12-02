// Join-link helpers. All Roblox API calls are made by the launcher page inside Chromium (same origin,
// TLS and headers as Roblox's own play page), never from Node.
import crypto from 'node:crypto';

export function normalizeCookie(input) {
  let c = String(input ?? '').trim();
  c = c.replace(/^\.?ROBLOSECURITY\s*=\s*/i, '');
  c = c.replace(/^["']|["']$/g, '');
  c = c.split(';')[0].trim();
  return c;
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
