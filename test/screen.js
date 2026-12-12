// Screen-share relay test. Needs `npm run dev` running and ADMIN_PASSWORD set to the same value as in worker/.dev.vars.
// Usage: ADMIN_PASSWORD=... node test/screen.js   (optional: BASE=host:port VIEWERS=100 SECONDS=15)
const B = process.env.BASE || 'localhost:8787', N = +process.env.VIEWERS || 100, SECS = +process.env.SECONDS || 15, FRAME = 60000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const open = (u, p) => new Promise((res, rej) => { const w = new WebSocket(u, p); w.binaryType = 'arraybuffer'; w.log = []; w.bins = []; w.fulls = []; w.onmessage = (e) => { if (typeof e.data === 'string') { const m = JSON.parse(e.data); w.log.push(m.t); if (m.t === 'full') w.fulls.push(m); } else { w.log.push('bin'); w.bins.push([Date.now(), e.data]); } }; w.onopen = () => res(w); w.onerror = rej; });
const frame = (n) => { const b = new Uint8Array(n); new DataView(b.buffer).setFloat64(0, Date.now()); return b.buffer; };
(async () => {
  const { token } = await (await fetch(`http://${B}/api/login`, { method: 'POST', body: JSON.stringify({ password: process.env.ADMIN_PASSWORD }) })).json();
  if (!token) { console.log('Login failed. Set ADMIN_PASSWORD.'); process.exit(2); }
  const a = await open(`ws://${B}/ws?role=admin`, ['lb', token]), v1 = await open(`ws://${B}/ws`);
  await wait(300); a.send(frame(5000)); await wait(300);
  const v2 = await open(`ws://${B}/ws`); await wait(300);
  ok(v1.log.includes('bin'), 'viewer receives a frame from the admin');
  ok(v2.log.includes('bin'), 'late joiner gets the latest frame at once');
  const before = v1.bins.length; v1.send(new Uint8Array(100).buffer); await wait(300);
  ok(v1.bins.length === before && v2.bins.length === 1, 'a viewer cannot broadcast frames');
  a.send(new Uint8Array(950000).buffer); await wait(300);
  ok(v1.bins.length === before, 'oversized frame is dropped');
  a.send(JSON.stringify({ t: 'scr', on: false })); await wait(300);
  ok(v1.log.includes('soff'), 'viewers are told when sharing stops');
  const v3 = await open(`ws://${B}/ws`); await wait(300);
  ok(!v3.log.includes('bin'), 'no stale frame after sharing stopped');
  // screen sound (first byte 0xA1) is relayed, never stored; fade cues are relayed; viewers cannot send either
  const aud = (n) => { const b = new Uint8Array(n); b[0] = 0xA1; return b.buffer; };
  const nb = v1.bins.length; a.send(aud(9601)); await wait(300);
  ok(v1.bins.length === nb + 1 && new Uint8Array(v1.bins.at(-1)[1], 0, 1)[0] === 0xA1, 'screen sound chunk reaches viewers');
  const v4 = await open(`ws://${B}/ws`); await wait(300);
  ok(!v4.log.includes('bin'), 'screen sound is not stored for late joiners');
  a.send(aud(70000)); v1.send(aud(9601)); await wait(300);
  ok(v1.bins.length === nb + 1, 'oversized sound chunk and viewer-sent sound are dropped');
  a.send(JSON.stringify({ t: 'sfx', ms: 99999 })); v1.send(JSON.stringify({ t: 'sfx', ms: 500 })); await wait(300);
  ok(v4.log.filter((t) => t === 'sfx').length === 1, 'fade cue is relayed once (viewer cannot send one)');
  const act = async (o) => { a.send(JSON.stringify({ t: 'act', ...o })); await wait(200); };
  await act({ a: 'svol', v: 0.4 }); await act({ a: 'smute', v: true }); await act({ a: 'mduck', v: 0.6 }); await act({ a: 'amute', v: true });
  a.send(JSON.stringify({ t: 'sync' })); await wait(300);
  const full = a.fulls.at(-1), V = { ...full.st };
  ok(V.svol === 0.4 && V.smute === true && V.mduck === 0.6 && V.amute === true, 'mixer settings are stored on the server', { svol: V.svol, smute: V.smute, mduck: V.mduck, amute: V.amute });
  await act({ a: 'svol', v: 9 }); await act({ a: 'mduck', v: -3 }); a.send(JSON.stringify({ t: 'sync' })); await wait(300);
  const V2 = a.fulls.at(-1).st; ok(V2.svol === 1 && V2.mduck === 0, 'out-of-range mixer values are clamped', { svol: V2.svol, mduck: V2.mduck });
  await act({ a: 'smute', v: false }); await act({ a: 'amute', v: false }); await act({ a: 'svol', v: 1 }); await act({ a: 'mduck', v: 0.25 });
  [a, v1, v2, v3, v4].forEach((w) => w !== a && w.close());

  // load: N viewers, ~3 frames/s of FRAME bytes for SECS seconds
  const vs = await Promise.all(Array.from({ length: N }, () => open(`ws://${B}/ws`))); await wait(500);
  const lat = []; vs.forEach((w) => { w.onmessage = (e) => { if (typeof e.data !== 'string') lat.push(Date.now() - new DataView(e.data).getFloat64(0)); }; });
  let sent = 0; const t0 = Date.now();
  while (Date.now() - t0 < SECS * 1000) { a.send(frame(FRAME)); sent++; await wait(330); }
  await wait(1500); lat.sort((x, y) => x - y);
  const exp = sent * N, p = (q) => lat[Math.min(lat.length - 1, Math.floor(lat.length * q))];
  console.log({ viewers: N, framesSent: sent, delivered: lat.length, expected: exp, lostPct: +(100 * (1 - lat.length / exp)).toFixed(2), p50ms: p(0.5), p95ms: p(0.95), maxMs: lat.at(-1), mbPerSecToViewers: +(N * FRAME * 3 / 1e6).toFixed(1) });
  ok(lat.length >= exp * 0.98, 'at least 98% of frames delivered to every viewer');
  ok(p(0.95) < 1500, '95th percentile delivery under 1.5 s');
  console.log(fails ? `${fails} FAILED` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
})();
