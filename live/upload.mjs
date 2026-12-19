// Puts a recorded game on a relay from the recorder's files, for a game the relay has only part of (it stopped
// taking it) or not at all:
//   node live/upload.mjs ID STREAM [FINAL] [--replace]
//     ID      the game's id on the relay (RELAY/api/live lists them)
//     STREAM  the recorder's <file>.live.w2r.gz (or the .live.w2r): the whole stream
//     FINAL   its finished replay <file>.w2r.gz (optional)
//   The relay's copy is downloaded first: if it is the start of STREAM, the rest is appended; else nothing is changed,
//   unless --replace: then the game is deleted and uploaded again whole under the same id, with the relay's own title
//   and times (so its links keep working). Then the finished replay, and the game is marked ended. The players and the
//   map always come from STREAM. An id the relay does not have gets the newest game's title and its start from the id.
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

// the players and the map as the game had them (a lobby's last list can be stale), from the stream's MTCH and PUD
function fromStream(b) {
  const r = {}; let o = 8;
  while (o + 8 <= b.length) {
    const tag = b.toString('latin1', o, o + 4), len = b.readUInt32LE(o + 4), d = b.subarray(o + 8, o + 8 + len); o += 8 + len;
    if (tag === 'MTCH') {   // u32 version, 8 header bytes, slot order[8], settings[0x30], chat slots[8][0x38] (+0 state, +0x18 name)
      r.players = [];
      for (let i = 0; i < 8; i++) { const c = d.subarray(68 + 0x38 * i, 68 + 0x38 * (i + 1)); if (c[0] === 1) r.players.push(c.subarray(0x18, 0x24).toString('latin1').replace(/\0.*$/s, '')); }
    } else if (tag === 'PUD ') { r.map = d.subarray(8).toString('latin1').replace(/\0.*$/s, '').replace(/^builtin:\S+ /, '').replace(/^.*[\\/]/, ''); break; }
  }
  return r;
}
let from = have.length;
const like = meta0 || list.filter(g => g.state === 'game').sort((a, b) => (b.started || 0) - (a.started || 0))[0] || {};   // a new id: the newest game's title etc.
const when = /^(\d{4})-(\d\d)-(\d\d)-(\d\d)(\d\d)/.exec(id);
const meta = { title: like.title, delay: like.delay, rules: like.rules, host: like.host, ...(meta0 || {}), ...fromStream(stream), state: 'game' };
if (!meta0 && when) meta.started = new Date(+when[1], when[2] - 1, +when[3], +when[4], +when[5]).getTime();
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
