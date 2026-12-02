// Parses the links the Roblox app handles into web-player launch parameters.
//
// Supported (same as the native Roblox player):
//   roblox://placeId=<id>&launchData=<data>                         (Roblox "direct to app" deep link)
//   roblox://experiences/start?placeId=<id>&gameInstanceId=…        (app deep link)
//   roblox://userId=<id>                                             (follow / join a user)
//   roblox://…accessCode=…  /  linkCode=…  /  privateServerLinkCode=… (private servers)
//   roblox-player:1+launchmode:play+gameinfo:<ticket>+placelauncherurl:<url>+…
//       placelauncherurl = …/Game/PlaceLauncher.ashx?request=RequestGame|RequestGameJob|
//                          RequestPrivateGame|RequestFollowUser&placeId=…&gameId=…&accessCode=…
//                          &linkCode=…&userId=…&launchData=…
//   https://www.roblox.com/games/<placeId>/…  and  …/games/start?placeId=…  (pasted web links)
//
// Result: { placeId?, userId?, gameInstanceId?, accessCode?, linkCode?, launchData? }
//         or { open: true } for links that only open the app (roblox://, launchmode:app, …),
//         or null if the string is not a Roblox link at all.
// The play.roblox.com web player reads exactly these query parameters.

const ID = /^\d{1,20}$/;
const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function getCI(params, ...names) {
  for (const [k, v] of params) {
    if (names.some((n) => n.toLowerCase() === k.toLowerCase()) && v !== '') return v;
  }
  return undefined;
}

/** Keeps only valid launch parameters; { open: true } if there's nothing to join. */
export function sanitizeLaunch(p) { return clean(p ?? {}); }

function clean(p) {
  const out = {};
  if (p.placeId && ID.test(p.placeId)) out.placeId = p.placeId;
  if (p.userId && ID.test(p.userId)) out.userId = p.userId;
  if (p.gameInstanceId && TOKEN.test(p.gameInstanceId)) out.gameInstanceId = p.gameInstanceId;
  if (p.accessCode && TOKEN.test(p.accessCode)) out.accessCode = p.accessCode;
  if (p.linkCode && TOKEN.test(p.linkCode)) out.linkCode = p.linkCode;
  if (typeof p.launchData === 'string' && p.launchData.length && p.launchData.length <= 4096) out.launchData = p.launchData;
  if (!out.placeId && !out.userId) return { open: true };
  return out;
}

function fromParams(q) {
  return clean({
    placeId: getCI(q, 'placeId'),
    userId: getCI(q, 'userId'),
    gameInstanceId: getCI(q, 'gameInstanceId', 'gameId', 'jobId'),
    accessCode: getCI(q, 'accessCode'),
    linkCode: getCI(q, 'linkCode', 'privateServerLinkCode'),
    launchData: getCI(q, 'launchData'),
  });
}

function parseRobloxPlayer(s) {
  const fields = {};
  for (const part of s.replace(/^roblox-player:/i, '').split('+')) {
    const i = part.indexOf(':');
    if (i > 0) fields[part.slice(0, i).toLowerCase()] = part.slice(i + 1);
  }
  if (fields.launchmode && fields.launchmode.toLowerCase() !== 'play') return { open: true };
  const launcherUrl = fields.placelauncherurl ? safeDecode(fields.placelauncherurl) : '';
  if (!launcherUrl) return { open: true };
  const query = launcherUrl.includes('?') ? launcherUrl.slice(launcherUrl.indexOf('?') + 1) : launcherUrl;
  const q = new URLSearchParams(query);
  const request = (getCI(q, 'request') ?? '').toLowerCase();
  const p = {
    placeId: getCI(q, 'placeId'),
    launchData: getCI(q, 'launchData'),
  };
  if (request === 'requestgamejob') p.gameInstanceId = getCI(q, 'gameId', 'gameInstanceId');
  if (request === 'requestprivategame') {
    p.accessCode = getCI(q, 'accessCode');
    p.linkCode = getCI(q, 'linkCode', 'privateServerLinkCode');
  }
  if (request === 'requestfollowuser') {
    p.userId = getCI(q, 'userId');
    delete p.placeId;
  }
  // Unknown request types: still honour whatever is present.
  if (!request) Object.assign(p, fromParams(q));
  return clean(p);
}

function parseRobloxScheme(s) {
  const rest = s.replace(/^roblox:(\/\/)?/i, '');
  const qi = rest.indexOf('?');
  // roblox://navigation/… opens a screen in the app (profile, chat, …), not a game.
  if (/^navigation\b/i.test(rest)) return { open: true };
  // roblox://experiences/start?placeId=…  or  roblox://placeId=…&launchData=…
  const query = qi >= 0 ? rest.slice(qi + 1) : rest.includes('=') ? rest : '';
  return fromParams(new URLSearchParams(query.replace(/^\/+/, '')));
}

function parseWebLink(s) {
  let u;
  try { u = new URL(s); } catch { return null; }
  if (!/(^|\.)roblox\.com$/i.test(u.hostname)) return null;
  const fromQuery = fromParams(u.searchParams);
  if (!fromQuery.open) return fromQuery;
  const m = u.pathname.match(/\/games\/(\d{1,20})(?:\/|$)/i);
  if (m) return clean({ ...Object.fromEntries(u.searchParams), placeId: m[1] });
  return { open: true };
}

export function parseLaunchUri(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (/^roblox-player:/i.test(s)) return parseRobloxPlayer(s);
  if (/^roblox:/i.test(s)) return parseRobloxScheme(s);
  if (/^https?:\/\//i.test(s)) return parseWebLink(s);
  return null;
}

/** Short human description, for logs and the launcher. */
export function describeLaunch(p) {
  if (!p || p.open) return 'open';
  const bits = [];
  if (p.placeId) bits.push(`place ${p.placeId}`);
  if (p.userId) bits.push(`following user ${p.userId}`);
  if (p.gameInstanceId) bits.push('specific server');
  if (p.accessCode || p.linkCode) bits.push('private server');
  if (p.launchData) bits.push('with launch data');
  return bits.join(', ');
}
