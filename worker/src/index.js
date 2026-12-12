import { Room } from './room.js';
import { Media } from './media.js';
export { Room, Media };

const te = new TextEncoder(), td = new TextDecoder();
const TOKEN_TTL = 12 * 3600 * 1000;
const MAX_UPLOAD = 95 * 1024 * 1024; // Workers request-body limit is 100 MB on the free plan
const OK_TYPES = /^(image\/(webp|jpeg|png|gif|svg\+xml|avif)|video\/(mp4|webm|quicktime)|audio\/[\w.+-]+|application\/vnd\.openxmlformats-officedocument\.presentationml\.(presentation|slideshow))$/;

const json = (o, status = 200, h = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...h } });
const b64u = (buf) => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const hkey = (env) => crypto.subtle.importKey('raw', te.encode(env.SESSION_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

async function signToken(env, role = 'admin') {
  const body = b64u(te.encode(JSON.stringify({ r: role, exp: Date.now() + TOKEN_TTL })));
  return body + '.' + b64u(await crypto.subtle.sign('HMAC', await hkey(env), te.encode(body)));
}
async function verifyToken(env, tok) {
  if (!tok || !env.SESSION_KEY) return false;
  const [body, sig] = String(tok).split('.');
  if (!body || !sig) return false;
  try {
    if (!(await crypto.subtle.verify('HMAC', await hkey(env), unb64u(sig), te.encode(body)))) return false;
    const p = JSON.parse(td.decode(unb64u(body)));
    return (p.r === 'admin' || p.r === 'monitor') && p.exp > Date.now() ? p.r : false;
  } catch { return false; }
}
async function safeEqual(a, b) {
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', te.encode(a)), crypto.subtle.digest('SHA-256', te.encode(b))]);
  const A = new Uint8Array(x), B = new Uint8Array(y); let d = 0;
  for (let i = 0; i < A.length; i++) d |= A[i] ^ B[i];
  return d === 0;
}
// WebSocket browsers cannot set headers, so the admin socket sends the subprotocols ["lb", <token>]; the token never goes in the URL.
const wsToken = (req) => (req.headers.get('sec-websocket-protocol') || '').split(',').map((s) => s.trim()).find((s) => s && s !== 'lb');
const isAdmin = (req, env) => verifyToken(env, (req.headers.get('authorization') || '').replace(/^Bearer /i, '') || wsToken(req));
const room = (env) => env.ROOM.get(env.ROOM.idFromName('main'));
const roomCall = (env, path) => room(env).fetch('https://room' + path).then((r) => r.json());

function privateHost(h) {
  h = h.toLowerCase();
  return h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || /^(127\.|10\.|192\.168\.|169\.254\.|0\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || h.includes(':') || h === '[::1]';
}

async function embedCheck(raw, origin) {
  let u; try { u = new URL(raw); } catch { return { ok: false, reason: 'Not a valid URL' }; }
  if (!/^https?:$/.test(u.protocol) || privateHost(u.hostname)) return { ok: false, reason: 'URL not allowed' };
  try {
    let r;
    for (let hop = 0; ; hop++) {
      r = await fetch(u, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (EmbedCheck)' }, signal: AbortSignal.timeout(8000) });
      r.body && r.body.cancel();
      const loc = r.status >= 300 && r.status < 400 && r.headers.get('location');
      if (!loc) break;
      if (hop >= 5) return { ok: false, reason: 'Too many redirects' };
      try { u = new URL(loc, u); } catch { return { ok: false, reason: 'Bad redirect' }; }
      if (!/^https?:$/.test(u.protocol) || privateHost(u.hostname)) return { ok: false, reason: 'Redirects to a URL that is not allowed' };
    }
    const xfo = (r.headers.get('x-frame-options') || '').toLowerCase();
    const fa = /frame-ancestors\s+([^;]+)/i.exec(r.headers.get('content-security-policy') || '');
    let blocked = false, why = '';
    if (/deny|sameorigin/.test(xfo)) { blocked = true; why = 'X-Frame-Options: ' + xfo; }
    else if (fa && !/(^|\s)\*(\s|$)/.test(fa[1]) && !fa[1].includes(new URL(origin).host)) { blocked = true; why = 'CSP frame-ancestors restricts embedding'; }
    return { ok: true, status: r.status, blocked, reason: blocked ? why : r.ok ? 'Looks embeddable' : 'Site answered HTTP ' + r.status };
  } catch (e) { return { ok: false, reason: 'Could not reach the site' }; }
}

const isKey = (key) => /^[\w.-]{8,80}$/.test(key);
const media = (env, key) => env.MEDIA.get(env.MEDIA.idFromName(key));

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname;

    if (p === '/ws') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
      const admin = url.searchParams.get('role') === 'admin', who = admin ? await isAdmin(req, env) : null;
      if (admin && !who) return new Response('Unauthorized', { status: 401 });
      const r = new Request(req); r.headers.set('x-role', admin ? who : 'viewer');
      return room(env).fetch(r);
    }

    if (p.startsWith('/media/')) {
      const key = p.slice(7);
      if (!isKey(key) || !['GET', 'HEAD'].includes(req.method)) return new Response('Not found', { status: 404 });
      return media(env, key).fetch(req);
    }

    if (p === '/api/info') {
      const q = new URLSearchParams({ code: url.searchParams.get('code') || '', ip: req.headers.get('cf-connecting-ip') || 'x' });
      return json(await roomCall(env, '/info?' + q));
    }

    if (p === '/api/login' && req.method === 'POST') {
      if (!env.ADMIN_PASSWORD || !env.SESSION_KEY) return json({ error: 'Set the ADMIN_PASSWORD and SESSION_KEY secrets first.' }, 503);
      const ip = req.headers.get('cf-connecting-ip') || 'x', q = '/rl?ip=' + encodeURIComponent(ip);
      const chk = await roomCall(env, q + '&act=check');
      if (chk.blocked) return json({ error: `Too many attempts. Try again in ${chk.retry}s.` }, 429);
      let body = {}; try { body = await req.json(); } catch {}
      const pw = String(body.password || '');
      const role = (await safeEqual(pw, env.ADMIN_PASSWORD)) ? 'admin' : (env.VIEW_PASSWORD && (await safeEqual(pw, env.VIEW_PASSWORD))) ? 'monitor' : null;
      if (!role) { await roomCall(env, q + '&act=fail'); return json({ error: 'Wrong password' }, 401); }
      await roomCall(env, q + '&act=ok');
      return json({ token: await signToken(env, role), role });
    }

    if (p.startsWith('/api/')) {
      const who = await isAdmin(req, env);
      if (!who) return json({ error: 'Unauthorized' }, 401);
      if (p === '/api/me') return json({ ok: true, role: who });
      if (who !== 'admin') return json({ error: 'View-only account.' }, 403);

      if (p === '/api/upload' && req.method === 'PUT') {
        const type = (req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (!OK_TYPES.test(type)) return json({ error: 'File type not allowed: ' + type }, 415);
        const len = Number(req.headers.get('content-length') || 0);
        if (!len) return json({ error: 'Missing Content-Length' }, 411);
        if (len > MAX_UPLOAD) return json({ error: 'File over 95 MB. Compress it (about 720p) and retry.' }, 413);
        const ext = (/\.([a-z0-9]{2,5})$/i.exec(url.searchParams.get('name') || '') || [, type.split('/')[1].replace(/[^a-z0-9]/g, '').slice(0, 5)])[1].toLowerCase();
        const key = crypto.randomUUID().replace(/-/g, '') + '.' + ext;
        const r = await media(env, key).fetch('https://media/', { method: 'PUT', body: req.body, headers: { 'content-type': type, 'x-size': String(len) } });
        if (!r.ok) return json(await r.json(), r.status);
        return json({ url: '/media/' + key, size: len });
      }

      if (p.startsWith('/api/media/') && req.method === 'DELETE') {
        const key = decodeURIComponent(p.slice(11));
        if (!isKey(key)) return json({ error: 'Bad key' }, 400);
        await media(env, key).fetch('https://media/', { method: 'DELETE' }); return json({ ok: true });
      }

      if (p === '/api/embed-check') return json(await embedCheck(url.searchParams.get('url') || '', url.origin));
      return json({ error: 'Not found' }, 404);
    }

    return env.ASSETS.fetch(req);
  },
};
