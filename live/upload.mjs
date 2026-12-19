// Puts a recorded game on a relay from the recorder's files, for a game the relay has only part of (it stopped
// taking it) or not at all:
//   node live/upload.mjs ID STREAM [FINAL] [--replace]
//     ID      the game's id on the relay (RELAY/api/live lists them)
//     STREAM  the recorder's <file>.live.w2r.gz (or the .live.w2r): the whole stream
//     FINAL   its finished replay <file>.w2r.gz (optional)
//   The relay's copy is downloaded first: if it is the start of STREAM, the rest is appended; else nothing is changed,
//   unless --replace: then the game is deleted and uploaded again whole under the same id, with the relay's own title,
//   players and times (so its links keep working). Then the finished replay, and the game is marked ended.
//   Relay: $W2LIVE_RELAY, else the Cloudflare one. Token: $W2LIVE_TOKEN, else it asks (not shown as you type).
import fs from 'fs';
import zlib from 'zlib';

const args = process.argv.slice(2), flags = new Set(args.filter(a => a.startsWith('--'))), [id, streamF, finalF] = args.filter(a => !a.startsWith('--'));
const RELAY = (process.env.W2LIVE_RELAY || 'https://w2live.wc2replay.workers.dev').replace(/\/$/, '');
if (!id || !streamF) { console.log('usage: node live/upload.mjs ID STREAM.live.w2r.gz [FINAL.w2r.gz] [--replace]'); process.exit(1); }
const PIECE = 4 << 20;

async function askToken() {
  if (process.env.W2LIVE_TOKEN) return process.env.W2LIVE_TOKEN;
  process.stdout.write('relay token: ');
  return new Promise(ok => {
    let t = ''; const i = process.stdin; i.setRawMode?.(true); i.resume(); i.setEncoding('utf8');
    i.on('data', c => {
      for (const ch of c) {
        if (ch === '\r' || ch === '\n') { i.setRawMode?.(false); i.pause(); process.stdout.write('\n'); ok(t); return; }
        if (ch === '\u0003') process.exit(130);
        if (ch === '\u007f') t = t.slice(0, -1); else t += ch;
      }
    });
  });
}
const read = f => { const b = fs.readFileSync(f); return /\.gz$/i.test(f) ? zlib.gunzipSync(b) : b; };
const url = p => `${RELAY}/api/live/${encodeURIComponent(id)}${p}`;
let token = '';
async function post(p, body, type, method = 'POST') {
  const r = await fetch(url(p), { method, headers: { authorization: `Bearer ${token}`, 'content-type': type }, body });
  if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${await r.text().catch(() => '')}`.trim());
  return r;
}

const stream = read(streamF), final = finalF ? fs.readFileSync(finalF) : null;
if (String.fromCharCode(...stream.subarray(0, 4)) !== 'W2R1') throw new Error(`${streamF}: not a .w2r stream`);
const list = (await (await fetch(`${RELAY}/api/live`)).json()).games || [], meta0 = list.find(g => g.id === id);
let have = new Uint8Array(0);
if (meta0) {
  const r = await fetch(url('?from=0'));   // (fetch takes the gzip off)
  if (r.ok) have = new Uint8Array(await r.arrayBuffer());
}
const prefix = have.length <= stream.length && Buffer.compare(Buffer.from(have), stream.subarray(0, have.length)) === 0;
console.log(`${id}: the relay has ${meta0 ? `${have.length} bytes${meta0.done ? ' (ended)' : ''}` : 'nothing'}; the stream is ${stream.length} bytes; ${prefix ? 'its start matches' : 'it DIFFERS'}`);
if (!prefix && !flags.has('--replace')) { console.log('nothing changed (--replace uploads it again whole under the same id)'); process.exit(1); }
token = await askToken();

let from = have.length;
const meta = { ...(meta0 || {}), state: 'game' };
for (const k of ['id', 'size', 'done', 'updated', 'relay', 'lobby']) delete meta[k];
if (!prefix) {   // again whole, same id and meta
  if (meta0) await post('', null, 'text/plain', 'DELETE');
  from = 0;
}
await post('/meta', JSON.stringify(meta), 'application/json');   // (state 'game', the lobby gone)
for (let o = from; o < stream.length; o += PIECE) {
  const piece = stream.subarray(o, Math.min(stream.length, o + PIECE));
  const r = await post(`/append?offset=${o}`, zlib.gzipSync(piece), 'application/x-w2r-gzip');
  const j = await r.json();
  if (j.size !== o + piece.length) throw new Error(`append at ${o}: the relay has ${j.size}`);
  process.stdout.write(`\r  ${Math.round((o + piece.length) / stream.length * 100)}% (${o + piece.length} bytes)`);
}
if (from < stream.length) process.stdout.write('\n');
if (final) { await post('/final', final, 'application/gzip'); console.log(`  finished replay: ${final.length} bytes`); }
await post('/done', JSON.stringify({ size: stream.length }), 'application/json');
console.log(`  ${id}: complete (${stream.length} bytes)`);
