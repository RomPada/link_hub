import { sendWebPush, validPushSubscription, decodeB64url } from "./web-push.js";
/** LinkHub v0.6.0 — one Cloudflare Worker + D1 + static assets.
 * Analytics counts page visits and outbound button clicks separately.
 * No raw IP addresses or HTTP referrers are stored.
 */

const SESSION_COOKIE = 'lh_session';
const VISITOR_COOKIE = 'lh_visitor';
const SOURCE_COOKIE = 'lh_source';
const WEEK_MS = 7 * 86400000;
const SESSION_TTL = WEEK_MS;
const RESERVED = new Set(['admin', 'admn', 'api', 'out', 'button-icon', 'login', 'demo', 'go', 'favicon', 'manifest', 'icon', 'robots', 'index', 'assets', 'site-icon','sw','notifications']);
const NAV_BOTS = /bot|crawl|spider|slurp|preview|facebookexternalhit|twitterbot|telegrambot|discordbot|whatsapp|linkedinbot|pinterest|headless|lighthouse|google-inspectiontool/i;
const VALID_SLUG = /^[a-z][a-z0-9_-]{0,39}$/;
const COLOR_CHOICES = new Set(['#e9eefc','#f9e8e7','#f9edd7','#e4f0e9','#ede8f9','#e8f3f5','#f2ece6','#f5e9f1']);

export function isValidSlug(slug) { return VALID_SLUG.test(slug) && !RESERVED.has(slug); }
export function validHttpUrl(value) {
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && Boolean(url.hostname) && !url.username && !url.password; }
  catch { return false; }
}
export function periodStart(period, now = Date.now()) {
  const date = new Date(now);
  const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  if (period === 'today') return day;
  if (period === 'week') return day - 6 * 86400000;
  if (period === 'month') return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  return 0;
}
export function deviceType(ua = '') {
  if (/ipad|tablet/i.test(ua)) return 'Tablet';
  if (/iphone|ipod|mobile|android/i.test(ua)) return 'Mobile';
  return 'Desktop';
}
function noStore(response) { response.headers.set('Cache-Control', 'no-store, private'); return response; }
function json(data, status = 200) { return noStore(new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } })); }
function fail(message, status = 400) { return json({ error: message }, status); }
function cookie(request, key) {
  return (request.headers.get('Cookie') || '').split(';').map((item) => item.trim()).find((item) => item.startsWith(`${key}=`))?.slice(key.length + 1) || '';
}
function cookieHeader(name, value, request, { maxAge = 31536000, sameSite = 'Lax' } = {}) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${name}=${encodeURIComponent(value)}; HttpOnly; Path=/; Max-Age=${maxAge}; SameSite=${sameSite}${secure}`;
}
function validVisitorId(value) { return /^[a-f0-9]{8}-[a-f0-9-]{27,36}$/i.test(value); }
function visitorFrom(request) {
  const existing = cookie(request, VISITOR_COOKIE);
  return existing && validVisitorId(existing) ? { value: existing, created: false } : { value: crypto.randomUUID(), created: true };
}
function countryFrom(request) {
  // Cloudflare supplies a geolocated ISO country in production. A local Worker
  // cannot reliably identify the visitor's real country (and may report the
  // development proxy's country), so we intentionally display Unknown there.
  const hostname = new URL(request.url).hostname;
  if (['localhost', '127.0.0.1', '::1'].includes(hostname) || hostname.endsWith('.localhost')) return null;
  const value = request.cf?.country || request.headers.get('CF-IPCountry');
  return typeof value === 'string' && /^[A-Z]{2}$/.test(value) && value !== 'XX' && value !== 'T1' ? value : null;
}
function shouldCount(request) {
  const ua = request.headers.get('User-Agent') || '';
  if (NAV_BOTS.test(ua)) return false;
  if (request.headers.get('Purpose')?.includes('prefetch') || request.headers.get('Sec-Purpose')?.includes('prefetch')) return false;
  if (request.headers.get('X-Moz') === 'prefetch') return false;
  return true;
}
function trackingCookies(response, request, visitor, sourceCookie = null) {
  if (visitor.created) response.headers.append('Set-Cookie', cookieHeader(VISITOR_COOKIE, visitor.value, request));
  if (sourceCookie !== null) response.headers.append('Set-Cookie', cookieHeader(SOURCE_COOKIE, sourceCookie, request));
}
function respondRedirect(url, status = 302) { return noStore(new Response(null, { status, headers: { Location: url } })); }
function apiOriginAllowed(request) {
  const origin = request.headers.get('Origin');
  return origin === new URL(request.url).origin;
}
async function bodyJson(request, maximum = 16384) {
  if ((Number(request.headers.get('Content-Length') || 0)) > maximum) throw new Error('Request is too large');
  const raw = await request.text();
  if (raw.length > maximum) throw new Error('Request is too large');
  try { return JSON.parse(raw); } catch { throw new Error('Invalid JSON'); }
}
function text(value, max = 100) { return String(value ?? '').trim().slice(0, max); }
function safeColor(value) { return COLOR_CHOICES.has(value) ? value : '#e9eefc'; }
function bool(value) { return value === true || value === 'on' || value === 1 || value === '1' ? 1 : 0; }
function safeFavicon(value) {
  if (value === '') return '';
  if (typeof value !== 'string' || value.length > 85000) throw new Error('Favicon is too large (max 60 KB)');
  const match = /^data:image\/(png|webp|x-icon|vnd\.microsoft\.icon);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(value);
  if (!match) throw new Error('Use a PNG, WebP or ICO file for the favicon');
  let bytes;
  try { bytes = atob(match[2]); } catch { throw new Error('Invalid favicon image'); }
  if (bytes.length > 61440 || !bytes.length) throw new Error('Favicon is too large (max 60 KB)');
  const signature = [...bytes.slice(0, 12)].map(c => c.charCodeAt(0));
  const png = signature.slice(0,8).join(',') === '137,80,78,71,13,10,26,10';
  const ico = signature.slice(0,4).join(',') === '0,0,1,0';
  const webp = bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WEBP';
  if (!(png || ico || webp)) throw new Error('Invalid favicon file signature');
  return value;
}

function safeProfileImage(value, label = 'Profile image') {
  if (value === '') return '';
  if (typeof value !== 'string' || value.length > 360000) throw new Error(`${label} is too large (max 256 KB)`);
  const match = /^data:image\/(png|webp|jpeg);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(value);
  if (!match) throw new Error(`${label}: upload a PNG, WebP or JPEG image`);
  let bytes;
  try { bytes = atob(match[2]); } catch { throw new Error(`Invalid ${label.toLowerCase()} image`); }
  if (!bytes.length || bytes.length > 262144) throw new Error(`${label} is too large (max 256 KB)`);
  const start = [...bytes.slice(0, 12)].map(character => character.charCodeAt(0));
  const png = start.slice(0,8).join(',') === '137,80,78,71,13,10,26,10';
  const webp = bytes.startsWith('RIFF') && bytes.slice(8,12) === 'WEBP';
  const jpeg = start[0] === 255 && start[1] === 216 && start[2] === 255;
  if ((match[1] === 'png' && !png) || (match[1] === 'webp' && !webp) || (match[1] === 'jpeg' && !jpeg)) throw new Error(`Invalid ${label.toLowerCase()} file signature`);
  return value;
}

async function buttonIcon(request, env, identifier) {
  if (!/^\d+$/.test(identifier)) return fail('Icon not found', 404);
  const button = await env.DB.prepare('SELECT icon_mode,icon_data FROM buttons WHERE id = ? AND active=1')
    .bind(Number(identifier)).first();
  if (!button || button.icon_mode !== 'upload' || !button.icon_data) return fail('Icon not found', 404);
  const data = safeFavicon(button.icon_data);
  const [, type, encoded] = /^data:(image\/[^;]+);base64,(.*)$/.exec(data);
  const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
  return new Response(request.method === 'HEAD' ? null : bytes, {
    headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' }
  });
}
async function siteIcon(request, env) {
  const row = await env.DB.prepare('SELECT favicon_data FROM settings WHERE id=1').first();
  if (!row?.favicon_data) return env.ASSETS.fetch(new Request(new URL(new URL(request.url).pathname === '/favicon.ico' ? '/favicon.ico' : '/icon.svg', request.url), request));
  const data = safeFavicon(row.favicon_data);
  const match = /^data:(image\/[^;]+);base64,(.*)$/.exec(data);
  const decoded = atob(match[2]);
  const bytes = Uint8Array.from(decoded, char => char.charCodeAt(0));
  return new Response(request.method === 'HEAD' ? null : bytes, {
    headers: { 'Content-Type': match[1], 'Cache-Control': 'no-cache', 'X-Content-Type-Options':'nosniff' }
  });
}
function toHex(buffer) { return [...new Uint8Array(buffer)].map((v) => v.toString(16).padStart(2, '0')).join(''); }
async function sha256(value) { return toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))); }
async function hmacHex(secret, value) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value)));
}
function secureEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
function isConfigured(env) { return Boolean(env.ADMIN_PASSWORD && env.SESSION_SECRET && env.ADMIN_PASSWORD.length >= 8 && env.SESSION_SECRET.length >= 32); }
async function isAuthenticated(request, env) {
  const token = cookie(request, SESSION_COOKIE);
  if (!/^[a-f0-9]{64}$/.test(token)) return false;
  const hash = await sha256(token);
  const session = await env.DB.prepare('SELECT token_hash FROM admin_sessions WHERE token_hash = ? AND expires_at > ?').bind(hash, Date.now()).first();
  return Boolean(session);
}
async function login(request, env) {
  if (!isConfigured(env)) return fail('Admin secrets are not configured. See README.md.', 503);
  const data = await bodyJson(request);
  const provided = String(data.password ?? '');
  if (provided.length > 256) return fail('Invalid credentials', 401);
  // Store only a keyed digest, never the raw client IP address.
  const clientKey = await hmacHex(env.SESSION_SECRET, request.headers.get('CF-Connecting-IP') || 'local-dev');
  const now = Date.now();
  const attempts = await env.DB.prepare('SELECT failures, window_start FROM login_attempts WHERE key_hash = ?').bind(clientKey).first();
  if (attempts && attempts.window_start > now - 900000 && attempts.failures >= 8) return fail('Too many attempts. Try again in 15 minutes.', 429);
  const expected = await hmacHex(env.SESSION_SECRET, env.ADMIN_PASSWORD);
  const actual = await hmacHex(env.SESSION_SECRET, provided);
  if (!secureEqual(actual, expected)) {
    await env.DB.prepare(`INSERT INTO login_attempts(key_hash,failures,window_start) VALUES (?,1,?)
      ON CONFLICT(key_hash) DO UPDATE SET failures = CASE WHEN window_start < ? THEN 1 ELSE failures+1 END,
      window_start = CASE WHEN window_start < ? THEN excluded.window_start ELSE window_start END`)
      .bind(clientKey, now, now-900000, now-900000).run();
    return fail('Invalid credentials', 401);
  }
  await env.DB.prepare('DELETE FROM login_attempts WHERE key_hash = ?').bind(clientKey).run();
  const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare('INSERT INTO admin_sessions(token_hash,expires_at) VALUES (?,?)').bind(await sha256(token), now + SESSION_TTL).run();
  const response = json({ ok: true });
  response.headers.append('Set-Cookie', cookieHeader(SESSION_COOKIE, token, request, { maxAge: 604800, sameSite: 'Strict' }));
  return response;
}
async function logout(request, env) {
  const token = cookie(request, SESSION_COOKIE);
  if (/^[a-f0-9]{64}$/.test(token)) await env.DB.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').bind(await sha256(token)).run();
  const response = json({ ok: true });
  response.headers.append('Set-Cookie', cookieHeader(SESSION_COOKIE, '', request, { maxAge: 0, sameSite: 'Strict' }));
  return response;
}
function pushConfig(env) {
  const publicKey = String(env.VAPID_PUBLIC_KEY || '');
  const privateKey = String(env.VAPID_PRIVATE_KEY || '');
  const subject = String(env.VAPID_SUBJECT || '');
  try {
    if (decodeB64url(publicKey).length !== 65 || decodeB64url(privateKey).length !== 32 || !/^(mailto:|https:\/\/)/.test(subject)) return null;
    return { publicKey, privateKey, subject };
  } catch { return null; }
}
function validNotificationSettings(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('Invalid notification settings');
  const sourceFilter = String(payload.source_filter || 'all');
  const cooldown = Number(payload.cooldown_seconds);
  if (sourceFilter !== 'all' && !/^[1-9]\d{0,9}$/.test(sourceFilter)) throw new Error('Invalid source filter');
  if (![0,60,300,900].includes(cooldown)) throw new Error('Invalid notification interval');
  return {
    enabled: bool(payload.enabled), notify_views: bool(payload.notify_views),
    notify_unique: bool(payload.notify_unique), notify_outbound: bool(payload.notify_outbound),
    source_filter: sourceFilter, cooldown_seconds: cooldown,
    device_name: text(payload.device_name, 48) || 'My Android device',
  };
}
async function endpointHash(endpoint) { return sha256(endpoint); }
async function notificationsApi(request, env, operation, method) {
  const config = pushConfig(env);
  if (operation === 'status' && method === 'GET') {
    const stored = await env.DB.prepare('SELECT endpoint_hash,device_name,enabled,notify_views,notify_unique,notify_outbound,source_filter,cooldown_seconds,created_at FROM push_subscriptions ORDER BY created_at DESC LIMIT 10').all();
    return json({ available: Boolean(config), publicKey: config?.publicKey || null, devices: stored.results });
  }
  if (!config) return fail('VAPID keys are not configured. See README.md.', 503);
  if (operation === 'subscribe' && method === 'POST') {
    const incoming = await bodyJson(request, 5000);
    if (!validPushSubscription(incoming)) return fail('Browser push subscription is invalid or unsupported', 400);
    const hash = await endpointHash(incoming.endpoint);
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').first();
    const existing = await env.DB.prepare('SELECT endpoint_hash FROM push_subscriptions WHERE endpoint_hash=?').bind(hash).first();
    if (!existing && Number(count?.n) >= 8) return fail('Maximum 8 subscribed devices. Remove an old device first.', 409);
    const now = Date.now();
    await env.DB.prepare(`INSERT INTO push_subscriptions (endpoint_hash,endpoint,p256dh,auth,device_name,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(endpoint_hash) DO UPDATE SET
      endpoint=excluded.endpoint,p256dh=excluded.p256dh,auth=excluded.auth,updated_at=excluded.updated_at`)
      .bind(hash,incoming.endpoint,incoming.keys.p256dh,incoming.keys.auth,text(incoming.device_name,48)||'My Android device',now,now).run();
    return json({ ok: true, endpoint_hash: hash }, 201);
  }
  if (operation === 'preferences' && method === 'PUT') {
    const data = await bodyJson(request, 4000);
    if (!/^[0-9a-f]{64}$/.test(String(data.endpoint_hash || ''))) return fail('Invalid device ID');
    const prefs = validNotificationSettings(data);
    const result = await env.DB.prepare(`UPDATE push_subscriptions SET device_name=?,enabled=?,notify_views=?,notify_unique=?,notify_outbound=?,source_filter=?,cooldown_seconds=?,updated_at=? WHERE endpoint_hash=?`)
      .bind(prefs.device_name,prefs.enabled,prefs.notify_views,prefs.notify_unique,prefs.notify_outbound,prefs.source_filter,prefs.cooldown_seconds,Date.now(),data.endpoint_hash).run();
    if (!result.meta.changes) return fail('Device not found', 404);
    return json({ ok:true });
  }
  if (operation === 'device' && method === 'DELETE') {
    const data = await bodyJson(request, 2000);
    if (!/^[0-9a-f]{64}$/.test(String(data.endpoint_hash || ''))) return fail('Invalid device ID');
    const result = await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint_hash=?').bind(data.endpoint_hash).run();
    if (!result.meta.changes) return fail('Device not found',404);
    return json({ ok:true });
  }
  if (operation === 'test' && method === 'POST') {
    const data = await bodyJson(request, 2000);
    const hash = String(data.endpoint_hash || '');
    if (!/^[0-9a-f]{64}$/.test(hash)) return fail('Invalid device ID');
    const now = Date.now();
    const update = await env.DB.prepare('UPDATE push_subscriptions SET last_test_at=? WHERE endpoint_hash=? AND last_test_at < ?')
      .bind(now,hash,now-30000).run();
    if (!update.meta.changes) return fail('Test not available. Wait 30 seconds or check the device.',429);
    const device = await env.DB.prepare('SELECT endpoint,p256dh,auth FROM push_subscriptions WHERE endpoint_hash=?').bind(hash).first();
    if (!device) return fail('Device not found',404);
    try {
      const delivered = await sendWebPush({endpoint:device.endpoint, keys:{p256dh:device.p256dh,auth:device.auth}},
        {title:'LinkHub · Test',body:'Push notifications are connected.',url:'/admn'},config);
      await delivered.body?.cancel();
      if (delivered.status === 404 || delivered.status === 410) {
        await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint_hash=?').bind(hash).run();
        return fail('This browser push subscription expired. Enable notifications again on your Android device.',410);
      }
      if (!delivered.ok) {
        console.warn('Push test rejected by browser push service', {status:delivered.status});
        // A failed test must not make the admin wait for the 30-second test interval.
        await env.DB.prepare('UPDATE push_subscriptions SET last_test_at=0 WHERE endpoint_hash=? AND last_test_at=?').bind(hash,now).run();
        if (delivered.status >= 300 && delivered.status < 400) return fail('The browser push service unexpectedly redirected the request. Re-enable notifications on your device.',502);
        if (delivered.status === 401 || delivered.status === 403) return fail(`Push service rejected authentication (${delivered.status}). Check the VAPID key pair and subject on Cloudflare.`,502);
        if (delivered.status === 429) return fail('Browser push service rate-limited this request. Try again later.',503);
        return fail(`Browser push service did not accept the notification (HTTP ${delivered.status}).`,502);
      }
      return json({ ok:true, accepted:true });
    } catch (error) {
      console.error('Push test request failed:',error instanceof Error ? error.message : String(error));
      await env.DB.prepare('UPDATE push_subscriptions SET last_test_at=0 WHERE endpoint_hash=? AND last_test_at=?').bind(hash,now).run();
      return fail('Could not contact the browser push service. Check Worker logs and your network connection.',502);
    }
  }
  return fail('Unknown notification endpoint',404);
}
async function notifyForEvent(env, event) {
  const config = pushConfig(env);
  if (!config) return;
  const subscriptions = await env.DB.prepare('SELECT * FROM push_subscriptions WHERE enabled=1 LIMIT 8').all();
  if (!subscriptions.results.length) return;
  let firstView = false;
  if (event.kind === 'view' && subscriptions.results.some(s => s.notify_unique)) {
    const result = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE kind='view' AND visitor_id=?")
      .bind(event.visitorId).first();
    firstView = Number(result?.n) === 1;
  }
  const deliveries = subscriptions.results.map(async sub => {
    if (sub.source_filter !== 'all' && sub.source_filter !== String(event.sourceId ?? '')) return;
    let title = '';
    let body = '';
    if (event.kind === 'view') {
      if (firstView && sub.notify_unique) title = 'New visitor';
      else if (sub.notify_views) title = 'New page visit';
      else return;
      body = `${event.sourceName} · ${event.country || 'Unknown country'}`;
    } else if (event.kind === 'outbound' && sub.notify_outbound) {
      title = 'Destination click';
      body = `${event.buttonName} · via ${event.sourceName}`;
    } else return;
    const now = Date.now();
    const result = await env.DB.prepare('UPDATE push_subscriptions SET last_sent_at=? WHERE endpoint_hash=? AND last_sent_at <= ? AND enabled=1')
      .bind(now,sub.endpoint_hash,now-Number(sub.cooldown_seconds || 0)*1000).run();
    if (!result.meta.changes) return;
    try {
      const push = await sendWebPush({endpoint:sub.endpoint,keys:{p256dh:sub.p256dh,auth:sub.auth}},
        {title:`LinkHub · ${title}`, body, url:'/admn'},config);
      await push.body?.cancel();
      if ([404,410].includes(push.status)) await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint_hash=?').bind(sub.endpoint_hash).run();
      else if (!push.ok) {
        console.warn('Push service declined notification',push.status);
        await env.DB.prepare('UPDATE push_subscriptions SET last_sent_at=0 WHERE endpoint_hash=? AND last_sent_at=?').bind(sub.endpoint_hash,now).run();
      }
    } catch (error) {
      console.warn('Push delivery failed',error?.message || error);
      await env.DB.prepare('UPDATE push_subscriptions SET last_sent_at=0 WHERE endpoint_hash=? AND last_sent_at=?').bind(sub.endpoint_hash,now).run();
    }
  });
  await Promise.allSettled(deliveries);
}
async function recordEvent(env, event) {
  const now = Date.now();
  let result;
  if (event.kind === 'view') {
    // Atomic idempotency: a duplicate event key OR a rapid retry from the same
    // anonymous browser + source never creates another row or another push.
    result = await env.DB.prepare(`INSERT OR IGNORE INTO events
      (kind,source_id,source_name,button_id,button_name,visitor_id,country,device,occurred_at,event_key)
      SELECT ?,?,?,?,?,?,?,?,?,?
      WHERE NOT EXISTS (
        SELECT 1 FROM events WHERE kind='view' AND visitor_id=?
        AND source_id IS ? AND occurred_at >= ?
      )`).bind(event.kind,event.sourceId,event.sourceName,event.buttonId,event.buttonName,
      event.visitorId,event.country,event.device,now,event.eventKey,
      event.visitorId,event.sourceId,now-8000).run();
  } else {
    result = await env.DB.prepare(`INSERT INTO events(kind,source_id,source_name,button_id,button_name,visitor_id,country,device,occurred_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).bind(event.kind, event.sourceId, event.sourceName,
      event.buttonId, event.buttonName, event.visitorId, event.country, event.device, now).run();
  }
  if (!result?.meta?.changes) return; // Count and notify once per accepted event.
  // Push failures never interrupt tracking or block the visitor.
  try { await notifyForEvent(env, event); } catch (error) { console.warn('Notification dispatch unavailable',error?.message || error); }
}
function scheduleRecord(ctx, env, event) { ctx.waitUntil(recordEvent(env, event).catch((error) => console.error('Event insert failed', error))); }
async function landing(request, env, ctx, source = null, track = true) {
  const asset = await env.ASSETS.fetch(
    new Request(new URL("/", request.url), request),
  );
  if (!asset.ok) return new Response('index.html was not found', { status: 500 });
  const pageBody = track || request.method === 'HEAD' ? asset.body
    : (await asset.text())
        .replace('href="/manifest.webmanifest"', 'href="/admin.webmanifest?icon=clear-bg"')
        .replace('href="/site-icon"', 'href="/icons/admin-favicon.ico?icon=clear-bg"');
  const pageHeaders = new Headers(asset.headers);
  if (!track) { pageHeaders.delete('Content-Length'); pageHeaders.delete('ETag'); }
  const response = noStore(new Response(request.method === 'HEAD' ? null : pageBody, { status: asset.status, headers: pageHeaders }));
  if (request.method === 'GET') {
    const visitor = visitorFrom(request);
    if (track) trackingCookies(response, request, visitor, source ? String(source.id) : '');
    // Public HTML responses set the visitor/source cookies only. A confirmed
    // client-side page render sends POST /api/visit; prefetching never counts.

  }
  return response;
}
async function recordVisitFromBrowser(request, env, ctx) {
  if (!apiOriginAllowed(request)) return fail('Invalid request origin',403);
  if (!shouldCount(request)) return json({ok:true, recorded:false});
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) return fail('JSON required',415);
  const payload = await bodyJson(request, 256);
  const eventKey = payload?.event_id;
  const path = payload?.path;
  if (typeof eventKey !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(eventKey)) return fail('Invalid visit ID',400);
  if (typeof path !== 'string' || path.length > 80) return fail('Invalid entry path',400);
  let source = null;
  if (path !== '/') {
    if (!/^\/[a-z][a-z0-9_-]{0,39}\/?$/.test(path)) return fail('Invalid entry path',400);
    const slug = path.replace(/^\/+|\/+$/g,'');
    source = await env.DB.prepare('SELECT id,name FROM sources WHERE slug=? AND active=1').bind(slug).first();
    if (!source) return fail('Unknown traffic source',404);
  }
  const visitor = visitorFrom(request);
  const response = json({ok:true});
  trackingCookies(response, request, visitor);
  scheduleRecord(ctx, env, {
    kind:'view', sourceId:source?.id ?? null, sourceName:source?.name ?? 'Direct',
    buttonId:null, buttonName:null, visitorId:visitor.value, eventKey,
    country:countryFrom(request), device:deviceType(request.headers.get('User-Agent') || '')
  });
  return response;
}

async function goOutbound(request, env, ctx, identifier) {
  if (!/^\d+$/.test(identifier)) return fail('Link not found', 404);
  const button = await env.DB.prepare('SELECT id, title, url, active FROM buttons WHERE id = ?').bind(Number(identifier)).first();
  if (!button || !button.active || !validHttpUrl(button.url)) return fail('Link not found', 404);
  const response = respondRedirect(button.url);
  if (request.method === 'GET') {
    const visitor = visitorFrom(request);
    trackingCookies(response, request, visitor);
    if (shouldCount(request)) {
      const storedSource = cookie(request, SOURCE_COOKIE);
      const source = /^\d+$/.test(storedSource)
        ? await env.DB.prepare('SELECT id, name FROM sources WHERE id = ?').bind(Number(storedSource)).first()
        : null;
      scheduleRecord(ctx, env, {
        kind: 'outbound', sourceId: source?.id ?? null, sourceName: source?.name ?? 'Direct',
        buttonId: button.id, buttonName: button.title, visitorId: visitor.value,
        country: countryFrom(request), device: deviceType(request.headers.get('User-Agent') || '')
      });
    }
  }
  return response;
}
async function publicData(env) {
  const [profile, links] = await Promise.all([
    env.DB.prepare('SELECT display_name,headline,bio,avatar_url,avatar_data,cover_image_url,cover_image_data,accent_color,avatar_text,avatar_background,avatar_shape,feature_first_link,updated_at FROM settings WHERE id=1').first(),
    env.DB.prepare('SELECT id,title,subtitle,accent,url,icon_mode,icon_url FROM buttons WHERE active=1 ORDER BY sort_order ASC,id ASC').all()
  ]);
  return json({ profile, links: links.results });
}
function verifyAdminPayload(path, method, data) {
  if (path === 'profile') {
    const display_name = text(data.display_name, 80);
    const headline = text(data.headline, 140);
    const bio = text(data.bio, 300);
    const avatar_url = text(data.avatar_url, 700);
    const avatar_text = text(data.avatar_text, 8);
    const avatar_background = /^#[a-fA-F0-9]{6}$/.test(data.avatar_background) ? data.avatar_background : '#142849';
    const avatar_shape = ['rounded','square','circle'].includes(data.avatar_shape) ? data.avatar_shape : 'rounded';
    const cover_image_url = text(data.cover_image_url, 1000);
    const cover_image_data = safeProfileImage(data.cover_image_data ?? '', 'Cover image');
    const avatar_data = safeProfileImage(data.avatar_data ?? '', 'Avatar');
    const favicon_data = safeFavicon(data.favicon_data ?? '');
    const accent_color = /^#[a-fA-F0-9]{6}$/.test(data.accent_color) ? data.accent_color : '#4267e9';
    const feature_first_link = bool(data.feature_first_link);
    if (!display_name || (avatar_url && !validHttpUrl(avatar_url)) || (cover_image_url && !validHttpUrl(cover_image_url))) throw new Error('Please enter a valid name and image URLs');
    return { display_name, headline, bio, avatar_url, avatar_data, cover_image_url, cover_image_data, accent_color, avatar_text, avatar_background, avatar_shape, favicon_data, feature_first_link };
  }
  if (path === 'sources') {
    const name = text(data.name, 60);
    const slug = text(data.slug, 40).toLowerCase();
    if (!name || !isValidSlug(slug)) throw new Error('Use a name and a URL slug (letters, numbers, _ or -)');
    return { name, slug, active: bool(data.active !== false) };
  }
  if (path === 'buttons') {
    const title = text(data.title, 70);
    const subtitle = text(data.subtitle, 120);
    const url = text(data.url, 1800);
    const category = 'Links'; // Legacy D1 field retained for backward compatibility.
    const accent = safeColor(data.accent);
    const active = bool(data.active);
    const icon_mode = ['auto','url','upload','default'].includes(data.icon_mode) ? data.icon_mode : 'auto';
    const icon_url = text(data.icon_url, 1800);
    const icon_data = safeFavicon(data.icon_data ?? '');
    if (!title || !validHttpUrl(url)) throw new Error('Please enter a title and valid http(s) URL');
    if (icon_mode === 'url' && !validHttpUrl(icon_url)) throw new Error('Please enter a valid icon image URL');
    if (icon_mode === 'upload' && !icon_data) throw new Error('Upload an icon image to use upload mode');
    return { title, subtitle, url, category, accent, active, icon_mode, icon_url, icon_data };
  }
  throw new Error(`Unknown resource: ${path} (${method})`);
}
function periodName(input) { return ['today', 'week', 'month', 'all'].includes(input) ? input : 'week'; }
async function analytics(env, period) {
  const start = periodStart(period);
  const last14 = periodStart('today') - 13 * 86400000;
  const [summary, sourceBreakdown, outboundBreakdown, countryBreakdown, chart, recent] = await Promise.all([
    env.DB.prepare(`SELECT kind,COUNT(*) AS total,COUNT(DISTINCT visitor_id) AS visitors FROM events WHERE occurred_at >= ? GROUP BY kind`).bind(start).all(),
    env.DB.prepare(`SELECT source_name AS name, COUNT(*) AS total, COUNT(DISTINCT visitor_id) AS visitors
       FROM events WHERE kind='view' AND occurred_at >= ? GROUP BY source_name ORDER BY total DESC LIMIT 30`).bind(start).all(),
    env.DB.prepare(`SELECT button_name AS name, COUNT(*) AS total, COUNT(DISTINCT visitor_id) AS visitors
       FROM events WHERE kind='outbound' AND occurred_at >= ? GROUP BY button_name ORDER BY total DESC LIMIT 30`).bind(start).all(),
    env.DB.prepare(`SELECT COALESCE(country,'Unknown') AS name,COUNT(*) AS total FROM events WHERE kind='view' AND occurred_at >= ? GROUP BY country ORDER BY total DESC LIMIT 12`).bind(start).all(),
    env.DB.prepare(`SELECT date(occurred_at / 1000,'unixepoch') AS day,
       SUM(CASE WHEN kind='view' THEN 1 ELSE 0 END) AS views,
       SUM(CASE WHEN kind='outbound' THEN 1 ELSE 0 END) AS outbound
       FROM events WHERE occurred_at >= ? GROUP BY day ORDER BY day DESC`).bind(last14).all(),
    env.DB.prepare(`SELECT id, kind, source_name, button_name, country, device, visitor_id, occurred_at
       FROM events WHERE occurred_at >= ? ORDER BY occurred_at DESC LIMIT 80`).bind(start).all()
  ]);
  const today = periodStart('today');
  const mapping = new Map(chart.results.map((row) => [row.day, row]));
  const filledChart = Array.from({ length: 14 }, (_, index) => {
    const day = new Date(today - index * 86400000).toISOString().slice(0, 10);
    return { day, views: mapping.get(day)?.views ?? 0, outbound: mapping.get(day)?.outbound ?? 0 };
  });
  const kinds = Object.fromEntries(summary.results.map((row) => [row.kind, { total: row.total, unique: row.visitors }]));
  return json({ period, summary: { views: kinds.view || { total: 0, unique: 0 }, outbound: kinds.outbound || { total: 0, unique: 0 } },
    sources: sourceBreakdown.results, buttons: outboundBreakdown.results,
    countries: countryBreakdown.results, chart: filledChart, recent: recent.results });
}
async function adminApi(request, env, path, method) {
  if (path === 'session' && method === 'GET') return json({ authenticated: await isAuthenticated(request, env), configured: isConfigured(env) });
  if (method !== 'GET' && !apiOriginAllowed(request)) return fail('Invalid request origin', 403);
  if (path === 'login' && method === 'POST') return login(request, env);
  if (path === 'logout' && method === 'POST') return logout(request, env);
  if (!(await isAuthenticated(request, env))) return fail('Please sign in', 401);

  if (path === 'state' && method === 'GET') {
    const [profile, sources, buttons] = await Promise.all([
      env.DB.prepare('SELECT * FROM settings WHERE id=1').first(),
      env.DB.prepare('SELECT * FROM sources ORDER BY created_at ASC,id ASC').all(),
      env.DB.prepare('SELECT * FROM buttons ORDER BY sort_order ASC,id ASC').all(),
    ]);
    return json({ profile, sources: sources.results, buttons: buttons.results });
  }
  if (path === 'analytics' && method === 'GET') return analytics(env, periodName(new URL(request.url).searchParams.get('period')));
  if (path === 'analytics/details' && method === 'GET') {
    const params = new URL(request.url).searchParams;
    const metric = params.get('metric');
    if (!['views','unique','outbound'].includes(metric)) return fail('Unknown metric');
    const start = periodStart(periodName(params.get('period')));
    const kind = metric === 'outbound' ? 'outbound' : 'view';
    // A row per browser for Unique visitors, newest activity for other metrics.
    const sql = metric === 'unique'
      ? `SELECT e.id,e.kind,e.source_name,e.button_name,e.country,e.device,e.visitor_id,e.occurred_at
         FROM events e INNER JOIN (
            SELECT visitor_id,MIN(occurred_at) AS first_seen FROM events
            WHERE kind='view' AND occurred_at >= ? GROUP BY visitor_id
         ) u ON e.visitor_id = u.visitor_id AND e.occurred_at = u.first_seen
         WHERE e.kind='view' AND e.occurred_at >= ? GROUP BY e.visitor_id
         ORDER BY e.occurred_at DESC LIMIT 250`
      : `SELECT id,kind,source_name,button_name,country,device,visitor_id,occurred_at
         FROM events WHERE kind = ? AND occurred_at >= ? ORDER BY occurred_at DESC LIMIT 250`;
    const results = metric === 'unique'
      ? await env.DB.prepare(sql).bind(start,start).all()
      : await env.DB.prepare(sql).bind(kind,start).all();
    return json({ metric, period:periodName(params.get('period')), records:results.results, limit:250 });
  }
  if (path.startsWith('events/') && method === 'DELETE') {
    const rawId = path.slice('events/'.length);
    if (!/^[1-9]\d{0,15}$/.test(rawId) || !Number.isSafeInteger(Number(rawId))) return fail('Invalid event ID', 400);
    const result = await env.DB.prepare('DELETE FROM events WHERE id = ?').bind(Number(rawId)).run();
    if (!result.meta.changes) return fail('Event not found', 404);
    return json({ ok: true, deleted: Number(rawId) });
  }
  if (path === 'profile' && method === 'PUT') {
    const data = verifyAdminPayload(path, method, await bodyJson(request, 850000));
    await env.DB.prepare(`UPDATE settings SET display_name=?,headline=?,bio=?,avatar_url=?,avatar_data=?,cover_image_url=?,cover_image_data=?,accent_color=?,avatar_text=?,avatar_background=?,avatar_shape=?,favicon_data=?,feature_first_link=?,updated_at=? WHERE id=1`)
      .bind(data.display_name,data.headline,data.bio,data.avatar_url,data.avatar_data,data.cover_image_url,data.cover_image_data,data.accent_color,data.avatar_text,data.avatar_background,data.avatar_shape,data.favicon_data,data.feature_first_link,Date.now()).run();
    return json({ ok: true });
  }
  const parts = path.split('/');
  const table = parts[0];
  if (!['sources','buttons'].includes(table)) return fail('Endpoint not found',404);
  const id = parts[1] && /^\d+$/.test(parts[1]) ? Number(parts[1]) : null;
  if (parts.length > 2 || (parts.length === 2 && !id)) return fail('Invalid item ID', 400);

  if (method === 'POST' && !id) {
    const data = verifyAdminPayload(table, method, await bodyJson(request, table === 'buttons' ? 128000 : 16384));
    if (table === 'sources') {
      await env.DB.prepare('INSERT INTO sources(name,slug,active,created_at) VALUES(?,?,?,?)')
        .bind(data.name,data.slug,data.active,Date.now()).run();
    } else {
      const top = await env.DB.prepare('SELECT MIN(sort_order) AS first FROM buttons').first();
      await env.DB.prepare(`INSERT INTO buttons(title,subtitle,url,category,accent,active,sort_order,created_at,icon_mode,icon_url,icon_data) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(data.title,data.subtitle,data.url,data.category,data.accent,data.active,Number(top?.first ?? 1)-1,Date.now(),data.icon_mode,data.icon_url,data.icon_data).run();
    }
    return json({ ok: true },201);
  }
  if (method === 'PUT' && id) {
    const data = verifyAdminPayload(table, method, await bodyJson(request, table === 'buttons' ? 128000 : 16384));
    const sql = table === 'sources' ? 'UPDATE sources SET name=?,slug=?,active=? WHERE id=?'
      : 'UPDATE buttons SET title=?,subtitle=?,url=?,category=?,accent=?,active=?,icon_mode=?,icon_url=?,icon_data=? WHERE id=?';
    const values = table === 'sources' ? [data.name,data.slug,data.active,id]
      : [data.title,data.subtitle,data.url,data.category,data.accent,data.active,data.icon_mode,data.icon_url,data.icon_data,id];
    const result = await env.DB.prepare(sql).bind(...values).run();
    if (!result.meta.changes) return fail('Item not found',404);
    return json({ ok: true });
  }
  if (method === 'DELETE' && id) {
    const result = await env.DB.prepare(table === 'sources' ? 'DELETE FROM sources WHERE id=?' : 'DELETE FROM buttons WHERE id=?').bind(id).run();
    if (!result.meta.changes) return fail('Item not found',404);
    return json({ ok: true });
  }
  if (method === 'PATCH' && table === 'buttons' && path === 'buttons/order') return fail('Use buttons/order endpoint',400);
  return fail('Method not allowed', 405);
}
async function reorderButtons(request, env) {
  const data = await bodyJson(request);
  const list = data.ids;
  if (!Array.isArray(list) || list.length > 200 || list.some((id) => !Number.isInteger(id) || id <= 0) || new Set(list).size !== list.length) return fail('Invalid button list');
  const existing = await env.DB.prepare('SELECT id FROM buttons').all();
  if (existing.results.length !== list.length || existing.results.some((row) => !list.includes(row.id))) return fail('Button list changed; refresh and try again',409);
  if (list.length) await env.DB.batch(list.map((id,index) => env.DB.prepare('UPDATE buttons SET sort_order=? WHERE id=?').bind(index,id)));
  return json({ ok:true });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const method = request.method;
    const pathname = url.pathname;
    try {
      if (pathname.startsWith('/button-icon/') && (method === 'GET' || method === 'HEAD')) return await buttonIcon(request,env,pathname.slice('/button-icon/'.length));
      if ((pathname === '/site-icon' || pathname === '/favicon.ico') && (method === 'GET' || method === 'HEAD')) return await siteIcon(request,env);
      if (pathname === '/api/public' && method === 'GET') return await publicData(env);
      if (pathname === '/api/visit' && method === 'POST') return await recordVisitFromBrowser(request,env,ctx);
      if (pathname.startsWith('/api/admin/')) {
        if (!['GET','POST','PUT','PATCH','DELETE'].includes(method)) return fail('Method not allowed',405);
        const subpath = pathname.slice('/api/admin/'.length);
        if (subpath === 'buttons/order' && method === 'PATCH') {
          if (!apiOriginAllowed(request)) return fail('Invalid request origin',403);
          if (!(await isAuthenticated(request,env))) return fail('Please sign in',401);
          return await reorderButtons(request,env);
        }
        if (subpath.startsWith('notifications/')) {
          if (method !== 'GET' && !apiOriginAllowed(request)) return fail('Invalid request origin',403);
          if (!(await isAuthenticated(request,env))) return fail('Please sign in',401);
          return await notificationsApi(request,env,subpath.slice('notifications/'.length),method);
        }
        return await adminApi(request, env, subpath,method);
      }
      if (pathname.startsWith('/api/')) return fail('Endpoint not found',404);
      if (method !== 'GET' && method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
      if (pathname.startsWith('/out/')) return await goOutbound(request,env,ctx,pathname.slice('/out/'.length));
      if (pathname === '/admn' || pathname === '/admn/') return await landing(request,env,ctx,null,false);
      if (pathname === '/' || pathname === '' || pathname === '/index.html') return await landing(request,env,ctx,null);
      if (/^\/[a-z][a-z0-9_-]{0,39}\/?$/.test(pathname)) {
        const slug = pathname.replace(/^\/+|\/+$/g,'');
        const source = await env.DB.prepare('SELECT id,name,slug FROM sources WHERE slug = ? AND active=1').bind(slug).first();
        if (source) return await landing(request,env,ctx,source);
        return noStore(new Response('Page not found. Visit / for all links.', { status: 404, headers: {'Content-Type':'text/plain; charset=utf-8'} }));
      }
      return await env.ASSETS.fetch(request);
    } catch (error) {
      console.error('LinkHub handler error:',error);
      if (error?.message === 'Invalid JSON' || error?.message === 'Request is too large' || error?.message?.startsWith('Please enter') || error?.message?.startsWith('Use a name') || error?.message?.startsWith('Favicon') || error?.message?.startsWith('Invalid favicon') || error?.message?.startsWith('Use a PNG') || error?.message?.startsWith('Please enter a valid icon') || error?.message?.startsWith('Upload an icon') || error?.message?.startsWith('Avatar') || error?.message?.startsWith('Cover image') || error?.message?.startsWith('Invalid avatar') || error?.message?.startsWith('Invalid cover image') || error?.message?.startsWith('Invalid notification') || error?.message?.startsWith('Invalid source filter')) return fail(error.message,400);
      if (/UNIQUE constraint failed/i.test(error?.message || '')) return fail('This URL slug is already in use',409);
      return fail('Server error. Check Worker logs and D1 migrations.',500);
    }
  }
};
