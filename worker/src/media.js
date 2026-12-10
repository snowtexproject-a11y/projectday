// One Durable Object per uploaded file, stored as 1 MB chunks. No R2, no card.
const CHUNK = 1024 * 1024;
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

// "bytes=a-b", "bytes=a-" or "bytes=-n" to [start, end]. null = whole file, false = unsatisfiable.
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start <= end && start < size ? [start, end] : false;
}

export class Media {
  constructor(ctx) { this.ctx = ctx; }

  async fetch(req) {
    if (req.method === 'PUT') return this.save(req);
    if (req.method === 'DELETE') { await this.ctx.storage.deleteAll(); return J({ ok: true }); }
    return this.serve(req);
  }

  async save(req) {
    const buf = new Uint8Array(CHUNK);
    let used = 0, n = 0, size = 0;
    const flush = async () => { if (used) { await this.ctx.storage.put('c' + n++, buf.slice(0, used)); used = 0; } };
    try {
      for await (const part of req.body) {
        for (let i = 0; i < part.length;) {
          const take = Math.min(CHUNK - used, part.length - i);
          buf.set(part.subarray(i, i + take), used);
          used += take; i += take; size += take;
          if (used === CHUNK) await flush();
        }
      }
      await flush();
      if (size !== Number(req.headers.get('x-size'))) throw new Error('Upload was cut off. Try again.');
      // Written last: a file without meta does not exist.
      await this.ctx.storage.put('meta', { size, type: req.headers.get('content-type') });
      return J({ size });
    } catch (e) {
      await this.ctx.storage.deleteAll();
      return J({ error: 'Could not store the file: ' + e.message }, 507);
    }
  }

  async serve(req) {
    const meta = await this.ctx.storage.get('meta');
    if (!meta) return new Response('Not found', { status: 404 });
    const etag = `"${meta.size}"`; // a key is never rewritten
    const h = new Headers({ 'content-type': meta.type, etag, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' });
    if (req.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: h });

    const range = parseRange(req.headers.get('range'), meta.size);
    if (range === false) { h.set('content-range', `bytes */${meta.size}`); return new Response(null, { status: 416, headers: h }); }
    const [start, end] = range || [0, meta.size - 1], length = end - start + 1;
    if (range) h.set('content-range', `bytes ${start}-${end}/${meta.size}`);
    h.set('content-length', String(length));
    const status = range ? 206 : 200;
    if (req.method === 'HEAD') return new Response(null, { status, headers: h });

    const storage = this.ctx.storage;
    let pos = start;
    const source = new ReadableStream({
      async pull(out) {
        if (pos > end) return out.close();
        const i = Math.floor(pos / CHUNK), chunk = await storage.get('c' + i);
        if (!chunk) return out.error(new Error('file was deleted'));
        const from = pos - i * CHUNK, to = Math.min(chunk.length, end - i * CHUNK + 1);
        out.enqueue(chunk.subarray(from, to));
        pos += to - from;
      },
    });
    const fixed = new FixedLengthStream(length);
    source.pipeTo(fixed.writable).catch(() => {}); // viewer closed the connection
    return new Response(fixed.readable, { status, headers: h });
  }
}
