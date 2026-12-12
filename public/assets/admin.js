/* Admin panel core. admin-edit.js extends window.LB (editor, uploads, preflight, import). */
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const pad = (n) => String(n).padStart(2, '0');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uid = () => 'i' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
  const fmtClock = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
  const fmtHM = (ms) => (ms == null ? '--:--' : fmtClock(ms).slice(0, 5));
  const toInput = (ms) => { if (ms == null) return ''; const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
  const fromInput = (v) => (v ? new Date(v).getTime() : null);
  const fmtDur = (s) => { s = Math.max(0, Math.floor(s || 0)); return `${Math.floor(s / 60)}:${pad(s % 60)}`; };
  const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
  const throttle = (fn, ms) => { let t = 0, timer = 0, last; return (...a) => { last = a; const n = Date.now(); if (n - t >= ms) { t = n; fn(...a); } else { clearTimeout(timer); timer = setTimeout(() => { t = Date.now(); fn(...last); }, ms - (n - t)); } }; };

  const ICONS = {
    grip: 'M9 5h2v2H9zM13 5h2v2h-2zM9 11h2v2H9zM13 11h2v2h-2zM9 17h2v2H9zM13 17h2v2h-2z',
    play: 'M8 5v14l11-7z', pause: 'M6 5h4v14H6zM14 5h4v14h-4z',
    prev: 'M6 6h2v12H6zM9.5 12L18 6v12z', next: 'M16 6h2v12h-2zM6 18V6l8.5 6z',
    reload: 'M17.65 6.35A8 8 0 104.1 13h2.1a6 6 0 116.4 5 6 6 0 004.2-10.2L13 11h7V4z',
    alert: 'M12 2L1 21h22zM11 10h2v5h-2zM11 16h2v2h-2z', x: 'M6.4 5L5 6.4 10.6 12 5 17.6 6.4 19l5.6-5.6 5.6 5.6 1.4-1.4L13.4 12 19 6.4 17.6 5 12 10.6z',
  };
  const ic = (n) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[n]}"/></svg>`;

  /* ---------- state ---------- */
  let tok = localStorage.getItem('lb_tok') || '';
  let ws = null, S = null, vc = 0, tries = 0, rt = 0, offset = 0, samples = [], P = null, pvo = null, deck = null, deckKey = '', musicUI = null, pingT = 0;
  const items = new Map(); let order = [], log = [], flags = {}, settings = {};
  const srvNow = () => Date.now() + offset;
  const schedNow = () => { const n = srvNow(); return S && S.rehearsal && S.sim.on ? S.sim.base + (n - S.sim.real) * S.sim.speed : n; };
  const eff = () => (pvo && Date.now() < pvo.until ? { ...S, ...pvo.v } : S);

  const LB = window.LB = {
    $, $$, h, esc, ic, clamp, pad, uid, fmtClock, fmtHM, toInput, fromInput, fmtDur, srvNow, schedNow, items,
    get S() { return S; }, get order() { return order; }, get flags() { return flags; },
  };

  function toast(msg, kind = '') {
    const t = h(`<div class="toast ${kind}" role="status">${esc(msg)}</div>`); $('#toasts').append(t); setTimeout(() => t.remove(), kind === 'bad' ? 6500 : 3500);
  }
  LB.toast = toast;

  async function api(path, opts = {}) {
    const r = await fetch(path, { ...opts, headers: { ...(opts.headers || {}), authorization: 'Bearer ' + tok } });
    if (r.status === 401) { logout(); throw new Error('Session expired. Sign in again.'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  }
  LB.api = api; LB.token = () => tok;

  const send = (o) => { if (ws && ws.readyState === 1) { ws.send(JSON.stringify(o)); return true; } toast('Offline. Reconnecting…', 'bad'); return false; };
  const act = (a, x = {}) => { if (document.body.classList.contains('monitor')) { toast('View-only account.', 'bad'); return false; } return send({ t: 'act', a, ...x }); };
  LB.send = send; LB.act = act;
  LB.patchItem = (id, patch) => { const it = items.get(id); if (it) send({ t: 'item-put', item: { ...it, ...patch } }); };
  LB.putItem = (item) => send({ t: 'item-put', item });
  LB.moveItem = (id, pos) => { const ids = order.filter((i) => i !== id); ids.splice(clamp(pos - 1, 0, ids.length), 0, id); send({ t: 'order', ids }); };

  /* ---------- auth ---------- */
  async function login(pw) {
    const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: pw }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Login failed');
    tok = j.token; localStorage.setItem('lb_tok', tok); localStorage.setItem('lb_role', j.role || 'admin');
  }
  function logout() {
    tok = ''; localStorage.removeItem('lb_tok');
    if (ws) { ws.onclose = null; ws.close(); ws = null; }
    clearInterval(pingT); $('#app').hidden = true; $('#login').hidden = false;
  }

  /* ---------- connection ---------- */
  function setConn(ok) { $('#conn').className = 'dot ' + (ok ? 'ok' : 'bad'); $('#connTxt').textContent = ok ? 'connected' : 'offline'; }
  function connect() {
    clearTimeout(rt);
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?role=admin`, ['lb', tok]);
    ws.onopen = () => { tries = 0; samples = []; setConn(true); for (let i = 0; i < 5; i++) setTimeout(ping, i * 150); clearInterval(pingT); pingT = setInterval(ping, 20000); };
    ws.onmessage = (e) => { try { onMsg(JSON.parse(e.data)); } catch (err) { console.error(err); } };
    ws.onclose = async () => {
      setConn(false); clearInterval(pingT); if (!tok) return;
      try { await api('/api/me'); } catch { return; }
      rt = setTimeout(connect, Math.min(5000, 500 * 2 ** tries++));
    };
  }
  const ping = () => { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'ping', c: Date.now() })); };

  function onMsg(m) {
    switch (m.t) {
      case 'full': S = m.st; order = m.order; log = m.log; flags = m.flags || {}; settings = m.settings || {}; vc = m.vc; items.clear(); $('#accessCode').value = settings.accessCode || ''; renderAll(); break;
      case 'item': items.set(m.item.id, m.item); renderPlaylist(); renderProgram(true); renderMusicTracks(); break;
      case 'item-del': items.delete(m.id); renderPlaylist(); renderMusicTracks(); break;
      case 'order': order = m.ids; renderPlaylist(); renderNext(); break;
      case 'st': S = m.st; renderAll(); break;
      case 'hb': vc = m.vc; renderTop(); break;
      case 'logclear': log = []; renderLog(); break;
      case 'log': log.push(m.e); if (log.length > 300) log.shift(); renderLog(); break;
      case 'flag': if (m.clear) delete flags[m.itemId]; else flags[m.itemId] = m; renderFlags(); renderPlaylist(); break;
      case 'settings': settings = m.settings; break;
      case 'err': toast(m.msg, 'bad'); break;
      case 'pong': { const t1 = Date.now(), rtt = t1 - m.c; samples.push({ rtt, off: m.s + rtt / 2 - t1 }); if (samples.length > 8) samples.shift(); offset = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).off; break; }
    }
  }

  /* ---------- helpers ---------- */
  const hasSource = (it) => (it.type === 'screen' ? true : it.type === 'video' ? !!it.url : it.type === 'website' && it.mode !== 'snapshot' ? !!it.url : (it.pages || []).length > 0);
  LB.hasSource = hasSource;
  function nextItem() {
    if (!S) return null;
    if (S.mode === 'auto') {
      const t = schedNow(); let best = null;
      for (const id of order) { const it = items.get(id); if (it && it.start != null && it.start > t && (!best || it.start < best.start)) best = it; }
      if (best) return best;
    }
    const i = order.indexOf(S.itemId), id = order[i < 0 ? 0 : i + 1];
    return id ? items.get(id) || null : null;
  }
  const timeRange = (it) => (it.start != null || it.end != null ? `${fmtHM(it.start)}–${fmtHM(it.end)}` : 'no times');
  LB.timeRange = timeRange;

  /* ---------- render: header ---------- */
  function renderTop() {
    if (!S) return;
    const t = $('#tally');
    t.dataset.s = S.live ? 'live' : S.rehearsal ? 'reh' : 'off';
    t.textContent = S.live ? 'ON AIR' : S.rehearsal ? 'REHEARSAL' : 'OFF AIR';
    document.body.classList.toggle('onair', S.live);
    $$('#modeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === S.mode));
    $('#vc').textContent = vc;
    const b = $('#btnLive'); b.textContent = S.live ? 'End' : 'Go Live'; b.classList.toggle('on', S.live);
    $('#btnRehearsal').classList.toggle('on', S.rehearsal);
    $('#rehBar').hidden = !S.rehearsal;
    $('#ovrBar').hidden = !(S.override && (S.live || S.rehearsal));
    $('#tPause').textContent = S.paused ? 'Resume' : 'Pause'; $('#tPause').classList.toggle('on', S.paused);
    $$('#transport [data-t="show"],#transport [data-t="black"],#transport [data-t="waiting"],#transport [data-t="blank"]').forEach((x) => x.classList.toggle('on', x.dataset.t === S.screen));
  }

  /* ---------- render: playlist ---------- */
  function renderPlaylist() {
    const ul = $('#plist'); if (!S) return;
    $('#plCount').textContent = order.length + (order.length === 1 ? ' item' : ' items');
    const nx = nextItem(); ul.innerHTML = '';
    if (!order.length) { ul.innerHTML = '<li class="empty muted">Empty. Add an item.</li>'; return; }
    order.forEach((id, i) => {
      const it = items.get(id); if (!it) return;
      const pgm = S.itemId === id, next = !pgm && nx && nx.id === id, fl = flags[id], ok = hasSource(it);
      const li = document.createElement('li'); li.dataset.id = id; li.className = 'pli' + (pgm ? ' pgm' : '') + (next ? ' nxt' : '');
      li.innerHTML = `<span class="grip" draggable="true" title="Drag to reorder">${ic('grip')}</span><span class="idx">${i + 1}</span>
        <div class="pmeta"><div class="pname" title="${esc(it.name)}">${esc(it.name)}</div>
        <div class="psub"><span class="chip" data-t="${it.type}">${it.type}</span><span>${timeRange(it)}</span>
        ${pgm ? '<span class="badge pgm">PGM</span>' : ''}${next ? '<span class="badge nxt">NEXT</span>' : ''}
        <i class="st ${fl ? 'bad' : ok ? 'ok' : 'bad'}" title="${fl ? esc('Viewer problem: ' + fl.msg) : ok ? 'Source ready' : 'Source missing'}"></i></div>${it.note ? `<div class="pnote" title="${esc(it.note)}">${esc(it.note)}</div>` : ''}</div>
        <div class="pact"><button class="key sm primary" data-a="take" type="button" title="Click to choose. Shift+click: Program. Ctrl+click: Preview.">Take</button><button class="key sm" data-a="edit" type="button">Edit</button></div>`;
      ul.append(li);
    });
    renderNext();
  }
  let dragId = null;
  $('#plist').addEventListener('click', (e) => {
    const b = e.target.closest('[data-a]'); if (!b) return;
    const id = b.closest('.pli').dataset.id;
    if (b.dataset.a === 'take' && (e.shiftKey || e.ctrlKey || e.metaKey)) takeItemTo(id, e.shiftKey ? 'pgm' : 'pvw');
    else if (b.dataset.a === 'take') chooseDest(b, { pgm: () => takeItemTo(id, 'pgm'), pvw: () => takeItemTo(id, 'pvw') }); else LB.openEditor(id);
  });
  $('#plist').addEventListener('dragstart', (e) => {
    const g = e.target.closest('.grip'); if (!g) return;
    const li = g.closest('.pli'); dragId = li.dataset.id; li.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', dragId); e.dataTransfer.setDragImage(li, 20, 20);
  });
  $('#plist').addEventListener('dragover', (e) => {
    if (!dragId) return; e.preventDefault();
    $$('.pli.drop').forEach((x) => x.classList.remove('drop')); const li = e.target.closest('.pli'); if (li) li.classList.add('drop');
  });
  $('#plist').addEventListener('drop', (e) => {
    if (!dragId) return; e.preventDefault();
    const li = e.target.closest('.pli'); if (li && li.dataset.id !== dragId) LB.moveItem(dragId, order.indexOf(li.dataset.id) + 1);
    dragId = null;
  });
  $('#plist').addEventListener('dragend', () => { dragId = null; $$('.pli.drop,.pli.dragging').forEach((x) => x.classList.remove('drop', 'dragging')); });

  /* ---------- render: next up, log, flags ---------- */
  async function thumbFor(it, box) {
    box.style.backgroundImage = ''; box.textContent = '';
    if (!it) { box.textContent = 'none'; return; }
    const first = (it.pages || [])[0];
    if (first) box.style.backgroundImage = `url("${first.u}")`;
    else if (it.type === 'video' && it.url) { const v = document.createElement('video'); v.src = it.url + '#t=0.5'; v.preload = 'metadata'; v.muted = true; v.style.cssText = 'width:100%;height:100%;object-fit:contain'; box.append(v); }
    else box.textContent = it.type === 'website' ? (() => { try { return new URL(it.url).hostname; } catch { return 'website'; } })() : 'no preview';
  }
  function renderNext() {
    const n = nextItem(), el = $('#nextUp'); if (!S) return;
    el.innerHTML = `<div class="thumb"></div><div><div class="pname">${n ? esc(n.name) : 'Nothing queued'}</div>${n ? `<div class="psub"><span class="chip" data-t="${n.type}">${n.type}</span><span>${timeRange(n)}</span></div>` : ''}${n && n.start != null ? `<div class="mono muted" style="margin-top:4px">in <span data-k="eta"></span></div>` : ''}${n && n.note ? `<div class="pnote">${esc(n.note)}</div>` : ''}</div>`;
    thumbFor(n, $('.thumb', el)); el._n = n;
  }
  function renderLog() {
    $('#log').innerHTML = log.slice(-100).reverse().map((e) => `<li data-w="${esc(e.who)}"><time>${fmtClock(e.ts)}</time><span>${esc(e.msg)}</span></li>`).join('') || '<li class="empty muted">Nothing yet.</li>';
  }
  function renderFlags() {
    const ids = Object.keys(flags);
    $('#flags').innerHTML = ids.length ? ids.map((id) => {
      const it = items.get(id), f = flags[id];
      return `<li class="flag"><span style="color:var(--red);width:16px;flex:none">${ic('alert').replace('<svg', '<svg width="16" height="16" fill="currentColor"')}</span><div style="flex:1"><b>${esc(it ? it.name : id)}</b><br><span class="muted">${esc(f.msg)} · ×${f.n}</span></div><button class="key sm" data-clear="${esc(id)}" type="button">Clear</button></li>`;
    }).join('') : '<li class="muted empty">No viewer problems reported.</li>';
  }
  $('#flags').addEventListener('click', (e) => { const b = e.target.closest('[data-clear]'); if (b) act('flag-clear', { id: b.dataset.clear }); });

  /* ---------- program: preview + deck ---------- */
  function renderProgram(force) {
    if (!S || !P) return;
    const it = S.itemId ? items.get(S.itemId) || null : null;
    P.apply(eff(), it, nextItem());
    $('#pv').classList.toggle('zoomable', !!it && S.zoom > 1);
    const key = it ? [it.id, it.type, S.itemAt, (it.pages || []).length, it.url, it.mode].join('|') : 'none';
    if (force || key !== deckKey) { deckKey = key; buildDeck(it); }
    deck.sync();
    if (musicUI) musicUI.sync();
    if (mixerUI) mixerUI.sync();
  }

  function zoomWire(el) {
    const q = (k) => el.querySelector(`[data-k="${k}"]`);
    const sendZoom = throttle((z, x, y) => act('zoom', { z, x, y }), 80);
    const setZ = (z) => {
      z = clamp(z, 1, 6); const lim = (z - 1) / 2, c = eff();
      const x = z === 1 ? 0 : clamp(c.panX, -lim, lim), y = z === 1 ? 0 : clamp(c.panY, -lim, lim);
      pvo = { until: Date.now() + 600, v: { zoom: z, panX: x, panY: y } }; renderProgram(); sendZoom(z, x, y);
    };
    LB.setZoom = setZ;
    return { setZ, sync() { const c = eff(), z = q('z'); if (z && document.activeElement !== z) z.value = c.zoom; q('zv').textContent = c.zoom.toFixed(2) + '×'; } };
  }
  const ZOOM_ROW = `<div class="row"><span class="lbl">Zoom</span><button class="key sm" data-k="zo" type="button" aria-label="Zoom out">−</button>
    <input type="range" class="grow" min="1" max="6" step="0.05" data-k="z" aria-label="Zoom"><button class="key sm" data-k="zi" type="button" aria-label="Zoom in">+</button>
    <span class="mono val" data-k="zv">1.00×</span><button class="key sm" data-k="zr" type="button">Reset</button></div>`;

  function deckPaged(it) {
    const N = it.pages.length;
    const el = h(`<div class="deck">
      <div class="row"><button class="key" data-k="prev" type="button">${ic('prev')}Prev</button>
        <label class="pgbox"><input type="number" min="1" max="${N}" data-k="n" aria-label="Page number"><span class="mono">/ ${N}</span></label>
        <button class="key" data-k="next" type="button">Next${ic('next')}</button>
        <input type="range" class="grow" min="1" max="${Math.max(2, N)}" step="1" data-k="r" aria-label="Jump to page"></div>
      ${ZOOM_ROW}
      <div class="row"><button class="tog" data-k="fit" type="button">Fit</button><button class="tog" data-k="vis" type="button">Visible</button>
        <label class="num">Auto-advance <input type="number" min="0" max="3600" data-k="auto" aria-label="Seconds per page"> s</label>
        <button class="tog" data-k="autoOn" type="button">Auto on</button><label class="chk"><input type="checkbox" data-k="loop"> Loop</label></div></div>`);
    const q = (k) => el.querySelector(`[data-k="${k}"]`), zw = zoomWire(el);
    el.addEventListener('click', (e) => {
      const k = e.target.closest('[data-k]')?.dataset.k, c = eff();
      if (k === 'prev') act('page', { d: -1 }); else if (k === 'next') act('page', { d: 1 });
      else if (k === 'zo') zw.setZ(c.zoom / 1.25); else if (k === 'zi') zw.setZ(c.zoom * 1.25); else if (k === 'zr') zw.setZ(1);
      else if (k === 'fit') act('fit', { v: S.fit === 'fit' ? 'fill' : 'fit' });
      else if (k === 'vis') act('visible', { v: !S.visible }); else if (k === 'autoOn') act('autoOn', { v: !S.autoOn });
    });
    el.addEventListener('input', (e) => { if (e.target.dataset.k === 'z') zw.setZ(+e.target.value); });
    el.addEventListener('change', (e) => {
      const k = e.target.dataset.k;
      if (k === 'n' || k === 'r') act('page', { n: (+e.target.value || 1) - 1 });
      else if (k === 'auto') LB.patchItem(it.id, { autoSec: clamp(+e.target.value || 0, 0, 3600) });
      else if (k === 'loop') LB.patchItem(it.id, { loop: e.target.checked });
    });
    return { el, sync() {
      const it2 = items.get(it.id) || it, set = (k, v) => { const n = q(k); if (n && document.activeElement !== n) n.value = v; };
      set('n', S.page + 1); set('r', S.page + 1); set('auto', it2.autoSec); zw.sync();
      q('fit').textContent = S.fit === 'fit' ? 'Fit' : 'Fill'; q('fit').classList.toggle('on', S.fit === 'fill');
      q('vis').textContent = S.visible ? 'Visible' : 'Hidden'; q('vis').classList.toggle('on', !S.visible);
      q('autoOn').textContent = S.autoOn ? 'Auto on' : 'Auto off'; q('autoOn').classList.toggle('on', S.autoOn && it2.autoSec > 0); q('loop').checked = !!it2.loop;
    } };
  }

  function deckScreen() {
    const el = h(`<div class="deck"><div class="row"><button class="tog" data-k="vis" type="button">Visible</button></div>${ZOOM_ROW}
      <p class="muted" style="margin:0;font-size:12.5px">Viewers see the program slot of the Screen studio below. Zoom and pan here move the picture on every viewer's screen.</p></div>`);
    const q = (k) => el.querySelector(`[data-k="${k}"]`), zw = zoomWire(el);
    el.addEventListener('click', (e) => {
      const k = e.target.closest('[data-k]')?.dataset.k, c = eff();
      if (k === 'vis') act('visible', { v: !S.visible });
      else if (k === 'zo') zw.setZ(c.zoom / 1.25); else if (k === 'zi') zw.setZ(c.zoom * 1.25); else if (k === 'zr') zw.setZ(1);
    });
    el.addEventListener('input', (e) => { if (e.target.dataset.k === 'z') zw.setZ(+e.target.value); });
    return { el, sync() { zw.sync(); q('vis').textContent = S.visible ? 'Visible' : 'Hidden'; }, tick() {} };
  }

  /* ---------- screen studio: two capture slots (Program and Preview), Take, freeze, crop, sound ---------- */
  const SHARE_Q = { low: [1280, 0.75], mid: [1600, 0.8], high: [1920, 0.85], k2: [2560, 0.85] }; // [width of a sharp frame, its quality]
  const FRAME_MAX = 960000; // stays under the 1 MiB WebSocket message limit
  const WORKLET = "class P extends AudioWorkletProcessor{constructor(){super();this.b=[];this.n=0;this.need=Math.round(sampleRate*0.2)}process(i){const c=i[0]&&i[0][0];if(c){this.b.push(new Float32Array(c));this.n+=c.length;if(this.n>=this.need){const o=new Float32Array(this.n);let k=0;for(const x of this.b){o.set(x,k);k+=x.length}this.b=[];this.n=0;this.port.postMessage(o,[o.buffer])}}return true}}registerProcessor('lb-cap',P)";
  const slots = { A: null, B: null }, sst = { minInt: 83, adapt: 1, ok: 0, prev: null, busy: false, lastSend: 0, sharpAt: 0, sent: [], loop: 0, statAt: 0 };
  const cfg = { A: { ratio: '16:9', q: 'k2', z: 1, cx: 0.5, cy: 0.5 }, B: { ratio: '16:9', q: 'k2', z: 1, cx: 0.5, cy: 0.5 } }; // per-window picture shape and quality
  const ICON_ON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M3 9v6h4l5 4V5L7 9H3zm13.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>', ICON_OFF = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M3 9v6h4l5 4V5L7 9H3zm13.6 3l2.4-2.4-1.4-1.4-2.4 2.4-2.4-2.4-1.4 1.4 2.4 2.4-2.4 2.4 1.4 1.4 2.4-2.4 2.4 2.4 1.4-1.4-2.4-2.4z"/></svg>';
  const ZSTEPS = [1, 1.25, 1.5, 2, 3, 4];
  // the part of the picture that is sent: the crop, then zoomed in on its centre
  const region = (c, z, cx = 0.5, cy = 0.5) => { const b = c || { x: 0, y: 0, w: 1, h: 1 }; return z > 1 ? { x: b.x + b.w * (1 - 1 / z) * cx, y: b.y + b.h * (1 - 1 / z) * cy, w: b.w / z, h: b.h / z } : b; };
  const RATIOS = { '16:9': 16 / 9, '16:10': 1.6, '4:3': 4 / 3, '21:9': 21 / 9, source: 0 };
  const sel = { A: null, B: null }; // playlist item chosen for a slot instead of a screen source
  let studio = null, mixerUI = null, selSlot = 'B', pgm = 'A', frozen = false, sendNow = true, airWas = false, cropping = null;
  const cv = document.createElement('canvas'), cg = cv.getContext('2d'), sm = document.createElement('canvas'), smg = sm.getContext('2d', { willReadFrequently: true });
  sm.width = 64; sm.height = 36;
  const screenOnAir = () => { const it = S && S.live && S.itemId ? items.get(S.itemId) : null; return !!(it && it.type === 'screen'); };
  const wsOpen = () => !!(ws && ws.readyState === 1);
  const clearViewerScreen = () => { if (wsOpen()) ws.send(JSON.stringify({ t: 'scr', on: false })); if (P) P.screenFrame(null); sst.prev = null; };
  const srcOf = (sl) => sl.frame || sl.vid;
  const dimsOf = (sl) => (sl.frame ? [sl.frame.displayWidth, sl.frame.displayHeight] : [sl.vid.videoWidth, sl.vid.videoHeight]);
  function readFrames(sl) {
    if (!window.MediaStreamTrackProcessor) return;
    try {
      sl.rd = new MediaStreamTrackProcessor({ track: sl.stream.getVideoTracks()[0] }).readable.getReader();
      (async () => { for (;;) { const { value, done } = await sl.rd.read(); if (done) break; if (sl.frame) sl.frame.close(); sl.frame = value; } })().catch(() => {});
    } catch (e) { sl.rd = null; }
  }
  const cropRect = (sl) => {
    const [vw, vh] = dimsOf(sl), c = (sl.crop || cfg[pgm].z > 1) ? region(sl.crop, cfg[pgm].z, cfg[pgm].cx, cfg[pgm].cy) : null;
    return c ? { x: Math.round(c.x * vw), y: Math.round(c.y * vh), w: Math.max(16, Math.round(c.w * vw)), h: Math.max(16, Math.round(c.h * vh)) } : { x: 0, y: 0, w: vw, h: vh };
  };

  // The picture is letterboxed inside a fixed 16:9 window; this is where it sits, as fractions of the window.
  const fit = (w, sl) => {
    const [vw, vh] = sl ? dimsOf(sl) : [0, 0], r = w.getBoundingClientRect(); if (!vw || !vh || !r.width || !r.height) return { x: 0, y: 0, w: 1, h: 1 };
    const va = vw / vh, ba = r.width / r.height;
    return va > ba ? { x: 0, y: (1 - ba / va) / 2, w: 1, h: ba / va } : { x: (1 - va / ba) / 2, y: 0, w: va / ba, h: 1 };
  };
  function setWinZoom(id, z) {
    const c = cfg[id]; c.z = Math.min(6, Math.max(1, z)); if (c.z === 1) { c.cx = c.cy = 0.5; }
    if (id === pgm) { sst.prev = null; sendNow = true; } renderStudio();
  }
  function buildStudio() {
    const slot = (id) => `<div class="slot" data-s="${id}"><div class="shead"><b>${id}</b><span class="stag" data-k="tag"></span><span class="grow"></span><span class="muted" data-k="aud"></span><button class="key sm snd" data-k="snd" type="button" hidden></button><button class="key sm ghost" data-k="gear" type="button" aria-label="Window settings" title="Shape, quality and zoom"><svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M19.4 13a7.9 7.9 0 0 0 0-2l2.1-1.6-2-3.5-2.5 1a7.6 7.6 0 0 0-1.7-1L15 3h-4l-.4 2.9c-.6.2-1.2.6-1.7 1l-2.5-1-2 3.5L6.6 11a7.9 7.9 0 0 0 0 2l-2.1 1.6 2 3.5 2.5-1c.5.4 1.1.8 1.7 1L11 21h4l.4-2.9c.6-.2 1.2-.6 1.7-1l2.5 1 2-3.5L19.4 13zM13 15.5A3.5 3.5 0 1 1 13 8.5a3.5 3.5 0 0 1 0 7z"/></svg>Settings</button></div>
      <div class="vwrap" data-k="wrap"><video muted playsinline></video><div class="cropbox" data-k="box" hidden></div><div class="empty" data-k="empty">Choose a source</div></div>
      <div class="sset" data-k="set" hidden><div class="row"><label class="num">Shape <select data-k="ratio" aria-label="Window shape"><option value="16:9">16:9</option><option value="16:10">16:10</option><option value="4:3">4:3</option><option value="21:9">21:9</option><option value="source">Like source</option></select></label><label class="num">Quality <select data-k="qual" aria-label="Window quality"><option value="low">Low</option><option value="mid">Medium</option><option value="high">High</option><option value="k2">2K</option></select></label></div>
      <div class="row zrow" data-k="zrow"><span class="lbl">Zoom</span><button class="key sm" data-k="wzo" type="button" aria-label="Zoom out">−</button><input type="range" class="grow" min="1" max="6" step="0.05" value="1" data-k="wz" aria-label="Zoom"><button class="key sm" data-k="wzi" type="button" aria-label="Zoom in">+</button><span class="mono val" data-k="wzv">1.00×</span><button class="key sm" data-k="wzr" type="button">Reset</button></div></div>
      <div class="row"><button class="key sm primary src" data-k="src" type="button">Choose source</button><button class="key sm" data-k="crop" type="button">Crop</button><button class="key sm" data-k="uncrop" type="button">Reset crop</button><button class="key sm danger" data-k="stop" type="button">Clear</button></div></div>`;
    const el = h(`<div class="deck stu"><div class="hint1" data-k="hint"><p><b>How it works.</b> Choose a source for each window, select a window, then press Take to program. In the playlist, Take asks Program or Preview; Shift+click sends to Program and Ctrl+click to Preview.</p><button class="key sm" data-k="hintok" type="button">Got it</button></div><div class="slots">${slot('A')}${slot('B')}</div>
      <div class="row selbar"><span class="lbl">Controls for</span><div class="seg" role="group" aria-label="Selected window"><button type="button" data-k="selA">A</button><button type="button" data-k="selB">B</button></div><span class="muted" data-k="selrole"></span></div>
      <div class="row"><button class="key primary" data-k="take" type="button">Take to program</button>
        <select data-k="fx" aria-label="Transition"><option value="cut">Cut</option><option value="fade" selected>Fade</option></select>
        <label class="num"><input data-k="ms" type="number" min="100" max="3000" step="100" value="500" aria-label="Fade milliseconds"> ms</label>
        <button class="tog" data-k="freeze" type="button">Freeze</button>
        </div>
      <p class="muted" data-k="stat" style="margin:0;font-size:12.5px"></p></div>`);
    if (localStorage.getItem('lb_hint')) el.querySelector('[data-k="hint"]').hidden = true;
    el.addEventListener('click', (e) => {
      const k = e.target.closest('[data-k]')?.dataset.k, id = e.target.closest('.slot')?.dataset.s;
      if (id && selSlot !== id) { selSlot = id; renderStudio(); } else if (k === 'selA' || k === 'selB') { selSlot = k[3]; renderStudio(); }
      if (k === 'hintok') { try { localStorage.setItem('lb_hint', '1'); } catch (x) { /* private mode */ } el.querySelector('[data-k="hint"]').hidden = true; }
      else if (k === 'src') chooseSource(e.target.closest('[data-k="src"]'), id);
      else if (k === 'gear') { cfg[id].open = !cfg[id].open; renderStudio(); }
      else if (k === 'snd') { cfg[id].mute = !cfg[id].mute; renderStudio(); }
      else if (k === 'stop') { if (sel[id]) { sel[id] = null; renderStudio(); } else dropSource(id, true); }
      else if (k === 'crop') { cropping = cropping === id ? null : id; renderStudio(); }
      else if (k === 'uncrop') { if (slots[id]) { slots[id].crop = null; if (id === pgm) { sst.prev = null; sendNow = true; } } cropping = null; renderStudio(); }
      else if (k === 'wzo') setWinZoom(id, cfg[id].z / 1.25); else if (k === 'wzi') setWinZoom(id, cfg[id].z * 1.25); else if (k === 'wzr') setWinZoom(id, 1);
      else if (k === 'take') takeStudio(selSlot);
      else if (k === 'freeze') { frozen = !frozen; if (!frozen) sendNow = true; renderStudio(); }
    });
    el.addEventListener('input', (e) => { if (e.target.dataset.k === 'wz') setWinZoom(e.target.closest('.slot').dataset.s, +e.target.value); });
    el.addEventListener('change', (e) => {
      const kk = e.target.dataset.k, sid = e.target.closest('.slot')?.dataset.s;
      if ((kk === 'ratio' || kk === 'qual') && sid) { cfg[sid][kk === 'ratio' ? 'ratio' : 'q'] = e.target.value; if (sid === pgm) { sst.prev = null; sendNow = true; } renderStudio(); return; }
      if (kk !== 'item') return;
      const id = e.target.closest('.slot').dataset.s, v = e.target.value; if (!v) return;
      dropSource(id, false); sel[id] = v;
      if (id === pgm && S && S.live) act('item', { id: v });
      renderStudio();
    });
    for (const w of el.querySelectorAll('[data-k="wrap"]')) {
      const id = w.closest('.slot').dataset.s; let a = null;
      const pt = (e) => { const r = w.getBoundingClientRect(), f = fit(w, slots[id]); return { x: Math.min(1, Math.max(0, ((e.clientX - r.left) / r.width - f.x) / f.w)), y: Math.min(1, Math.max(0, ((e.clientY - r.top) / r.height - f.y) / f.h)) }; };
      const draw = (b) => { const bx = w.querySelector('[data-k="box"]'), f = fit(w, slots[id]); bx.hidden = false; Object.assign(bx.style, { left: (f.x + b.x * f.w) * 100 + '%', top: (f.y + b.y * f.h) * 100 + '%', width: b.w * f.w * 100 + '%', height: b.h * f.h * 100 + '%' }); };
      let pn = null;
      w.addEventListener('pointerdown', (e) => { if (cropping !== id && slots[id] && cfg[id].z > 1) { pn = { x: e.clientX, y: e.clientY, cx: cfg[id].cx, cy: cfg[id].cy }; w.setPointerCapture(e.pointerId); return; } });
      w.addEventListener('pointermove', (e) => {
        if (!pn) return; const r = w.getBoundingClientRect(), f = fit(w, slots[id]), c = cfg[id], b = slots[id].crop || { w: 1, h: 1 }, z = c.z;
        const rx = b.w * (1 - 1 / z), ry = b.h * (1 - 1 / z);
        if (rx > 0) c.cx = Math.min(1, Math.max(0, pn.cx + ((e.clientX - pn.x) / (r.width * f.w)) / rx)); if (ry > 0) c.cy = Math.min(1, Math.max(0, pn.cy + ((e.clientY - pn.y) / (r.height * f.h)) / ry));
        if (id === pgm) { sst.prev = null; sendNow = true; } renderStudio();
      });
      const endPan = () => { pn = null; }; w.addEventListener('pointerup', endPan); w.addEventListener('pointercancel', endPan);
      w.addEventListener('pointerdown', (e) => { if (cropping !== id || !slots[id]) return; a = pt(e); w.setPointerCapture(e.pointerId); draw({ x: a.x, y: a.y, w: 0, h: 0 }); });
      w.addEventListener('pointermove', (e) => { if (!a) return; const p = pt(e); draw({ x: Math.min(a.x, p.x), y: Math.min(a.y, p.y), w: Math.abs(p.x - a.x), h: Math.abs(p.y - a.y) }); });
      w.addEventListener('pointerup', (e) => {
        if (!a) return; const p = pt(e), b = { x: Math.min(a.x, p.x), y: Math.min(a.y, p.y), w: Math.abs(p.x - a.x), h: Math.abs(p.y - a.y) }; a = null; cropping = null;
        if (slots[id] && b.w > 0.05 && b.h > 0.05) { slots[id].crop = b; if (id === pgm) { sst.prev = null; sendNow = true; } }
        renderStudio();
      });
    }
    return el;
  }

  function renderStudio() {
    if (!studio) return;
    for (const id of ['A', 'B']) {
      const sl = slots[id], box = studio.querySelector(`[data-s="${id}"]`), q = (k) => box.querySelector(`[data-k="${k}"]`), on = id === pgm;
      { const c = cfg[id], rr = c.ratio === 'source' ? (sl ? dimsOf(sl) : [16, 9]) : null; q('wrap').style.aspectRatio = rr ? (rr[0] || 16) + ' / ' + (rr[1] || 9) : c.ratio.replace(':', ' / ');
        if (document.activeElement !== q('ratio')) q('ratio').value = c.ratio; if (document.activeElement !== q('qual')) q('qual').value = c.q; }
      q('tag').textContent = on ? 'PROGRAM' : 'PREVIEW'; q('tag').className = 'stag ' + (on ? 'pgm' : 'pvw');
      const si = sel[id] && items.get(sel[id]);
      if (sel[id] && !si) sel[id] = null;
      q('empty').hidden = !!sl; q('stop').disabled = !sl && !si; if (si) { q('empty').hidden = false; q('empty').style.cssText = 'background-size:contain;background-repeat:no-repeat;background-position:center'; thumbFor(si, q('empty')); } else if (!sl) { q('empty').textContent = 'Choose a source'; q('empty').style.cssText = ''; }
      
      q('crop').disabled = !sl; box.classList.toggle('sel', id === selSlot); q('uncrop').disabled = !sl || !sl.crop;
      q('crop').classList.toggle('on', cropping === id); q('wrap').classList.toggle('cropping', cropping === id);
      q('src').textContent = (sl ? 'Screen' : si ? si.name : 'Choose source') + ' \u25BE'; q('src').classList.toggle('primary', !sl && !si);
      q('set').hidden = !cfg[id].open; q('gear').classList.toggle('on', !!cfg[id].open);
      const snd = q('snd'); snd.hidden = !(sl && sl.audio); snd.innerHTML = (cfg[id].mute ? ICON_OFF : ICON_ON) + (cfg[id].mute ? 'Muted' : 'Sound'); snd.classList.toggle('on', !cfg[id].mute); snd.title = cfg[id].mute ? 'Screen sound is muted for this window. Click to turn it on.' : 'Screen sound is on. Click to mute this window.';
      q('aud').textContent = sl ? (sl.audio ? '' : 'No sound') : si ? si.type : '';
      const zz = cfg[id].z, b = q('box'), wz = q('wz'); if (document.activeElement !== wz) wz.value = zz; q('wzv').textContent = zz.toFixed(2) + '\u00d7'; wz.disabled = q('wzi').disabled = !sl; q('wzo').disabled = q('wzr').disabled = !sl || zz <= 1;
      box.classList.toggle('zoomed', !!sl && zz > 1);
      if (sl && (sl.crop || zz > 1)) { const f = fit(q('wrap'), sl), g = region(sl.crop, zz, cfg[id].cx, cfg[id].cy); b.hidden = false; Object.assign(b.style, { left: (f.x + g.x * f.w) * 100 + '%', top: (f.y + g.y * f.h) * 100 + '%', width: g.w * f.w * 100 + '%', height: g.h * f.h * 100 + '%' }); } else b.hidden = true;
    }
    const f = studio.querySelector('[data-k="freeze"]'); f.classList.toggle('on', frozen); f.textContent = frozen ? 'Frozen' : 'Freeze';
    const S_ = (k) => studio.querySelector(`[data-k="${k}"]`), isP = selSlot === pgm;
    S_('selA').classList.toggle('on', selSlot === 'A'); S_('selB').classList.toggle('on', selSlot === 'B');
    S_('selrole').textContent = isP ? 'Program: on air' : 'Preview: not on air yet';
    S_('take').disabled = isP || (!slots[selSlot] && !sel[selSlot]); S_('fx').disabled = S_('ms').disabled = isP;
    S_('freeze').disabled = !isP;
  }

  function updateStats() {
    const now = Date.now(); if (!studio || now - sst.statAt < 500) return; sst.statAt = now;
    sst.sent = sst.sent.filter((s) => now - s[0] < 3000);
    const fps = sst.sent.length / 3, kb = sst.sent.reduce((a, s) => a + s[1], 0) / 3 / 1024, air = screenOnAir();
    studio.querySelector('[data-k="stat"]').textContent = sel[pgm] ? 'Program slot shows a playlist item. Screen frames are not sent.' : !slots[pgm] ? 'Pick a source for the program slot.' : !air ? 'Not on air. Frames are sent only while a Screen item is live, so you can prepare both slots now.'
      : frozen ? 'Frozen. Viewers keep the last picture.' : `Sending ${fps.toFixed(1)} frames/s, ${kb.toFixed(0)} KB/s, detail ${Math.round(sst.adapt * 100)}%${sst.last ? `, last ${sst.last[0]}\u00d7${sst.last[1]} ${sst.last[3].toUpperCase()} ${Math.round(sst.last[2] / 1024)} KB` : ''}`;
  }

  async function pickSource(id) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) return toast('This browser cannot share the screen.', 'bad');
    let stream; try { stream = await navigator.mediaDevices.getDisplayMedia({ video: { width: { ideal: 2560 }, height: { ideal: 1440 }, frameRate: { ideal: 30, max: 30 }, cursor: 'always' }, audio: true }); } catch (e) { return; }
    dropSource(id, false); sel[id] = null;
    const box = studio.querySelector(`[data-s="${id}"]`), vid = box.querySelector('video'), sl = { stream, vid, crop: null, audio: null };
    vid.onloadedmetadata = () => renderStudio();
    vid.srcObject = stream; vid.muted = true; vid.play().catch(() => {});
    slots[id] = sl; readFrames(sl);
    stream.getVideoTracks()[0].addEventListener('ended', () => { if (slots[id] === sl) dropSource(id, true); });
    if (stream.getAudioTracks().length) attachAudio(id, sl);
    if (id === pgm) { sst.prev = null; sendNow = true; }
    renderStudio();
  }

  function dropSource(id, clearViewers) {
    const sl = slots[id]; if (!sl) return;
    sl.stream.getTracks().forEach((t) => t.stop()); if (sl.audio) sl.audio.ctx.close().catch(() => {});
    if (sl.rd) sl.rd.cancel().catch(() => {}); if (sl.frame) { sl.frame.close(); sl.frame = null; }
    sl.vid.srcObject = null; slots[id] = null;
    if (cropping === id) cropping = null;
    if (id === pgm && clearViewers) clearViewerScreen();
    renderStudio();
  }

  async function attachAudio(id, sl) {
    try {
      const ctx = new AudioContext({ sampleRate: 24000 });
      await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' })));
      const src = ctx.createMediaStreamSource(new MediaStream(sl.stream.getAudioTracks()));
      const node = new AudioWorkletNode(ctx, 'lb-cap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
      const sink = ctx.createGain(); sink.gain.value = 0; src.connect(node); node.connect(sink); sink.connect(ctx.destination);
      node.port.onmessage = (e) => sendAudio(id, e.data, ctx.sampleRate);
      sl.audio = { ctx };
    } catch (e) { sl.audio = null; }
    renderStudio();
  }

  function sendAudio(id, f32, rate) {
    if (cfg[id].mute || id !== pgm || !screenOnAir() || S.smute || S.amute || !wsOpen() || ws.bufferedAmount > 400000) return;
    let d = f32;
    if (rate !== 24000) { const n = Math.floor(f32.length * 24000 / rate); d = new Float32Array(n); for (let i = 0; i < n; i++) { const p = i * rate / 24000, a = Math.floor(p), b = Math.min(f32.length - 1, a + 1), t = p - a; d[i] = f32[a] * (1 - t) + f32[b] * t; } }
    const out = new Uint8Array(1 + d.length * 2), dv = new DataView(out.buffer); out[0] = 0xA1;
    for (let i = 0; i < d.length; i++) dv.setInt16(1 + i * 2, Math.max(-1, Math.min(1, d[i])) * 32767, true);
    ws.send(out.buffer);
  }

  /* ---------- destination chooser: every Take asks Program or Preview first ---------- */
  function chooseDest(anchor, opt) {
    document.querySelectorAll('.destmenu').forEach((m) => m.remove());
    const m = h(`<div class="destmenu" role="menu"><span>Show on</span>
      <button class="key sm primary" data-d="pgm" type="button" role="menuitem">Program</button>
      <button class="key sm" data-d="pvw" type="button" role="menuitem">Preview</button></div>`);
    for (const d of ['pgm', 'pvw']) { const b = m.querySelector(`[data-d="${d}"]`); if (opt.off && opt.off[d]) { b.disabled = true; b.title = opt.off[d]; } }
    document.body.append(m);
    const r = anchor.getBoundingClientRect(), w = m.offsetWidth;
    m.style.top = Math.min(window.innerHeight - m.offsetHeight - 8, r.bottom + 6) + 'px';
    m.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w)) + 'px';
    const close = () => { m.remove(); document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', esc, true); };
    const away = (e) => { if (!m.contains(e.target)) close(); };
    const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    m.addEventListener('click', (e) => { const d = e.target.closest('[data-d]'); if (!d || d.disabled) return; close(); (d.dataset.d === 'pgm' ? opt.pgm : opt.pvw)(); });
    document.addEventListener('pointerdown', away, true); document.addEventListener('keydown', esc, true);
    m.querySelector('button:not([disabled])')?.focus();
  }
  // playlist item -> the current program slot (goes on air) or the current preview slot (stays off air)
  function chooseSource(anchor, id) {
    document.querySelectorAll('.destmenu').forEach((m) => m.remove());
    const list = order.map((i) => items.get(i)).filter((it) => it && it.type !== 'screen');
    const m = h(`<div class="destmenu srcmenu" role="menu"><button class="key sm primary" data-i="" type="button">Share a screen or window\u2026</button>${list.length ? '<span class="hd">Or choose from the playlist</span>' : '<span class="hd">Add items to the playlist to choose them here.</span>'}<div class="srclist">${list.map((it) => `<button class="key sm" data-i="${esc(it.id)}" type="button"><span class="chip" data-t="${it.type}">${it.type}</span><span class="nm">${esc(it.name)}</span></button>`).join('')}</div></div>`);
    document.body.append(m);
    const r = anchor.getBoundingClientRect();
    m.style.top = Math.max(8, Math.min(window.innerHeight - m.offsetHeight - 8, r.bottom + 6)) + 'px'; m.style.left = Math.max(8, Math.min(window.innerWidth - m.offsetWidth - 8, r.left)) + 'px';
    const close = () => { m.remove(); document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', onKey, true); };
    const away = (e) => { if (!m.contains(e.target)) close(); }, onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    m.addEventListener('click', (e) => {
      const b = e.target.closest('[data-i]'); if (!b) return; close();
      if (b.dataset.i === '') return pickSource(id);
      dropSource(id, false); sel[id] = b.dataset.i; if (id === pgm && S && S.live) act('item', { id: b.dataset.i }); renderStudio();
    });
    document.addEventListener('pointerdown', away, true); document.addEventListener('keydown', onKey, true); m.querySelector('button')?.focus();
  }
  function takeItemTo(id, where) {
    const it = items.get(id); if (!it) return;
    const slot = where === 'pgm' ? pgm : pgm === 'A' ? 'B' : 'A';
    if (it.type === 'screen') {
      if (where === 'pvw') return toast('A Screen item is fed by the slots above. Pick a source in the preview slot instead.', 'bad');
      return act('item', { id });
    }
    if (!studio) return;
    dropSource(slot, false); sel[slot] = id; renderStudio();
    if (where === 'pgm') act('item', { id }); else toast(`"${it.name}" is in the preview slot.`, 'ok');
  }

  function takeStudio(target) {
    const next = target || (pgm === 'A' ? 'B' : 'A'); if (!slots[next] && !sel[next]) return toast('Pick a source or item for the preview slot first.', 'bad');
    const scr = order.map((i) => items.get(i)).find((it) => it && it.type === 'screen');
    if (!sel[next] && !scr) return toast('Add a Screen item to the playlist first.', 'bad');
    const fx = studio.querySelector('[data-k="fx"]').value, ms = clamp(+studio.querySelector('[data-k="ms"]').value || 0, 0, 3000);
    const wasScr = screenOnAir(), same = next === pgm;
    pgm = next; selSlot = next === 'A' ? 'B' : 'A'; sst.prev = null; sendNow = true; frozen = false;
    if (S && S.live) { if (sel[next]) { act('item', { id: sel[next] }); renderStudio(); return; } if (!wasScr) act('item', { id: scr.id }); }
    if (wasScr && !same && wsOpen() && fx === 'fade' && ms > 0) ws.send(JSON.stringify({ t: 'sfx', ms }));
    renderStudio();
  }

  /* Video mode: H.264, VP9 or VP8 through WebCodecs, up to 2560x1440 at 30 fps. Browsers without it keep the still-frame path. */
  const VIDEO_BR = { low: 3e6, mid: 5e6, high: 7e6, k2: 10e6 }; // bits per second for each quality
  const venc = { e: null, w: 0, h: 0, br: 0, n: 0, keyAt: 0, keyNext: true }; let vcodec = null;
  (async () => {
    if (!window.VideoEncoder || !window.VideoDecoder || !window.EncodedVideoChunk) return;
    for (const c of ['avc1.640032', 'vp09.00.50.08', 'vp8']) {
      try {
        const e = await VideoEncoder.isConfigSupported({ codec: c, width: 2560, height: 1440, bitrate: 1e7, framerate: 30, latencyMode: 'realtime', avc: { format: 'annexb' } });
        const d = await VideoDecoder.isConfigSupported({ codec: c, codedWidth: 2560, codedHeight: 1440 });
        if (e.supported && d.supported) { vcodec = c; return; }
      } catch (e) { /* try the next codec */ }
    }
  })();
  function onVideoChunk(c) {
    const b = new Uint8Array(2 + c.byteLength); b[0] = 0xB1; b[1] = c.type === 'key' ? 1 : 0; c.copyTo(b.subarray(2));
    if (b.byteLength > FRAME_MAX || !wsOpen()) { venc.keyNext = true; return; } // a lost chunk breaks the picture until the next keyframe
    ws.send(b.buffer); if (P) P.screenVideo(b.buffer);
    sst.sent.push([Date.now(), b.byteLength]); sst.last = [venc.w, venc.h, b.byteLength, vcodec.startsWith('avc') ? 'h264' : vcodec.startsWith('vp09') ? 'vp9' : 'vp8'];
  }
  async function sendVideo(sl, r) {
    if (ws.bufferedAmount > 500000 || (venc.e && venc.e.encodeQueueSize > 3)) return; // viewers or the encoder are behind: skip this picture
    const W = (SHARE_Q[cfg[pgm].q] || SHARE_Q.k2)[0], br = VIDEO_BR[cfg[pgm].q] || VIDEO_BR.k2, ra = RATIOS[cfg[pgm].ratio] || 0;
    const sc = Math.min(1, W / r.w), dw = Math.max(16, Math.round(r.w * sc)), dh = Math.max(16, Math.round(r.h * sc)); let cw = dw, ch = dh, ox = 0, oy = 0;
    if (ra) { if (dw / dh > ra) { ch = Math.round(dw / ra); oy = Math.round((ch - dh) / 2); } else { cw = Math.round(dh * ra); ox = Math.round((cw - dw) / 2); } }
    cw &= ~1; ch &= ~1; // codecs need even sizes
    cv.width = cw; cv.height = ch; if (ra) { cg.fillStyle = '#000'; cg.fillRect(0, 0, cw, ch); }
    cg.drawImage(srcOf(sl), r.x, r.y, r.w, r.h, ox, oy, dw, dh);
    if (!venc.e || venc.e.state === 'closed' || venc.w !== cw || venc.h !== ch || venc.br !== br) {
      if (venc.e && venc.e.state === 'configured') await venc.e.flush().catch(() => {});
      if (!venc.e || venc.e.state === 'closed') venc.e = new VideoEncoder({ output: onVideoChunk, error: () => { venc.e = null; } });
      venc.e.configure({ codec: vcodec, width: cw, height: ch, bitrate: br, framerate: 30, latencyMode: 'realtime', avc: { format: 'annexb' } });
      venc.w = cw; venc.h = ch; venc.br = br; venc.keyNext = true;
      const c = { t: 'vcfg', codec: vcodec, w: cw, h: ch }; ws.send(JSON.stringify(c)); if (P) P.screenVideoCfg(c);
    }
    const now = Date.now(), key = venc.keyNext || now - venc.keyAt > 2000;
    if (key) { venc.keyNext = false; venc.keyAt = now; }
    const f = new VideoFrame(cv, { timestamp: venc.n++ * 33333 }); venc.e.encode(f, { keyFrame: key }); f.close();
  }

  async function encode(sharp, Q) {
    for (const type of sharp ? ['image/webp', 'image/jpeg'] : ['image/jpeg']) {
      let q = sharp ? Q : Math.max(0.45, Q - 0.25);
      for (let i = 0; i < 3; i++) {
        const b = await new Promise((res) => cv.toBlob(res, type, q));
        if (!b || b.type !== type) break;
        if (b.size < FRAME_MAX) return b;
        q = Math.max(0.4, q - 0.15);
      }
    }
    return null;
  }
  async function sendFrame(sl, r, mode) {
    const [W, Q] = SHARE_Q[cfg[pgm].q] || SHARE_Q.k2, ra = RATIOS[cfg[pgm].ratio] || 0;
    const sc = Math.min(1, (mode === 'sharp' ? W : Math.round(Math.min(1024, W * 0.6) * sst.adapt)) / r.w);
    const dw = Math.max(16, Math.round(r.w * sc)), dh = Math.max(16, Math.round(r.h * sc)); let cw = dw, ch = dh, ox = 0, oy = 0;
    if (ra) { if (dw / dh > ra) { ch = Math.round(dw / ra); oy = Math.round((ch - dh) / 2); } else { cw = Math.round(dh * ra); ox = Math.round((cw - dw) / 2); } }
    cv.width = cw; cv.height = ch; if (ra) { cg.fillStyle = '#000'; cg.fillRect(0, 0, cw, ch); }
    cg.drawImage(srcOf(sl), r.x, r.y, r.w, r.h, ox, oy, dw, dh);
    const blob = await encode(mode === 'sharp', Q);
    if (blob && wsOpen()) { ws.send(await blob.arrayBuffer()); if (P) P.screenFrame(blob); sst.sent.push([Date.now(), blob.size]); sst.last = [cv.width, cv.height, blob.size, blob.type.slice(6)]; }
  }

  async function studioTick() {
    const air = screenOnAir();
    if (air !== airWas) { airWas = air; if (air) { sendNow = true; sst.prev = null; } else clearViewerScreen(); }
    updateStats();
    const sl = slots[pgm];
    if (!air || !sl || frozen || sst.busy || !wsOpen() || !dimsOf(sl)[0]) return;
    if (vcodec) { // video mode
      if (sendNow) { sendNow = false; venc.keyNext = true; venc.w = 0; } // a new source or going on air: send the settings and a keyframe again
      sst.busy = true; try { await sendVideo(sl, cropRect(sl)); } finally { sst.busy = false; }
      return;
    }
    if (ws.bufferedAmount > 300000) { sst.adapt = Math.max(0.5, sst.adapt - 0.1); sst.minInt = Math.min(500, sst.minInt + 50); sst.ok = 0; return; }
    if (ws.bufferedAmount < 30000 && ++sst.ok > 25) { sst.ok = 0; sst.adapt = Math.min(1, sst.adapt + 0.05); sst.minInt = Math.max(83, sst.minInt - 25); }
    const now = Date.now(), r = cropRect(sl);
    smg.drawImage(srcOf(sl), r.x, r.y, r.w, r.h, 0, 0, 64, 36);
    const d = smg.getImageData(0, 0, 64, 36).data; let diff = 0;
    if (sst.prev) for (let i = 0; i < d.length; i += 4) diff += Math.abs(d[i] - sst.prev[i]) + Math.abs(d[i + 1] - sst.prev[i + 1]) + Math.abs(d[i + 2] - sst.prev[i + 2]);
    const moving = !!sst.prev && diff > 800; sst.prev = d;
    let mode = '';
    if (sendNow) mode = 'sharp';
    else if (moving) { if (now - sst.lastSend >= sst.minInt) { mode = 'motion'; sst.sharpAt = now + 450; } }
    else if (sst.sharpAt && now >= sst.sharpAt) mode = 'sharp';
    else if (now - sst.lastSend > 4000) mode = 'sharp';
    if (!mode) return;
    sendNow = false; if (mode === 'sharp') sst.sharpAt = 0;
    sst.busy = true; sst.lastSend = now;
    try { await sendFrame(sl, r, mode); } finally { sst.busy = false; }
  }

  /* ---------- audio mixer: every level in one place ---------- */
  function buildMixer() {
    const rows = [['Music', 'm', 'mvol', 'mmute'], ['Video', 'v', 'vvol', 'vmute'], ['Screen sound', 's', 'svol', 'smute']];
    const el = h(`<div class="deck mix">${rows.map(([n, k]) => `<div class="row"><span class="lbl">${n}</span><button class="tog" data-k="${k}mute" type="button">Mute</button>
        <input type="range" class="grow" data-k="${k}vol" min="0" max="1" step="0.01" aria-label="${n} volume"><span class="mono muted" data-k="${k}pct" style="min-width:40px;text-align:right"></span></div>`).join('')}
      <div class="row"><span class="lbl">Music under video</span><input type="range" class="grow" data-k="duck" min="0" max="1" step="0.01" aria-label="Music level while a video plays"><span class="mono muted" data-k="duckpct" style="min-width:40px;text-align:right"></span></div>
      <div class="row"><button class="key danger" data-k="all" type="button">Mute all</button><span class="muted" style="font-size:12.5px">Music keeps playing under a video at the "Music under video" level.</span></div></div>`);
    const q = (k) => el.querySelector(`[data-k="${k}"]`);
    const send = { m: throttle((v) => act('mvol', { v }), 80), v: throttle((v) => act('vvol', { v }), 80), s: throttle((v) => act('svol', { v }), 80) }, duck = throttle((v) => act('mduck', { v }), 80);
    el.addEventListener('input', (e) => { const k = e.target.dataset.k; if (k === 'duck') duck(+e.target.value); else if (send[k && k[0]] && k.endsWith('vol')) send[k[0]](+e.target.value); });
    el.addEventListener('click', (e) => {
      const k = e.target.closest('[data-k]')?.dataset.k;
      if (k === 'mmute') act('mmute', { v: !S.music.muted }); else if (k === 'vmute') act('vmute', { v: !S.vMuted }); else if (k === 'smute') act('smute', { v: !S.smute });
      else if (k === 'all') act('amute', { v: !S.amute });
    });
    return { el, sync() {
      const set = (k, v) => { if (document.activeElement !== q(k)) q(k).value = v; };
      set('mvol', S.music.vol); set('vvol', S.vVol); set('svol', S.svol === undefined ? 1 : S.svol); set('duck', S.mduck === undefined ? 0.25 : S.mduck);
      q('mpct').textContent = Math.round(S.music.vol * 100) + '%'; q('vpct').textContent = Math.round(S.vVol * 100) + '%'; q('spct').textContent = Math.round((S.svol === undefined ? 1 : S.svol) * 100) + '%';
      q('duckpct').textContent = Math.round((S.mduck === undefined ? 0.25 : S.mduck) * 100) + '%';
      q('mmute').classList.toggle('on', !!S.music.muted); q('vmute').classList.toggle('on', !!S.vMuted); q('smute').classList.toggle('on', !!S.smute);
      q('all').classList.toggle('on', !!S.amute); q('all').textContent = S.amute ? 'All muted. Click to unmute' : 'Mute all';
    } };
  }

  function deckWeb(it) {
    const el = h(`<div class="deck"><div class="row"><button class="key" data-k="reload" type="button">${ic('reload')}Reload page</button><button class="tog" data-k="vis" type="button">Visible</button>
      <label class="num">Auto-reload <input type="number" min="0" max="86400" data-k="rel" aria-label="Seconds between reloads"> s</label></div>${ZOOM_ROW}
      <p class="muted" style="margin:0;font-size:12.5px">Live site: ${esc(it.url)}</p></div>`);
    const q = (k) => el.querySelector(`[data-k="${k}"]`), zw = zoomWire(el);
    el.addEventListener('click', (e) => {
      const k = e.target.closest('[data-k]')?.dataset.k, c = eff();
      if (k === 'reload') act('reload'); else if (k === 'vis') act('visible', { v: !S.visible });
      else if (k === 'zo') zw.setZ(c.zoom / 1.25); else if (k === 'zi') zw.setZ(c.zoom * 1.25); else if (k === 'zr') zw.setZ(1);
    });
    el.addEventListener('input', (e) => { if (e.target.dataset.k === 'z') zw.setZ(+e.target.value); });
    el.addEventListener('change', (e) => { if (e.target.dataset.k === 'rel') LB.patchItem(it.id, { reloadSec: clamp(+e.target.value || 0, 0, 86400) }); });
    return { el, sync() { const it2 = items.get(it.id) || it, n = q('rel'); if (document.activeElement !== n) n.value = it2.reloadSec; zw.sync(); q('vis').textContent = S.visible ? 'Visible' : 'Hidden'; q('vis').classList.toggle('on', !S.visible); } };
  }

  const vpos = () => { if (!S) return 0; const p = S.vPlaying ? S.vPos + ((srvNow() - S.vAt) / 1000) * S.vRate : S.vPos; return Math.max(0, p); };
  function deckVideo(it) {
    const el = h(`<div class="deck">
      <div class="row"><button class="key" data-k="play" type="button" style="min-width:104px">Play</button><button class="key sm" data-k="b10" type="button">−10 s</button><button class="key sm" data-k="f10" type="button">+10 s</button>
        <span class="timecode" data-k="tc">0:00 / 0:00</span>
        <select data-k="rate" aria-label="Speed">${[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => `<option value="${r}">${r}×</option>`).join('')}</select></div>
      <div class="row"><input type="range" class="grow" data-k="seek" min="0" max="${it.dur || 100}" step="0.1" value="0" aria-label="Seek"></div>
      <div class="row"><span class="lbl">Volume</span><input type="range" class="grow" data-k="vol" min="0" max="1" step="0.01" aria-label="Video volume">
        <button class="tog" data-k="mute" type="button">Mute</button><button class="tog" data-k="vis" type="button">Visible</button><button class="tog" data-k="fit" type="button">Fit</button></div></div>`);
    const q = (k) => el.querySelector(`[data-k="${k}"]`); let seeking = false;
    const dur = () => { const v = P && P.cur && P.cur.v; return v && isFinite(v.duration) ? v.duration : (items.get(it.id) || it).dur || 0; };
    const seekTo = (t) => act('vseek', { t: clamp(t, 0, dur() || 86400) });
    const vol = throttle((v) => act('vvol', { v }), 80);
    el.addEventListener('click', (e) => {
      const k = e.target.closest('[data-k]')?.dataset.k;
      if (k === 'play') act(S.vPlaying ? 'vpause' : 'vplay'); else if (k === 'b10') seekTo(vpos() - 10); else if (k === 'f10') seekTo(vpos() + 10);
      else if (k === 'mute') act('vmute', { v: !S.vMuted }); else if (k === 'vis') act('visible', { v: !S.visible }); else if (k === 'fit') act('fit', { v: S.fit === 'fit' ? 'fill' : 'fit' });
    });
    q('seek').addEventListener('pointerdown', () => { seeking = true; });
    q('seek').addEventListener('input', () => { q('tc').textContent = `${fmtDur(+q('seek').value)} / ${fmtDur(dur())}`; });
    q('seek').addEventListener('change', (e) => { seeking = false; seekTo(+e.target.value); });
    el.addEventListener('input', (e) => { if (e.target.dataset.k === 'vol') vol(+e.target.value); });
    el.addEventListener('change', (e) => { if (e.target.dataset.k === 'rate') act('vrate', { r: +e.target.value }); });
    const api2 = {
      el, tick() {
        const d = dur(), p = Math.min(vpos(), d || vpos()); if (d && +q('seek').max !== d) q('seek').max = d;
        if (!seeking) { q('seek').value = p; q('tc').textContent = `${fmtDur(p)} / ${fmtDur(d)}`; }
      },
      sync() {
        q('play').textContent = S.vPlaying ? 'Pause' : 'Play'; q('play').classList.toggle('on', S.vPlaying);
        if (document.activeElement !== q('vol')) q('vol').value = S.vVol; q('rate').value = String(S.vRate);
        q('mute').classList.toggle('on', S.vMuted); q('vis').textContent = S.visible ? 'Visible' : 'Hidden'; q('vis').classList.toggle('on', !S.visible);
        q('fit').textContent = S.fit === 'fit' ? 'Fit' : 'Fill'; this.tick();
      },
    };
    return api2;
  }

  function buildDeck(it) {
    const box = $('#deck'); box.innerHTML = '';
    $('#deckTitle').textContent = it ? `Controls · ${it.type.toUpperCase()}` : 'Controls';
    if (!it) { box.innerHTML = '<p class="empty muted">Nothing on program. Take an item from the playlist.</p>'; deck = { sync() {}, tick() {} }; return; }
    deck = it.type === 'screen' ? deckScreen(it) : it.type === 'video' ? deckVideo(it) : it.type === 'website' && it.mode !== 'snapshot' ? deckWeb(it) : deckPaged(it);
    box.append(deck.el);
  }

  /* ---------- preview interaction: wheel zoom + drag pan ---------- */
  (function previewInput() {
    const pv = $('#pv'), sendPan = throttle((x, y) => act('pan', { x, y }), 80); let drag = null;
    const live = () => S && S.itemId && P && P.cur && P.cur.rect;
    pv.addEventListener('wheel', (e) => {
      if (!live() || !(P.cur.item.type !== 'video' || true)) return; e.preventDefault();
      const c = eff(); LB.setZoom && LB.setZoom(c.zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12));
    }, { passive: false });
    pv.addEventListener('pointerdown', (e) => { const c = eff(); if (!live() || c.zoom <= 1) return; drag = { x: e.clientX, y: e.clientY, px: c.panX, py: c.panY }; pv.setPointerCapture(e.pointerId); pv.style.cursor = 'grabbing'; });
    pv.addEventListener('pointermove', (e) => {
      if (!drag || !live()) return; const c = eff(), r = P.cur.rect, lim = (c.zoom - 1) / 2;
      const x = clamp(drag.px + (e.clientX - drag.x) / r.w, -lim, lim), y = clamp(drag.py + (e.clientY - drag.y) / r.h, -lim, lim);
      pvo = { until: Date.now() + 600, v: { panX: x, panY: y } }; renderProgram(); sendPan(x, y);
    });
    const end = () => { drag = null; pv.style.cursor = ''; };
    pv.addEventListener('pointerup', end); pv.addEventListener('pointercancel', end);
  })();

  /* ---------- music panel ---------- */
  function tracks() {
    const m = new Map();
    items.forEach((it) => { const t = it.music; if (t && t.url) m.set(t.url, { kind: t.kind, url: t.url, name: t.name || t.url, gain: t.gain }); });
    (LB.sessionTracks || []).forEach((t) => m.set(t.url, t));
    return [...m.values()];
  }
  function renderMusicTracks() { if (musicUI) musicUI.fill(); }
  function buildMusic() {
    const el = h(`<div class="deck">
      <div class="row"><span class="lbl">Track</span><b data-k="name" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">None</b><span class="mono muted" data-k="pos"></span></div>
      <div class="row"><button class="key" data-k="play" type="button" style="min-width:104px">Play</button><button class="tog" data-k="mute" type="button">Mute</button><button class="tog" data-k="loop" type="button">Loop</button><span class="muted" style="font-size:12.5px">Volume is in the Audio mixer.</span></div>
      <div class="row"><span class="mono muted" data-k="cur" style="min-width:44px">0:00</span><input type="range" class="grow" data-k="seek" min="0" max="1" step="0.1" value="0" disabled aria-label="Music position"><span class="mono muted" data-k="dur" style="min-width:44px;text-align:right">0:00</span></div>
      <div class="row"><details class="adv"><summary>Crossfade</summary><label class="num"><input type="number" min="0" max="10" step="0.5" data-k="xf" aria-label="Crossfade seconds"> s</label></details>
        <select data-k="pick" class="grow" aria-label="Pick a track"></select></div>
      <div class="row"><input type="url" data-k="yt" placeholder="YouTube link" aria-label="YouTube link" style="flex:1;min-width:140px;min-height:36px;background:var(--p1);border:1px solid var(--line2);border-radius:4px;padding:0 10px">
        <button class="key sm" data-k="ytgo" type="button">Play link</button><button class="key sm" data-k="up" type="button">Upload audio</button><input type="file" accept="audio/*" data-k="file" hidden>
        <button class="key sm danger" data-k="stop" type="button">Stop</button></div></div>`);
    const q = (k) => el.querySelector(`[data-k="${k}"]`);
    let list = [], seeking = false; const dur = {};
    const probe = (u) => { if (dur[u] !== undefined) return; dur[u] = 0; const a = new Audio(); a.preload = 'metadata'; a.onloadedmetadata = () => { dur[u] = isFinite(a.duration) ? a.duration : -1; }; a.onerror = () => { dur[u] = -1; }; a.src = u; };
    const ui = {
      el, fill() { list = tracks(); q('pick').innerHTML = '<option value="">Set track…</option>' + list.map((t, i) => `<option value="${i}">${esc((t.kind === 'youtube' ? '▶ ' : '♪ ') + t.name)}</option>`).join(''); },
      sync() {
        const m = S.music; q('name').textContent = m.url ? (m.name || m.url) : 'None';
        q('play').textContent = m.playing ? 'Pause' : 'Play'; q('play').classList.toggle('on', m.playing);
        q('mute').classList.toggle('on', m.muted); q('loop').classList.toggle('on', m.loop);
        if (document.activeElement !== q('xf')) q('xf').value = m.xf;
        const p = Math.max(0, m.playing ? m.pos + (srvNow() - m.at) / 1000 : m.pos); q('pos').textContent = '';
        const sk = q('seek'); let d = 0; if (m.url && m.kind === 'file') { probe(m.url); d = dur[m.url] > 0 ? dur[m.url] : 0; }
        if (d) { const t = m.loop ? p % d : Math.min(p, d); sk.disabled = false; sk.max = d; if (!seeking) sk.value = t; q('cur').textContent = fmtDur(seeking ? +sk.value : t); q('dur').textContent = fmtDur(d); }
        else { sk.disabled = true; sk.max = 1; sk.value = 0; q('cur').textContent = m.url && m.kind === 'youtube' ? '' : fmtDur(0); q('dur').textContent = m.url && m.kind === 'youtube' ? 'YouTube' : '0:00'; }
      },
    };
    el.addEventListener('click', async (e) => {
      const k = e.target.closest('[data-k]')?.dataset.k, m = S.music;
      if (k === 'play') act(m.playing ? 'mpause' : 'mplay'); else if (k === 'mute') act('mmute', { v: !m.muted }); else if (k === 'loop') act('mloop', { v: !m.loop });
      else if (k === 'stop') act('mstop');
      else if (k === 'ytgo') { const u = q('yt').value.trim(); if (!LBytId(u)) return toast('Not a valid YouTube link', 'bad'); act('mset', { kind: 'youtube', url: u, name: 'YouTube ' + LBytId(u) }); q('yt').value = ''; }
      else if (k === 'up') q('file').click();
    });
    el.addEventListener('change', async (e) => {
      const k = e.target.dataset.k;
      if (k === 'pick' && e.target.value !== '') { const t = list[+e.target.value]; act('mset', { kind: t.kind, url: t.url, name: t.name, gain: t.gain }); e.target.value = ''; }
      else if (k === 'xf') act('mxf', { v: +e.target.value });
      else if (k === 'file' && e.target.files[0]) { try { const t = await LB.uploadAudio(e.target.files[0]); (LB.sessionTracks = LB.sessionTracks || []).push(t); ui.fill(); act('mset', t); } catch (err) { toast(err.message, 'bad'); } e.target.value = ''; }
    });
    el.addEventListener('input', (e) => { if (e.target.dataset.k === 'seek') { seeking = true; q('cur').textContent = fmtDur(+e.target.value); } });
    el.addEventListener('change', (e) => { if (e.target.dataset.k === 'seek') { seeking = false; act('mseek', { v: +e.target.value }); } });
    ui.fill(); return ui;
  }

  /* ---------- render all ---------- */
  function renderAll() { renderTop(); renderPlaylist(); renderProgram(); renderLog(); renderFlags(); }

  /* ---------- clock + countdown tick ---------- */
  setInterval(() => {
    if (!S) return;
    $('#clock').textContent = fmtClock(srvNow());
    if (S.rehearsal) $('#simNow').textContent = S.sim.on ? 'Sim time ' + fmtClock(schedNow()) : '';
    if (deck && deck.tick) deck.tick(); if (musicUI) musicUI.sync(); if (mixerUI) mixerUI.sync();
    { const cur = S.itemId ? items.get(S.itemId) : null; $('#dockName').textContent = (S.live ? '' : 'Off air · ') + (cur ? cur.name : 'Nothing on program') + (S.paused ? ' (paused)' : ''); $('#dock .dot').className = 'dot ' + (S.live ? 'bad' : ''); $('#dockPause').textContent = S.paused ? 'Resume' : 'Pause'; $('#transport [data-t="blank"]').textContent = S.screen === 'blank' ? 'Restore screen' : 'Hold to blank'; }
    const n = $('#nextUp')._n; const eta = $('[data-k="eta"]', $('#nextUp'));
    if (n && eta && n.start != null) { const s = Math.max(0, Math.round((n.start - schedNow()) / 1000)); eta.textContent = s >= 3600 ? `${Math.floor(s / 3600)}h ${pad(Math.floor((s % 3600) / 60))}m` : `${Math.floor(s / 60)}m ${pad(s % 60)}s`; }
  }, 250);

  /* ---------- wiring ---------- */
  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault(); const err = $('#loginErr'); err.textContent = '';
    try { await login($('#pw').value); $('#pw').value = ''; start(); } catch (x) { err.textContent = x.message; }
  });
  $('#btnOut').onclick = logout;
  $('#btnClearLog').onclick = () => { if (document.body.classList.contains('monitor')) return toast('View-only account.', 'bad'); if (log.length && confirm('Clear the action log for everyone?')) send({ t: 'logclear' }); };
  $('#modeSeg').addEventListener('click', (e) => { const b = e.target.closest('[data-mode]'); if (b && S && S.mode !== b.dataset.mode) act('mode', { mode: b.dataset.mode }); });
  $('#btnLive').onclick = () => {
    if (!S) return;
    if (S.live) { if (confirm('End the broadcast for all viewers?')) act('end'); return; }
    if (S.rehearsal) return toast('Turn off rehearsal first.', 'bad');
    const p = LB.preflightResult;
    if (!p && !confirm('Preflight has not been run this session. Go live anyway?')) return;
    if (p && p.red && !confirm(`Preflight found ${p.red} problem${p.red > 1 ? 's' : ''}. Go live anyway?`)) return;
    act('live');
  };
  $('#btnRehearsal').onclick = () => {
    if (!S) return;
    if (S.rehearsal) return act('rehearsal', { on: false });
    if (S.live) return toast('End the live broadcast first.', 'bad');
    const first = order.map((i) => items.get(i)).filter((i) => i && i.start != null).sort((a, b) => a.start - b.start)[0];
    $('#simAt').value = first ? toInput(first.start - 15000) : '';
    act('rehearsal', { on: true, at: first ? first.start - 15000 : 0, speed: 1 });
  };
  $('#simApply').onclick = () => act('sim', { at: fromInput($('#simAt').value) || 0, speed: +$('#simSpeed').value });
  $('#ovrStay').onclick = () => act('ovr-stay'); $('#ovrResume').onclick = () => act('ovr-resume');
  $('#btnAdd').onclick = () => LB.openEditor(); $('#btnPreflight').onclick = () => LB.preflight();
  $('#saveCode').onclick = () => { send({ t: 'settings', accessCode: $('#accessCode').value.trim() }); toast('Access code saved', 'ok'); };
  $('#monitor').onchange = (e) => { P.setAudio(e.target.checked); };
  $('#tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (!b) return; $$('#tabs button').forEach((x) => x.classList.toggle('on', x === b)); $('#grid').dataset.tab = b.dataset.tab; });
  $('#transport').addEventListener('click', (e) => {
    const t = e.target.closest('[data-t]')?.dataset.t; if (!t) return;
    if (t === 'prev' || t === 'next') act(t); else if (t === 'pause') act(S.paused ? 'resume' : 'pause'); else act('screen', { v: t });
  });

  let lastE = 0;
  (function holdBlank() {
    const b = $('#transport [data-t="blank"]'); let tm = 0, ok = false;
    const stop = () => { clearTimeout(tm); b.classList.remove('arming'); };
    b.addEventListener('pointerdown', () => { if (S && S.screen === 'blank') return; b.classList.add('arming'); tm = setTimeout(() => { b.classList.remove('arming'); ok = true; b.click(); }, 700); });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => b.addEventListener(ev, stop));
    $('#transport').addEventListener('click', (e) => { if (e.target.closest('[data-t="blank"]') && !ok && !(S && S.screen === 'blank')) { e.stopPropagation(); toast('Hold the button for a moment to blank the screen.', 'bad'); } ok = false; }, true);
  })();
  (function dock() {
    const d = $('#dock'), pv = $('#pv'); let seen = true;
    new IntersectionObserver(([en]) => { seen = en.isIntersecting; d.hidden = seen; }, { threshold: 0.1 }).observe(pv);
    d.addEventListener('click', (e) => { const k = e.target.closest('[data-d]')?.dataset.d; if (k) $(`#transport [data-t="${k}"]`).click(); });
  })();
  (function collapsible() {
    let st = {}; try { st = JSON.parse(localStorage.getItem('lb_fold') || '{}'); } catch (e) { /* none */ }
    $$('.phead.sub').forEach((hd) => {
      const body = hd.nextElementSibling, key = hd.querySelector('h3').textContent.trim() || 'x'; if (!body) return;
      hd.classList.add('fold'); hd.tabIndex = 0; hd.setAttribute('role', 'button');
      const set = (shut) => { body.hidden = shut; hd.classList.toggle('shut', shut); hd.setAttribute('aria-expanded', String(!shut)); };
      if (key !== 'Controls') set(!!st[key]);
      hd.addEventListener('click', () => { const shut = !body.hidden; set(shut); st[key] = shut; try { localStorage.setItem('lb_fold', JSON.stringify(st)); } catch (e) { /* private mode */ } });
      hd.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); hd.click(); } });
    });
  })();

  // Mouse and touch clicks drop focus, so shortcuts keep working. Keyboard users keep it.
  document.addEventListener('click', (e) => { if (e.detail > 0) e.target.closest?.('button,summary')?.blur(); }, true);

  document.addEventListener('keydown', (e) => {
    if (!S || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
    const tg = e.target; if (tg.closest && tg.closest('input,select,textarea,[contenteditable]')) return;
    if (e.key === ' ' && tg.matches && tg.matches('button,summary')) return;
    const it = S.itemId ? items.get(S.itemId) : null, vid = it && it.type === 'video', c = eff(); let used = true;
    switch (e.key) {
      case 'ArrowRight': vid ? act('vseek', { t: vpos() + 5 }) : act('page', { d: 1 }); break;
      case 'ArrowLeft': vid ? act('vseek', { t: Math.max(0, vpos() - 5) }) : act('page', { d: -1 }); break;
      case 'PageDown': act('next'); break; case 'PageUp': act('prev'); break;
      case ' ': vid ? act(S.vPlaying ? 'vpause' : 'vplay') : act(S.paused ? 'resume' : 'pause'); break;
      case '+': case '=': LB.setZoom && LB.setZoom(c.zoom * 1.25); break;
      case '-': case '_': LB.setZoom && LB.setZoom(c.zoom / 1.25); break; case '0': LB.setZoom && LB.setZoom(1); break;
      case 'f': case 'F': act('fit', { v: S.fit === 'fit' ? 'fill' : 'fit' }); break;
      case 's': case 'S': act('screen', { v: 'show' }); break; case 'b': case 'B': act('screen', { v: 'black' }); break;
      case 'w': case 'W': act('screen', { v: 'waiting' }); break; case 'e': case 'E': if (S.screen === 'blank' || Date.now() - lastE < 1500) { lastE = 0; act('screen', { v: 'blank' }); } else { lastE = Date.now(); toast('Press E again to blank the screen.', 'bad'); } break;
      case 'm': case 'M': act('mmute', { v: !S.music.muted }); break;
      default: used = false;
    }
    if (used) e.preventDefault();
  });

  new ResizeObserver(() => document.documentElement.style.setProperty('--toph', $('.top').offsetHeight + 'px')).observe($('.top'));

  /* ---------- boot ---------- */
  function start() {
    $('#login').hidden = true; $('#app').hidden = false; document.body.classList.toggle('monitor', localStorage.getItem('lb_role') === 'monitor');
    if (!P) {
      P = new LBPlayer($('#pv'), { audio: false, now: srvNow, onFail: (id, msg) => toast(`Preview failed: ${msg}`, 'bad') });
      musicUI = buildMusic(); $('#music').append(musicUI.el);
      studio = buildStudio(); $('#studio').append(studio); renderStudio(); sst.loop = new Worker(URL.createObjectURL(new Blob(['setInterval(()=>postMessage(0),33)'], { type: 'application/javascript' }))); sst.loop.onmessage = studioTick;
      mixerUI = buildMixer(); $('#mixer').append(mixerUI.el);
      deck = { sync() {}, tick() {} };
    }
    connect();
  }
  LB.P = () => P;
  (async () => {
    if (tok) { try { const me = await api('/api/me'); localStorage.setItem('lb_role', me.role || 'admin'); start(); return; } catch { /* fall through to login */ } }
    $('#login').hidden = false;
  })();
})();
