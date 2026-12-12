// Durable Object: the single live room.
// Holds the authoritative state, the playlist, the server clock and the auto-mode scheduler.
// Uses the WebSocket Hibernation API so an idle room costs nothing.

const MAX_ITEMS = 300, MAX_LOG = 300, MAX_PAGES = 300;
const TYPES = ['ppt', 'pdf', 'doc', 'excel', 'image', 'video', 'website', 'screen'];
const PAGED = ['ppt', 'pdf', 'doc', 'excel', 'image'];
const HB = 5000;

const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const str = (v, n) => String(v ?? '').slice(0, n);
const num = (v, lo, hi, d = 0) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
const clean = (u) => { u = String(u || ''); return (u.startsWith('/media/') || /^https?:\/\//i.test(u)) ? u.slice(0, 1000) : ''; };
const tstamp = (v) => (v === null || v === undefined || v === '') ? null : num(v, 0, 4102444800000, null);

const defState = () => ({
  rev: 0, live: false, rehearsal: false, mode: 'manual', screen: 'waiting', paused: false, override: false,
  itemId: null, itemAt: 0, page: 0, pageAt: 0, autoOn: true, zoom: 1, panX: 0, panY: 0, fit: 'fit', visible: true,
  reloadN: 0, reloadAt: 0,
  vPlaying: false, vPos: 0, vAt: 0, vRate: 1, vVol: 1, vMuted: false, vWas: false, mWas: false,
  svol: 1, smute: false, mduck: 0.25, amute: false,
  music: { url: '', kind: '', name: '', gain: 1, playing: false, vol: 0.7, muted: false, loop: true, pos: 0, at: 0, n: 0, xf: 1.5 },
  sim: { on: false, base: 0, real: 0, speed: 1 },
});

function cleanItem(x) {
  if (!x || typeof x !== 'object') return null;
  if (!/^[A-Za-z0-9_-]{4,40}$/.test(x.id || '')) return null;
  if (!TYPES.includes(x.type)) return null;
  const m = x.music || {};
  const kind = m.kind === 'youtube' ? 'youtube' : m.kind === 'file' ? 'file' : '';
  return {
    id: x.id, type: x.type, name: str(x.name, 120) || 'Untitled',
    pages: (Array.isArray(x.pages) ? x.pages : []).slice(0, MAX_PAGES)
      .map((p) => { const o = { u: clean(p && p.u), w: num(p && p.w, 0, 20000), h: num(p && p.h, 0, 20000) }; if (p && Array.isArray(p.g)) o.g = p.g.slice(0, 8).map((g) => ({ u: clean(g && g.u), x: num(g && g.x, -1, 2), y: num(g && g.y, -1, 2), w: num(g && g.w, 0, 2), h: num(g && g.h, 0, 2) })).filter((g) => g.u && g.w > 0 && g.h > 0); return o; }).filter((p) => p.u),
    url: clean(x.url), mode: x.mode === 'snapshot' ? 'snapshot' : 'iframe', dur: num(x.dur, 0, 86400 * 2),
    start: tstamp(x.start), end: tstamp(x.end),
    transition: ['cut', 'fade', 'none'].includes(x.transition) ? x.transition : 'cut',
    autoSec: num(x.autoSec, 0, 3600), loop: !!x.loop, reloadSec: num(x.reloadSec, 0, 86400),
    music: {
      mode: ['start', 'continue', 'stop'].includes(m.mode) ? m.mode : 'continue', kind,
      url: kind === 'youtube' ? str(m.url, 300) : kind === 'file' ? clean(m.url) : '',
      name: str(m.name, 80), gain: num(m.gain, 0.1, 4, 1),
    },
    note: str(x.note, 300),
  };
}

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env;
    this.items = new Map(); this.order = []; this.log = []; this.flags = {}; this.gop = []; this.vcfg = null;
    this.settings = { accessCode: '' }; this.state = defState(); this.dirty = false; this.lastP = 0;
    ctx.blockConcurrencyWhile(async () => {
      const kv = await ctx.storage.get(['state', 'order', 'log', 'settings']);
      const st = kv.get('state');
      if (st) { const d = defState(); this.state = { ...d, ...st, music: { ...d.music, ...(st.music || {}) }, sim: { ...d.sim, ...(st.sim || {}) } }; }
      this.order = kv.get('order') || [];
      this.log = kv.get('log') || [];
      this.settings = kv.get('settings') || this.settings;
      for (const [k, v] of await ctx.storage.list({ prefix: 'i:' })) this.items.set(k.slice(2), v);
    });
  }

  /* ---------- HTTP entry (via the Worker) ---------- */
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/info') {
      const need = !!this.settings.accessCode, code = url.searchParams.get('code') || '';
      const r = await this.checkCode(url.searchParams.get('ip') || 'x', code, '');
      return J({ codeRequired: need, codeOk: r.ok, retry: r.retry, pass: need && r.ok ? await this.passFor(code) : undefined });
    }
    if (url.pathname === '/rl') return this.rateLimit(url);
    if (url.pathname === '/ws') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
      const xr = req.headers.get('x-role'), role = xr === 'admin' || xr === 'monitor' ? 'admin' : 'viewer';
      if (role === 'viewer' && !(await this.checkCode(req.headers.get('cf-connecting-ip') || 'x', url.searchParams.get('code') || '', url.searchParams.get('pass') || '')).ok) return new Response('Access code required', { status: 403 });
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, xr === 'monitor' ? ['admin', 'mon'] : [role]);
      const now = Date.now();
      if (this.tick(now)) { this.broadcastState(); }
      if (role === 'admin') this.sendFull(server); else { this.send(server, this.viewerMsg()); if (this.frame) try { server.send(this.frame); } catch {} if (this.vcfg) try { server.send(this.vcfg); for (const c of this.gop) server.send(c); } catch {} }
      this.hbAdmins();
      await this.schedule();
      return new Response(null, { status: 101, webSocket: client, headers: req.headers.get('sec-websocket-protocol') ? { 'sec-websocket-protocol': 'lb' } : {} });
    }
    return new Response('Not found', { status: 404 });
  }

  // A pass proves an earlier correct code, so joined viewers can reconnect while their network is blocked.
  async passFor(code) {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(this.env.SESSION_KEY + '|' + code));
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // Many viewers can share one office IP, so the limit is far looser than for admin login.
  async checkCode(ip, code, pass) {
    const want = this.settings.accessCode;
    if (!want || (pass && pass === await this.passFor(want))) return { ok: true };
    const k = 'rlc:' + ip, now = Date.now();
    let rl = (await this.ctx.storage.get(k)) || { n: 0, first: now, until: 0 };
    if (rl.until > now) return { ok: false, retry: Math.ceil((rl.until - now) / 1000) };
    if (code === want) return { ok: true };
    if (code) {
      if (now - rl.first > 600000) rl = { n: 0, first: now, until: 0 };
      if (++rl.n >= 30) { rl = { n: 0, first: now, until: now + 300000 }; }
      await this.ctx.storage.put(k, rl);
    }
    return { ok: false };
  }

  async rateLimit(url) {
    const ip = url.searchParams.get('ip') || 'x', act = url.searchParams.get('act'), now = Date.now(), k = 'rl:' + ip;
    let rl = (await this.ctx.storage.get(k)) || { n: 0, first: now, until: 0 };
    if (act === 'check') return J(rl.until > now ? { blocked: true, retry: Math.ceil((rl.until - now) / 1000) } : { blocked: false });
    if (act === 'fail') {
      if (now - rl.first > 600000) rl = { n: 0, first: now, until: 0 };
      rl.n++;
      if (rl.n >= 5) rl.until = now + Math.min(900000, 30000 * 2 ** (rl.n - 5));
      await this.ctx.storage.put(k, rl);
    } else if (act === 'ok') await this.ctx.storage.delete(k);
    return J({ ok: true });
  }

  /* ---------- WebSocket handlers ---------- */
  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string') {
      // Screen-share frame (JPEG) from the admin: remember the latest one and fan it out to viewers.
      if (raw && raw.byteLength > 0 && raw.byteLength <= 1000000 && this.ctx.getTags(ws)[0] === 'admin' && !this.ctx.getTags(ws).includes('mon')) {
        const b0 = new Uint8Array(raw, 0, 1)[0], audio = b0 === 0xA1, video = b0 === 0xB1;
        if (audio && raw.byteLength > 60000) return;
        if (video) { // [0xB1, 1 = keyframe, encoded bytes]: remember the last keyframe and what followed it, so a late joiner can start decoding at once
          if (raw.byteLength < 3) return;
          if (new Uint8Array(raw, 1, 1)[0] === 1) this.gop = [raw]; else if (this.gop.length && this.gop.length < 300) this.gop.push(raw);
        } else if (!audio) this.frame = raw;
        for (const w of this.ctx.getWebSockets('viewer')) try { w.send(raw); } catch {}
      }
      return;
    }
    if (raw.length > 400000) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    const role = this.ctx.getTags(ws)[0], now = Date.now();
    if (m.t === 'ping') return this.send(ws, { t: 'pong', c: m.c, s: now });
    if (m.t === 'sync') { if (this.tick(now)) this.broadcastState(); return role === 'admin' ? this.sendFull(ws) : this.send(ws, this.viewerMsg()); }
    if (role !== 'admin') { if (m.t === 'fail') this.onFail(m, now); return; }
    if (this.ctx.getTags(ws).includes('mon')) return; // view-only account: can watch, cannot act
    if (m.t === 'sfx') { const o = JSON.stringify({ t: 'sfx', ms: num(m.ms, 0, 3000, 0) }); for (const w of this.ctx.getWebSockets('viewer')) try { w.send(o); } catch {} return; }
    if (m.t === 'logclear') { this.log = []; this.ctx.storage.put('log', this.log); this.toAdmins({ t: 'logclear' }); this.L('Log cleared'); return; }
    if (m.t === 'vcfg') { // the admin's encoder settings; viewers need them to set up their decoder
      const w = num(m.w, 0, 8192, 0), h = num(m.h, 0, 8192, 0), codec = str(m.codec, 40);
      if (w < 16 || h < 16 || !/^[\w.]+$/.test(codec)) return;
      this.vcfg = JSON.stringify({ t: 'vcfg', codec, w, h }); this.gop = [];
      for (const v of this.ctx.getWebSockets('viewer')) try { v.send(this.vcfg); } catch {} return;
    }
    if (m.t === 'scr') { this.frame = null; this.vcfg = null; this.gop = []; const o = JSON.stringify({ t: 'soff' }); for (const w of this.ctx.getWebSockets('viewer')) try { w.send(o); } catch {} return; }

    if (this.tick(now)) this.broadcastState();
    if (m.t === 'act') {
      const r = this.act(m, now);
      if (typeof r === 'string') this.send(ws, { t: 'err', msg: r }); else if (r) this.broadcastState();
    } else if (m.t === 'item-put') {
      const it = cleanItem(m.item);
      if (!it) return this.send(ws, { t: 'err', msg: 'Invalid item' });
      if (JSON.stringify(it).length > 200000) return this.send(ws, { t: 'err', msg: 'Item too large' });
      const old = this.items.get(it.id), isNew = !old;
      const source = (x) => JSON.stringify([x.type, x.mode, x.url, x.pages]);
      const replaced = !isNew && this.state.itemId === it.id && source(old) !== source(it);
      if (isNew && this.items.size >= MAX_ITEMS) return this.send(ws, { t: 'err', msg: `Playlist limit is ${MAX_ITEMS} items` });
      this.items.set(it.id, it); this.ctx.storage.put('i:' + it.id, it);
      if (isNew) { this.order.push(it.id); this.ctx.storage.put('order', this.order); this.toAdmins({ t: 'order', ids: this.order }); }
      this.toAdmins({ t: 'item', item: it });
      this.tick(now);
      if (replaced) { const s = this.state; s.page = 0; s.pageAt = now; s.vPos = 0; s.vAt = now; }
      if (replaced || this.running()) this.broadcastState();
    } else if (m.t === 'item-del') {
      if (!this.items.has(m.id)) return;
      this.items.delete(m.id); this.ctx.storage.delete('i:' + m.id);
      this.order = this.order.filter((i) => i !== m.id); this.ctx.storage.put('order', this.order);
      delete this.flags[m.id];
      this.toAdmins({ t: 'item-del', id: m.id }); this.toAdmins({ t: 'order', ids: this.order });
      if (this.state.itemId === m.id) { this.setItem(null, now); this.L('Current item deleted', 'sys'); }
      this.broadcastState();
    } else if (m.t === 'order') {
      const ids = Array.isArray(m.ids) ? m.ids : [];
      if (ids.length !== this.order.length || !ids.every((i) => this.items.has(i)) || new Set(ids).size !== ids.length) return this.send(ws, { t: 'err', msg: 'Order mismatch, reload' });
      this.order = ids; this.ctx.storage.put('order', ids); this.toAdmins({ t: 'order', ids });
      this.tick(now); this.broadcastState();
    } else if (m.t === 'settings') {
      this.settings.accessCode = str(m.accessCode, 40); this.ctx.storage.put('settings', this.settings);
      this.toAdmins({ t: 'settings', settings: this.settings }); this.L(this.settings.accessCode ? 'Viewer access code set' : 'Viewer access code removed');
    }
    await this.schedule();
  }

  async webSocketClose(ws, code) { try { ws.close(code, 'bye'); } catch {} this.hbAdmins(); await this.schedule(); }
  async webSocketError() { this.hbAdmins(); }

  /* ---------- state machine ---------- */
  running() { const s = this.state; return s.live || s.rehearsal; }
  schedNow(now) { const s = this.state; return s.rehearsal && s.sim.on ? s.sim.base + (now - s.sim.real) * s.sim.speed : now; }
  vcur(now) { const s = this.state; return s.vPlaying ? s.vPos + ((now - s.vAt) / 1000) * s.vRate : s.vPos; }
  mcur(now) { const m = this.state.music; return m.playing ? m.pos + (now - m.at) / 1000 : m.pos; }
  vfreeze(now) { const s = this.state; s.vPos = this.vcur(now); s.vAt = now; s.vPlaying = false; }
  mfreeze(now) { const m = this.state.music; m.pos = this.mcur(now); m.at = now; m.playing = false; }

  setItem(id, now) {
    const s = this.state, it = id ? this.items.get(id) : null, run = this.running();
    s.itemId = it ? it.id : null; s.itemAt = now; s.page = 0; s.pageAt = now;
    s.zoom = 1; s.panX = 0; s.panY = 0; s.fit = 'fit'; s.visible = true; s.autoOn = true; s.reloadAt = now;
    s.vPos = 0; s.vAt = now; s.vRate = 1; s.vPlaying = !!(run && it && it.type === 'video' && !s.paused);
    s.screen = it ? 'show' : 'waiting';
    if (run && it && it.music) {
      const m = s.music;
      if (it.music.mode === 'start' && it.music.url) {
        Object.assign(m, { url: it.music.url, kind: it.music.kind, name: it.music.name, gain: it.music.gain, pos: 0, at: now, playing: !s.paused, n: m.n + 1 });
      } else if (it.music.mode === 'stop') this.mfreeze(now);
    }
  }

  reconcile(now) {
    const s = this.state;
    if (!this.running() || s.mode !== 'auto' || s.override || s.paused) return false;
    const t = this.schedNow(now);
    let pick = null;
    for (const id of this.order) {
      const it = this.items.get(id);
      if (it && it.start != null && it.end != null && it.start <= t && t < it.end) { pick = it; break; }
    }
    const pid = pick ? pick.id : null;
    if (pid !== s.itemId) { this.setItem(pid, now); this.L(pick ? `Auto → ${pick.name}` : 'Auto → waiting (gap)', 'auto'); return true; }
    const want = pid ? 'show' : 'waiting';
    if (s.screen !== want) { s.screen = want; return true; }
    return false;
  }

  tick(now) {
    const s = this.state;
    let ch = this.reconcile(now);
    const cur = s.itemId ? this.items.get(s.itemId) : null;
    if (cur && this.running() && !s.paused && s.screen === 'show') {
      if (PAGED.includes(cur.type) && cur.autoSec > 0 && s.autoOn && now >= s.pageAt + cur.autoSec * 1000 - 25) {
        const n = (cur.pages || []).length; s.pageAt = now;
        if (s.page + 1 < n) { s.page++; ch = true; } else if (cur.loop && n > 1) { s.page = 0; ch = true; }
      }
      if (cur.type === 'website' && cur.reloadSec > 0 && now >= s.reloadAt + cur.reloadSec * 1000 - 25) { s.reloadN++; s.reloadAt = now; ch = true; }
    }
    return ch;
  }

  nextItem() {
    const s = this.state;
    if (s.mode === 'auto') {
      const t = this.schedNow(Date.now()); let best = null;
      for (const id of this.order) { const it = this.items.get(id); if (it && it.start != null && it.start > t && (!best || it.start < best.start)) best = it; }
      if (best) return best;
    }
    const i = this.order.indexOf(s.itemId);
    const id = this.order[i < 0 ? 0 : i + 1];
    return id ? this.items.get(id) || null : null;
  }

  act(m, now) {
    const s = this.state, mu = s.music, run = this.running();
    const cur = s.itemId ? this.items.get(s.itemId) : null;
    const ovr = () => { if (run && s.mode === 'auto') s.override = true; };
    const idle = () => { s.itemId = null; s.screen = 'waiting'; s.vPlaying = false; mu.playing = false; s.paused = false; s.override = false; };
    switch (m.a) {
      case 'live':
        if (s.rehearsal) return 'Turn off rehearsal first';
        s.live = true; s.paused = false; s.override = false;
        this.setItem(s.itemId, now); this.reconcile(now); this.L('GO LIVE'); return true;
      case 'end': s.live = false; idle(); this.L('END broadcast'); return true;
      case 'rehearsal':
        if (m.on) {
          if (s.live) return 'End the live broadcast first';
          s.rehearsal = true;
          s.sim = { on: !!m.at, base: num(m.at, 0, 4.1e12, 0), real: now, speed: [1, 5, 10, 30, 60].includes(+m.speed) ? +m.speed : 1 };
        } else { s.rehearsal = false; s.sim.on = false; }
        idle(); this.L(m.on ? 'Rehearsal ON (viewers see nothing)' : 'Rehearsal OFF'); this.reconcile(now); return true;
      case 'sim':
        if (!s.rehearsal) return 'Only in rehearsal';
        s.sim = { on: !!m.at, base: num(m.at, 0, 4.1e12, 0), real: now, speed: [1, 5, 10, 30, 60].includes(+m.speed) ? +m.speed : 1 };
        s.override = false; this.reconcile(now); this.L('Simulated clock set'); return true;
      case 'pause':
        if (s.paused) return false;
        s.vWas = s.vPlaying; s.mWas = mu.playing; this.vfreeze(now); this.mfreeze(now); s.paused = true; this.L('Pause'); return true;
      case 'resume':
        if (!s.paused) return false;
        s.paused = false; if (s.vWas) { s.vAt = now; s.vPlaying = true; } if (s.mWas) { mu.at = now; mu.playing = true; }
        s.pageAt = now; s.reloadAt = now; this.reconcile(now); this.L('Resume'); return true;
      case 'mode': s.mode = m.mode === 'auto' ? 'auto' : 'manual'; s.override = false; this.reconcile(now); this.L('Mode → ' + s.mode.toUpperCase()); return true;
      case 'ovr-stay': s.mode = 'manual'; s.override = false; this.L('Stayed in manual'); return true;
      case 'ovr-resume': s.override = false; this.reconcile(now); this.L('Resumed auto schedule'); return true;
      case 'screen': {
        if (!['show', 'black', 'waiting', 'blank'].includes(m.v)) return false;
        ovr(); s.screen = m.v;
        if (m.v === 'blank') { this.vfreeze(now); this.mfreeze(now); }
        this.L({ show: 'Show content', black: 'BLACK screen', waiting: 'Waiting screen', blank: 'EMERGENCY BLANK' }[m.v], 'admin'); return true;
      }
      case 'item': {
        if (m.id && !this.items.has(m.id)) return 'Item not found';
        ovr(); this.setItem(m.id || null, now); this.L('Take → ' + (m.id ? this.items.get(m.id).name : 'nothing')); return true;
      }
      case 'next': case 'prev': {
        if (!this.order.length) return 'Playlist is empty';
        const i = this.order.indexOf(s.itemId), j = m.a === 'next' ? (i < 0 ? 0 : i + 1) : (i < 0 ? this.order.length - 1 : i - 1);
        if (j < 0 || j >= this.order.length) return m.a === 'next' ? 'Already at the last item' : 'Already at the first item';
        ovr(); this.setItem(this.order[j], now); this.L(`${m.a === 'next' ? 'Next' : 'Previous'} → ${this.items.get(this.order[j]).name}`); return true;
      }
      case 'page': {
        const N = cur && cur.pages ? cur.pages.length : 0; if (!N) return false;
        const n = Math.min(N - 1, Math.max(0, m.n !== undefined ? (m.n | 0) : s.page + (m.d | 0)));
        if (n === s.page) return false;
        s.page = n; s.pageAt = now; this.L(`Page ${n + 1}/${N}`); return true;
      }
      case 'zoom': {
        const z = num(m.z, 1, 6, 1), lim = (z - 1) / 2;
        s.zoom = z; s.panX = z === 1 ? 0 : Math.min(lim, Math.max(-lim, num(m.x, -3, 3, s.panX))); s.panY = z === 1 ? 0 : Math.min(lim, Math.max(-lim, num(m.y, -3, 3, s.panY))); return true;
      }
      case 'pan': { const lim = (s.zoom - 1) / 2; s.panX = Math.min(lim, Math.max(-lim, num(m.x, -3, 3, 0))); s.panY = Math.min(lim, Math.max(-lim, num(m.y, -3, 3, 0))); return true; }
      case 'fit': s.fit = m.v === 'fill' ? 'fill' : 'fit'; return true;
      case 'visible': s.visible = !!m.v; this.L(s.visible ? 'Item shown' : 'Item hidden'); return true;
      case 'reload': s.reloadN++; s.reloadAt = now; this.L('Reload page'); return true;
      case 'autoOn': s.autoOn = !!m.v; s.pageAt = now; this.L('Auto-advance ' + (s.autoOn ? 'on' : 'off')); return true;
      case 'vplay': s.vPos = this.vcur(now); s.vAt = now; s.vPlaying = true; this.L('Video play'); return true;
      case 'vpause': this.vfreeze(now); this.L('Video pause'); return true;
      case 'vseek': s.vPos = num(m.t, 0, 86400, 0); s.vAt = now; this.L('Video seek ' + Math.round(s.vPos) + 's'); return true;
      case 'vrate': s.vPos = this.vcur(now); s.vAt = now; s.vRate = num(m.r, 0.25, 4, 1); this.L('Video speed ' + s.vRate + '×'); return true;
      case 'vvol': s.vVol = num(m.v, 0, 1, 1); return true;
      case 'vmute': s.vMuted = !!m.v; this.L('Video ' + (s.vMuted ? 'muted' : 'unmuted')); return true;
      case 'svol': s.svol = num(m.v, 0, 1, 1); return true;
      case 'smute': s.smute = !!m.v; this.L('Screen sound ' + (s.smute ? 'muted' : 'unmuted')); return true;
      case 'mduck': s.mduck = num(m.v, 0, 1, 0.25); return true;
      case 'amute': s.amute = !!m.v; this.L(s.amute ? 'ALL AUDIO MUTED' : 'All audio unmuted'); return true;
      case 'mplay': mu.pos = this.mcur(now); mu.at = now; mu.playing = !!mu.url; this.L('Music play'); return true;
      case 'mpause': this.mfreeze(now); this.L('Music pause'); return true;
      case 'mseek': if (!mu.url) return false; mu.pos = num(m.v, 0, 86400, 0); mu.at = now; return true;
      case 'mvol': mu.vol = num(m.v, 0, 1, 0.7); return true;
      case 'mmute': mu.muted = !!m.v; this.L('Music ' + (mu.muted ? 'muted' : 'unmuted')); return true;
      case 'mloop': mu.loop = !!m.v; return true;
      case 'mxf': mu.xf = num(m.v, 0, 10, 1.5); return true;
      case 'mstop': this.mfreeze(now); mu.url = ''; mu.name = ''; mu.n++; this.L('Music stopped'); return true;
      case 'mset': {
        const kind = m.kind === 'youtube' ? 'youtube' : 'file', url = kind === 'youtube' ? str(m.url, 300) : clean(m.url);
        if (!url) return 'Invalid track';
        Object.assign(mu, { url, kind, name: str(m.name, 80), gain: num(m.gain, 0.1, 4, 1), pos: 0, at: now, playing: !s.paused, n: mu.n + 1 });
        this.L('Music → ' + (mu.name || url)); return true;
      }
      case 'flag-clear': delete this.flags[m.id]; this.toAdmins({ t: 'flag', itemId: m.id, clear: true }); return false;
    }
    return false;
  }

  onFail(m, now) {
    const id = str(m.itemId, 40); if (!id) return;
    const f = this.flags[id] || { n: 0, ts: 0 };
    f.n++; f.msg = str(m.msg, 160); const first = !f.ts || now - f.ts > 60000; f.ts = now; this.flags[id] = f;
    this.toAdmins({ t: 'flag', itemId: id, ...f });
    if (first) this.L(`Viewer failed to load "${(this.items.get(id) || {}).name || id}": ${f.msg}`, 'sys');
  }

  L(msg, who = 'admin') {
    const e = { ts: Date.now(), who, msg: str(msg, 200) };
    this.log.push(e); if (this.log.length > MAX_LOG) this.log.splice(0, this.log.length - MAX_LOG);
    this.ctx.storage.put('log', this.log); this.toAdmins({ t: 'log', e });
  }

  /* ---------- messaging ---------- */
  send(ws, o) { try { ws.send(JSON.stringify(o)); } catch {} }
  toAdmins(o) { const s = JSON.stringify(o); for (const w of this.ctx.getWebSockets('admin')) try { w.send(s); } catch {} }
  vcount() { return this.ctx.getWebSockets('viewer').length; }
  hbAdmins() { this.toAdmins({ t: 'hb', srv: Date.now(), rev: this.state.rev, vc: this.vcount() }); }

  // What viewers are allowed to see: nothing but "waiting" unless truly live.
  viewerMsg() {
    const s = this.state;
    if (!s.live || s.rehearsal) return { t: 's', rev: s.rev, srv: Date.now(), st: { screen: 'waiting', rev: s.rev, music: defState().music }, item: null, next: null };
    const { sim, vWas, mWas, ...st } = s;
    return { t: 's', rev: s.rev, srv: Date.now(), st, item: s.itemId ? this.items.get(s.itemId) || null : null, next: this.nextItem() };
  }

  sendFull(ws) {
    this.send(ws, { t: 'full', st: this.state, order: this.order, srv: Date.now(), log: this.log.slice(-120), flags: this.flags, settings: this.settings, vc: this.vcount() });
    for (const it of this.items.values()) this.send(ws, { t: 'item', item: it });
  }

  broadcastState() {
    const s = this.state, now = Date.now(); s.rev++;
    this.toAdmins({ t: 'st', st: s, srv: now });
    const v = JSON.stringify(this.viewerMsg());
    for (const w of this.ctx.getWebSockets('viewer')) try { w.send(v); } catch {}
    if (now - this.lastP > 800) { this.lastP = now; this.dirty = false; this.ctx.storage.put('state', s); } else this.dirty = true;
  }

  /* ---------- alarm: heartbeat + scheduler ---------- */
  async schedule() {
    if (this.ctx.getWebSockets().length === 0) { await this.ctx.storage.deleteAlarm(); return; }
    const s = this.state, now = Date.now(); let w = now + HB;
    if (this.running() && s.mode === 'auto' && !s.override && !s.paused) {
      const t = this.schedNow(now), sp = s.rehearsal && s.sim.on ? s.sim.speed : 1;
      for (const it of this.items.values()) for (const b of [it.start, it.end]) if (b != null && b > t) w = Math.min(w, now + (b - t) / sp + 15);
    }
    const cur = s.itemId ? this.items.get(s.itemId) : null;
    if (cur && this.running() && !s.paused) {
      if (PAGED.includes(cur.type) && cur.autoSec > 0 && s.autoOn) w = Math.min(w, s.pageAt + cur.autoSec * 1000);
      if (cur.type === 'website' && cur.reloadSec > 0) w = Math.min(w, s.reloadAt + cur.reloadSec * 1000);
    }
    await this.ctx.storage.setAlarm(Math.max(now + 40, w));
  }

  async alarm() {
    try {
      const now = Date.now();
      if (this.tick(now)) this.broadcastState();
      const hb = JSON.stringify({ t: 'hb', srv: now, rev: this.state.rev, vc: this.vcount() });
      for (const w of this.ctx.getWebSockets()) try { w.send(hb); } catch {}
      if (this.dirty) { this.dirty = false; this.lastP = now; this.ctx.storage.put('state', this.state); }
    } finally { await this.schedule(); }
  }
}
