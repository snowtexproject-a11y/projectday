/* Shared renderer used by the viewer and the admin preview.
   Player.apply(state, item, next) makes the stage match the server state exactly. */
(function () {
  'use strict';
  const el = (t, c) => { const e = document.createElement(t); if (c) e.className = c; return e; };
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const PAGED = ['ppt', 'pdf', 'doc', 'excel', 'image'];
  const ytId = (u) => { const m = /(?:youtu\.be\/|v=|embed\/|shorts\/|live\/)([\w-]{11})/.exec(u || ''); return m ? m[1] : null; };

  const BRAND = '<div class="lb-co"><span>SNOWTEX</span><i></i><span>SaRa</span></div>'
    + '<div class="lb-head"><p>ONE DIRECTION \u00b7 ONE TEAM \u00b7 ONE FLOW</p><h1>ONE FLOW<em>2027\u201331</em></h1></div>';

  /* ---------------- background music ---------------- */
  class Music {
    constructor(p) { this.p = p; this.ctx = null; this.cur = null; this.key = ''; this.yt = null; }
    unlock() {
      try { if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)(); this.ctx.resume(); } catch (e) { /* no WebAudio */ }
    }
    pos(m) { return m.playing ? m.pos + (this.p.now() - m.at) / 1000 : m.pos; }
    setVol(ch, v, tc) {
      if (ch.g) ch.g.gain.setTargetAtTime(v, this.ctx.currentTime, Math.max(0.01, tc));
      else ch.a.volume = clamp(v, 0, 1);
    }
    kill(ch, secs) {
      this.setVol(ch, 0, secs / 3);
      setTimeout(() => { try { ch.a.pause(); ch.a.removeAttribute('src'); ch.a.load(); if (ch.g) ch.g.disconnect(); } catch (e) { /* gone */ } }, secs * 1000 + 400);
    }
    swap(m) {
      const old = this.cur; this.cur = null;
      if (old) this.kill(old, m.xf || 1.5);
      if (this.yt) { this.yt.f.remove(); this.yt = null; }
      if (!this.key) return;
      if (m.kind === 'youtube') {
        const id = ytId(m.url); if (!id) return;
        const f = document.createElement('iframe');
        f.allow = 'autoplay; encrypted-media'; f.referrerPolicy = 'strict-origin-when-cross-origin'; f.setAttribute('aria-hidden', 'true'); f.tabIndex = -1;
        f.style.cssText = 'position:absolute;width:200px;height:200px;left:-400px;top:0;border:0;opacity:0.01;pointer-events:none';
        f.src = `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&controls=0&loop=1&playlist=${id}&enablejsapi=1&start=${Math.floor(this.pos(m))}&origin=${encodeURIComponent(location.origin)}`;
        const y = { f, ready: false, last: '' }; this.yt = y;
        f.onload = () => setTimeout(() => { y.ready = true; }, 900);
        this.p.root.append(f); return;
      }
      this.unlock();
      const a = new Audio(); a.crossOrigin = 'anonymous'; a.preload = 'auto'; a.src = m.url; a.loop = !!m.loop;
      let g = null;
      try { const s = this.ctx.createMediaElementSource(a); g = this.ctx.createGain(); g.gain.value = 0; s.connect(g); g.connect(this.ctx.destination); } catch (e) { g = null; }
      this.cur = { a, g, born: performance.now(), xf: m.xf || 1.5 };
    }
    update(m, duck, silent, dl = 0) {
      const p = this.p;
      const key = p.audio && m.url ? m.kind + '|' + m.url + '|' + m.n : '';
      if (key !== this.key) { this.key = key; this.swap(m); }
      const on = !!(p.audio && !silent && m.url && m.playing);
      if (m.kind === 'youtube') return this.ytSync(m, on, duck, dl);
      const ch = this.cur; if (!ch) return;
      const a = ch.a; a.loop = !!m.loop;
      const base = m.muted ? 0 : clamp(m.vol, 0, 1) * (m.gain || 1) * (duck ? dl : 1);
      if (!on) {
        this.setVol(ch, 0, 0.08);
        if (!a.paused && !ch.pt) ch.pt = setTimeout(() => { ch.pt = 0; a.pause(); }, 320);
        return;
      }
      if (ch.pt) { clearTimeout(ch.pt); ch.pt = 0; }
      let t = this.pos(m); const d = a.duration, known = isFinite(d) && d > 0;
      if (known) { if (m.loop) t %= d; else if (t >= d) { a.pause(); return; } }
      if (a.paused) { if (known && Math.abs(a.currentTime - t) > 0.3) a.currentTime = t; a.play().catch(() => {}); }
      else if (known && Math.abs(a.currentTime - t) > 1.0) a.currentTime = t;
      const fresh = performance.now() - ch.born < ch.xf * 1000 + 300;
      this.setVol(ch, base, fresh ? ch.xf / 3 : duck ? 0.25 : 0.12);
    }
    ytSync(m, on, duck, dl = 0) {
      const y = this.yt; if (!y || !y.ready) return;
      const vol = Math.round(clamp(m.vol, 0, 1) * (duck ? dl : 1) * 100), mute = m.muted || (duck && dl <= 0), cmd = (on ? 'p' : 's') + vol + (mute ? 'm' : 'u');
      if (cmd === y.last) return; y.last = cmd;
      const post = (func, args = []) => { try { y.f.contentWindow.postMessage(JSON.stringify({ event: 'command', func, args }), '*'); } catch (e) { /* not ready */ } };
      post(on ? 'playVideo' : 'pauseVideo'); post('setVolume', [vol]); post(mute ? 'mute' : 'unMute');
    }
    stop() { this.key = ''; this.swap({ xf: 0.3 }); }
  }

  /* ---------------- screen sound: 24 kHz mono PCM chunks from the admin ---------------- */
  const SA_RATE = 24000;
  class ScreenAudio {
    constructor(p) { this.p = p; this.ctx = null; this.g = null; this.t = 0; }
    ensure() {
      if (this.ctx) return true;
      try { const C = window.AudioContext || window.webkitAudioContext; this.ctx = new C(); this.g = this.ctx.createGain(); this.g.gain.value = 0; this.g.connect(this.ctx.destination); } catch (e) { return false; }
      return true;
    }
    unlock() { if (this.ensure()) this.ctx.resume().catch(() => {}); }
    gate() {
      const p = this.p, st = p.st, it = p.cur && p.cur.item;
      return !!(p.audio && st && st.screen === 'show' && it && it.type === 'screen' && st.visible !== false && !st.smute && !st.amute);
    }
    setGain() { if (this.g) this.g.gain.setTargetAtTime(this.gate() ? clamp(this.p.st.svol === undefined ? 1 : this.p.st.svol, 0, 1) : 0, this.ctx.currentTime, 0.05); }
    push(buf) {
      if (!this.p.audio || !this.ensure()) return;
      const c = this.ctx; if (c.state === 'suspended') c.resume().catch(() => {});
      if (!this.gate()) { this.t = 0; return; }
      const n = (buf.byteLength - 1) >> 1; if (n <= 0) return;
      const i16 = new Int16Array(buf.slice(1, 1 + n * 2)), ab = c.createBuffer(1, n, SA_RATE), f = ab.getChannelData(0);
      for (let i = 0; i < n; i++) f[i] = i16[i] / 32768;
      const s = c.createBufferSource(); s.buffer = ab; s.connect(this.g);
      const now = c.currentTime; if (this.t < now + 0.03 || this.t > now + 1.2) this.t = now + 0.25;
      s.start(this.t); this.t += ab.duration;
    }
  }

  /* ---------------- the player ---------------- */
  class Player {
    constructor(root, o = {}) {
      this.root = root; root.classList.add('lb-stage');
      this.now = o.now || (() => Date.now());
      this.onFail = o.onFail || (() => {});
      this.audio = !!o.audio;
      this.layers = el('div', 'lb-layers');
      this.ov = el('div', 'lb-ov'); this.ov.dataset.s = 'waiting';
      this.ov.innerHTML = '<div class="lb-brand">' + BRAND + '</div>';
      root.append(this.layers, this.ov);
      this.cur = null; this.key = null; this.st = null; this.next = null;
      this.pre = new Map(); this.failed = new Set(); this.music = new Music(this); this.sa = new ScreenAudio(this); this.fxMs = 0;
      this.timer = setInterval(() => this.update(), 400);
      this.ro = new ResizeObserver(() => this.cur && this.cur.layout && this.cur.layout());
      this.ro.observe(root);
    }

    setAudio(on) { this.audio = !!on; if (on) { this.music.unlock(); this.sa.unlock(); } this.update(); }

    apply(st, item, next) {
      if (!st) return;
      this.st = st; this.next = next || null;
      const key = item ? [item.id, st.itemAt, item.type, item.mode, item.url, (item.pages || []).map((p) => p.u).join()].join('|') : null;
      if (key !== this.key) this.swap(item, key);
      else if (this.cur) this.cur.item = item;
      this.update();
      if (next) this.preload(next);
    }

    swap(item, key) {
      const old = this.cur; this.key = key; this.cur = null;
      let L = null;
      if (item) { try { L = this.build(item, key); } catch (e) { this.fail(item.id, key, e.message || 'load error'); } }
      this.cur = L;
      if (!L) { if (old) this.dispose(old); return; }
      const tr = item.transition || 'cut';
      if (tr === 'fade' && old) {
        L.el.style.opacity = 0; this.layers.append(L.el);
        requestAnimationFrame(() => requestAnimationFrame(() => {
          L.el.style.transition = 'opacity .6s'; L.el.style.opacity = 1;
          old.el.style.transition = 'opacity .6s'; old.el.style.opacity = 0;
        }));
        setTimeout(() => this.dispose(old), 750);
      } else if (tr === 'cut' && old) {
        this.dispose(old); L.el.style.visibility = 'hidden'; this.layers.append(L.el);
        setTimeout(() => { L.el.style.visibility = ''; }, 90);
      } else { if (old) this.dispose(old); this.layers.append(L.el); }
    }

    dispose(L) { try { L.dispose && L.dispose(); } catch (e) { /* ignore */ } L.el.remove(); }

    fail(id, key, msg) { if (!this.failed.has(key)) { this.failed.add(key); this.onFail(id, msg); } }

    build(item, key) {
      if (PAGED.includes(item.type)) return this.buildPaged(item, key);
      if (item.type === 'website') return item.mode === 'snapshot' ? this.buildPaged(item, key) : this.buildWeb(item, key);
      if (item.type === 'video') return this.buildVideo(item, key);
      if (item.type === 'screen') return this.buildScreen(item, key);
      throw new Error('Unknown item type');
    }

    xf(box, st) {
      box.style.transform = (st.zoom > 1 || st.panX || st.panY) ? `translate(${(st.panX || 0) * 100}%, ${(st.panY || 0) * 100}%) scale(${st.zoom || 1})` : '';
      box.style.opacity = st.visible === false ? 0 : 1;
    }

    buildPaged(item, key) {
      const pages = item.pages || [];
      if (!pages.length) throw new Error('no pages uploaded');
      const root = el('div', 'lb-layer'), box = el('div', 'lb-box'); root.append(box);
      const L = { key, item, el: root, page: -1, want: -1, nat: null, rect: null, cache: {} };
      const load = (n) => {
        const p = pages[n]; if (!p) return null;
        if (L.cache[n]) return L.cache[n];
        const i = new Image(); i.decoding = 'async'; i.draggable = false; i.className = 'lb-img'; i.src = p.u; L.cache[n] = i; return i;
      };
      const show = (n) => {
        const i = load(n); if (!i) return; L.want = n;
        const done = () => {
          if (L.want !== n) return;
          L.broken = false; root.style.display = '';
          const p = pages[n]; L.page = n; L.nat = { w: p.w || i.naturalWidth, h: p.h || i.naturalHeight };
          const ov = (p.g || []).map((g) => { const o = new Image(); o.draggable = false; o.src = g.u; o.style.cssText = `position:absolute;left:${g.x * 100}%;top:${g.y * 100}%;width:${g.w * 100}%;height:${g.h * 100}%;pointer-events:none;object-fit:fill`; return o; });
          box.replaceChildren(i, ...ov); L.layout();
        };
        if (i.complete && i.naturalWidth) done();
        else { i.onload = done; i.onerror = () => { if (L.want !== n) return; L.broken = true; delete L.cache[n]; root.style.display = 'none'; this.fail(item.id, key, 'image failed (page ' + (n + 1) + ')'); }; }
      };
      L.layout = () => {
        const st = this.st; if (!st || !L.nat) return;
        const r = this.root.getBoundingClientRect(); if (!r.width || !r.height) return;
        const k = st.fit === 'fill' ? Math.max(r.width / L.nat.w, r.height / L.nat.h) : Math.min(r.width / L.nat.w, r.height / L.nat.h);
        const bw = L.nat.w * k, bh = L.nat.h * k;
        Object.assign(box.style, { width: bw + 'px', height: bh + 'px', left: (r.width - bw) / 2 + 'px', top: (r.height - bh) / 2 + 'px' });
        L.rect = { w: bw, h: bh }; this.xf(box, st);
      };
      L.update = (st) => {
        const n = clamp(st.page | 0, 0, pages.length - 1);
        if (n !== L.want) show(n);
        for (const k of Object.keys(L.cache)) if (Math.abs(k - n) > 1) delete L.cache[k];
        [n + 1, n - 1].forEach((k) => { if (k >= 0 && k < pages.length) load(k); });
        L.layout();
      };
      L.dispose = () => { L.cache = {}; };
      return L;
    }

    screenAudio(buf) { this.sa.push(buf); }
    screenFx(ms) { this.fxMs = clamp(+ms || 0, 0, 3000); }

    screenFrame(blob) { this.frameBlob = blob || null; if (!blob) this.screenVideoOff(); if (this.cur && this.cur.setFrame) this.cur.setFrame(this.frameBlob); }

    /* Screen share as real video: the admin's encoder settings arrive first, then keyframe/delta chunks. */
    screenVideoCfg(c) { this.vcfg = c; this.vneedKey = true; this.vn = 0; this.vstart(); }
    vstart() {
      try { if (this.vdec && this.vdec.state !== 'closed') this.vdec.close(); } catch (e) { /* already closed */ }
      this.vdec = null; const c = this.vcfg; if (!c || !window.VideoDecoder) return;
      const cfg = { codec: c.codec, codedWidth: c.w, codedHeight: c.h, optimizeForLatency: true };
      VideoDecoder.isConfigSupported(cfg).then((r) => {
        if (!r.supported) { if (this.cur) this.fail(this.cur.item.id, 'vsup', 'this browser cannot decode ' + c.codec); return; }
        if (this.vcfg !== c) return;
        const d = new VideoDecoder({ output: (f) => this.videoOut(f), error: () => { this.vneedKey = true; if (this.vdec === d) this.vdec = null; } });
        d.configure(cfg); this.vdec = d;
      }).catch(() => {});
    }
    screenVideo(buf) {
      const d = this.vdec; if (!d || d.state !== 'configured') return;
      const u = new Uint8Array(buf), key = u[1] === 1;
      if (this.vneedKey && !key) return;
      if (d.decodeQueueSize > 8 && !key) { this.vneedKey = true; return; } // too far behind: wait for the next keyframe
      this.vneedKey = false;
      try { d.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: this.vn++ * 33333, data: u.subarray(2) })); } catch (e) { this.vneedKey = true; }
    }
    videoOut(f) { if (this.vframe) this.vframe.close(); this.vframe = f; if (this.cur && this.cur.setVideo) this.cur.setVideo(f); }
    screenVideoOff() {
      this.vcfg = null; try { if (this.vdec && this.vdec.state !== 'closed') this.vdec.close(); } catch (e) { /* already closed */ }
      this.vdec = null; if (this.vframe) { this.vframe.close(); this.vframe = null; }
      if (this.cur && this.cur.setVideo) this.cur.setVideo(null);
    }

    buildScreen(item, key) {
      const root = el('div', 'lb-layer'), box = el('div', 'lb-box'), img = el('img', 'lb-img'), vc = el('canvas', 'lb-img'), wait = el('div', 'lb-wait'), vg = vc.getContext('2d');
      vc.style.display = 'none';
      wait.textContent = 'Waiting for the screen share\u2026'; wait.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#9aa4b2;font:600 18px system-ui,sans-serif;letter-spacing:.04em';
      img.draggable = false; box.append(img, vc); root.append(box, wait);
      const L = { key, item, el: root, nat: null, rect: null, url: '' };
      L.layout = () => {
        const st = this.st; if (!st || !L.nat) return;
        const r = this.root.getBoundingClientRect(); if (!r.width || !r.height) return;
        const k = st.fit === 'fill' ? Math.max(r.width / L.nat.w, r.height / L.nat.h) : Math.min(r.width / L.nat.w, r.height / L.nat.h);
        const bw = L.nat.w * k, bh = L.nat.h * k;
        Object.assign(box.style, { width: bw + 'px', height: bh + 'px', left: (r.width - bw) / 2 + 'px', top: (r.height - bh) / 2 + 'px' });
        L.rect = { w: bw, h: bh }; this.xf(box, st);
      };
      L.seq = 0; L.applied = 0;
      L.setFrame = (blob) => {
        if (!blob) { L.applied = ++L.seq; wait.style.display = 'flex'; box.style.visibility = 'hidden'; return; }
        const u = URL.createObjectURL(blob), old = L.url, im = new Image(), n = ++L.seq;
        im.onload = () => {
          if (L.dead || n < L.applied) { URL.revokeObjectURL(u); return; }
          L.applied = n;
          const fx = this.fxMs; this.fxMs = 0;
          let ghost = null;
          if (fx > 0 && old && L.nat) { ghost = box.cloneNode(true); ghost.style.transition = 'none'; root.insertBefore(ghost, wait); }
          vc.style.display = 'none'; img.style.display = ''; img.src = u; L.url = u;
          L.nat = { w: im.naturalWidth, h: im.naturalHeight }; wait.style.display = 'none'; box.style.visibility = ''; L.layout();
          if (ghost) {
            requestAnimationFrame(() => requestAnimationFrame(() => { ghost.style.transition = `opacity ${fx}ms linear`; ghost.style.opacity = 0; }));
            setTimeout(() => { ghost.remove(); if (old) URL.revokeObjectURL(old); }, fx + 120);
          } else if (old) URL.revokeObjectURL(old);
        };
        im.onerror = () => URL.revokeObjectURL(u);
        im.src = u;
      };
      L.setVideo = (f) => {
        if (!f) { wait.style.display = 'flex'; box.style.visibility = 'hidden'; return; }
        try { if (vc.width !== f.displayWidth || vc.height !== f.displayHeight) { vc.width = f.displayWidth; vc.height = f.displayHeight; } vg.drawImage(f, 0, 0); } catch (e) { return; }
        img.style.display = 'none'; vc.style.display = '';
        if (wait.style.display !== 'none' || !L.nat || L.nat.w !== vc.width || L.nat.h !== vc.height) { L.nat = { w: vc.width, h: vc.height }; wait.style.display = 'none'; box.style.visibility = ''; L.layout(); }
      };
      L.update = () => L.layout();
      L.dispose = () => { L.dead = true; if (L.url) URL.revokeObjectURL(L.url); };
      box.style.visibility = 'hidden';
      if (this.frameBlob) L.setFrame(this.frameBlob);
      if (this.vframe) L.setVideo(this.vframe);
      return L;
    }

    buildWeb(item, key) {
      if (!item.url) throw new Error('no URL');
      const root = el('div', 'lb-layer'), box = el('div', 'lb-box lb-full'); root.append(box);
      const f = document.createElement('iframe'); f.className = 'lb-frame'; f.tabIndex = -1;
      const yt = !!ytId(item.url) && /^https?:\/\/([\w-]+\.)?(youtube\.com|youtu\.be|youtube-nocookie\.com)\//i.test(item.url);
      f.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
      f.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups' + (yt ? ' allow-presentation' : ''));
      f.referrerPolicy = yt ? 'strict-origin-when-cross-origin' : 'no-referrer';
      if (yt) item = { ...item, url: `https://www.youtube.com/embed/${ytId(item.url)}?autoplay=1&rel=0&playsinline=1&origin=${encodeURIComponent(location.origin)}` };
      f.src = item.url;
      box.append(f);
      const L = { key, item, el: root, rect: null, rn: undefined };
      L.layout = () => { const st = this.st; if (!st) return; const r = this.root.getBoundingClientRect(); L.rect = { w: r.width, h: r.height }; this.xf(box, st); };
      L.update = (st) => {
        if (L.rn !== undefined && st.reloadN !== L.rn) { f.src = 'about:blank'; requestAnimationFrame(() => { f.src = L.item.url; }); }
        L.rn = st.reloadN; L.layout();
      };
      L.dispose = () => { f.src = 'about:blank'; };
      return L;
    }

    buildVideo(item, key) {
      if (!item.url) throw new Error('no video uploaded');
      const root = el('div', 'lb-layer'), box = el('div', 'lb-box lb-full'); root.append(box);
      const v = this.pre.get(item.url) || document.createElement('video');
      this.pre.delete(item.url);
      v.className = 'lb-video'; v.playsInline = true; v.preload = 'auto'; v.controls = false; v.disablePictureInPicture = true;
      if (!v.getAttribute('src')) v.src = item.url;
      v.onerror = () => { L.broken = true; root.style.display = 'none'; this.fail(item.id, key, 'video failed to load'); };
      box.append(v);
      const L = { key, item, el: root, v, rect: null };
      L.layout = () => { const st = this.st; if (!st) return; const r = this.root.getBoundingClientRect(); L.rect = { w: r.width, h: r.height }; v.style.objectFit = st.fit === 'fill' ? 'cover' : 'contain'; this.xf(box, st); };
      L.update = (st) => {
        L.layout();
        const blank = st.screen === 'blank';
        const target = st.vPlaying ? st.vPos + ((this.now() - st.vAt) / 1000) * st.vRate : st.vPos;
        v.volume = clamp(st.vVol, 0, 1); v.muted = !this.audio || st.vMuted || st.amute || blank;
        const d = v.duration, ended = isFinite(d) && target >= d;
        if (!st.vPlaying || blank || ended) {
          if (!v.paused) v.pause();
          if (v.readyState > 0 && Math.abs(v.currentTime - Math.min(target, isFinite(d) ? d : target)) > 0.08) v.currentTime = Math.min(target, isFinite(d) ? d : target);
          return;
        }
        const diff = target - v.currentTime;
        if (Math.abs(diff) > 0.4) v.currentTime = target;
        v.playbackRate = Math.abs(diff) > 0.06 ? st.vRate * (1 + clamp(diff * 0.25, -0.05, 0.05)) : st.vRate;
        if (v.paused) v.play().catch(() => { v.muted = true; v.play().catch(() => {}); });
      };
      L.dispose = () => { v.pause(); v.removeAttribute('src'); v.load(); };
      return L;
    }

    update() {
      const st = this.st; if (!st) return;
      const item = this.cur && this.cur.item, screen = st.screen || 'waiting';
      if (this.cur) this.cur.update(st);
      // no item or failed item: branded screen, never blank or a browser error
      const ov = screen === 'show' ? (item && !this.cur.broken ? 'show' : 'waiting') : screen;
      this.ov.dataset.s = ov;
      const duck = !!(screen === 'show' && item && item.type === 'video' && st.vPlaying && !st.vMuted && !st.amute && st.vVol > 0);
      if (st.music) this.music.update(st.amute ? { ...st.music, muted: true } : st.music, duck, screen === 'blank', clamp(st.mduck === undefined ? 0 : st.mduck, 0, 1));
      this.sa.setGain();
    }

    preload(item) {
      const keep = new Set();
      (item.pages || []).slice(0, 5).forEach((p) => { keep.add(p.u); if (!this.pre.has(p.u)) { const i = new Image(); i.src = p.u; this.pre.set(p.u, i); } });
      if (item.type === 'video' && item.url) {
        keep.add(item.url);
        if (!this.pre.has(item.url)) { const v = document.createElement('video'); v.preload = 'auto'; v.muted = true; v.playsInline = true; v.src = item.url; this.pre.set(item.url, v); }
      }
      if (item.music && item.music.kind === 'file' && item.music.url && !this.pre.has(item.music.url)) {
        this.pre.set(item.music.url, true); fetch(item.music.url, { cache: 'force-cache' }).then((r) => r.arrayBuffer()).catch(() => {});
      }
      for (const [k, v] of this.pre) if (!keep.has(k) && this.pre.size > 24) { if (v && v.removeAttribute) { v.removeAttribute('src'); } this.pre.delete(k); }
    }

    destroy() { clearInterval(this.timer); this.ro.disconnect(); this.music.stop(); }
  }

  window.LBBrand = BRAND; window.LBPlayer = Player; window.LBytId = ytId;
})();
