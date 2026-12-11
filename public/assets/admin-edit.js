/* Admin: uploads + in-browser conversion, item editor, preflight, spreadsheet import. */
(() => {
  'use strict';
  const LB = window.LB, { $, $$, h, esc, ic, clamp, toast, fmtDur } = LB;

  /* ---------------- upload manager ---------------- */
  const Uploads = {
    add(label) {
      const list = $('#uploads'), e = $('.empty', list); if (e) e.remove();
      const li = h(`<li class="up"><div class="row"><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(label)}</span><span class="mono muted" data-k="s">queued</span></div><div class="bar2"><i></i></div></li>`);
      list.prepend(li);
      const bar = $('i', li), s = $('[data-k="s"]', li);
      const gone = (ms) => setTimeout(() => { li.remove(); if (!list.children.length) list.innerHTML = '<li class="muted empty">No uploads yet.</li>'; }, ms);
      return {
        set(p, txt) { bar.style.width = clamp(p, 0, 100) + '%'; s.textContent = txt || Math.round(p) + '%'; },
        done(txt) { li.classList.add('done'); bar.style.width = '100%'; s.textContent = txt || 'done'; gone(15000); },
        fail(msg) { li.classList.add('fail'); s.textContent = 'failed'; li.append(h(`<div class="muted" style="margin-top:4px">${esc(msg)}</div>`)); gone(60000); },
      };
    },
  };

  const MIME = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ppsx: 'application/vnd.openxmlformats-officedocument.presentationml.slideshow', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', gif: 'image/gif', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif' };
  const mimeOf = (f) => f.type || MIME[(/\.(\w+)$/.exec(f.name) || [])[1]?.toLowerCase()] || 'application/octet-stream';

  function xhrPut(blob, name, onP) {
    return new Promise((res, rej) => {
      const x = new XMLHttpRequest();
      x.open('PUT', '/api/upload?name=' + encodeURIComponent(name));
      x.setRequestHeader('authorization', 'Bearer ' + LB.token());
      x.setRequestHeader('content-type', blob.type || 'application/octet-stream');
      x.upload.onprogress = (e) => e.lengthComputable && onP(e.loaded / e.total);
      x.onload = () => { let j = {}; try { j = JSON.parse(x.responseText); } catch { /* not json */ } (x.status >= 200 && x.status < 300) ? res(j) : rej(new Error(j.error || 'Upload failed (' + x.status + ')')); };
      x.onerror = () => rej(new Error('Network error during upload'));
      x.send(blob);
    });
  }
  async function putRetry(blob, name, onP) {
    for (let i = 0; ; i++) { try { return await xhrPut(blob, name, onP); } catch (e) { if (i >= 2 || /allowed|95 MB/.test(e.message)) throw e; await new Promise((r) => setTimeout(r, 600 * (i + 1))); } }
  }

  const toBlob = (c, q = 0.85) => new Promise((r) => c.toBlob((b) => (b && b.type === 'image/webp' ? r(b) : c.toBlob(r, 'image/jpeg', q)), 'image/webp', q));
  const extOf = (b) => ({ 'image/webp': 'webp', 'image/jpeg': 'jpg' }[b.type] || 'bin');

  async function convertImage(file, h2, i, n) {
    const mt = mimeOf(file);
    const bmp = await createImageBitmap(file);
    if (/gif|svg/.test(mt)) {
      const up = await putRetry(new Blob([file], { type: mt }), file.name, (p) => h2.set(((i + p) / n) * 100, `Image ${i + 1}/${n}`));
      return { u: up.url, w: bmp.width, h: bmp.height };
    }
    const k = Math.min(1, 2560 / Math.max(bmp.width, bmp.height)), c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k); c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close && bmp.close();
    const blob = await toBlob(c), up = await putRetry(blob, 'img.' + extOf(blob), (p) => h2.set(((i + p) / n) * 100, `Image ${i + 1}/${n}`));
    const out = { u: up.url, w: c.width, h: c.height }; c.width = c.height = 0; return out;
  }

  async function convertPdf(file, h2) {
    if (!window.pdfjsLib) throw new Error('PDF engine did not load. Check your connection.');
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    if (pdf.numPages > 300) throw new Error('Over 300 pages. Split the file.');
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const pg = await pdf.getPage(i), v0 = pg.getViewport({ scale: 1 }), v = pg.getViewport({ scale: Math.min(3, 2400 / Math.max(v0.width, v0.height)) });
      const c = document.createElement('canvas'); c.width = Math.round(v.width); c.height = Math.round(v.height);
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      await pg.render({ canvasContext: g, viewport: v }).promise;
      const blob = await toBlob(c, 0.82);
      const up = await putRetry(blob, 'page.' + extOf(blob), (p) => h2.set(((i - 1 + p) / pdf.numPages) * 100, `Page ${i}/${pdf.numPages}`));
      pages.push({ u: up.url, w: c.width, h: c.height }); c.width = c.height = 0; pg.cleanup();
    }
    return pages;
  }

  /* ---- any document -> page images, all in the browser ---- */
  // Cut a very tall canvas into page-shaped parts, preferring blank rows so lines are not sliced.
  function splitTall(c) {
    const ph = Math.round(c.width * 1.4142);
    if (c.height <= ph * 1.08) return [c];
    const g = c.getContext('2d', { willReadFrequently: true }), parts = [];
    const blank = (y) => { const d = g.getImageData(0, y, c.width, 1).data; for (let i = 0; i < d.length; i += 16) if (d[i] < 245 || d[i + 1] < 245 || d[i + 2] < 245) return false; return true; };
    let y0 = 0;
    while (y0 < c.height) {
      let y1 = Math.min(c.height, y0 + ph);
      if (y1 < c.height) { for (let y = y1; y > y1 - ph * 0.2 && y > y0 + 40; y--) if (blank(y)) { y1 = y; break; } }
      const part = document.createElement('canvas'); part.width = c.width; part.height = y1 - y0;
      const pg = part.getContext('2d'); pg.fillStyle = '#fff'; pg.fillRect(0, 0, part.width, part.height); pg.drawImage(c, 0, y0, c.width, y1 - y0, 0, 0, c.width, y1 - y0);
      parts.push(part); y0 = y1;
    }
    c.width = c.height = 0; return parts;
  }
  async function rasterize(els, h2, label, tall) {
    if (!window.html2canvas) throw new Error('Render engine did not load. Check your connection.');
    if (!els.length) throw new Error('Nothing to show in this file.');
    if (els.length > 300) throw new Error('Over 300 pages. Split the file.');
    const pages = [];
    for (let i = 0; i < els.length; i++) {
      const c = await window.html2canvas(els[i], { scale: 2, backgroundColor: '#ffffff', useCORS: true, logging: false });
      for (const part of (tall ? splitTall(c) : [c])) {
        if (pages.length >= 300) throw new Error('Over 300 pages. Split the file.');
        const blob = await toBlob(part, 0.85);
        const up = await putRetry(blob, 'page.' + extOf(blob), (p) => h2.set(((i + p) / els.length) * 100, `${label} ${i + 1}/${els.length}`));
        pages.push({ u: up.url, w: part.width, h: part.height }); part.width = part.height = 0;
      }
    }
    return pages;
  }
  async function withHost(fn, width = 1280) {
    const host = document.createElement('div');
    host.style.cssText = `position:fixed;left:-99999px;top:0;width:${width}px;pointer-events:none;background:#fff`;
    document.body.appendChild(host);
    try { return await fn(host); } finally { host.remove(); }
  }
  // Reads animation click-steps and GIF pictures straight from the .pptx XML. Returns null if anything is unexpected.
  async function pptxInfo(buf) {
    try {
      const zip = await JSZip.loadAsync(buf), dp = new DOMParser();
      const rd = async (p) => { const f = zip.file(p); return f ? dp.parseFromString(await f.async('string'), 'application/xml') : null; };
      const norm = (base, t) => { if (t.startsWith('/')) return t.slice(1); const parts = base.split('/').slice(0, -1); for (const seg of t.split('/')) { if (seg === '..') parts.pop(); else if (seg !== '.') parts.push(seg); } return parts.join('/'); };
      const relsOf = async (path) => { const d = await rd(path.replace(/([^/]+)$/, '_rels/$1.rels')), m = {}; if (d) for (const r of d.getElementsByTagName('Relationship')) m[r.getAttribute('Id')] = r.getAttribute('Target'); return m; };
      const pres = await rd('ppt/presentation.xml'), prel = await relsOf('ppt/presentation.xml'); if (!pres) return null;
      const slides = [];
      for (const e of pres.getElementsByTagName('p:sldId')) {
        const path = norm('ppt/presentation.xml', prel[e.getAttribute('r:id')] || ''), sd = await rd(path); if (!sd) { slides.push(null); continue; }
        const srel = await relsOf(path), tree = sd.getElementsByTagName('p:spTree')[0];
        const kids = [...tree.children].filter((c) => ['p:sp', 'p:pic', 'p:grpSp', 'p:graphicFrame', 'p:cxnSp'].includes(c.tagName));
        const shapes = kids.map((c) => {
          const id = (c.getElementsByTagName('p:cNvPr')[0] || {}).getAttribute ? c.getElementsByTagName('p:cNvPr')[0].getAttribute('id') : '';
          let gif = '';
          if (c.tagName === 'p:pic') { const bl = c.getElementsByTagName('a:blip')[0], t = bl && srel[bl.getAttribute('r:embed')]; if (t && /\.gif$/i.test(t)) gif = norm(path, t); }
          return { id, gif };
        });
        const steps = [], tm = sd.getElementsByTagName('p:timing')[0];
        if (tm) for (const c of tm.getElementsByTagName('p:cTn')) {
          const nt = c.getAttribute('nodeType'); if (c.getAttribute('presetClass') !== 'entr' || !['clickEffect', 'withEffect', 'afterEffect'].includes(nt)) continue;
          const ids = [...c.getElementsByTagName('p:spTgt')].map((t) => t.getAttribute('spid'));
          if (nt === 'clickEffect') steps.push(new Set(ids)); else if (steps.length) ids.forEach((i) => steps[steps.length - 1].add(i));
        }
        slides.push({ shapes, steps });
      }
      return { zip, slides };
    } catch (e) { return null; }
  }
  async function convertPptx(file, h2) {
    if (!window.pptxPreview || !window.html2canvas) throw new Error('PowerPoint engine did not load. Check your connection.');
    const buf = await file.arrayBuffer();
    return withHost(async (host) => {
      h2.set(2, 'Reading slides');
      const pv = window.pptxPreview.init(host, { width: 1280, height: 720, mode: 'list' });
      await pv.preview(buf.slice(0));
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      const els = [...host.querySelectorAll('.pptx-preview-slide-wrapper')];
      if (!els.length) throw new Error('No slides found in this file.');
      const info = await pptxInfo(buf), gifUrl = {}, pages = [];
      const gifFor = async (path) => {
        if (gifUrl[path]) return gifUrl[path];
        const blob = new Blob([await info.zip.file(path).async('arraybuffer')], { type: 'image/gif' });
        return (gifUrl[path] = (await putRetry(blob, 'a.gif', () => {})).url);
      };
      for (let i = 0; i < els.length; i++) {
        const er = els[i].getBoundingClientRect(), sw = els[i].querySelector('.slide-wrapper'), wr = sw ? [...sw.children] : [];
        const si = info && info.slides.length === els.length ? info.slides[i] : null, ok = !!si && si.shapes.length === wr.length;
        const K = ok ? si.steps.length : 0;
        for (let k = 0; k <= K; k++) {
          const hidden = new Set(); if (ok) for (let j = k; j < K; j++) si.steps[j].forEach((id) => hidden.add(id));
          const gifs = [];
          if (ok) for (let j = 0; j < wr.length; j++) {
            const sh = si.shapes[j], hide = hidden.has(sh.id) || !!sh.gif;
            wr[j].style.visibility = hide ? 'hidden' : '';
            if (sh.gif && !hidden.has(sh.id)) { let r = wr[j].getBoundingClientRect(); if (!r.width || !r.height) r = (wr[j].firstElementChild || wr[j]).getBoundingClientRect(); gifs.push({ u: await gifFor(sh.gif), x: (r.left - er.left) / er.width, y: (r.top - er.top) / er.height, w: r.width / er.width, h: r.height / er.height }); }
          }
          if (pages.length >= 300) throw new Error('Over 300 pages (animation steps count as pages). Split the file.');
          const c = await window.html2canvas(els[i], { scale: 2, backgroundColor: '#ffffff', useCORS: true, logging: false });
          const blob = await toBlob(c, 0.85);
          const up = await putRetry(blob, 'page.' + extOf(blob), (p) => h2.set(((i + (k + p) / (K + 1)) / els.length) * 100, `Slide ${i + 1}/${els.length}${K ? ' step ' + (k + 1) + '/' + (K + 1) : ''}`));
          const pg = { u: up.url, w: c.width, h: c.height }; if (gifs.length) pg.g = gifs; pages.push(pg); c.width = c.height = 0;
        }
        wr.forEach((w) => { w.style.visibility = ''; });
      }
      return pages;
    });
  }
  async function convertDocx(file, h2) {
    if (!window.docx || !window.JSZip) throw new Error('Word engine did not load. Check your connection.');
    return withHost(async (host) => {
      h2.set(2, 'Reading document');
      await window.docx.renderAsync(await file.arrayBuffer(), host, null, { className: 'docx', inWrapper: true, breakPages: true, ignoreLastRenderedPageBreak: false });
      host.style.width = 'auto';
      const wrap = host.querySelector('.docx-wrapper'); if (wrap) wrap.style.background = '#fff';
      await new Promise((r) => setTimeout(r, 300));
      return rasterize([...host.querySelectorAll('section.docx')], h2, 'Page', true);
    }, 1000);
  }
  async function convertSheet(file, h2) {
    if (!window.XLSX) throw new Error('Excel engine did not load. Check your connection.');
    const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
    return withHost(async (host) => {
      const ROWS = 22, pagesEls = [];
      host.style.font = '15px/1.35 Arial, Helvetica, sans-serif'; host.style.color = '#111';
      for (const name of wb.SheetNames) {
        const tmp = document.createElement('div'); tmp.innerHTML = XLSX.utils.sheet_to_html(wb.Sheets[name]);
        const tbl = tmp.querySelector('table'); if (!tbl) continue;
        const rows = [...tbl.querySelectorAll('tr')]; if (!rows.length) continue;
        const cols = Math.max(...rows.map((r) => r.children.length));
        const fs = cols > 18 ? 10 : cols > 12 ? 12 : cols > 8 ? 14 : 16;
        for (let i = 0; i < rows.length; i += ROWS) {
          const pg = document.createElement('div');
          pg.style.cssText = 'width:1280px;min-height:720px;box-sizing:border-box;padding:28px 32px;background:#fff';
          pg.innerHTML = `<div style="font:700 22px Arial;margin:0 0 12px;color:#0b2a6f">${esc(name)}</div>`;
          const t = document.createElement('table');
          t.style.cssText = `border-collapse:collapse;width:100%;font-size:${fs}px`;
          const slice = rows.slice(i, i + ROWS); if (i > 0) slice.unshift(rows[0]);
          slice.forEach((r) => t.appendChild(r.cloneNode(true)));
          t.querySelectorAll('td,th').forEach((c) => { c.style.border = '1px solid #c9ced6'; c.style.padding = '5px 8px'; c.style.verticalAlign = 'middle'; });
          if (i === 0) t.querySelectorAll('tr:first-child td').forEach((c) => { c.style.background = '#e8eefb'; c.style.fontWeight = '700'; });
          pg.appendChild(t); host.appendChild(pg); pagesEls.push(pg);
        }
      }
      return rasterize(pagesEls, h2, 'Sheet page');
    });
  }
  async function convertText(file, h2) {
    const lines = (await file.text()).replace(/\t/g, '    ').split(/\r?\n/), PER = 26, els = [];
    return withHost(async (host) => {
      for (let i = 0; i < Math.max(1, lines.length); i += PER) {
        const pg = document.createElement('div');
        pg.style.cssText = 'width:1280px;min-height:720px;box-sizing:border-box;padding:40px 56px;background:#fff;color:#111;font:26px/1.4 Arial,Helvetica,sans-serif;white-space:pre-wrap;word-break:break-word';
        pg.textContent = lines.slice(i, i + PER).join('\n'); host.appendChild(pg); els.push(pg);
      }
      return rasterize(els, h2, 'Page');
    });
  }
  const FILE_KINDS = [[/\.pdf$/i, 'pdf'], [/\.pptx$/i, 'pptx'], [/\.docx$/i, 'docx'], [/\.(xlsx|xlsm|xls|csv|ods|tsv)$/i, 'sheet'], [/\.(txt|md|log)$/i, 'text']];
  const kindOf = (f) => (FILE_KINDS.find(([re]) => re.test(f.name)) || [])[1] || (/pdf$/i.test(f.type) ? 'pdf' : '');
  const ACCEPT = '.pdf,.pptx,.docx,.xlsx,.xlsm,.xls,.csv,.tsv,.ods,.txt,.md,.log';
  async function convertAny(file, h2) {
    const k = kindOf(file);
    if (k === 'pdf') return convertPdf(file, h2);
    if (k === 'pptx') return convertPptx(file, h2);
    if (k === 'docx') return convertDocx(file, h2);
    if (k === 'sheet') return convertSheet(file, h2);
    if (k === 'text') return convertText(file, h2);
    throw new Error('Unsupported file. Use PDF, PPTX, DOCX, XLSX, CSV or TXT. Old .ppt and .doc: save as the new format or PDF.');
  }

  const once = (el, ev) => new Promise((res, rej) => { el.addEventListener(ev, res, { once: true }); el.addEventListener('error', () => rej(new Error('Could not read the media file')), { once: true }); });
  async function videoMeta(file) {
    const v = document.createElement('video'); v.preload = 'metadata'; v.src = URL.createObjectURL(file);
    await once(v, 'loadedmetadata'); const r = { dur: v.duration || 0, w: v.videoWidth, h: v.videoHeight }; URL.revokeObjectURL(v.src); return r;
  }

  // Optional: re-encode to ~720p in real time. The tab must stay visible while it runs.
  async function compressVideo(file, h2) {
    if (!window.MediaRecorder) throw new Error('This browser cannot compress video.');
    const v = document.createElement('video'); v.playsInline = true; v.src = URL.createObjectURL(file); await once(v, 'loadedmetadata');
    const k = Math.min(1, 720 / v.videoHeight), W = Math.round((v.videoWidth * k) / 2) * 2, H = Math.round((v.videoHeight * k) / 2) * 2;
    const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d');
    const ac = new (window.AudioContext || window.webkitAudioContext)(), dest = ac.createMediaStreamDestination();
    ac.createMediaElementSource(v).connect(dest);
    const stream = c.captureStream(30); dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
    const mime = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
    if (!mime) throw new Error('No supported recording format.');
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2500000, audioBitsPerSecond: 128000 }), chunks = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const stopped = new Promise((r) => { rec.onstop = r; });
    let raf; const draw = () => { g.drawImage(v, 0, 0, W, H); h2.set(Math.min(99, (v.currentTime / v.duration) * 100), `Compressing ${fmtDur(v.currentTime)}/${fmtDur(v.duration)}`); raf = requestAnimationFrame(draw); };
    rec.start(1000); await v.play(); draw(); await once(v, 'ended'); cancelAnimationFrame(raf); rec.stop(); await stopped; ac.close(); URL.revokeObjectURL(v.src);
    if (!mime.startsWith('video/mp4')) toast('This browser produced WebM, not MP4. iPhones may not play it.', 'bad');
    return new Blob(chunks, { type: mime.split(';')[0] });
  }

  async function audioGain(file) {
    try {
      const ac = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 44100, 44100), buf = await ac.decodeAudioData(await file.arrayBuffer());
      const d = buf.getChannelData(0); let sum = 0, peak = 0, n = 0;
      for (let i = 0; i < d.length; i += 4) { const a = Math.abs(d[i]); sum += a * a; if (a > peak) peak = a; n++; }
      const rms = Math.sqrt(sum / Math.max(1, n)) || 0.1;
      return +clamp(Math.min(0.1 / rms, 0.98 / Math.max(peak, 0.01)), 0.25, 3).toFixed(2);
    } catch { return 1; }
  }
  LB.uploadAudio = async (file) => {
    const hd = Uploads.add(file.name);
    try {
      const gain = await audioGain(file), blob = new Blob([file], { type: mimeOf(file) });
      const up = await putRetry(blob, file.name, (p) => hd.set(p * 100)); hd.done();
      return { kind: 'file', url: up.url, name: file.name.replace(/\.\w+$/, ''), gain };
    } catch (e) { hd.fail(e.message); throw e; }
  };

  /* ---------------- item editor ---------------- */
  const TYPES = ['ppt', 'pdf', 'doc', 'excel', 'image', 'video', 'website', 'screen'];
  const PAGED = ['ppt', 'pdf', 'doc', 'excel', 'image'];
  const isYT = (u) => !!LBytId(u);

  LB.openEditor = (id) => {
    const ex = id ? LB.items.get(id) : null;
    const d = ex ? JSON.parse(JSON.stringify(ex)) : { id: LB.uid(), type: 'pdf', name: '', pages: [], url: '', mode: 'iframe', dur: 0, start: null, end: null, transition: 'cut', autoSec: 0, loop: false, reloadSec: 0, music: { mode: 'continue', kind: '', url: '', name: '', gain: 1 }, note: '' };
    d.music = d.music || { mode: 'continue', kind: '', url: '', name: '', gain: 1 };
    const dlg = $('#dlgItem'); let pending = 0;
    dlg.innerHTML = `<form id="itemForm" style="display:contents" novalidate>
      <header><h2>${ex ? 'Edit item' : 'New item'}</h2><button type="button" class="key ghost sm" data-k="close" aria-label="Close">${ic('x')}</button></header>
      <div class="body">
        <div class="field"><label for="f-name">Name</label><input id="f-name" type="text" maxlength="120" autocomplete="off"></div>
        <div class="field"><label id="f-tl">Type</label><div class="types" id="f-types" role="group" aria-labelledby="f-tl">${TYPES.map((t) => `<button type="button" data-t="${t}">${t}</button>`).join('')}</div></div>
        <div class="field"><label>Source</label><div class="src" id="f-src"></div></div>
        <div class="grid2">
          <div class="field"><label for="f-start">Start time</label><input id="f-start" type="datetime-local" step="1"></div>
          <div class="field"><label for="f-end">End time</label><input id="f-end" type="datetime-local" step="1"></div>
        </div>
        <div class="grid2">
          <div class="field"><label for="f-tr">Transition</label><select id="f-tr"><option value="cut">Cut</option><option value="fade">Fade</option><option value="none">None</option></select></div>
          <div class="field"><label for="f-pos">Position in playlist</label><input id="f-pos" type="number" min="1" ${ex ? '' : 'disabled'}></div>
        </div>
        <div class="field"><label>Background music</label><div class="src" id="f-music"></div></div>
        ${d.note ? `<div class="field"><label>Imported link</label><p class="hint" style="word-break:break-all;margin:0">${esc(d.note)}</p></div>` : ''}
      </div>
      <footer><span class="muted" id="f-status" style="margin-right:auto"></span>
        ${ex ? '<button type="button" class="key danger" data-k="del">Delete</button>' : ''}
        <button type="button" class="key" data-k="close">Cancel</button><button type="submit" class="key primary" id="f-save">Save</button></footer></form>`;
    const q = (s) => $(s, dlg), src = q('#f-src');
    q('#f-name').value = d.name; q('#f-start').value = LB.toInput(d.start); q('#f-end').value = LB.toInput(d.end); q('#f-tr').value = d.transition;
    q('#f-pos').value = ex ? LB.order.indexOf(d.id) + 1 : LB.order.length + 1;

    const busy = () => { q('#f-save').disabled = pending > 0; q('#f-status').textContent = pending ? `${pending} upload${pending > 1 ? 's' : ''} running…` : ''; };
    const track = async (label, fn) => {
      pending++; busy(); const hd = Uploads.add(label);
      try { await fn(hd); hd.done(); } catch (e) { hd.fail(e.message); toast(e.message, 'bad'); }
      finally { pending--; busy(); }
    };

    const summary = () => {
      const n = d.pages.length;
      return n ? `<div class="field"><span class="muted">${n} page${n > 1 ? 's' : ''} ready</span><div class="thumbs">${d.pages.slice(0, 12).map((p) => `<img src="${esc(p.u)}" alt="" loading="lazy">`).join('')}</div><div><button type="button" class="key sm" data-k="clear">Remove</button></div></div>` : '<p class="hint" style="margin:0">Nothing uploaded yet.</p>';
    };

    function renderSrc() {
      $$('#f-types button', dlg).forEach((b) => b.classList.toggle('on', b.dataset.t === d.type));
      const t = d.type;
      if (['ppt', 'pdf', 'doc', 'excel'].includes(t)) {
        src.innerHTML = `<div class="field"><label for="f-file">Document file</label><input id="f-file" type="file" accept="${ACCEPT}">
          ${t === 'ppt' ? '<label class="chk"><input type="checkbox" id="f-real"> Real PowerPoint (no pictures): animations, GIFs and transitions play. Each viewer moves through slides on their own. Needs a .pptx under 95 MB.</label>' : ''}
          <p class="hint">PDF, PowerPoint (.pptx), Word (.docx), Excel (.xlsx, .csv) and text files. Each page is rendered to an image in your browser. PDF gives the most exact result.</p></div>${summary()}
          <div class="grid2"><div class="field"><label for="f-auto">Auto-advance (seconds, 0 = off)</label><input id="f-auto" type="number" min="0" max="3600" value="${d.autoSec}"></div>
          <label class="chk" style="align-self:end"><input type="checkbox" id="f-loop" ${d.loop ? 'checked' : ''}> Loop</label></div>`;
        $('#f-file', src).onchange = (e) => {
          const f = e.target.files[0]; if (!f) return;
          if (t === 'ppt' && $('#f-real', src) && $('#f-real', src).checked) {
            if (!/\.(pptx|ppsx)$/i.test(f.name)) return toast('Real PowerPoint mode needs a .pptx file.', 'bad');
            return track(f.name, async (hd) => {
              const up = await putRetry(new Blob([f], { type: mimeOf(f) }), f.name, (p) => hd.set(p * 100));
              d.type = 'website'; d.mode = 'iframe'; d.pages = [];
              d.url = 'https://view.officeapps.live.com/op/embed.aspx?src=' + encodeURIComponent(location.origin + up.url);
              if (!q('#f-name').value) q('#f-name').value = f.name.replace(/\.\w+$/, '');
            }).then(renderSrc);
          }
          if (!kindOf(f)) return toast('Unsupported file. Use PDF, PPTX, DOCX, XLSX, CSV or TXT.', 'bad');
          track(f.name, async (hd) => { d.pages = await convertAny(f, hd); if (!q('#f-name').value) q('#f-name').value = f.name.replace(/\.\w+$/, ''); }).then(renderSrc);
        };
      } else if (t === 'image') {
        src.innerHTML = `<div class="field"><label for="f-file">Image files (one or more)</label><input id="f-file" type="file" accept="image/*" multiple>
          <p class="hint">Optimized to WebP. Several images become a slideshow.</p></div>${summary()}
          <div class="grid2"><div class="field"><label for="f-auto">Slideshow timer (seconds, 0 = off)</label><input id="f-auto" type="number" min="0" max="3600" value="${d.autoSec}"></div>
          <label class="chk" style="align-self:end"><input type="checkbox" id="f-loop" ${d.loop ? 'checked' : ''}> Loop</label></div>`;
        $('#f-file', src).onchange = (e) => {
          const fs = [...e.target.files]; if (!fs.length) return;
          track(`${fs.length} image${fs.length > 1 ? 's' : ''}`, async (hd) => { const out = []; for (let i = 0; i < fs.length; i++) out.push(await convertImage(fs[i], hd, i, fs.length)); d.pages = out; if (!q('#f-name').value) q('#f-name').value = fs[0].name.replace(/\.\w+$/, ''); }).then(renderSrc);
        };
      } else if (t === 'screen') {
        src.innerHTML = '<p class="hint" style="margin:0">Live screen share. Nothing to upload. Use the Screen studio in the Program column: pick a source for slot A (program) and slot B (preview), then take this item live. Press TAKE in the studio to switch viewers between the slots.</p>';
      } else if (t === 'video') {
        src.innerHTML = `<div class="field"><label for="f-file">Video file (MP4 H.264 recommended)</label><input id="f-file" type="file" accept="video/*">
          <label class="chk"><input type="checkbox" id="f-comp"> Compress to about 720p first (runs in real time, keep this tab visible)</label>
          <p class="hint">Upload limit is 95 MB per file. About 720p at 2 to 4 Mbps is ideal for 100 viewers.</p></div>
          ${d.url ? `<p class="muted" style="margin:0">Video ready${d.dur ? ' · ' + fmtDur(d.dur) : ''}</p>` : '<p class="hint" style="margin:0">Nothing uploaded yet.</p>'}`;
        $('#f-file', src).onchange = (e) => {
          const f = e.target.files[0]; if (!f) return;
          track(f.name, async (hd) => {
            const meta = await videoMeta(f).catch(() => ({ dur: 0 })); let blob = new Blob([f], { type: mimeOf(f) });
            if ($('#f-comp', src).checked) blob = await compressVideo(f, hd);
            const up = await putRetry(blob, blob.type === 'video/webm' ? 'v.webm' : f.name, (p) => hd.set(p * 100));
            d.url = up.url; d.dur = meta.dur; if (!q('#f-name').value) q('#f-name').value = f.name.replace(/\.\w+$/, '');
          }).then(renderSrc);
        };
      } else {
        src.innerHTML = `<div class="field"><label for="f-url">Website address</label><input id="f-url" type="url" placeholder="https://" value="${esc(d.mode === 'iframe' ? d.url : d.url)}"></div>
          <div class="row"><label class="chk"><input type="radio" name="wm" value="iframe" ${d.mode === 'iframe' ? 'checked' : ''}> Live iframe (fast)</label>
            <label class="chk"><input type="radio" name="wm" value="snapshot" ${d.mode === 'snapshot' ? 'checked' : ''}> Snapshot image (always identical)</label>
            <button type="button" class="key sm" data-k="embed">Check embedding</button></div>
          <p class="hint" id="f-embed" style="margin:0"></p>
          ${d.mode === 'snapshot' ? `<div class="field"><label for="f-file">Screenshot of the page</label><input id="f-file" type="file" accept="image/*"></div>${summary()}` : `<div class="field"><label for="f-rel">Auto-reload (seconds, 0 = off)</label><input id="f-rel" type="number" min="0" max="86400" value="${d.reloadSec}"></div>`}`;
        $$('input[name="wm"]', src).forEach((r) => { r.onchange = () => { d.url = $('#f-url', src).value.trim(); d.mode = r.value; renderSrc(); }; });
        const fi = $('#f-file', src);
        if (fi) fi.onchange = (e) => { const f = e.target.files[0]; if (f) track(f.name, async (hd) => { d.pages = [await convertImage(f, hd, 0, 1)]; }).then(renderSrc); };
      }
    }

    function renderMusic() {
      const m = d.music, box = q('#f-music');
      box.innerHTML = `<div class="field"><label for="f-mm">When this item starts</label><select id="f-mm"><option value="continue">Continue previous music</option><option value="start">Start this music</option><option value="stop">Stop music</option></select></div>
        ${m.mode === 'start' ? `<div class="field"><label for="f-maf">Audio file (MP3 or M4A, volume-normalized)</label><input id="f-maf" type="file" accept="audio/*">
        <p class="hint" style="margin:0">${m.kind === 'file' ? 'Current: ' + esc(m.name) : ''}</p></div>
        <div class="field"><label for="f-myt">or a YouTube link</label><input id="f-myt" type="url" placeholder="https://youtu.be/…" value="${m.kind === 'youtube' ? esc(m.url) : ''}"></div>` : ''}`;
      $('#f-mm', box).value = m.mode;
      $('#f-mm', box).onchange = (e) => { m.mode = e.target.value; renderMusic(); };
      const af = $('#f-maf', box);
      if (af) af.onchange = (e) => { const f = e.target.files[0]; if (!f) return; pending++; busy(); LB.uploadAudio(f).then((t) => { Object.assign(m, t, { mode: 'start' }); }).catch((x) => toast(x.message, 'bad')).finally(() => { pending--; busy(); renderMusic(); }); };
    }

    dlg.onclick = async (e) => {
      const k = e.target.closest('[data-k]')?.dataset.k, tp = e.target.closest('#f-types button');
      if (tp) { d.type = tp.dataset.t; renderSrc(); return; }
      if (k === 'close') dlg.close();
      else if (k === 'clear') { d.pages = []; renderSrc(); }
      else if (k === 'embed') {
        const u = $('#f-url', src).value.trim(), out = $('#f-embed', src); out.textContent = 'Checking…';
        try { const r = await LB.api('/api/embed-check?url=' + encodeURIComponent(u)); out.style.color = r.blocked || !r.ok ? 'var(--amb)' : 'var(--grn)'; out.textContent = r.blocked ? `This site likely blocks embedding (${r.reason}). Use Snapshot mode.` : r.reason; }
        catch (x) { out.textContent = x.message; }
      } else if (k === 'del') {
        if (!confirm(`Delete "${d.name}"?`)) return;
        const urls = new Set([...(d.pages || []).map((p) => p.u), d.url, d.music && d.music.kind === 'file' ? d.music.url : '']);
        LB.items.forEach((o, oid) => { if (oid !== d.id) [...(o.pages || []).map((p) => p.u), o.url, o.music && o.music.url].forEach((u) => urls.delete(u)); });
        LB.send({ t: 'item-del', id: d.id }); dlg.close();
        urls.forEach((u) => { if (u && u.startsWith('/media/')) LB.api('/api/media/' + encodeURIComponent(u.slice(7)), { method: 'DELETE' }).catch(() => {}); });
      }
    };

    $('#itemForm', dlg).onsubmit = (e) => {
      e.preventDefault();
      const name = q('#f-name').value.trim(); if (!name) { q('#f-name').focus(); return toast('Give the item a name.', 'bad'); }
      const start = LB.fromInput(q('#f-start').value), end = LB.fromInput(q('#f-end').value);
      if (start != null && end != null && end <= start) return toast('End time must be after start time.', 'bad');
      const item = { ...d, name, start, end, transition: q('#f-tr').value };
      if (PAGED.includes(d.type) || (d.type === 'website' && d.mode === 'snapshot')) { const a = $('#f-auto', src); if (a) item.autoSec = clamp(+a.value || 0, 0, 3600); const l = $('#f-loop', src); if (l) item.loop = l.checked; }
      if (d.type === 'website') { item.url = $('#f-url', src) ? $('#f-url', src).value.trim() : d.url; const r = $('#f-rel', src); if (r) item.reloadSec = clamp(+r.value || 0, 0, 86400); if (item.url && !/^https?:\/\//i.test(item.url)) return toast('Website address must start with https://', 'bad'); }
      if (!PAGED.includes(d.type) && !(d.type === 'website' && d.mode === 'snapshot')) item.pages = [];
      if (d.type !== 'video' && d.type !== 'website') item.url = ''; if (d.type !== 'video') item.dur = 0;
      const mt = $('#f-myt', dlg);
      if (item.music.mode === 'start' && mt && mt.value.trim()) { const u = mt.value.trim(); if (!isYT(u)) return toast('That is not a YouTube link.', 'bad'); if (item.music.url !== u) item.music = { ...item.music, kind: 'youtube', url: u, name: 'YouTube ' + LBytId(u), gain: 1 }; }
      if (item.music.mode !== 'start') item.music = { ...item.music, kind: '', url: '', name: '' };
      LB.putItem(item);
      const pos = +q('#f-pos').value; if (ex && pos && pos !== LB.order.indexOf(d.id) + 1) setTimeout(() => LB.moveItem(d.id, pos), 150);
      dlg.close();
    };
    renderSrc(); renderMusic(); busy(); dlg.showModal(); q('#f-name').focus();
  };

  /* ---------------- preflight ---------------- */
  const headOk = (u) => fetch(u, { method: 'HEAD' }).then((r) => r.ok).catch(() => false);
  const warm = (u) => fetch(u, { cache: 'force-cache' }).then(async (r) => { if (!r.ok) return false; await r.arrayBuffer(); return true; }).catch(() => false);
  const warmHead = (u) => fetch(u, { headers: { Range: 'bytes=0-1048575' } }).then(async (r) => { if (!r.ok) return false; await r.arrayBuffer(); return true; }).catch(() => false);
  async function pool(list, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < list.length) { const x = list[i++]; await fn(x); } })); }

  LB.preflight = async () => {
    const dlg = $('#dlgPre');
    dlg.innerHTML = `<header><h2>Preflight</h2><span class="pre-sum" id="pre-sum">Running…</span><button type="button" class="key ghost sm" data-k="close" aria-label="Close">${ic('x')}</button></header>
      <div class="body"><div class="up"><div class="row"><span id="pre-what" style="flex:1">Starting…</span></div><div class="bar2"><i id="pre-bar"></i></div></div><ul class="pre-list" id="pre-list"></ul></div>
      <footer><button type="button" class="key" data-k="close">Close</button><button type="button" class="key primary" data-k="again">Run again</button></footer>`;
    dlg.onclick = (e) => { const k = e.target.closest('[data-k]')?.dataset.k; if (k === 'close') dlg.close(); else if (k === 'again') LB.preflight(); };
    if (!dlg.open) dlg.showModal();
    const list = $('#pre-list', dlg), bar = $('#pre-bar', dlg), what = $('#pre-what', dlg);
    const S = LB.S, auto = S && S.mode === 'auto', ids = LB.order.slice(), t = LB.schedNow();
    let red = 0, amber = 0, done = 0;
    const timed = ids.map((i) => LB.items.get(i)).filter((it) => it && it.start != null && it.end != null).sort((a, b) => a.start - b.start);
    const overlap = new Set(); for (let i = 1; i < timed.length; i++) if (timed[i].start < timed[i - 1].end) overlap.add(timed[i].id);
    if (!ids.length) { list.innerHTML = '<li><i class="st bad"></i><span>The playlist is empty.</span></li>'; red++; }
    for (const id of ids) {
      const it = LB.items.get(id); if (!it) continue;
      what.textContent = it.name; const msgs = [];
      let level = 'ok';
      const bad = (m) => { msgs.push(m); level = 'bad'; }, warn = (m) => { msgs.push(m); if (level !== 'bad') level = 'warn'; };
      if (!LB.hasSource(it)) bad(it.type === 'website' ? 'No address set' : 'Nothing uploaded' + (it.note ? ' (imported link needs downloading and uploading)' : ''));
      else if (it.type === 'video') { if (!(await warmHead(it.url))) bad('Video file is not reachable'); }
      else if (it.type === 'website' && it.mode !== 'snapshot') {
        try { const r = await LB.api('/api/embed-check?url=' + encodeURIComponent(it.url)); if (!r.ok) warn(r.reason); else if (r.blocked) warn('Site blocks embedding. Switch to Snapshot mode.'); } catch { warn('Could not check embedding'); }
      } else { let miss = 0; await pool(it.pages, 6, async (p) => { if (!(await warm(p.u))) miss++; }); if (miss) bad(`${miss} of ${it.pages.length} page images are missing`); }
      if (it.music && it.music.mode === 'start') { if (!it.music.url) bad('Music is set to start but no track is chosen'); else if (it.music.kind === 'file' && !(await headOk(it.music.url))) bad('Music file is not reachable'); }
      if (auto || (S && S.rehearsal)) {
        if (it.start == null || it.end == null) bad('Auto mode needs a start and end time');
        else { if (overlap.has(it.id)) warn('Overlaps the previous scheduled item'); if (it.end <= t) warn('Scheduled time has already passed'); }
      }
      const f = LB.flags[id]; if (f) warn('Viewers reported: ' + f.msg);
      if (level === 'bad') red++; else if (level === 'warn') amber++;
      list.append(h(`<li><i class="st ${level}"></i><div><b>${esc(it.name)}</b> <span class="chip" data-t="${it.type}">${it.type}</span><div class="muted">${msgs.length ? esc(msgs.join(' · ')) : 'Ready and cached'}</div></div></li>`));
      bar.style.width = (++done / ids.length) * 100 + '%';
    }
    what.textContent = 'Finished'; LB.preflightResult = { ts: Date.now(), red, amber };
    const sum = $('#pre-sum', dlg); sum.textContent = red ? `${red} problem${red > 1 ? 's' : ''}` : amber ? `Ready · ${amber} warning${amber > 1 ? 's' : ''}` : 'All green';
    sum.style.color = red ? 'var(--red)' : amber ? 'var(--amb)' : 'var(--grn)';
  };

  /* ---------------- spreadsheet import (Data_base.xlsx) ---------------- */
  function parseTime(v) {
    if (v === '' || v == null) return null;
    if (typeof v === 'number') {
      const u = new Date(Math.round((v - 25569) * 86400000));
      if (v < 1) { const t = new Date(); t.setHours(u.getUTCHours(), u.getUTCMinutes(), u.getUTCSeconds(), 0); return t.getTime(); }
      return new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate(), u.getUTCHours(), u.getUTCMinutes(), u.getUTCSeconds()).getTime();
    }
    if (v instanceof Date) return v.getTime();
    const s = String(v).trim(), m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(s);
    if (m) { let hh = +m[1]; if (m[4]) hh = (hh % 12) + (/pm/i.test(m[4]) ? 12 : 0); const d = new Date(); d.setHours(hh, +m[2], +(m[3] || 0), 0); return d.getTime(); }
    const d = new Date(s); return isNaN(d) ? null : d.getTime();
  }
  const TMAP = { excel: 'excel', xlsx: 'excel', xls: 'excel', csv: 'excel', sheet: 'excel', spreadsheet: 'excel', ppt: 'ppt', pptx: 'ppt', powerpoint: 'ppt', slides: 'ppt', pdf: 'pdf', doc: 'doc', docx: 'doc', word: 'doc', document: 'doc', image: 'image', img: 'image', photo: 'image', picture: 'image', video: 'video', website: 'website', web: 'website', link: 'website', url: 'website', site: 'website', page: 'website' };

  LB.importXlsx = async (file) => {
    if (!window.XLSX) return toast('Spreadsheet engine did not load.', 'bad');
    try {
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const name = wb.SheetNames.find((n) => /task/i.test(n)) || wb.SheetNames[0];
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { defval: '', raw: true });
      const out = [];
      for (const raw of rows) {
        const r = {}; for (const k in raw) r[k.toLowerCase().replace(/[^a-z]/g, '')] = raw[k];
        const nm = String(r.name || '').trim(); if (!nm) continue;
        const link = String(r.link || '').trim(), mlink = String(r.backgroundmusiclink || r.music || '').trim();
        let type = TMAP[String(r.type || '').toLowerCase().trim()];
        if (!type) type = /\.pdf/i.test(link) ? 'pdf' : /\.(pptx?)/i.test(link) ? 'ppt' : /\.(xlsx?|csv)/i.test(link) ? 'excel' : /\.docx?/i.test(link) ? 'doc' : /\.(mp4|mov|webm)/i.test(link) ? 'video' : /\.(png|jpe?g|webp|gif)/i.test(link) ? 'image' : 'website';
        const it = { id: LB.uid(), type, name: nm.slice(0, 120), pages: [], url: type === 'website' && /^https?:\/\//i.test(link) ? link : '', mode: 'iframe', dur: 0, start: parseTime(r.starttime), end: parseTime(r.endtime), transition: 'cut', autoSec: 0, loop: false, reloadSec: 0, music: { mode: 'continue', kind: '', url: '', name: '', gain: 1 }, note: '' };
        if (type !== 'website' && link) it.note = 'Source: ' + link;
        if (mlink) { if (isYT(mlink)) it.music = { mode: 'start', kind: 'youtube', url: mlink, name: 'YouTube ' + LBytId(mlink), gain: 1 }; else it.note = (it.note ? it.note + ' | ' : '') + 'Music: ' + mlink; }
        it.note = it.note.slice(0, 300); out.push(it);
      }
      if (!out.length) return toast('No rows found. Expected columns: Name, Link, Type, Background Music Link, Start time, End Time.', 'bad');
      if (!confirm(`Import ${out.length} item${out.length > 1 ? 's' : ''} from "${name}"? They are added after the current playlist. Files still need uploading.`)) return;
      out.forEach((it) => LB.putItem(it)); toast(`Imported ${out.length} items. Upload the files, then run Preflight.`, 'ok');
    } catch (e) { toast('Could not read the spreadsheet: ' + e.message, 'bad'); }
  };
})();
