// War2 replay viewer (browser). Static ES modules, no build step, no network: the user's own game files are
// read with <input type=file> / drag and drop and never leave the browser. Serve sim/ over http (e.g.
// `python3 -m http.server` in sim/) and open /web/viewer/; the wasm is ../../build/sim.wasm.
//
// Modules: mpq.js (MPQ reader + PKWARE explode), files.js (what the sim needs), sim.js (wasm session),
// tileset.js (ppl/vx4/vr4), gamestate.js (arena readers), render.js (terrain/fog/boxes), sprites.js (r2_sprites),
// pcap.js (capture -> .w2r; its -fixtx pass runs in the wasm: sim.js fixtx), audio.js (game sound from the hook events),
// screens.js (lobby intro and victory/defeat end screen from the MPQ's menu art).
//
// Captures (.pcapng/.pcap of an IPX-over-UDP game, ipxwrapper): converted in the browser with the host's view
// by default; "Save .w2r" downloads the result. The "View of" selector (re-convert against another machine's own
// packets; the game is the same) is hidden unless the page has #advanced (or ?advanced).
//
// ---- sprites.js integration contract ----
//   import('./sprites.js') (optional; the viewer falls back to owner-coloured boxes when it is missing or throws)
//   createSpriteRenderer({ getFile, mem, tileset, palette, createImage? }) ->
//     .drawUnit(ctx, unitAddr, sx, sy, scale [, opts])     unitAddr = arena address of the Unit (stride 0x98)
//     .drawMissile(ctx, missileAddr, sx, sy, scale [, opts]) missileAddr = arena address of the Missile (0x40)
//     .drawScene(ctx, sx, sy, scale, { player? })          (preferred) everything in the game's layer order
//   getFile(name) -> Uint8Array|null, synchronous, game file names with backslashes (patch MPQ before dat MPQ)
//   mem()         -> Uint8Array whose index is the original x86 address (the current session's arena; it
//                    changes after a seek, so call it on every draw). Read-only.
//   tileset       null = read g_Tileset (0x4acc10) from the arena; palette = the tileset's raw .ppl bytes
//   (sx, sy)      screen position of map pixel (0,0): screenX = sx + mapPixelX * scale (likewise y).
//   Return false from drawUnit/drawMissile to have the viewer draw its placeholder instead.
//
// ---- lobby intro / victory-defeat outro (screens.js) ----
// Whenever the timeline is at its very beginning (turn 0: after loading, a rewind / seek to 0, or Play at the end,
// which restarts) the view shows the game's chat room as the players saw it when the host started (rez\chat_mj.bin /
// chat_p2.bin on art\Chat_IPX.pcx, data from the .w2r MTCH chunk). It stays until Play (button, space, or its own
// "Start replay" button); Step dismisses it and steps; seeking anywhere else hides it.
// When the replay ends, the end screen of MsnStats_Run (win/lose art per race, outcome, rank, score and the
// units/buildings/gold/lumber/oil/kills/razings table) is shown for the SELECTED PLAYER: the "Fog of war"
// player, or the recording player (the "View of" peer) when fog is "all". Changing that selector while it is
// up re-draws it; a click or key closes it (it shows again when the end is reached again). Its "Stats" button (the
// viewer's own, by "Continue") closes it and opens the match stats window.
//
// ---- player view (playerview.js) ----
// "Player view" (checkbox next to the Fog-of-war selector, key P) shows the replay as the fog-of-war player saw it:
// the Classic 640x480 game screen from the user's MPQ (race panels, resource bar, minimap, selected-unit info,
// command buttons, messages) scaled to the window, that player's fog and selection boxes (g_Selection[p]), a
// camera that follows its selection (dragging the map releases it; Follow / L follows again) and the sounds of its
// own clicks (selection / acknowledge voices with the original pickers, building sounds, work complete...).
// The side panel is hidden meanwhile; the fog selector and the toggle move to the controls bar.
//
// ---- recorded cameras (camrec.js, the CamRec plugin plugins/camrec) ----
// Players who ran camrec.w2p broadcast their viewport and mouse (UDP 34755): a capture holds them, the plugin's own
// camrec\*.w2c files can be dropped in as well, and a converted .w2r keeps them ('CAMR' chunk; Save .w2r).
// Player view: the camera is that player's recorded viewport and its mouse is drawn with the game's cursor
// (dragging releases it to the selection-following camera; Follow / L returns to the recording). Free view: each
// shown player's viewport rectangle and cursor on the map and the minimap (the fog-of-war player, or everybody
// when fog is "all"). "Cameras" (C) turns all of it off. Samples are shown at tick + ms within the tick.
//
// ---- watching one player (Fog of war set to a player) ----
// Fog / F shows or hides that player's fog (the player stays picked: its cameras, sounds, messages, the player
// view's screen). Follow / L keeps the free view centred on its recorded viewport (on its selection when it has
// none), at the free view's own zoom; in the player view it follows the recording / selection as the player's
// screen did. Dragging, pinching or the minimap release it. Microphones: none play at first; a player's "mic"
// button in the players list picks it. "follows view" (on at first) plays only the watched player's microphone
// instead; with fog "all" the picked ones play.
//
// ---- timing ----
// One sim tick is one Game_TimedFrame; at 1x the viewer plays ticks at the game's own frame pace for the
// match's speed (gamestate.tickMs: Classic speed 5 = 20/30/30 ms cycle = 26.67 ms/tick, 37.5 ticks/s).
// Game time shown = ticks * that pace. Turns are stepped whole (Classic IPX: 2 ticks per turn at speed 5).
// Seeking backwards discards the wasm instance, boots a fresh one and fast-forwards (bit-exact by
// construction); the sim runs ~40-100k ticks/s in wasm.

import { MpqArchive, MpqSet } from './mpq.js';
import { bootFileNames } from './files.js';
import { SimSession, compileSim, convertDetectRules, w2rTurnTicks } from './sim.js';
import { parseCapture, convertCapture, CaptureError, crc32, withLocalQuit } from './pcap.js';
import { RULES, pluginInfo } from './plugins.js';
import { LiveSource, listLive, relayBase } from './livesrc.js';
import { loadTileset } from './tileset.js';
import { MapRenderer, FogTracker } from './render.js';
import { readUnits, readPlayers, tickMs, A } from './gamestate.js';
import { GameAudio, ALT_SOUND, HK } from './audio.js';
import { loadScreenArt, parseMatch, lobbyInfo, liveLobbyModel, renderLobby, lobbyStartButton, outroData, renderOutro, outroStatsButton, outcome, playerStats, GameTracker, OUTCOME_TEXT, Surface } from './screens.js';
import { LiveCams, camPacketsFromCapture, camPacketsFromW2c, camPacketsFromW2r, withCamChunk, buildTracks, camAt, inputAt, trackGeometry, mouseTarget, loadCursor, isW2c, buildMicTracks, MIC_STATES } from './camrec.js';
import { MicPlayer } from './micplay.js';
import { opusInit, opusReady } from './opus.js';
opusInit();   // CamRec's Opus audio decoder (opus.wasm), ready long before a replay is picked
import { pickUnit, unitRef, refAlive, unitInfo, typeName, UPGRADE_NAMES } from './unitinfo.js';
import { kurcometar, kurcHtml } from './kurcometar.js';
import { VoiceAnalysis, voiceSeries, voiceWave, intensityRgb, frameIntensity, lineChartSvg, WINDOW_S } from './voice.js';
import { MatchStats, unitsHtml, killsHtml, damageHtml, stackChartSvg, smoothRate, minuteTotals, cost as unitCost, points as unitPoints, upgradeCost, isBuilding, fmtNum, UPGRADE_ICON } from './stats.js';
import { Balloons, parseBalloons, balloonStub } from './balloons.js';
import { UiVoices, PlayerCamera, PlayerFrame, loadPlayerUiArt, selectionOf, visibleMessages, FRAME_W, FRAME_H, MAP_RECT, MINI_RECT } from './playerview.js';

// The page's parameters: after # (shared links; never sent to the server, and a new one in the same tab loads it), else
// after ? (older links)
const urlParams = new URLSearchParams(location.hash.length > 1 ? location.hash.slice(1) : location.search);
window.addEventListener('hashchange', () => location.reload());


const $ = id => document.getElementById(id);
// game sound (audio.js): hook events -> WebAudio, only at 1x/2x and not while seeking
const audio = new GameAudio();
const mic = new MicPlayer(audio);   // the players' microphones (CamRec)
audio.bindControls({ volume: $('volume'), voiceVolume: $('voiceVol'), fxVolume: $('fxVol'), voices: $('voices') });
const ui = { status: $('status'), controls: $('controls'), play: $('play'), step: $('step'), speed: $('speed'), seek: $('seek'),
  clock: $('clock'), view: $('view'), mini: $('mini'), fog: $('fog'), hp: $('hp'), players: $('players'), log: $('log'),
  drop: $('drop'), wrap: $('viewWrap'), busy: $('busy'),
  peerBox: $('peerBox'), peer: $('peer'), save: $('save'), share: $('share'), shareBox: $('shareBox'), pauseAfter: $('pauseAfter'), rules: $('rules'),
  pview: $('pview'), follow: $('follow'), fogBtn: $('fogBtn'), micLink: $('micLink'), viewOpts: $('viewOpts'), viewRow: $('viewRow'), pvSlot: $('pvSlot'),
  camShow: $('camShow'), camBox: $('camBox'), inputShow: $('inputShow'), inputBox: $('inputBox'), micsBox: $('micsBox'), mics: $('mics'), micVol: $('micVol'), talkers: $('talkers'), listBox: $('listBox'), replayList: $('replayList'), liveBox: $('liveBox'), liveList: $('liveList'), inspect: $('inspect'),
  score: $('score'), bar: $('bar'), side: $('side'), sideOpen: $('sideOpen'), toast: $('toast'), liveBtn: $('liveBtn') };

const picked = { exe: null, dat: null, patch: null, replay: null, replayName: '', puds: new Map(), plugin: null,   // plugin: pluginInfo()
  live: null,      // a live game (livesrc.js LiveSource): replay is its stream so far
  capture: null, captureName: '', converted: null,
  camCapture: [], camFiles: [], balloons: null };   // CamRec packets: from the capture, from dropped .w2c files   // capture: parseCapture result; converted: { peer, w2r, name }
const st = {
  module: null, mpq: null, files: null, session: null, tileset: null, renderer: null, sprites: null, fog: null,
  playing: false, speed: 1, totalTurns: 0, tickMs: 26.67, budget: 0, lastT: 0, busy: false, looping: false, datKey: null,
  view: { x: 0, y: 0, scale: 1 }, logN: 0,
  art: null, match: null, tracker: null, lobby: null,
  screen: null,          // { kind: 'intro' | 'outro', t0, player, img, key } while a full-view screen is up
  outroClosed: false,    // the outro was dismissed at this end of the replay
  // player view: art (MPQ), frame renderer, camera, per-player UI voice state and messages
  pv: { on: false, art: null, frame: null, cam: new PlayerCamera(), camRec: true, ui: null, messages: [], names: [], lastTick: -1, rect: null },
  noFog: false,          // F: the watched player's fog hidden
  free: { follow: false, cam: new PlayerCamera() },   // L in the free view: follow the watched player's camera
  cam: { tracks: new Map(), curBytes: [], cursors: [] },   // recorded cameras by player; Art\h_arrow.cur / o_arrow.cur
  stepClock: null,       // { from: g_TickCount before the last step, t } while playing (smooth camera time)
  turnTicks: null,       // the replay's game tick after each turn (time <-> turn), null when not stamped
  dumps: new Map(),      // minute -> state dump (seek cache: every 5th minute, and the last five others made); dumpBase: page hashes of a fresh boot
  dumpBase: null, dumpMin: 0,
  seekGoal: null,        // { turn, from } while seeking; busyT0: when it started
  busyT0: 0,
};
const setStatus = (msg, err = false) => {
  ui.status.textContent = msg; ui.status.title = msg; ui.status.classList.toggle('err', err);
  if (err) { $('cover').hidden = true; document.body.classList.add('menuOpen'); }   // phones: the bar (with the error) is in the menu
};

// ---------------------------------------------------------------- War2Combat plugin rules (Peon2k)
// The sim implements Peon2k's rule changes (src/lift/mod_peon2k.c) behind W2_PATCH_PEON2K_022 / _023, + _FIX (0x400)
// for the .1 releases, + _VIS (0x800) for their peon2kvision.w2p builds. A capture does not record which plugins the
// players had loaded, so the rules are chosen when the capture is converted: "auto" converts with each candidate
// (the user's own plugin/peon2k[vision].w2p first, then the newest releases) and keeps the first whose run matches
// every sync byte the capture carries. Rules that only change scores or what an invisible unit's enemies see cannot
// be told apart by the sync bytes: the game folder's plugin decides those. A .w2r keeps the rules it was converted
// with (MTCH), unless overridden here.
function setPlugin(info) {
  picked.plugin = info;
  audio.setExtraFile(ALT_SOUND, info && info.wav);
}
const rulesName = b => RULES[b] || `rules ${b}`;
function ruleCandidates() {
  const v = ui.rules.value;
  if (v !== 'auto') return [+v];
  const first = picked.plugin && picked.plugin.bits ? [picked.plugin.bits] : [];
  return [...new Set([...first, 0, 0x600, 0xe00, 0x500, 0xd00, 0x200, 0x100])];
}

// ---------------------------------------------------------------- recorded cameras (CamRec)
const camPackets = () => [...(picked.capture ? picked.camCapture : picked.replay ? camPacketsFromW2r(picked.replay) : []),
  ...picked.camFiles.flatMap(b => camPacketsFromW2c(b))];
function refreshCams() {
  const M = st.session ? st.session.mem().r16(A.MapSize) : 0;
  let live = null, pk = null;
  if (picked.live && !picked.capture && picked.replay) {   // a live game: only what has arrived since last time
    live = picked.live.cams || (picked.live.cams = new LiveCams());
    live.feed(picked.replay);
    for (const b of picked.camFiles) live.addFile(b);
  } else pk = camPackets();
  st.cam.tracks = live ? live.tracks() : buildTracks(pk); st.cam.ignored = [];
  for (const [p, tr] of st.cam.tracks) if (M && tr.start && tr.start.mapSize !== M) { st.cam.tracks.delete(p); st.cam.ignored.push(p); }   // another game's file
  if (picked.converted) picked.converted.w2r = withCamChunk(picked.converted.w2r, pk);   // Save .w2r keeps them
  ui.camBox.hidden = !st.cam.tracks.size;
  ui.inputBox.hidden = ![...st.cam.tracks.values()].some(t => t.input);
  st.mic = live ? live.micTracks(st.cam.tracks) : buildMicTracks(pk, st.cam.tracks);
  if (!opusReady() && [...st.mic.values()].some(t => t.blocks.some(b => b.opus))) opusInit().then(ok => ok && refreshCams());   // decoder still loading: again when it is in
  if (live) mic.update(st.mic, st.tickMs || 1000 / 30); else mic.setTracks(st.mic, st.tickMs || 1000 / 30);
  ui.micsBox.hidden = !mic.players.length;
  $('waveBox').hidden = $('vuBox').hidden = ![...st.mic.values()].some(t => t.blocks && t.blocks.length);
}
function camNote() {
  const ign = st.cam.ignored && st.cam.ignored.length ? ` (ignored a camera of another map: player ${st.cam.ignored.map(p => p + 1).join(', ')})` : '';
  if (!st.cam.tracks.size) return ign.trim();
  const names = [...st.cam.tracks.keys()].sort((a, b) => a - b).map(p => st.pv.names[p] || `player ${p + 1}`);
  const pn = p => st.pv.names[p] || `player ${p + 1}`, voices = mic.players.map(pn);
  const noMic = [...(st.mic || new Map()).values()].filter(t => !t.blocks.length && t.info && t.info.state !== 2 && t.info.state !== 6)
    .map(t => `${pn(t.player)}: microphone ${MIC_STATES[t.info.state] || t.info.state}`);
  return `recorded camera${names.length > 1 ? 's' : ''}: ${names.join(', ')}${voices.length ? `; voices: ${voices.join(', ')}` : ''}${noMic.length ? ` (${noMic.join(', ')})` : ''}${ign}`;
}
// Game time (g_TickCount, fractional) for the recorded cameras: while playing, the ticks of the last step are
// spread over the wall time they take, so the mouse moves smoothly between turns.
function camTime() {
  const g = st.session.mem().r32(A.TickCount), c = st.stepClock;
  if (!st.playing || st.speed === 0 || !c || c.from > g) return g;
  return Math.min(g, c.from + (performance.now() - c.t) * st.speed / st.tickMs);
}
const camOn = () => ui.camShow.checked && st.cam.tracks.size > 0;
function cursorFor(p) {
  const race = st.session.mem().r8(A.PlayerRace + p);
  return st.cam.cursors[race === 1 ? 1 : 0] || st.cam.cursors[0] || null;
}

// ---------------------------------------------------------------- file picking
async function addFiles(list) {
  await autoGame;                                  // game files found next to the page come first; picked ones override
  let newCapture = null, onlyPlugin = false, newGame = false, newBalloons = null;
  const onlyCam = list.length > 0 && list.every(f => /\.w2c$/i.test(f.name));
  const onlyJson = list.length > 0 && list.every(f => /\.json$/i.test(f.name));
  for (const f of list) {
    const n = f.name.toLowerCase();
    const buf = () => f.arrayBuffer().then(b => new Uint8Array(b));
    if (n.endsWith('.w2c')) {                      // CamRec plugin file (camrec\*.w2c)
      const b = await buf();
      if (isW2c(b)) picked.camFiles.push(b); else setStatus(`${f.name}: not a CamRec .w2c file`, true);
      continue;
    }
    if (n.endsWith('.json')) {                     // commentary balloons (balloons.js)
      try { newBalloons = parseBalloons(JSON.parse(new TextDecoder().decode(await buf()))); }
      catch (e) { setStatus(`${f.name}: ${e.message}`, true); }
      continue;
    }
    if (!n.endsWith('.w2p')) onlyPlugin = false;
    if (n.endsWith('.exe')) picked.exe = await buf();
    else if (n === 'war2dat.mpq') picked.dat = await buf();
    else if (n === 'war2patch.mpq') picked.patch = await buf();
    else if (/\.w2r(\.gz)?$/.test(n)) { stopLive(); picked.replay = await gunzipIf(await buf()); picked.replayName = f.name; picked.listName = f.listName || null; newGame = true; picked.capture = null; picked.converted = null; picked.camCapture = []; newCapture = null; }
    else if (n.endsWith('.pud')) picked.puds.set(n, await buf());
    else if (n.endsWith('.w2p')) { setPlugin(pluginInfo(await buf(), f.name)); onlyPlugin = true; continue; }
    else if (/\.(pcapng|pcap|cap)$/.test(n)) {
      const b = await buf();
      try { newCapture = parseCapture(b); } catch (e) { reportError(e, f.name); return; }
      stopLive(); picked.camCapture = camPacketsFromCapture(b); newGame = true;
      picked.capture = newCapture; picked.captureName = f.name; picked.listName = f.listName || null; picked.converted = null; picked.replay = null;
    }
    else if (n.endsWith('.mpq') && !picked.dat) picked.dat = await buf();
  }
  if (newGame || newBalloons) picked.balloons = newBalloons;   // a new game drops the last one's balloons
  if (onlyJson) {
    if (!newBalloons) return;
    if (!st.session) { setStatus(`${newBalloons.length} balloon(s) loaded; now pick the replay or capture.`); return; }
    balloons.set(newBalloons); toast(`${newBalloons.length} balloon${newBalloons.length === 1 ? '' : 's'} loaded`); return;
  }
  if (onlyCam) {
    if (!st.session) { setStatus(`${picked.camFiles.length} camera file(s) loaded; now pick the replay or capture.`); return; }
    refreshCams(); setStatus(camNote() || 'These camera files hold no samples.', !st.cam.tracks.size); return;
  }
  if (onlyPlugin && st.session) {                  // a dropped peon2k.w2p: its sample now; auto re-detects a capture with it first
    setStatus(`${picked.plugin.name}: ${picked.plugin.bits ? rulesName(picked.plugin.bits).replace(' rules', '') : 'unknown plugin build (not a released peon2k.w2p)'}${picked.plugin.wav ? ', ajmoo.wav loaded' : ''}.`);
    if (picked.capture && ui.rules.value === 'auto' && picked.plugin.bits && picked.converted && picked.converted.rules !== picked.plugin.bits && st.session.mismatch) {
      try { await convert(); await start(); } catch (e) { reportError(e); }
    }
    return;
  }
  if (newCapture) fillPeers(newCapture);
  ui.peerBox.hidden = !picked.capture || !urlParams.has('advanced');
  if (picked.pendingLive && picked.exe && picked.dat && !picked.replay && !picked.capture) { openLive(picked.pendingLive.relay, picked.pendingLive.id); return; }
  const missing = [!picked.exe && 'Warcraft II BNE.exe', !picked.dat && 'War2Dat.mpq', !picked.replay && !picked.capture && 'a .w2r replay or a capture'].filter(Boolean);
  if (missing.length) { setStatus(`Still needed: ${missing.join(', ')}.`); return; }
  try {
    if (picked.capture && (!picked.converted || newCapture)) await convert();
    await start({ intro: true });
  } catch (e) { reportError(e); }
}
function reportError(e, name = '') {
  console.error(e);
  setStatus(e instanceof CaptureError ? `${name ? name + ': ' : ''}${e.message}. Only captures of Warcraft II BNE IPX games (IPX over UDP port 34754, ipxwrapper) can be converted.` : e.message, true);
}
function fillPeers(cap) {
  ui.peer.length = 0;
  for (const pe of [cap.host, ...cap.peers.filter(p => p !== cap.host)]) {
    const nm = cap.peerNames[pe];
    ui.peer.add(new Option(`${pe === cap.host ? 'host' : 'peer ' + pe}${nm ? ` (${nm})` : ''}`, pe === cap.host ? 'host' : String(pe)));
  }
  ui.peer.value = 'host';
}
// capture -> raw .w2r (pcap.js) -> -fixtx in a throwaway wasm instance (sim.js fixtx)
async function convert() {
  const cap = picked.capture, peer = ui.peer.value || 'host';
  let pud = null, pudName;
  if (cap.customMap) {
    const want = cap.mapName.toLowerCase().replace(/\.pud$/, '');
    const hit = [...picked.puds].find(([n]) => n.replace(/\.pud$/, '') === want) || await fetchMap(want + '.pud') || (picked.puds.size === 1 ? [...picked.puds][0] : null);
    if (!hit) throw new Error(`This capture is a game on the custom map “${cap.mapName || '?'}”: add that map's .pud file${picked.puds.size > 1 ? ' (several .pud files are loaded: keep only that one)' : ''}, or put it in the viewer's maps/ folder.`);
    [pudName, pud] = hit;
  }
  await ensureGameData();
  const cands = ruleCandidates();
  const best = await convertDetectRules({ module: st.module, exe: picked.exe, files: st.files, pud, candidates: cands,
    convert: rules => convertCapture(cap, { peer, pud, pudName, rules }),
    onTry: rules => setStatus(`Converting ${picked.captureName} (${peer === 'host' ? 'host' : 'peer ' + peer}${cands.length > 1 || rules ? ', ' + rulesName(rules) : ''})…`) });
  const { rules, info, stats } = best, w2r = withLocalQuit(best.w2r, info.localQuit);
  st.rulesNote = cands.length > 1 ? (best.clean ? `${rulesName(rules)} (auto-detected)` : `no rule set replays this capture cleanly (best: ${rulesName(rules)}, in sync to turn ${best.reached})`) : rulesName(rules);
  const base = picked.captureName.replace(/\.[^.]*$/, '');
  picked.converted = { peer, w2r, info, stats, rules, name: `${base}-${peer === 'host' ? 'host' : 'p' + peer}.w2r` };
  picked.replay = w2r; picked.replayName = `${picked.captureName} (${info.mode}, ${peer === 'host' ? 'host' : 'peer ' + peer} view)`;
}
ui.rules.onchange = async () => {
  if (!(picked.replay || picked.capture)) return;
  while (st.busy || st.loading) await new Promise(r => setTimeout(r, 50));   // a seek / boot in progress finishes first
  setPlaying(false); ui.rules.disabled = true;
  try { if (picked.capture) await convert(); await start(); } catch (e) { reportError(e); }
  ui.rules.disabled = false;
};
ui.peer.onchange = async () => {
  if (st.session) st.freeCam0 = st.pv.on && st.freeCam ? st.freeCam : { ...(st.viewWant || viewCentre()), scale: st.view.scale };
  if (!picked.capture || st.busy) return;
  setPlaying(false);
  ui.peer.disabled = true;
  try { await convert(); await start(); } catch (e) { reportError(e); }
  ui.peer.disabled = false;
};
ui.save.onclick = () => {
  const c = picked.converted; if (!c) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([c.w2r], { type: 'application/octet-stream' }));
  a.download = c.name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
};
$('files').addEventListener('change', e => addFiles([...e.target.files]));
window.addEventListener('dragover', e => { e.preventDefault(); ui.drop.hidden = false; });
window.addEventListener('dragleave', e => { if (e.target === ui.drop || !e.relatedTarget) ui.drop.hidden = true; });
window.addEventListener('drop', e => { e.preventDefault(); ui.drop.hidden = true; addFiles([...e.dataTransfer.files]); });

// Dev convenience: #load=url1,url2,... (or ?load=) fetches files from the same origin (e.g. when the server's root also
// holds the game directory) and feeds them through the same path as picked files. Nothing is uploaded.
// Game files next to the page: if the server has Warcraft II BNE.exe and War2Dat.mpq (+ War2Patch.mpq) in the
// viewer's directory or its game/ subdirectory (tools/dist/serve.py serves the user's War2 folder there), they
// are loaded at start and only the replay is asked for. A few casings are tried (case-sensitive servers).
// Nothing is fetched from anywhere but this origin; on file:// or without them the picker works as before.
const GAME_NAMES = {
  exe: ['Warcraft II BNE.exe', 'Warcraft II BNE.EXE', 'warcraft ii bne.exe', 'WARCRAFT II BNE.EXE'],
  dat: ['War2Dat.mpq', 'war2dat.mpq', 'WAR2DAT.MPQ', 'War2Dat.MPQ'],
  patch: ['War2Patch.mpq', 'war2patch.mpq', 'WAR2PATCH.MPQ', 'War2Patch.MPQ'],
};
let gameLogin = null;   // the server has the game files behind a login (the Cloudflare Worker): its login page
async function findGameFile(dir, names) {
  for (const n of names) {
    const u = new URL(dir + encodeURIComponent(n), location.href);
    try {
      const r = await fetch(u, { method: 'HEAD', cache: 'no-store' }); if (r.ok) return u;
      if (r.status === 401) { gameLogin = new URL(dir + 'login', location.href); return null; }
    } catch { return null; }
  }
  return null;
}
const autoGame = (async () => {
  if (!/^https?:$/.test(location.protocol) || urlParams.get('noauto')) return;
  for (const dir of ['./', './game/']) {
    const exe = await findGameFile(dir, GAME_NAMES.exe); if (!exe) continue;
    const dat = await findGameFile(dir, GAME_NAMES.dat); if (!dat) continue;
    const patch = await findGameFile(dir, GAME_NAMES.patch);
    try {
      setStatus('Loading the game files from the server…');
      const get = async u => new Uint8Array(await (await fetch(u)).arrayBuffer());
      [picked.exe, picked.dat, picked.patch] = await Promise.all([get(exe), get(dat), patch ? get(patch) : null]);
      const plug = await findGameFile(dir, ['plugin/peon2kvision.w2p', 'plugin/peon2k.w2p', 'plugin/Peon2k.w2p', 'plugin/PEON2K.W2P', 'Plugin/peon2k.w2p']);
      if (plug) try { setPlugin(pluginInfo(await get(plug), decodeURIComponent(plug.pathname.replace(/^.*\/plugin\//i, 'plugin/')))); } catch { /* optional */ }
      const where = new URL(dir, location.href).pathname;
      st.gameDir = where;
      setStatus(`Game files loaded from ${where} (Warcraft II BNE.exe, War2Dat.mpq${patch ? ', War2Patch.mpq' : ''}${picked.plugin ? ', ' + picked.plugin.name : ''}). Pick or drop a .w2r replay or a .pcapng/.pcap capture (custom maps: also its .pud).`);
      document.body.classList.add('game-auto');
      const lb = $('files').parentElement; if (lb.firstChild.nodeType === 3) lb.firstChild.nodeValue = 'Replay…';
    } catch { picked.exe = picked.dat = picked.patch = null; }
    return;
  }
  if (gameLogin) {   // the files are there, for the people with the login: a link to it (it comes back here)
    setStatus('The game files on this server need a login (or pick your own Warcraft II BNE.exe and War2Dat.mpq): ');
    const a = document.createElement('a'); a.href = gameLogin.href + '?back=' + encodeURIComponent(location.pathname + location.search + location.hash);
    a.textContent = 'log in'; ui.status.append(a);
  }
})();

const loadList = urlParams.get('load');
if (loadList) (async () => {
  const fl = [];
  for (const u of loadList.split(',')) {
    const r = await fetch(u); if (!r.ok) { setStatus(`cannot fetch ${u}`, true); return; }
    const b = await r.arrayBuffer(); fl.push({ name: decodeURIComponent(u.split('/').pop()), arrayBuffer: async () => b });
  }
  addFiles(fl);
})();

// The replays folder: replays/index.json = [{ name (path under replays/), size, mtime (s) }], written live by
// tools/dist/serve.py (its --replays DIR, default the viewer's replays/ folder) or as a static file by make_dist.sh.
// Picking an entry fetches it like a picked file; a capture or .w2r on a custom map brings its .pud along when the
// folder has one of that name. Re-read when the page gets the focus back (new captures show up).
const REPLAY_EXT = /\.(w2r|w2r\.gz|pcapng|pcap|cap|w2c|pud)$/i;
let replayIndex = [];
async function refreshReplayList() {
  if (!/^https?:$/.test(location.protocol)) return;
  let list;
  try { const r = await fetch('replays/index.json', { cache: 'no-store' }); if (!r.ok) return; list = await r.json(); } catch { return; }
  if (!Array.isArray(list)) return;
  replayIndex = list.filter(e => e && typeof e.name === 'string' && REPLAY_EXT.test(e.name) && !/(^|\/)\.\.?(\/|$)/.test(e.name))
    .sort((a, b) => (b.mtime || 0) - (a.mtime || 0) || a.name.localeCompare(b.name));
  const sel = ui.replayList, keep = sel.value;
  sel.length = 0;
  sel.add(new Option(replayIndex.length ? `${replayIndex.filter(e => !/\.(pud|w2c)$/i.test(e.name)).length} in replays/…` : 'replays/ is empty', ''));
  const kb = n => n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
  for (const e of replayIndex) sel.add(new Option(`${e.name}${e.size ? ' · ' + kb(e.size) : ''}`, e.name));
  sel.value = replayIndex.some(e => e.name === keep) ? keep : '';
  ui.listBox.hidden = false;
}
// A gzipped file (.w2r.gz; magic 1f 8b) inflated, anything else as it is (a host may have inflated it already)
async function gunzipIf(b) {
  if (b.length < 2 || b[0] !== 0x1f || b[1] !== 0x8b) return b;
  return new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}
// .pud name a .w2r's PUD chunk names (custom map), or ''
function w2rPudName(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let o = 8; o + 8 <= b.length;) {
    const tag = String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]), len = dv.getUint32(o + 4, true);
    if (tag === 'PUD ' && len > 8 && dv.getUint32(o + 8, true)) { let e = o + 16; while (e < o + 8 + len && b[e]) e++; return String.fromCharCode(...b.subarray(o + 16, e)); }
    if (tag === 'TURN' || tag === 'END ') break;
    o += 8 + len;
  }
  return '';
}
// A custom map from the viewer's maps/ folder (served next to the page), as picked.puds' entry; null when absent.
// maps/index.json (make_dist.sh) lists the files: web hosts have case-sensitive names, replays may not.
let mapIndex = null;
async function fetchMap(name) {
  if (!/^https?:$/.test(location.protocol) || !name) return null;
  const n = name.replace(/^.*[\\/]/, ''), key = n.toLowerCase(), base = n.replace(/\.pud$/i, '');
  if (picked.puds.has(key)) return [key, picked.puds.get(key)];
  if (mapIndex === null) {
    mapIndex = [];
    try { const r = await fetch('maps/index.json', { cache: 'no-store' }); if (r.ok) { const j = await r.json(); if (Array.isArray(j)) mapIndex = j.filter(x => typeof x === 'string'); } } catch { /* no index */ }
  }
  const listed = mapIndex.filter(x => x.toLowerCase() === key);
  for (const v of [...new Set([...listed, n, key, base.toUpperCase() + '.pud', base.toLowerCase() + '.pud', n.toUpperCase()])]) {
    try {
      const r = await fetch('maps/' + encodeURIComponent(v), { cache: 'no-store' });
      if (r.ok) { const b = new Uint8Array(await r.arrayBuffer()); picked.puds.set(key, b); return [key, b]; }
    } catch { /* try the next spelling */ }
  }
  return null;
}
async function loadFromList(name) {
  const url = n => 'replays/' + n.split('/').map(encodeURIComponent).join('/');
  const get = async n => { const r = await fetch(url(n), { cache: 'no-store' }); if (!r.ok) throw new Error(`cannot fetch replays/${n} (${r.status})`); return new Uint8Array(await r.arrayBuffer()); };
  const file = (n, b) => ({ name: n.split('/').pop(), listName: n, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
  setStatus(`Loading replays/${name}…`);
  const b = await gunzipIf(await get(name)), fl = [file(name, b)];
  let map = '';
  if (/\.w2r(\.gz)?$/i.test(name)) map = w2rPudName(b);
  else if (/\.(pcapng|pcap|cap)$/i.test(name)) { try { const c = parseCapture(b); if (c.customMap) map = /\.pud$/i.test(c.mapName) ? c.mapName : c.mapName + '.pud'; } catch { /* addFiles reports it */ } }
  const base = s => s.replace(/^.*[\\/]/, '').toLowerCase();
  const pud = map && !picked.puds.has(base(map)) && replayIndex.find(e => /\.pud$/i.test(e.name) && base(e.name) === base(map));
  if (pud) fl.unshift(file(pud.name, await get(pud.name)));
  {   // commentary: replays/<name>.balloons.json, when there is one
    const bn = name.replace(/\.(w2r(\.gz)?|pcapng|pcap|cap)$/i, '') + '.balloons.json';
    try { const r = await fetch(url(bn), { cache: 'no-store' }); if (r.ok) fl.push(file(bn, new Uint8Array(await r.arrayBuffer()))); } catch { /* none */ }
  }
  await addFiles(fl);
}
ui.replayList.onchange = async () => {
  const n = ui.replayList.value; if (!n) return;
  document.body.classList.remove('menuOpen');
  ui.liveList.value = '';
  ui.replayList.disabled = true;
  try { stopLive(); await loadFromList(n); } catch (e) { reportError(e); }
  ui.replayList.disabled = false;
};
// the relay's games have a list of their own (a game is known by its id: the list changes under it)
const liveKey = g => `${g.relay} ${g.id}`;
ui.liveList.onchange = () => {
  const g = liveGames.find(x => liveKey(x) === ui.liveList.value); if (!g) return;
  document.body.classList.remove('menuOpen');
  ui.replayList.value = '';
  openLive(g.relay, g.id);
};
refreshReplayList();
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshReplayList(); });
window.addEventListener('focus', () => refreshReplayList());

function replayTurnCount(b) {   // .w2r: "W2R1", u32 version, chunks {u32 tag, u32 len, data}; END = u32 turn count
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let o = 8; o + 8 <= b.length;) {
    const tag = String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]), len = dv.getUint32(o + 4, true);
    if (tag === 'END ' && len >= 4) return dv.getUint32(o + 8, true);
    o += 8 + len;
  }
  return 0;
}

// ---------------------------------------------------------------- boot / seek
async function ensureGameData() {
  if (!st.module) st.module = await compileSim(await (await fetch(new URL('./sim.wasm', import.meta.url))).arrayBuffer());
  if (st.datKey && st.datKey[0] === picked.dat && st.datKey[1] === picked.patch) return;
  setStatus('Reading the MPQs…');
  st.mpq = new MpqSet([picked.patch && new MpqArchive(picked.patch), new MpqArchive(picked.dat)]);
  st.files = bootFileNames(st.mpq).filter(n => st.mpq.has(n)).map(n => [n, st.mpq.read(n)]);
  st.datKey = [picked.dat, picked.patch];
  st.art = loadScreenArt(n => st.mpq.read(n));
  st.pv.art = loadPlayerUiArt(n => st.mpq.read(n));
  st.cam.curBytes = ['Art\\h_arrow.cur', 'Art\\o_arrow.cur'].map(n => { try { return st.mpq.has(n) ? st.mpq.read(n) : null; } catch { return null; } });
}

async function start({ intro = false } = {}) {
  await ensureGameData();
  setPlaying(false);
  st.loading = true;
  try { await startSession(intro); } finally { st.loading = false; }
}
async function startSession(intro) {
  st.totalTurns = liveTurns() ?? replayTurnCount(picked.replay);
  st.turnTicks = w2rTurnTicks(picked.replay); st.dumps.clear(); st.dumpBase = null;   // a new replay (or rules): new dumps
  st.match = parseMatch(picked.replay);
  st.tracker = new GameTracker(picked.replay);
  st.screen = null; st.outroClosed = false;
  mstats.reset(); sw.icons.clear(); sw.key = ''; voice.a = Object.assign(new VoiceAnalysis(), { onUpdate: voice.a.onUpdate }); voice.src = null;   // a new replay (or rules): the match stats start over
  await boot();
  const m = st.session.mem();
  st.tileset = loadTileset(n => st.mpq.read(n), m);
  st.tickMs = tickMs(m);
  audio.setGame(n => st.mpq.read(n), m);
  st.sprites = null;
  try {
    const S = await import('./sprites.js');
    st.sprites = await S.createSpriteRenderer({
      getFile: n => st.mpq.read(n), mem: () => { const v = st.session.mem(); return v.u8.subarray(v.base); },
      tileset: null, palette: st.mpq.read(st.tileset.names[0]),
    });
  } catch (e) { console.warn('sprites.js unavailable, drawing boxes:', e); }
  st.renderer = new MapRenderer({ createCanvas, tileset: st.tileset, sprites: st.sprites });
  st.cam.cursors = st.cam.curBytes.map(b => {
    const c = loadCursor(b, st.tileset.rgb); if (!c) return null;
    const cv = createCanvas(c.w, c.h); cv.getContext('2d').putImageData(new ImageData(c.px, c.w, c.h), 0, 0);
    return { cv, hx: c.hx, hy: c.hy, w: c.w, h: c.h };
  });
  st.renderer.showHp = ui.hp.checked;
  st.pv.frame = st.pv.art && st.pv.art.ok ? new PlayerFrame({ art: st.pv.art, rgb: st.tileset.rgb, createCanvas }) : null;
  ui.pview.disabled = !st.pv.frame;
  ui.pview.parentElement.title = st.pv.frame ? ui.pview.parentElement.title : 'Player view needs the in-game interface art (Art\\h_top.bmp ...) from War2Dat.mpq';
  st.pv.names = []; for (const p of readPlayers(m)) st.pv.names[p.id] = p.name || `Player ${p.id + 1}`;
  st.startPlayers = readPlayers(m);   // the match stats' players and teams (players who leave drop out of readPlayers)
  refreshCams();
  ui.fog.length = 1;
  for (const p of readPlayers(m)) ui.fog.add(new Option(`as player ${p.id + 1}${p.name ? ` (${p.name})` : ''}${p.id === m.r8(A.LocalPlayer) ? ' · recorder' : ''}`, p.id));
  applyFog(); mic.picked.clear();   // a new replay: fog "all", no microphones picked
  balloons.set(picked.balloons);
  ui.seek.max = Math.max(1, st.totalTurns - 1);
  ui.controls.hidden = false;
  const mapKey = `${st.match ? st.match.mapName : ''}|${m.r16(A.MapSize)}|${m.r8(A.Tileset)}`;
  if (st.camMapKey === mapKey && st.freeCam0) { st.view.scale = st.freeCam0.scale; centreOn(st.freeCam0.x, st.freeCam0.y); }
  else centreOnLocal();   // new map: start on the recording player's base
  st.camMapKey = mapKey;
  st.lobby = st.match ? lobbyInfo(st.match, m, st.art, i => st.tileset.rgb[i] || [128, 128, 128]) : null;
  if (st.lobby) for (const sl of st.lobby.slots) { sl.cam = st.cam.tracks.has(sl.p); sl.mic = !!(mic.chunks.get(sl.p) || []).length; }
  if (st.lobby) st.lobby.rules = rulesName(picked.converted ? picked.converted.rules : st.session.rules).replace(/ rules$/, '');
  st.lobbyBtn = st.lobby ? lobbyStartButton(st.art, st.lobby) : null;
  maybeLobby();
  ui.save.hidden = !picked.converted;
  const conv = picked.converted ? ` (converted: ${picked.converted.info.peers.length} players, ${picked.converted.stats.moved} commands placed by sync byte)` : '';
  const rn = picked.converted ? st.rulesNote : rulesName(st.session.rules) + (st.session.rules !== st.session.mtchRules ? ` (the file says ${rulesName(st.session.mtchRules)})` : '');
  const noAlt = st.session.rules && !(picked.plugin && picked.plugin.wav) ? '; add plugin/peon2k.w2p for its sound' : '';
  setStatus(`${picked.replayName}: ${st.session.pudName.replace(/^.*[\\/]/, '')}, tileset ${st.tileset.names[0].split('\\')[2]}, ${st.totalTurns} turns${conv}, ${rn}${noAlt}${st.sprites ? '' : ' (no sprites.js: boxes)'}.`);
  if (!st.looping) { st.looping = true; requestAnimationFrame(frame); }
  ui.shareBox.hidden = !picked.listName;
  await applyUrlState();
}
// ---- shared links (Share button): #replay=<name in replays/>&turn=&x=&y=&zoom=&fog=&nofog=1&follow=1&pview=1&mics=&micfollow=0
// (also the dev params turn / fog / pview / play with #load= / ?load=). Applied once, to the first replay that loads (and, with
// replay=, only when it is that one), so picking another replay afterwards starts normally.
let urlState = new URLSearchParams(urlParams);
async function applyUrlState() {
  const q = urlState; if (!q) return;
  if (q.get('replay') && q.get('replay') !== picked.listName) return;
  urlState = null;
  const cover = $('cover'), coverText = $('coverText'), share = q.get('pause') !== null;
  const num = k => q.get(k) !== null && q.get(k) !== '' && Number.isFinite(+q.get(k)) ? +q.get(k) : null;
  if (q.get('fog') && [...ui.fog.options].some(o => o.value === q.get('fog'))) { ui.fog.value = q.get('fog'); ui.fog.onchange(); }
  if (q.get('pview')) setPlayerView(true);
  if (num('turn') !== null) {
    const to = Math.max(0, Math.min(st.totalTurns - 1, num('turn')));
    if (to > 0) { cover.hidden = false; coverText.textContent = 'Loading…'; }
    await seekTo(to, f => { coverText.textContent = `Loading… ${Math.round(100 * f)}%`; });
  }
  if (q.get('nofog') === '1' && watched() >= 0) { st.noFog = true; applyFog(); }
  if (num('zoom')) st.view.scale = Math.max(0.25, Math.min(8, num('zoom'))) * (window.devicePixelRatio || 1);
  if (num('x') !== null && num('y') !== null) { freeRelease(); centreOn(num('x'), num('y')); }
  if (q.get('follow') === '1' && watched() >= 0) { if (st.pv.on) pvFollow(); else { st.free.follow = true; updateWatchButtons(); } }
  if (q.get('micfollow') === '0') { ui.micLink.checked = false; ui.micLink.onchange(); }
  if (q.get('mics') !== null) { mic.picked = new Set(q.get('mics').split(',').filter(Boolean).map(Number).filter(p => p >= 0 && p < 8)); drawPlayers(st.session.mem()); }
  // A shared link (it has pause=) shows nothing but the big Play button until it is pressed (the press also lets the
  // browser start sound); then it plays from its moment and pauses once after `pause` s of game time (0: plays on).
  if (share) {
    const sec = Math.max(0, num('pause') || 0);
    coverGo = () => { coverGo = null; cover.hidden = true; if (lobbyUp()) startFromLobby(); else setPlaying(true); if (sec > 0) st.pauseAtTick = st.session.tick + Math.round(sec * 1000 / st.tickMs); };
    coverText.textContent = '';
    if (coverClicked) coverGo();
    return;
  }
  cover.hidden = true;
  if (q.get('play')) setPlaying(true);
}
let coverGo = null, coverClicked = false;   // the shared link's Play: pressed / what it starts once the jump is done
$('coverPlay').onclick = () => { coverClicked = true; audio.unlock(); if (coverGo) coverGo(); else $('coverPlay').classList.add('armed'); };
function autoPause() {   // from the playback loop
  if (st.pauseAtTick == null || st.session.tick < st.pauseAtTick) return;
  setPlaying(false); toast('Paused — press Play to go on');
}
function shareUrl() {
  const q = new URLSearchParams(), c = st.viewWant || viewCentre(), d = window.devicePixelRatio || 1;
  q.set('replay', picked.listName);
  q.set('turn', String(st.session.turn));   // seekTo(turn) lands on this exact state
  q.set('x', String(Math.round(c.x))); q.set('y', String(Math.round(c.y)));
  q.set('zoom', String(+(st.view.scale / d).toFixed(3)));
  if (watched() >= 0) q.set('fog', String(watched()));
  if (st.noFog) q.set('nofog', '1');
  if (following()) q.set('follow', '1');
  if (st.pv.on) q.set('pview', '1');
  if (mic.picked.size) q.set('mics', [...mic.picked].sort((a, b) => a - b).join(','));
  if (!ui.micLink.checked) q.set('micfollow', '0');
  q.set('pause', String(Math.max(0, Math.round(+ui.pauseAfter.value || 0))));
  const rules = picked.converted ? picked.converted.rules : st.session.rules;
  if (rules != null) q.set('rules', String(rules));
  return `${location.origin}${location.pathname}#${q}`;
}
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch { /* insecure context or denied: the old way */ }
  const ta = Object.assign(document.createElement('textarea'), { value: t }); ta.style.cssText = 'position:fixed;opacity:0';
  document.body.append(ta); ta.select(); let ok = false; try { ok = document.execCommand('copy'); } catch { /* none */ } ta.remove();
  return ok;
}
try { const v = localStorage.getItem('w2v.pauseAfter'); if (v !== null && v !== '') ui.pauseAfter.value = v; } catch { /* private window */ }
ui.pauseAfter.onchange = () => { try { localStorage.setItem('w2v.pauseAfter', String(Math.max(0, Math.round(+ui.pauseAfter.value || 0)))); } catch { /* private window */ } };
$('share').onclick = async () => {
  if (!st.session || !picked.listName) return;
  const u = shareUrl();
  if (await copyText(u)) toast('Link copied to the clipboard'); else setStatus(`Link: ${u}`);
};
// rules= (the Rules selector is hidden): one of its values, else auto
if (urlState.get('rules') && [...ui.rules.options].some(o => o.value === urlState.get('rules'))) ui.rules.value = urlState.get('rules');
// ---------------------------------------------------------------- live games (w2live, web/live/; livesrc.js)
// A recorder on a game PC (web/live/w2live.mjs) converts the game while it is played and pushes it to a relay
// (relay.mjs, or the Cloudflare Worker worker.js); the viewer reads it from there. Relays: ?relay=URL[,URL...],
// relays.json next to the viewer ({"relays": [URL...]}), and the viewer's own server when it is one (relay.mjs
// --viewer). Their games are listed at the top of the replay list; picking one (or a link with live=<id>) starts it
// at its newest turn and plays on as turns arrive. The LIVE button jumps back to the newest turn.
let liveRelayList = null, liveGames = [];
async function liveRelays() {
  if (liveRelayList) return liveRelayList;
  const out = new Set((urlParams.get('relay') || '').split(',').map(x => x.trim()).filter(Boolean).map(relayBase));
  if (/^https?:$/.test(location.protocol)) {
    try { const r = await fetch('relays.json', { cache: 'no-store' }); if (r.ok) for (const u of (await r.json()).relays || []) if (typeof u === 'string') out.add(relayBase(u)); } catch { /* none */ }
    out.add(location.origin);   // relay.mjs --viewer: the relay is the viewer's own server
  }
  return liveRelayList = [...out];
}
async function refreshLive() {
  const found = [];
  for (const r of await liveRelays()) {
    // every game stays listed until the relay deletes it, also one that stopped arriving without an end; only a
    // lobby that never became a game drops off after 6 h
    try { found.push(...(await listLive(r)).filter(g => g.state !== 'closed' && (g.done || g.size > 0 || Date.now() - (g.updated || 0) < 6 * 3600e3))); }
    catch { /* not a relay / unreachable */ }
  }
  liveGames = found;
  addLiveOptions();
}
function addLiveOptions() {
  const sel = ui.liveList, keep = sel.value;
  sel.length = 0;
  ui.liveBox.hidden = !liveGames.length;
  if (!liveGames.length) return;
  const now = liveGames.filter(x => !x.done && Date.now() - (x.updated || 0) < 600e3).length;
  sel.add(new Option(now ? `${now} live now…` : `${liveGames.length} games…`, ''));
  const hm = t => { if (!t) return ''; const d = new Date(t), hhmm = d.toTimeString().slice(0, 5);
    return d.toDateString() === new Date().toDateString() ? hhmm : `${d.getDate()}.${d.getMonth() + 1}. ${hhmm}`; };
  // no end and nothing for 10 minutes: not live any more
  const state = x => x.done ? 'ended' : Date.now() - (x.updated || 0) < 600e3 ? 'live' : 'unfinished';
  liveGames.forEach(x => sel.add(new Option(x.state === 'lobby' && !x.size
    ? `○ ${x.title ? x.title + ': ' : ''}lobby · ${x.map || 'no map yet'} · ${(x.players || []).join(', ')}${x.started ? ' · since ' + hm(x.started) : ''}`
    : `${state(x) === 'live' ? '● ' : ''}${x.title ? x.title + ': ' : ''}${x.map || x.id} · ${(x.players || []).join(', ')} · ${state(x)}${x.started ? (state(x) === 'live' ? ' since ' : ' · ') + hm(x.started) : ''}`, liveKey(x))));
  if ([...sel.options].some(o => o.value === keep)) sel.value = keep;
}
setInterval(() => { if (!document.hidden) refreshLive(); }, 20000);
function stopLive() { stopLiveLobby(); if (picked.live) { picked.live.stop(); picked.live = null; } ui.liveBtn.hidden = true; }
// A live game still in its lobby (w2live publishes it under the game's id; livecap.js LobbyTracker): the chat room
// as it fills, from the relay's list every 2 s, until the game's first bytes arrive (openLive then starts it).
let liveLobby = null;   // { relay, id, src, img, lines, timer }
function stopLiveLobby() { if (liveLobby) { clearTimeout(liveLobby.timer); liveLobby = null; } }
function surfaceCanvas(surf) {
  const c = createCanvas(640, 480), ctx = c.getContext('2d'), id = ctx.createImageData(640, 480);
  id.data.set(surf.data); ctx.putImageData(id, 0, 0); return c;
}
function drawLiveLobby() {
  const me = liveLobby; if (!me) return;
  const ctx = ui.view.getContext('2d'), W = ui.view.width, H = ui.view.height, d = window.devicePixelRatio || 1;
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  if (me.img) {
    const k = Math.min(W / 640, H / 480), w = Math.round(640 * k), h = Math.round(480 * k);
    ctx.imageSmoothingEnabled = k < 1; ctx.drawImage(me.img, 0, 0, 640, 480, Math.round((W - w) / 2), Math.round((H - h) / 2), w, h);
  } else {
    ctx.fillStyle = '#fce05c'; ctx.font = `${Math.round(15 * d)}px Georgia, serif`; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    (me.lines || ['Waiting for the lobby...']).forEach((t, i) => ctx.fillText(t, 20 * d, (20 + 24 * i) * d));
  }
}
async function showLiveLobby(relay, id, src) {
  stopLiveLobby();
  const me = liveLobby = { relay, id, src, img: null, lines: null, timer: 0 };
  try { await ensureGameData(); } catch { /* text only */ }
  const tick = async () => {
    if (liveLobby !== me || src.headReady) return;
    let g = null; try { g = (await listLive(relay)).find(x => x.id === id); } catch { /* again */ }
    if (liveLobby !== me || src.headReady) return;
    if (g && g.state === 'closed') { stopLive(); setStatus('That lobby closed without a game.'); return; }
    if (g) src.waitLonger = true;   // the relay has it (a lobby, or the game starting): wait for it however long
    if (g && g.lobby) {
      const L = liveLobbyModel(st.art || loadScreenArt(() => null), g.lobby);
      me.img = st.art && st.art.lobbyOk ? surfaceCanvas(renderLobby(st.art, L)) : null;
      me.lines = [`Lobby: ${L.mapTitle}${L.mapSize ? ` (${L.mapSize}x${L.mapSize})` : ''}, ${L.mode}`,
        ...L.slots.filter(x => x.kind === 'human').map(x => `${x.name}: ${x.info}, player ${x.k + 1}`), 'the game starts here when the host starts it'];
      setStatus(`Live lobby${g.title ? ' (' + g.title + ')' : ''}: ${(g.players || []).join(', ')}. The game starts here when the host starts it.`);
      drawLiveLobby();
    }
    me.timer = setTimeout(tick, 2000);
  };
  tick();
}
const liveTurns = () => picked.live ? (picked.live.ended ? replayTurnCount(picked.live.bytes) : picked.live.turns) : null;
async function openLive(relay, id) {
  stopLive();
  if (!picked.exe || !picked.dat) { picked.pendingLive = { relay, id }; setStatus('This is a live game: pick the game files first (Warcraft II BNE.exe, War2Dat.mpq).'); return; }
  picked.pendingLive = null;
  setPlaying(false);
  const src = new LiveSource(relay, id);
  src.opening = true;
  picked.live = src; src.onData = () => liveData(src); src.start();
  setStatus(`Live game ${id}: waiting for ${relay}…`);
  showLiveLobby(relay, id, src);   // (a game still in its lobby: shown until it starts)
  try {
    await src.ready();
    stopLiveLobby();
    // what the relay has of the game: is it still being played, and how much is there to download
    const g = await listLive(relay).then(l => l.find(x => x.id === id)).catch(() => null);
    const over = !!g && (g.done || Date.now() - (g.updated || 0) > 600e3);   // ended, or nothing for 10 minutes
    // a game being played starts at its newest turn: all that there is so far has to be here first (a long game is
    // tens of MB). One that is over starts from the beginning, like a replay, while the rest comes in.
    for (let last = 0, t = Date.now(); !over && g && picked.live === src && !src.done && src.len < g.size && Date.now() - t < 15000;) {
      if (src.len > last) { last = src.len; t = Date.now(); }
      setStatus(`Live game: loading ${(src.len / 1e6).toFixed(0)} of ${(g.size / 1e6).toFixed(0)} MB…`);
      await new Promise(ok => setTimeout(ok, 250));
    }
    if (picked.live !== src) return;
    src.opening = false;
    Object.assign(picked, { replay: src.bytes, replayName: `live: ${id}`, listName: null, capture: null, converted: null, camCapture: [], balloons: null });
    await start({ intro: false });
    if (picked.live !== src) return;
    liveData(src);   // (what came in while it was starting)
    if (over || src.done) return;   // (the lobby is up, as for a replay: Play / Start replay)
    // (more has arrived while it was replayed up to there: again, until within a few seconds of the newest turn)
    for (let k = 0; k < 4 && picked.live === src && st.totalTurns - 1 - st.session.turn > (k ? 100 : 0); k++) await seekTo(clampTurn(st.totalTurns - 1));
    if (picked.live === src) setPlaying(true);
  } catch (e) { if (picked.live === src) { stopLive(); reportError(e); } }
}
// new bytes of the live game: the turns, times, who quit and the cameras grow; playback goes on if it waited
// (cameras and voices are rebuilt at most every 5 s; what arrives in between is taken in when that time is up, even if
// nothing more comes: a game without an end marker would keep the boxes of the last rebuild)
let liveCamT = 0, liveCamTimer = 0;
function liveCams(src) {
  const wait = src.done ? 0 : 5000 - (performance.now() - liveCamT);
  if (wait > 0) { if (!liveCamTimer) liveCamTimer = setTimeout(() => { liveCamTimer = 0; if (src === picked.live) liveData(src); }, wait + 20); return; }
  clearTimeout(liveCamTimer); liveCamTimer = 0; liveCamT = performance.now(); refreshCams();
}
function liveData(src) {
  if (src !== picked.live) return;
  if (src.error && !src.running) setStatus(`Live game: ${src.error}`, true);
  if (src.opening || !src.headReady || !st.session || st.loading) return;   // (opening: the session is still the last game's)
  picked.replay = src.bytes;
  st.totalTurns = liveTurns();
  ui.seek.max = Math.max(1, st.totalTurns - 1);
  st.turnTicks = w2rTurnTicks(picked.replay);
  if (st.tracker) st.tracker.scan(picked.replay);
  liveCams(src);
  liveButton();
}
// the LIVE button: red at the newest turn, else how far behind it the view is (click: go there)
function liveButton() {
  const src = picked.live, b = ui.liveBtn;
  if (!src || !st.session) { if (!b.hidden) b.hidden = true; return; }
  b.hidden = false;
  const tt = st.turnTicks, edge = tt && tt.length ? tt[tt.length - 1] : st.session.tick, behind = Math.max(0, (edge - st.session.tick) * st.tickMs);
  const atEdge = !src.done && behind < 4000, txt = src.done ? 'ENDED' : atEdge ? 'LIVE' : `LIVE −${fmtTime(behind)}`;
  if (b._t !== txt) { b._t = txt; b.textContent = txt; }
  b.classList.toggle('edge', atEdge); b.classList.toggle('done', src.done);
  b.title = src.done ? 'The live game has ended: all of it is here' : `A live game${src.readyIn ? ` (shown ${src.readyIn} s late: the relay's delay)` : ''}. Click to go to the newest turn${src.error ? ` · ${src.error}` : ''}`;
}
ui.liveBtn.onclick = async () => {
  if (!st.session || st.busy || !picked.live) return;
  closeScreen();
  const to = clampTurn(st.totalTurns - 1);
  if (to > st.session.turn) await seekTo(to);
  setPlaying(true);
};
// live=<id>[&relay=<url>]: that game, from the given relay or the first that has it
if (urlParams.get('live')) (async () => {
  await autoGame;
  const id = urlParams.get('live'); let relay = urlParams.get('relay') && relayBase(urlParams.get('relay').split(',')[0]);
  if (!relay) { await refreshLive(); relay = (liveGames.find(g => g.id === id) || {}).relay; }
  if (!relay) { setStatus(`Live game ${id}: no relay has it (add &relay=URL to the link).`, true); return; }
  await openLive(relay, id);
})();
refreshLive();
// a shared link: load its replay from the list once the game files and the list are there
if (urlState.get('replay')) (async () => {
  if (urlState.get('pause') !== null || urlState.get('turn') && urlState.get('turn') !== '0') {   // nothing shows before the jump / Play
    $('cover').hidden = false; $('coverPlay').hidden = urlState.get('pause') === null; $('coverPlay').focus(); $('coverText').textContent = 'Loading…';
  }
  await autoGame; await refreshReplayList();
  if (!picked.exe || !picked.dat) { $('cover').hidden = true; setStatus(`This link opens replays/${urlState.get('replay')}: pick the game files first (Warcraft II BNE.exe, War2Dat.mpq).`); return; }
  ui.replayList.value = urlState.get('replay');
  try { await loadFromList(urlState.get('replay')); } catch (e) { reportError(e); }
})();

// ---------------------------------------------------------------- intro / outro screens
let screenCanvas = null;
function showScreen(kind) {
  st.screen = { kind, t0: performance.now(), img: null, key: '' };
  if (kind === 'intro') setPlaying(false);
}
function closeScreen() {
  if (!st.screen) return;
  if (st.screen.kind === 'outro') st.outroClosed = true;
  st.screen = null;
}
const lobbyUp = () => !!(st.screen && st.screen.kind === 'intro');
// the lobby is up exactly while the timeline is at turn 0 (dev: #nointro=1 never shows it)
function maybeLobby() {
  if (st.session && st.session.turn === 0 && st.lobby && !st.screen && !urlParams.get('nointro')) showScreen('intro');
}
function startFromLobby() { closeScreen(); setPlaying(true); }
// the player the end screen is about: the fog-of-war player, else the recording player
const outroPlayer = () => +ui.fog.value >= 0 ? +ui.fog.value : st.session.mem().r8(A.LocalPlayer);
function outroInfo() {
  const m = st.session.mem(), tr = st.tracker;
  let v = outroPlayer();
  if (!tr.players.includes(v)) v = tr.players.includes(m.r8(A.LocalPlayer)) ? m.r8(A.LocalPlayer) : tr.players[0];
  return outroData(st.art, m, st.match, v, tr.players, tr.left, tr.elim, st.tickMs);
}
function updateScreen() {
  const sc = st.screen, now = performance.now(), t = urlParams.get('noanim') ? 99 : (now - sc.t0) / 1000;
  let surf = null, key;
  if (sc.kind === 'intro') {
    key = 'i';
    if (key !== sc.key && st.art.lobbyOk) surf = renderLobby(st.art, st.lobby);
  } else {
    const O = outroInfo();
    key = `o${O.v}:${Math.min(2, t).toFixed(2)}`;
    if (key !== sc.key && st.art.outroOk)
      surf = renderOutro(st.art, O, t, `${O.name}: pick another with "Fog of war"`);
    if (key !== sc.key) sc.info = O;
  }
  if (key !== sc.key) {
    sc.key = key;
    if (surf) {
      screenCanvas = screenCanvas || createCanvas(640, 480);
      const ctx = screenCanvas.getContext('2d'), id = ctx.createImageData(640, 480);
      id.data.set(surf.data); ctx.putImageData(id, 0, 0); sc.img = screenCanvas;
    } else sc.img = null;
  }
  return true;
}
// Plain text when the MPQ lacks the menu art.
function screenFallbackLines() {
  const sc = st.screen;
  if (sc.kind === 'intro') {
    const L = st.lobby;
    return [`${L.scenarioKind}: ${L.mapTitle} (${L.mapSize}x${L.mapSize}), ${L.mode}, speed ${L.speed}`,
      `Resources ${L.options.resources} · Units ${L.options.units} · Fog ${L.options.fog} · Tileset ${L.options.tileset} · Location ${L.options.location}`,
      ...L.slots.filter(x => x.kind === 'human' || (x.kind === 'computer' && x.inGame)).map(x => `${x.name}: ${x.lobbyRace}, player ${x.p + 1}${x.host ? ' (host)' : ''}`),
      'press Play to start'];
  }
  const O = sc.info;
  return [`${O.name}: ${O.title} ${O.sub}`, `Rank ${O.rank} · Score ${O.score}`,
    ...O.rows.map(r => `${r.label}: units ${r.stats.units}, buildings ${r.stats.bldgs}, gold ${r.stats.gold}, lumber ${r.stats.lumber}, oil ${r.stats.oil}, kills ${r.stats.kills}, razings ${r.stats.razed}`)];
}
function drawScreen(ctx, W, H) {
  ctx.fillStyle = 'rgba(0,0,0,0.85)'; ctx.fillRect(0, 0, W, H);
  if (st.screen.img) {
    // between the top bar and a floating timeline when they show, so neither covers the screen (its Start button)
    const d = window.devicePixelRatio || 1, wr = ui.wrap.getBoundingClientRect(), vis = el => !el.hidden && getComputedStyle(el).opacity > 0.5 && el.offsetHeight;
    const top = !narrow.matches && vis(ui.bar) ? Math.max(0, (ui.bar.getBoundingClientRect().bottom - wr.top + 8) * d) : 0;
    const cr = ui.controls.getBoundingClientRect(), bot = !narrow.matches && vis(ui.controls) && cr.top < wr.bottom ? Math.max(0, (wr.bottom - cr.top + 8) * d) : 0;
    const AH = Math.max(H / 2, H - top - bot), k = Math.min(W / 640, AH / 480), w = Math.round(640 * k), h = Math.round(480 * k);
    const x = Math.round((W - w) / 2), y = Math.round(top + (AH - h) / 2);
    ctx.imageSmoothingEnabled = k < 1;
    ctx.drawImage(st.screen.img, 0, 0, 640, 480, x, y, w, h);
    st.screen.rect = { x, y, k };
    return;
  }
  const d = window.devicePixelRatio || 1, lines = screenFallbackLines();
  ctx.fillStyle = '#fce05c'; ctx.font = `${Math.round(15 * d)}px Georgia, serif`; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  lines.forEach((t, i) => ctx.fillText(t, 20 * d, (20 + 24 * i) * d));
}

async function boot() {
  let pud = null;
  const rules = !picked.converted && ui.rules.value !== 'auto' ? +ui.rules.value : null;   // null: as converted / the .w2r says
  const source = picked.live ? (src => () => src.bytes)(picked.live) : undefined;   // live: turns are fed as they arrive
  const probe = await SimSession.boot({ module: st.module, exe: picked.exe, files: st.files, replay: picked.replay, pud: null, rules, source }).catch(e => e);
  if (!(probe instanceof Error)) { attach(probe); return; }
  if (!/custom map/.test(probe.message)) throw probe;
  const want = /custom map (.*)$/.exec(probe.message)[1].replace(/^.*[\\/]/, '').toLowerCase();
  pud = picked.puds.get(want) || (await fetchMap(want))?.[1] || [...picked.puds.values()][0];
  if (!pud) throw new Error(`This replay uses the custom map “${want}”: add that .pud file, or put it in the viewer's maps/ folder.`);
  attach(await SimSession.boot({ module: st.module, exe: picked.exe, files: st.files, replay: picked.replay, pud, rules, source }));
}
function attach(s) {
  st.session = s;
  if (!st.dumpBase) st.dumpBase = s.pageHashes();   // a fresh boot: what the dumps are told apart from
  st.dumpMin = 0;
  if (st.tracker) st.tracker.reset(s.mem());
  st.fog = new FogTracker(s.mem().r16(A.MapSize));
  st.fog.update(s.mem());
  if (st.renderer) st.renderer.terrain = null;   // new arena: full terrain refresh
  const m = s.mem();   // player view: per-player UI state restarts with the game (rebuilt while fast-forwarding)
  st.pv.ui = new UiVoices({ seed: m.r32(0x4d40a0), ext: !!m.r32(A.Extended), tileset: m.r8(A.Tileset) });
  st.pv.messages = []; st.pv.cam.reset(); st.pv.lastTick = -1;
  st.stepClock = null;
}

const createCanvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
// What audio.js needs: arena, viewed player (fog selector, -1 = all), the visible tiles, whether sound is on now.
function audioEnv() {
  const v = st.view, pv = st.pv.on;
  const player = pv ? pvPlayer() : +ui.fog.value;
  // ownUi: the watched player's own voices / notices come from playerview.js UiVoices (every player has them);
  // with fog "all" the recording machine's own ones play (the sim's hook events)
  return { m: st.session.mem(), player, playing: st.playing, pview: pv, ownUi: pv || player >= 0,
    view: pv ? { x: st.pv.cam.x / 32, y: st.pv.cam.y / 32, w: MAP_RECT.w / 32, h: MAP_RECT.h / 32 }
      : { x: v.x / 32, y: v.y / 32, w: ui.view.width / v.scale / 32, h: ui.view.height / v.scale / 32 },
    enabled: !st.busy && st.speed > 0 && st.speed <= 2 };
}
// The player view's UI emulation runs for every player all the time (its state must not depend on what was viewed).
function pvHandle(ev) {
  const s = st.session, m = s.mem();
  if (!st.pv.ui) return;
  const out = st.pv.ui.handle(ev, m, st.tickMs, m.r8(A.LocalPlayer), st.pv.names);
  if (out.messages.length) { st.pv.messages.push(...out.messages); if (st.pv.messages.length > 300) st.pv.messages.splice(0, st.pv.messages.length - 200); }
  const env = audioEnv();
  if (!env.ownUi || !env.enabled) return;
  const p = env.player;   // free view: notices always, select / acknowledge voices with the "voices" box
  for (const x of out.sounds) if (x.player === p && (env.pview || x.kind === 'notify' || audio.settings.voices)) audio.playUi(m.r8(A.PlayerRace + p), x.id);
}

function stepTurn() {
  const s = st.session;
  if (s.ended) return false;
  const r = s.step();
  st.liveWait = r === -2; if (st.liveWait) return false;   // live: the next turn has not arrived yet
  st.fog.update(s.mem());
  st.tracker.after(s.mem(), s.turn - 1, s.tick);
  if (s.ended && st.cam.tracks.size) st.tracker.afterEnd(s.tick, new Map([...st.cam.tracks].map(([p, tr]) => [p, tr.endTick])));
  const ev = s.drainHooks();
  countKills(s, ev);
  mstats.turn(s.mem(), s.turn - 1, s.tick, ev, st.tickMs);
  audio.handle(ev, audioEnv());
  pvHandle(ev);
  if (r >= 1 && r <= 3) {
    if (s.fromDump) { console.warn('restored state dump diverged: dumps dropped'); st.dumps.clear(); }   // seekTo starts over
    else setStatus(`Replay diverged at turn ${s.turn - 1} (status ${r}): the recording does not match this game data.`, true);
  }
  maybeDump(s);
  return !s.ended;
}

async function seekTo(turn, progress = null) {
  if (st.busy) return;
  st.busy = true; st.busyT0 = performance.now(); document.body.classList.add('seeking');
  const wasPlaying = st.playing; setPlaying(false);
  try {
    st.seekGoal = { turn, from: st.session.turn };
    // a dump at or before the target, past where we are (or anywhere before it when going back), saves the turns to it
    const d = [...st.dumps.values()].filter(x => x.turn <= turn).sort((a, b) => b.turn - a.turn)[0];
    if (d && (turn < st.session.turn || d.turn > st.session.turn)) await restoreDump(d);
    else if (turn < st.session.turn) await boot();
    st.seekGoal.from = st.session.turn;
    if (st.screen) st.screen = null;              // a seek hides the lobby / closes the outro (shown again at the end)
    st.outroClosed = false;
    if (turn === 0) { st.busy = false; maybeLobby(); return; }
    let t0 = performance.now();
    while (st.session.turn < turn && !st.session.ended && !st.liveWait) {
      for (let k = 0; k < 500 && st.session.turn < turn && stepTurn(); k++);
      if (st.session.mismatch && st.session.fromDump) { await boot(); st.seekGoal.from = 0; continue; }   // a bad dump: from the start
      if (performance.now() - t0 > 30) { updateClock(); if (progress) progress(st.session.turn / turn); await new Promise(r => setTimeout(r, 0)); t0 = performance.now(); }
    }
  } catch (e) { setStatus(e.message, true); }
  finally { st.busy = false; st.seekGoal = null; document.body.classList.remove('seeking'); ui.busy.hidden = true; }
  if (wasPlaying) setPlaying(true);
}

// ---- state dumps: one per minute of game time, so seeking back (or forward past one) does not replay the game from
// the start: every 5th minute's kept (for the replay; a few MB each), of the others the last five made. A dump is the sim's changed memory pages (sim.js dump) plus what the viewer
// accumulated from the turns: fog ever seen, the match tracker, kills, the player view's voice state and messages.
function cloneDeep(o) {   // plain data, keeping class prototypes (UiVoices, LocalRng)
  if (o === null || typeof o !== 'object') return o;
  if (Array.isArray(o)) return o.map(cloneDeep);
  if (ArrayBuffer.isView(o)) return o.slice();
  if (o instanceof Map) return new Map([...o].map(([k, v]) => [k, cloneDeep(v)]));
  if (o instanceof Set) return new Set(o);
  const c = Object.create(Object.getPrototypeOf(o));
  for (const k of Object.keys(o)) c[k] = cloneDeep(o[k]);
  return c;
}
function viewerState() {
  const t = st.tracker;
  return { fog: st.fog.bits.slice(), tracker: t && t.left ? { left: new Map(t.left), elim: new Map(t.elim), types: [...t.types], res: [...t.res] } : null,
    kills: { by: new Map(kills.by), razed: new Map(kills.razed) }, pvui: cloneDeep(st.pv.ui), msgs: st.pv.messages.slice() };
}
function maybeDump(s) {
  if (!st.dumpBase || s.ended || s.mismatch) return;
  const min = Math.floor(s.tick * st.tickMs / 60000);
  if (min === st.dumpMin) return;
  st.dumpMin = min;
  if (min < 1 || st.dumps.has(min)) return;
  const keep = min % 5 === 0, g = st.seekGoal;   // seeking: of the others only the last five minutes before the target
  if (!keep && g && (tickAtTurn(g.turn) - s.tick) * st.tickMs > 5 * 60000) return;
  if (kills.session !== s) countKills(s, []);
  st.dumps.set(min, { min, turn: s.turn, sim: s.dump(st.dumpBase), view: viewerState() });
  const others = [...st.dumps.keys()].filter(k => k % 5);   // in the order made
  for (const k of others.slice(0, Math.max(0, others.length - 5))) st.dumps.delete(k);
}
async function restoreDump(d) {
  await boot();
  st.session.restore(d.sim);
  const v = d.view, t = st.tracker;
  st.fog.bits.set(v.fog);
  if (t && v.tracker) Object.assign(t, { left: new Map(v.tracker.left), elim: new Map(v.tracker.elim), types: [...v.tracker.types], res: [...v.tracker.res] });
  kills.session = st.session; kills.by = new Map(v.kills.by); kills.razed = new Map(v.kills.razed);
  st.pv.ui = cloneDeep(v.pvui); st.pv.messages = v.msgs.slice();
  st.dumpMin = d.min;
}
// game time <-> turns (seek bar = turns done): the replay's tick after each turn, else about 2 ticks a turn
const tickAtTurn = n => n <= 0 ? 0 : st.turnTicks ? st.turnTicks[Math.min(n, st.turnTicks.length) - 1] : 2 * n;
function turnAtTick(t) {   // the fewest turns that reach tick t
  if (t <= 0) return 0;
  const tt = st.turnTicks; if (!tt) return Math.round(t / 2);
  let lo = 0, hi = tt.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (tt[mid] >= t) hi = mid; else lo = mid + 1; }
  return lo + 1;
}
const clampTurn = n => Math.max(0, Math.min(st.totalTurns - 1, n));

// ---------------------------------------------------------------- playback loop
function setPlaying(on) { if (!on) st.pauseAtTick = null; st.playing = !!(on && st.session && !st.session.ended); ui.play.firstElementChild.firstElementChild.setAttribute('href', st.playing ? '#i-pause' : '#i-play'); ui.play.setAttribute('aria-label', st.playing ? 'Pause' : 'Play'); document.body.classList.toggle('playing', st.playing); st.budget = 0; wake(); }
function playPressed() {
  if (lobbyUp()) { startFromLobby(); return; }
  closeScreen();
  if (st.session && st.session.ended) { seekTo(0); return; }   // Play at the end restarts: back to the lobby
  setPlaying(!st.playing);
}
function stepPressed() { closeScreen(); setPlaying(false); stepTurn(); }
ui.play.onclick = playPressed;
ui.step.onclick = stepPressed;
$('back10').onclick = () => skipBy(-10);
$('fwd10').onclick = () => skipBy(10);
$('back60').onclick = () => skipBy(-60);
$('fwd60').onclick = () => skipBy(60);
// skip secs of game time (arrow keys, Shift + arrows, the -10s / +10s / -1m / +1m buttons)
function skipBy(secs) {
  if (!st.session || st.busy || lobbyUp() && secs < 0) return;
  const target = clampTurn(turnAtTick(st.session.tick + secs * 1000 / st.tickMs));
  ui.seek.value = target; seekTo(target);
}
ui.speed.onchange = () => { st.speed = +ui.speed.value; st.budget = 0; };
ui.seek.onchange = () => { seekTip.hidden = true; seekTo(+ui.seek.value); };
// the game time at the thumb while dragging, at the pointer while hovering
const seekTip = $('seekTip');
function showSeekTip(turn) {
  if (!st.session) return;
  const r = ui.seek.getBoundingClientRect(), max = +ui.seek.max || 1, th = 14;
  turn = Math.max(0, Math.min(max, turn));
  seekTip.textContent = fmtTime(tickAtTurn(turn) * st.tickMs);
  seekTip.style.left = `${th / 2 + (r.width - th) * turn / max}px`;
  seekTip.hidden = false;
}
ui.seek.addEventListener('input', () => showSeekTip(+ui.seek.value));
ui.seek.addEventListener('pointermove', e => {
  if (e.buttons || e.pointerType === 'touch') return;
  const r = ui.seek.getBoundingClientRect();
  showSeekTip(Math.round((e.clientX - r.left - 7) / Math.max(1, r.width - 14) * (+ui.seek.max || 1)));
});
ui.seek.addEventListener('pointerleave', () => { seekTip.hidden = true; });
ui.seek.addEventListener('pointerup', () => { seekTip.hidden = true; });
// go to a time: click the clock (or G), type h:mm:ss / m:ss / minutes, Enter
const timeIn = $('timeIn');
function parseClock(v) {
  v = v.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return +v * 60000;   // a bare number: minutes
  if (!/^\d+(:\d{1,2}){1,2}(\.\d+)?$/.test(v)) return NaN;
  return v.split(':').reduce((a, p) => a * 60 + +p, 0) * 1000;
}
function openTimeInput() {
  if (!st.session || st.busy) return;
  timeIn.value = fmtTime(st.session.tick * st.tickMs); timeIn.classList.remove('bad');
  ui.clock.hidden = true; timeIn.hidden = false; timeIn.focus(); timeIn.select();
}
function closeTimeInput() { if (timeIn.hidden) return; timeIn.hidden = true; ui.clock.hidden = false; }
ui.clock.onclick = openTimeInput;
ui.clock.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); openTimeInput(); } };
timeIn.oninput = () => timeIn.classList.remove('bad');
timeIn.onblur = closeTimeInput;
timeIn.onkeydown = e => {
  if (e.key === 'Escape') { e.preventDefault(); closeTimeInput(); return; }
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const ms = parseClock(timeIn.value);
  if (!Number.isFinite(ms)) { timeIn.classList.add('bad'); return; }
  closeTimeInput();
  const target = clampTurn(turnAtTick(ms / st.tickMs));
  ui.seek.value = target; seekTo(target);
};
// the map's fog: the watched player's, unless F hid it
const watched = () => +ui.fog.value;
function applyFog() { st.renderer.fogPlayer = st.noFog ? -1 : watched(); updateWatchButtons(); }
ui.fog.onchange = () => {
  if (st.pv.on && +ui.fog.value < 0) ui.fog.value = String(pvPlayer());   // the player view always has a player
  applyFog(); st.pv.cam.reset(); st.pv.camRec = true; st.pv.frame && (st.pv.frame.shown = null); drawWave(); vuUpdate();
  if (st.screen && st.screen.kind === 'outro') st.screen.t0 = performance.now();
};
// ---- player view on / off
function pvPlayer() {
  const v = +ui.fog.value;
  return v >= 0 ? v : st.session ? st.session.mem().r8(A.LocalPlayer) : 0;
}
function setPlayerView(on) {
  on = !!(on && st.pv.frame);
  // the free view (camera and fog choice) is remembered while the player view is on and restored when it goes off
  if (on && !st.pv.on && st.session) st.freeCam = { ...(st.viewWant || viewCentre()), scale: st.view.scale, fog: ui.fog.value };
  const restore = !on && st.pv.on && st.freeCam;
  st.pv.on = on; ui.pview.checked = on;
  document.body.classList.toggle('pview', on);
  (on ? ui.pvSlot : ui.viewRow).prepend(ui.viewOpts);   // keep the selector + toggle reachable
  placeInspect();
  if (on) {
    if (+ui.fog.value < 0) { ui.fog.value = String(pvPlayer()); }
    applyFog();
    st.pv.cam.reset(); if (st.pv.frame) st.pv.frame.shown = null;
  }
  updateWatchButtons();
  if (restore) {
    st.view.scale = st.freeCam.scale; centreOn(st.freeCam.x, st.freeCam.y);
    if ([...ui.fog.options].some(o => o.value === st.freeCam.fog)) { ui.fog.value = st.freeCam.fog; applyFog(); }
  }  drawWave();
}
// The inspect card floats over the map, out of the players panel; on an upright phone it goes into the players sheet (the side panel is below the fold), and in the player view,
// whose 4:3 screen is short, the side panel stays below it and holds the card.
const narrow = matchMedia('(max-width: 760px) and (min-height: 501px)');               // phone upright (viewer.css "P")
const lsPhone = matchMedia('(max-height: 500px) and (orientation: landscape)');        // phone on its side ("L")
const phone = () => narrow.matches || lsPhone.matches;
function placeInspect() {
  const float = !narrow.matches;   // a card over the map; upright phones: in the players sheet (a tapped unit opens it)
  if (float) ui.wrap.append(ui.inspect); else $('players').before(ui.inspect);
  ui.inspect.classList.toggle('float', float);
}
narrow.addEventListener('change', placeInspect);
placeInspect();
function pvFollow() { st.pv.cam.follow = true; st.pv.camRec = true; updateWatchButtons(); }
function pvRelease() { st.pv.cam.follow = false; st.pv.camRec = false; updateWatchButtons(); }
const pvRecTrack = () => camOn() && st.session ? st.cam.tracks.get(pvPlayer()) : null;
const pvFollowing = () => st.pv.cam.follow && (st.pv.camRec || !pvRecTrack());
const following = () => st.pv.on ? pvFollowing() : st.free.follow;
function freeRelease() { if (st.free.follow) { st.free.follow = false; updateWatchButtons(); } }
// F / L: hide the watched player's fog, follow its camera (nothing to do with fog "all")
function toggleFog() { if (watched() < 0) return; st.noFog = !st.noFog; applyFog(); }
function toggleFollow() {
  if (watched() < 0) return;
  if (st.pv.on) { if (pvFollowing()) pvRelease(); else pvFollow(); return; }
  st.free.follow = !st.free.follow; updateWatchButtons();
}
function updateWatchButtons() {
  const has = watched() >= 0, f = following();
  ui.fogBtn.hidden = ui.follow.hidden = !has;
  ui.fogBtn.classList.toggle('on', !st.noFog); ui.follow.classList.toggle('on', f);
  ui.fogBtn.setAttribute('aria-pressed', String(!st.noFog)); ui.follow.setAttribute('aria-pressed', String(f));
}
// Free view following the watched player: its recorded viewport, else its selection (playerview.js PlayerCamera)
function freeFollowStep(m, dt) {
  const p = watched(), tr = camOn() ? st.cam.tracks.get(p) : null, c = tr && camAt(tr, camTime(), st.tickMs);
  if (c) { const g = trackGeometry(tr); centreOn(c.vx * 32 + g.tilesW * 16, c.vy * 32 + g.tilesH * 16); return; }
  const v = st.view, w = ui.view.width / v.scale, h = ui.view.height / v.scale, fc = st.free.cam;
  fc.player = p; fc.placed = true; fc.follow = true; fc.x = v.x; fc.y = v.y;   // from where the view is now
  const t = fc.target(m, p, w, h); if (!t) return;
  const k = dt <= 0 ? 1 : 1 - Math.exp(-dt / 120), want = viewCentre();
  centreOn(want.x + (t.x - want.x) * k, want.y + (t.y - want.y) * k);
}
ui.pview.onchange = () => setPlayerView(ui.pview.checked);
ui.follow.onclick = toggleFollow;
ui.fogBtn.onclick = toggleFog;
ui.hp.onchange = () => { st.renderer.showHp = ui.hp.checked; };
ui.mics.checked = audio.settings.mics !== false; ui.micVol.value = audio.settings.micVolume ?? 100;
ui.mics.onchange = () => { audio.settings.mics = ui.mics.checked; audio.save(); if (!ui.mics.checked) mic.stopAll(); };
ui.micVol.oninput = () => { audio.settings.micVolume = +ui.micVol.value; audio.save(); };
ui.micLink.checked = audio.settings.micLink !== false;
ui.micLink.onchange = () => { audio.settings.micLink = ui.micLink.checked; audio.save(); micFocus(); if (st.session) drawPlayers(st.session.mem()); };
// "follows view": only the watched player's microphone (none with fog "all": then the picked ones)
function micFocus() { mic.focus = ui.micLink.checked && st.session && watched() >= 0 ? watched() : -1; }
ui.camShow.onchange = () => { st.pv.camRec = true; };
window.addEventListener('keydown', e => {
  if (!$('cover').hidden) {   // a shared link's cover: only Play (space / enter)
    if ((e.key === ' ' || e.key === 'Enter') && !$('coverPlay').hidden) { e.preventDefault(); $('coverPlay').click(); }
    return;
  }
  if (!st.session || e.target.tagName === 'INPUT' && e.target.type !== 'range') return;
  if (e.key === ' ') { e.preventDefault(); playPressed(); }
  else if (!e.ctrlKey && !e.metaKey && !e.altKey && HUD_KEYS[e.key.toLowerCase()]) HUD_KEYS[e.key.toLowerCase()]();
  else if (e.key === 'Escape' && document.body.classList.contains('setOpen')) setSettingsOpen(false);
  else if (e.key === 'Escape' && !sw.el.hidden) setStats(false);
  else if (e.key === 'Escape' && st.inspect) { st.inspect = null; drawInspect(st.session.mem()); }
  else if (e.key === '.') stepPressed();
  else if ((e.key === 'g' || e.key === 'G') && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); openTimeInput(); }
  else if ((e.key === 'p' || e.key === 'P') && !e.ctrlKey && !e.metaKey && !lobbyUp()) setPlayerView(!st.pv.on);
  else if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey && !lobbyUp()) toggleFog();
  else if ((e.key === 'l' || e.key === 'L') && !e.ctrlKey && !e.metaKey && !lobbyUp()) toggleFollow();
  else if ((e.key === 'h' || e.key === 'H') && !e.ctrlKey && !e.metaKey) { ui.hp.checked = !ui.hp.checked; ui.hp.onchange(); }
  else if ((e.key === 'r' || e.key === 'R') && !e.ctrlKey && !e.metaKey && !$('vuBox').hidden) {   // the Kmečometar
    const v = $('vuShow'); v.checked = !v.checked; v.dispatchEvent(new Event('change')); toast(v.checked ? 'Kmečometar shown' : 'Kmečometar hidden');
  }
  else if ((e.key === 'c' || e.key === 'C') && !e.ctrlKey && !e.metaKey && st.cam.tracks.size) { ui.camShow.checked = !ui.camShow.checked; ui.camShow.onchange(); toast(ui.camShow.checked ? 'Cameras shown' : 'Cameras hidden'); }
  else if ((e.key === 'i' || e.key === 'I') && !e.ctrlKey && !e.metaKey && !ui.inputBox.hidden) { ui.inputShow.checked = !ui.inputShow.checked; toast(ui.inputShow.checked ? 'Input shown (player view)' : 'Input hidden'); }
  else if (e.key >= '1' && e.key <= '8' && !e.ctrlKey && !e.metaKey && !e.altKey) {   // view player 1..8 (if in the game)
    const v = String(+e.key - 1);
    if ([...ui.fog.options].some(o => o.value === v)) { ui.fog.value = v; ui.fog.onchange(); }
  }
  else if (e.key === '9' && !e.ctrlKey && !e.metaKey && !e.altKey) {                 // no fog (the player view is always fogged)
    if (st.pv.on) setPlayerView(false);
    ui.fog.value = '-1'; ui.fog.onchange();
  }
  else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.ctrlKey && !e.metaKey && !e.altKey) {   // skip 10 s
    e.preventDefault(); skipBy((e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 60 : 10));
  }
  else if (st.screen && st.screen.kind === 'outro' && !e.ctrlKey && !e.metaKey && !e.altKey && e.key !== 'Shift' && e.target.tagName !== 'SELECT') { e.preventDefault(); closeScreen(); }
});

function frame(t) {
  requestAnimationFrame(frame);
  if (liveLobby) return;   // a live lobby is up (drawLiveLobby), not the previous game
  if (!st.session || st.loading) return;
  document.body.classList.toggle('screenUp', !!st.screen);   // lobby / end screen: the floating panels step aside
  if (st.busy) { st.lastT = 0; drawBusy(); return; }   // seeking: no map, a running indicator
  if (!sw.el.hidden && t - sw.last > 500) { sw.last = t; drawStats(); }
  const dt = st.lastT ? Math.min(250, t - st.lastT) : 0; st.lastT = t;
  if (st.screen && st.screen.kind === 'intro') { st.budget = 0; }
  else if (st.playing && !st.busy) {
    const t0 = performance.now(), tick0 = st.session.tick, g0 = st.session.mem().r32(A.TickCount);
    if (st.speed === 0) { while (performance.now() - t0 < 12 && stepTurn()); }
    else {
      st.budget += dt * st.speed / st.tickMs;   // ticks we owe
      while (st.budget > 0 && performance.now() - t0 < 30) {
        const before = st.session.tick;
        if (!stepTurn()) break;
        st.budget -= Math.max(1, st.session.tick - before);
      }
      if (st.budget > 50) st.budget = 50;
    }
    // palette cycling runs on game time: wall clock x speed (max speed: the ticks played), frozen when paused
    st.renderer.advancePalette(st.speed === 0 ? (st.session.tick - tick0) * st.tickMs : dt * st.speed, st.session.mem());
    if (st.session.tick !== tick0) st.stepClock = { from: g0, t: t0 };
    if (st.session.ended) setPlaying(false);
    autoPause();
  }
  if (st.session.ended && !st.busy && !st.screen && !st.outroClosed && st.tracker && st.match) showScreen('outro');
  micFocus();
  mic.frame({ t: camTime(), active: st.playing && st.speed === 1 && !st.busy && !st.screen });
  drawTalkers();
  draw();
  drawBalloons();
}

function drawBusy() {
  if (performance.now() - st.busyT0 < 150) return;   // short skips: no flash
  const el = ui.busy, s = st.session, g = st.seekGoal;
  if (el.hidden) el.hidden = false;
  const goal = g ? g.turn : s.turn, from = g ? g.from : 0, f = goal > from ? Math.max(0, Math.min(1, (s.turn - from) / (goal - from))) : 1;
  const txt = `${fmtTime(s.tick * st.tickMs)} → ${fmtTime(tickAtTurn(goal) * st.tickMs)}`;
  if (el._t !== txt) { el._t = txt; el.querySelector('span').textContent = txt; }
  el.querySelector('b > i').style.width = `${(100 * f).toFixed(1)}%`;
  updateClock();
}
function fmtTime(ms) { const s = Math.floor(ms / 1000); return `${Math.floor(s / 3600) ? Math.floor(s / 3600) + ':' : ''}${String(Math.floor(s / 60) % 60).padStart(Math.floor(s / 3600) ? 2 : 1, '0')}:${String(s % 60).padStart(2, '0')}`; }
function updateClock() {
  const s = st.session;
  const html = `<b>${fmtTime(s.tick * st.tickMs)}</b>turn ${Math.max(0, s.turn - 1)}/${st.totalTurns - 1} · tick ${s.tick}${s.ended ? ' · end' : ''}`;
  if (html !== ui.clock._html) ui.clock.innerHTML = ui.clock._html = html;
  if (document.activeElement !== ui.seek) ui.seek.value = s.turn;
  seekFill();
  liveButton();
  drawWave(); vuUpdate();
}

// ---------------------------------------------------------------- view
function resize() {
  const r = ui.wrap.getBoundingClientRect(), d = window.devicePixelRatio || 1;
  const c = st.session && (st.viewWant || viewCentre());
  ui.view.width = Math.round(r.width * d); ui.view.height = Math.round(r.height * d);
  if (c) centreOn(c.x, c.y);
  if (liveLobby) drawLiveLobby();   // keep the intended centre (not the edge-clamped one) when the canvas changes size
}
// Free (non-player-view) camera centre in map pixels.
const viewCentre = () => ({ x: st.view.x + ui.view.width / st.view.scale / 2, y: st.view.y + ui.view.height / st.view.scale / 2 });
new ResizeObserver(resize).observe(ui.wrap);
const mapPx = () => 32 * st.session.mem().r16(A.MapSize);
// the smallest zoom: the map at least as big as the window's smaller side (it fills that side; the longer one may show
// the background beside it)
const minScale = () => { const M = st.session ? mapPx() : 0; return M ? Math.min(ui.view.width, ui.view.height) / M : 0.1; };
function clampView() {
  const v = st.view, mn = minScale();
  if (v.scale < mn) {   // (a window made bigger, a remembered zoom): as far out as allowed, about the same centre
    const cx = v.x + ui.view.width / v.scale / 2, cy = v.y + ui.view.height / v.scale / 2;
    v.scale = mn; v.x = cx - ui.view.width / mn / 2; v.y = cy - ui.view.height / mn / 2;
  }
  const W = ui.view.width / v.scale, H = ui.view.height / v.scale, M = mapPx();
  v.x = W >= M ? (M - W) / 2 : Math.max(0, Math.min(M - W, v.x));
  v.y = H >= M ? (M - H) / 2 : Math.max(0, Math.min(M - H, v.y));
}
function centreOn(px, py) { st.viewWant = { x: px, y: py }; const v = st.view; v.x = px - ui.view.width / v.scale / 2; v.y = py - ui.view.height / v.scale / 2; clampView(); }
function centreOnLocal() {
  const m = st.session.mem(), lp = m.r8(A.LocalPlayer), us = readUnits(m).filter(u => u.owner === lp);
  const u = us.find(u => u.tflags & 0x20) || us[0];
  st.view.scale = window.devicePixelRatio || 1;
  if (u) centreOn(u.x + 16 * u.w, u.y + 16 * u.h); else centreOn(mapPx() / 2, mapPx() / 2);
}
let drag = null;
// touch: two fingers pinch-zoom the free view; a finger moving less than this is still a tap
const pointers = new Map(), slop = e => e.pointerType === 'touch' ? 10 : 4;
let pinch = null;
function pinchStart() {
  const [a, b] = [...pointers.values()], r = ui.view.getBoundingClientRect(), d = window.devicePixelRatio || 1;
  const mx = ((a.x + b.x) / 2 - r.left) * d, my = ((a.y + b.y) / 2 - r.top) * d, v = st.view;
  freeRelease();
  pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, scale: v.scale, wx: v.x + mx / v.scale, wy: v.y + my / v.scale };
  drag = null; ui.view.classList.remove('drag');
}
function pinchMove() {
  const [a, b] = [...pointers.values()], r = ui.view.getBoundingClientRect(), d = window.devicePixelRatio || 1, v = st.view;
  const mx = ((a.x + b.x) / 2 - r.left) * d, my = ((a.y + b.y) / 2 - r.top) * d;
  v.scale = Math.max(minScale(), Math.min(8, pinch.scale * Math.hypot(a.x - b.x, a.y - b.y) / pinch.dist));
  v.x = pinch.wx - mx / v.scale; v.y = pinch.wy - my / v.scale; clampView(); st.viewWant = viewCentre();
}
ui.view.addEventListener('pointerdown', e => {
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 2 && st.session && !st.pv.on && !st.screen) { pinchStart(); return; }
  if (pointers.size > 1 || pinch) return;
  if (lobbyUp()) {   // only its "Start replay" button does something
    const r = ui.view.getBoundingClientRect(), d = window.devicePixelRatio || 1, q = st.screen.rect, b = st.lobbyBtn;
    if (q && b) {
      const x = ((e.clientX - r.left) * d - q.x) / q.k, y = ((e.clientY - r.top) * d - q.y) / q.k;
      if (x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h) startFromLobby();
    }
    return;
  }
  if (st.screen) {   // the end screen: its "Stats" button opens the stats window, any other click closes it
    const r = ui.view.getBoundingClientRect(), d = window.devicePixelRatio || 1, q = st.screen.rect, b = st.screen.info && st.art.outroOk && outroStatsButton(st.art, st.screen.info);
    const x = q && ((e.clientX - r.left) * d - q.x) / q.k, y = q && ((e.clientY - r.top) * d - q.y) / q.k;
    const stats = b && q && x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h;
    closeScreen();
    if (stats) setStats(true);
    return;
  }
  if (st.pv.on) { pvPointerDown(e); return; }
  drag = { x: e.clientX, y: e.clientY, vx: st.view.x, vy: st.view.y, moved: false }; ui.view.setPointerCapture(e.pointerId); ui.view.classList.add('drag'); });
// player view: frame coordinates of a pointer event (the 640x480 screen is scaled into the canvas)
function pvPoint(e) {
  const r = ui.view.getBoundingClientRect(), d = window.devicePixelRatio || 1, q = st.pv.rect;
  if (!q) return null;
  return { x: ((e.clientX - r.left) * d - q.x) / q.k, y: ((e.clientY - r.top) * d - q.y) / q.k };
}
const inRect = (pt, R) => pt && pt.x >= R.x && pt.y >= R.y && pt.x < R.x + R.w && pt.y < R.y + R.h;
function pvMini(pt) {
  const M = mapPx(), c = st.pv.cam;
  c.follow = false; st.pv.camRec = false; updateWatchButtons();
  c.centreOn(st.session.mem(), (pt.x - MINI_RECT.x) / MINI_RECT.w * M, (pt.y - MINI_RECT.y) / MINI_RECT.h * M);
}
function pvPointerDown(e) {
  const pt = pvPoint(e);
  if (inRect(pt, MINI_RECT)) { drag = { mini: true }; ui.view.setPointerCapture(e.pointerId); pvMini(pt); return; }
  if (!inRect(pt, MAP_RECT)) return;
  drag = { pv: true, x: e.clientX, y: e.clientY, vx: st.pv.cam.x, vy: st.pv.cam.y, moved: false };
  ui.view.setPointerCapture(e.pointerId); ui.view.classList.add('drag');
}
ui.view.addEventListener('pointermove', e => {
  if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch) { if (pointers.size === 2) pinchMove(); return; }
  if (!drag || !st.session) return;
  const d = window.devicePixelRatio || 1;
  if (drag.mini) { pvMini(pvPoint(e)); return; }
  if (drag.pv) {   // dragging the map releases the camera
    const k = st.pv.rect ? st.pv.rect.k : 1, dx = (e.clientX - drag.x) * d / k, dy = (e.clientY - drag.y) * d / k;
    if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < slop(e)) return;
    drag.moved = true; pvRelease();
    st.pv.cam.x = drag.vx - dx; st.pv.cam.y = drag.vy - dy; st.pv.cam.clamp(st.session.mem());
    return;
  }
  if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < slop(e)) return;
  drag.moved = true; freeRelease();
  st.view.x = drag.vx - (e.clientX - drag.x) * d / st.view.scale; st.view.y = drag.vy - (e.clientY - drag.y) * d / st.view.scale; clampView(); st.viewWant = viewCentre();
});
function pointerGone(e) {
  pointers.delete(e.pointerId);
  if (pinch && !pointers.size) pinch = null;   // after a pinch, lifting the fingers is not a tap
}
ui.view.addEventListener('pointercancel', e => { pointerGone(e); drag = null; ui.view.classList.remove('drag'); });
ui.view.addEventListener('pointerup', e => {
  const pinched = !!pinch; pointerGone(e);
  if (pinched) return;
  const was = drag; drag = null; ui.view.classList.remove('drag');
  if (!was || was.moved || was.mini || !st.session) return;
  const r = ui.view.getBoundingClientRect(), d = window.devicePixelRatio || 1;
  if (was.pv) {   // player view: frame point -> map pixel through the camera
    const pt = pvPoint(e); if (!inRect(pt, MAP_RECT)) return;
    inspectAt(st.pv.lastView.x + pt.x - MAP_RECT.x, st.pv.lastView.y + pt.y - MAP_RECT.y, st.noFog ? -1 : pvPlayer());
  } else inspectAt(st.view.x + (e.clientX - r.left) * d / st.view.scale, st.view.y + (e.clientY - r.top) * d / st.view.scale, st.renderer.fogPlayer);
});
ui.view.addEventListener('wheel', e => {
  if (!st.session || st.pv.on) return;   // the player view keeps the game's own scale
  e.preventDefault();
  const d = window.devicePixelRatio || 1, r = ui.view.getBoundingClientRect(), v = st.view;
  const mx = (e.clientX - r.left) * d, my = (e.clientY - r.top) * d;
  const wx = v.x + mx / v.scale, wy = v.y + my / v.scale;
  v.scale = Math.max(minScale(), Math.min(8, v.scale * Math.exp(-e.deltaY * 0.0015)));
  v.x = wx - mx / v.scale; v.y = wy - my / v.scale; clampView(); st.viewWant = viewCentre();
}, { passive: false });
function miniMove(e) {
  freeRelease();
  const r = ui.mini.getBoundingClientRect(), M = mapPx();
  centreOn((e.clientX - r.left) / r.width * M, (e.clientY - r.top) / r.height * M);
}
let miniDrag = false;
ui.mini.addEventListener('pointerdown', e => { if (!st.session) return; miniDrag = true; ui.mini.setPointerCapture(e.pointerId); miniMove(e); });
ui.mini.addEventListener('pointermove', e => { if (miniDrag) miniMove(e); });
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) ui.mini.addEventListener(ev, () => { miniDrag = false; });   // (a stuck flag would freeze the panels' side)

let lastPanel = 0, lastDraw = 0;
// Player view: the game's 640x480 screen (playerview.js PlayerFrame) scaled to fit the canvas.
function drawPlayerView(ctx, W, H, m) {
  const now = performance.now(), dt = lastDraw ? Math.min(250, now - lastDraw) : 0;
  const p = pvPlayer(), sel = selectionOf(m, p), s = st.session;
  let view = st.pv.cam.update(m, p, st.busy ? 0 : dt);
  const tr = st.pv.camRec ? pvRecTrack() : null, rec = tr ? camAt(tr, camTime(), st.tickMs) : null;
  if (rec) {   // the player's own viewport (tiles), as recorded
    const c = st.pv.cam; c.x = rec.vx * 32; c.y = rec.vy * 32; c.clamp(m); view = { x: Math.round(c.x), y: Math.round(c.y) };
  }
  const inp = rec && ui.inputShow.checked ? inputAt(tr, camTime(), st.tickMs, KEYS_MS / st.tickMs) : null;
  const ticks = st.pv.lastTick < 0 || s.tick < st.pv.lastTick || s.tick - st.pv.lastTick > 400 ? -1 : s.tick - st.pv.lastTick;
  st.pv.lastTick = s.tick; st.pv.lastView = view;
  const c = st.pv.frame.render({ m, p, renderer: st.renderer, fog: st.fog, noFog: st.noFog, view, selection: sel, counterFrames: ticks,
    messages: visibleMessages(st.pv.messages, p, s.tick, st.tickMs), press: inp && inp.left && !inp.drag ? { x: rec.mx, y: rec.my } : null });
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  let k = Math.min(W / FRAME_W, H / FRAME_H);
  if (k >= 1) k = Math.max(1, Math.floor(k * 4) / 4);   // crisp: quarter steps when scaling up
  const w = Math.round(FRAME_W * k), h = Math.round(FRAME_H * k), x = Math.round((W - w) / 2), y = Math.round((H - h) / 2);
  ctx.imageSmoothingEnabled = k < 1;
  ctx.drawImage(c, 0, 0, FRAME_W, FRAME_H, x, y, w, h);
  st.pv.rect = { x, y, k };
  const iu = inspectedUnit(m);
  if (iu) {   // the inspected unit's box, inside the map pane
    ctx.save(); ctx.beginPath(); ctx.rect(x + MAP_RECT.x * k, y + MAP_RECT.y * k, MAP_RECT.w * k, MAP_RECT.h * k); ctx.clip();
    inspectBox(ctx, m, iu, view.x - MAP_RECT.x, view.y - MAP_RECT.y, k, x, y);
    ctx.restore();
  }
  if (inp) drawInput(ctx, W, H, tr, inp, rec, view, x, y, k);
  const cur = rec && cursorFor(p);
  if (cur) {   // the game's cursor at the recorded mouse point (clipped to the 640x480 screen)
    ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
    ctx.drawImage(cur.cv, x + (rec.mx - cur.hx) * k, y + (rec.my - cur.hy) * k, cur.w * k, cur.h * k);
    ctx.restore();
  }
  if (ui.follow.classList.contains('on') !== pvFollowing()) updateWatchButtons();
}
// Player view, recorded input (CamRec input packets): the drag box as the game draws it (palette 0xfa, 1 px, from where
// it started to the mouse, on the map pane), a fading ring where a button went down (left / right; on the map it stays
// on the ground the view showed then), and a strip of the mouse buttons, the modifiers held, the keys just pressed
// and actions per minute.
const KEYS_MS = 2500, CLICK_MS = 450;
function drawInput(ctx, W, H, tr, inp, rec, view, x, y, k) {
  const px = (gx, gy) => [x + gx * k, y + gy * k], R = MAP_RECT;
  ctx.save();
  ctx.beginPath(); ctx.rect(x + R.x * k, y + R.y * k, R.w * k, R.h * k); ctx.clip();
  if (inp.drag) {
    const cl = (v, a, b) => Math.max(a, Math.min(b, v));
    const mx = cl(rec.mx, R.x, R.x + R.w - 1), my = cl(rec.my, R.y, R.y + R.h - 1);
    const x0 = Math.min(inp.drag.x, mx), y0 = Math.min(inp.drag.y, my), x1 = Math.max(inp.drag.x, mx), y1 = Math.max(inp.drag.y, my);
    const [c0, c1, c2] = st.tileset.rgb[0xfa] || [0, 255, 0];
    ctx.fillStyle = `rgb(${c0},${c1},${c2})`;
    const [ax, ay] = px(x0, y0), bw = (x1 - x0 + 1) * k, bh = (y1 - y0 + 1) * k, t = Math.max(1, Math.round(k));
    ctx.fillRect(ax, ay, bw, t); ctx.fillRect(ax, ay + bh - t, bw, t); ctx.fillRect(ax, ay, t, bh); ctx.fillRect(ax + bw - t, ay, t, bh);
  }
  ctx.restore();
  const clickAge = CLICK_MS / st.tickMs;
  for (const c of inp.clicks) {
    if (c.age > clickAge) continue;
    let sx = c.x, sy = c.y;
    if (c.x >= R.x && c.x < R.x + R.w && c.y >= R.y && c.y < R.y + R.h) {   // on the map: keep it on the ground
      const then = camAt(tr, c.t, st.tickMs);
      if (then) { sx = then.vx * 32 + c.x - R.x - view.x + R.x; sy = then.vy * 32 + c.y - R.y - view.y + R.y; }
      if (sx < R.x || sx >= R.x + R.w || sy < R.y || sy >= R.y + R.h) continue;
    }
    const f = c.age / clickAge, [cx, cy] = px(sx, sy);
    ctx.save();
    ctx.globalAlpha = 1 - f; ctx.lineWidth = Math.max(1.5, 1.5 * k);
    ctx.strokeStyle = c.right ? '#ff6a4d' : '#ffe27a';
    for (let r = 0; r < (c.double ? 2 : 1); r++) { ctx.beginPath(); ctx.arc(cx, cy, (3 + 11 * f + 5 * r) * k, 0, 2 * Math.PI); ctx.stroke(); }
    ctx.restore();
  }
  // the strip: beside the game's screen, else in the map pane's top-right corner
  const d = window.devicePixelRatio || 1, fs = Math.round(13 * d), ch = Math.round(22 * d), gap = Math.round(4 * d), fade = 500 / st.tickMs;
  ctx.save();
  ctx.font = `600 ${fs}px system-ui, sans-serif`; ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
  const caps = [];
  caps.push({ mouse: true });
  for (const [bit, name] of [[2, 'Shift'], [4, 'Ctrl'], [8, 'Alt']]) if (inp.mods & bit) caps.push({ label: name, lit: true });
  const keys = inp.keys.filter(q => q.vk < 0x10 || q.vk > 0x12).slice(-6);
  for (const q of keys) caps.push({ label: q.label, alpha: q.age > KEYS_MS / st.tickMs - fade ? Math.max(0, (KEYS_MS / st.tickMs - q.age) / fade) : 1 });
  caps.push({ label: `APM ${inp.apm}`, plain: true });
  for (const c of caps) c.w = c.mouse ? Math.round(14 * d) : Math.max(ch, Math.ceil(ctx.measureText(c.label).width) + Math.round(10 * d));
  const side = W - (x + FRAME_W * k), widest = Math.max(...caps.map(c => c.w));
  let ox, oy, vertical = false;
  if (side >= widest + 20 * d) {   // beside the screen, centred on it (its bottom may be under the timeline)
    vertical = true; ox = x + FRAME_W * k + 10 * d;
    oy = Math.max(0, y) + (Math.min(H, y + FRAME_H * k) - Math.max(0, y) - caps.length * (ch + gap)) / 2;
  } else {   // the map pane's top-right corner (the game's messages are top-left)
    ox = x + (R.x + R.w - 6) * k - caps.reduce((a, c) => a + c.w + gap, -gap); oy = y + (R.y + 6) * k;
  }
  const box = (bx, by, bw, lit, a) => {
    ctx.globalAlpha = a; ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(bx, by, bw, ch, 4 * d); else ctx.rect(bx, by, bw, ch);
    ctx.fillStyle = lit ? 'rgba(232,182,74,0.95)' : 'rgba(10,12,16,0.72)'; ctx.fill();
    ctx.lineWidth = d; ctx.strokeStyle = lit ? 'rgba(255,230,160,0.9)' : 'rgba(255,255,255,0.35)'; ctx.stroke();
  };
  for (const c of caps) {
    if (c.mouse) {   // left and right halves, lit while held
      const mw = c.w, hh = ch;
      box(ox, oy, mw, false, 1);
      ctx.fillStyle = 'rgba(232,182,74,0.95)';
      if (inp.left) ctx.fillRect(ox + 2 * d, oy + 2 * d, mw / 2 - 2.5 * d, hh * 0.45);
      if (inp.right) ctx.fillRect(ox + mw / 2 + 0.5 * d, oy + 2 * d, mw / 2 - 2.5 * d, hh * 0.45);
      ctx.fillStyle = 'rgba(255,255,255,0.35)'; ctx.fillRect(ox + mw / 2 - 0.5 * d, oy + 2 * d, d, hh * 0.45);
    } else if (c.plain) {
      ctx.globalAlpha = 1; ctx.fillStyle = 'rgba(10,12,16,0.72)';
      ctx.fillRect(ox, oy, c.w, ch);
      ctx.fillStyle = '#e8e2d0'; ctx.fillText(c.label, ox + c.w / 2, oy + ch / 2 + 0.5 * d);
    } else {
      box(ox, oy, c.w, c.lit, c.alpha == null ? 1 : c.alpha);
      ctx.fillStyle = c.lit ? '#1a1408' : '#f2ecdc'; ctx.fillText(c.label, ox + c.w / 2, oy + ch / 2 + 0.5 * d);
    }
    if (vertical) oy += ch + gap; else ox += c.w + gap;
  }
  ctx.restore();
}
// Free view: the recorded viewports and mouse cursors of the shown players (fog player, or all).
function drawCams(ctx, m, mctx, mk) {
  const fp = +ui.fog.value, t = camTime(), v = st.view, d = window.devicePixelRatio || 1, M = m.r16(A.MapSize);
  const players = readPlayers(m), colour = p => { const q = players.find(x => x.id === p); return q && st.tileset.rgb[q.colorIdx] || [255, 255, 255]; };
  for (const [p, tr] of st.cam.tracks) {
    if (fp >= 0 && p !== fp) continue;
    const c = camAt(tr, t, st.tickMs); if (!c) continue;
    const g = trackGeometry(tr), [r, gg, b] = colour(p), col = `rgb(${r},${gg},${b})`;
    const X = (c.vx * 32 - v.x) * v.scale, Y = (c.vy * 32 - v.y) * v.scale, W = g.tilesW * 32 * v.scale, H = g.tilesH * 32 * v.scale;
    ctx.save();
    ctx.lineWidth = 2 * d; ctx.strokeStyle = 'rgba(0,0,0,0.6)'; ctx.strokeRect(X + d, Y + d, W, H);
    ctx.strokeStyle = col; ctx.strokeRect(X, Y, W, H);
    ctx.font = `${Math.round(11 * d)}px sans-serif`; ctx.textBaseline = 'bottom'; ctx.fillStyle = col;
    ctx.fillText(st.pv.names[p] || `player ${p + 1}`, X + 2 * d, Y - 2 * d);
    const mt = mouseTarget(c, g, M);
    if (mt.where !== 'panel') {
      const sx = (mt.x - v.x) * v.scale, sy = (mt.y - v.y) * v.scale, cur = cursorFor(p);
      if (mt.where === 'map' && cur) { ctx.imageSmoothingEnabled = false; ctx.drawImage(cur.cv, sx - cur.hx * d, sy - cur.hy * d, cur.w * d, cur.h * d); }
      else { ctx.lineWidth = 1.5 * d; ctx.beginPath(); ctx.arc(sx, sy, 6 * d, 0, 2 * Math.PI); ctx.moveTo(sx - 9 * d, sy); ctx.lineTo(sx + 9 * d, sy); ctx.moveTo(sx, sy - 9 * d); ctx.lineTo(sx, sy + 9 * d); ctx.stroke(); }
    }
    ctx.restore();
    mctx.strokeStyle = col; mctx.lineWidth = 1;
    mctx.strokeRect(c.vx * 32 * mk + 0.5, c.vy * 32 * mk + 0.5, g.tilesW * 32 * mk, g.tilesH * 32 * mk);
  }
}
function draw() {
  const m = st.session.mem(), ctx = ui.view.getContext('2d'), W = ui.view.width, H = ui.view.height;
  if (st.pv.on && st.pv.frame) {
    drawPlayerView(ctx, W, H, m);
    lastDraw = performance.now();
    if (lastDraw - lastPanel > 200) { lastPanel = lastDraw; drawInspect(m); }
    if (st.screen && updateScreen()) drawScreen(ctx, W, H);
    updateClock();
    placeMapBtns();
    return;
  }
  const dt = lastDraw ? Math.min(250, performance.now() - lastDraw) : 0;
  lastDraw = performance.now();
  if (st.free.follow && watched() >= 0 && !st.screen) freeFollowStep(m, st.busy ? 0 : dt);
  clampView();
  placeSides();
  st.renderer.draw(ctx, W, H, st.view, m, st.fog);
  { const iu = inspectedUnit(m); if (iu && !st.screen) inspectBox(ctx, m, iu, st.view.x, st.view.y, st.view.scale, 0, 0); }
  if (st.screen && updateScreen()) drawScreen(ctx, W, H);
  // minimap
  const mc = st.renderer.drawMinimap(m, st.fog), mctx = ui.mini.getContext('2d'), S = ui.mini.width, n = mc.width;
  mctx.imageSmoothingEnabled = false;
  mctx.drawImage(mc, 0, 0, n, n, 0, 0, S, S);
  const k = S / mapPx(), v = st.view;
  mctx.strokeStyle = '#fff'; mctx.lineWidth = 1;
  mctx.strokeRect(v.x * k + 0.5, v.y * k + 0.5, W / v.scale * k, H / v.scale * k);
  if (camOn() && !st.screen) drawCams(ctx, m, mctx, k);
  updateClock();
  const now = performance.now();
  if (now - lastPanel > 200) { lastPanel = now; drawPlayers(m); drawInspect(m); }
}

// ---------------------------------------------------------------- click to inspect (unitinfo.js)
// A click on the map picks the unit / building under it (what that view shows: the fog player's view of it),
// its stats go into the side panel (#inspect) and a white box marks it; Esc or a click on nothing clears it.
function inspectAt(px, py, fp) {
  const m = st.session.mem(), R = st.renderer, keep = R.fogPlayer;
  const u = pickUnit(m, px, py, fp >= 0 ? a => { R.fogPlayer = fp; const v = m.r8(a + 0x2c) === fp || R._unitVisible(m, a); R.fogPlayer = keep; return v; } : null);
  st.inspect = unitRef(m, u);
  if (u && narrow.matches) document.body.classList.add('sheetOpen');
  drawInspect(m);
}
function inspectedUnit(m) {
  const r = st.inspect;
  return r && refAlive(m, r) === 'ok' && !(m.r16(r.addr + 0x1e) & 8) ? r.addr : 0;
}
// 1 px white box with a dark edge around the type box (map pixels -> canvas: (p - v) * s + o)
function inspectBox(ctx, m, u, vx, vy, s, ox, oy) {
  const t = m.r8(u + 0x27), bw = (m.r16(A.TypeBox + 4 * t) << 16) >> 16, bh = (m.r16(A.TypeBox + 4 * t + 2) << 16) >> 16;
  const cx = m.s16(u) + 16 * m.r16(A.TypeSize + 4 * t), cy = m.s16(u + 2) + 16 * m.r16(A.TypeSize + 4 * t + 2);
  const X = ox + (cx - bw / 2 - 3 - vx) * s, Y = oy + (cy - bh / 2 - 3 - vy) * s, w = (bw + 6) * s, h = (bh + 6) * s;
  ctx.lineWidth = Math.max(1, s); ctx.strokeStyle = 'rgba(0,0,0,0.8)'; ctx.strokeRect(X - ctx.lineWidth, Y - ctx.lineWidth, w + 2 * ctx.lineWidth, h + 2 * ctx.lineWidth);
  ctx.strokeStyle = '#fff'; ctx.strokeRect(X, Y, w, h);
}
// Kills and razings per unit (inspect card): the sim's HK_KILL (killing blows of Unit_ApplyDamage, Peon2k caster kills)
// of other players' units / buildings, as the game's kills / razings stats split them (neutral critters do not count). By unit slot; an entry goes when its unit dies or the slot is freed (checked every turn), so a new unit in a
// reused slot starts at 0. A fresh session (seek back) counts again from the start.
const kills = { session: null, by: new Map(), razed: new Map() };
function countKills(s, ev) {
  if (kills.session !== s) { kills.session = s; kills.by.clear(); kills.razed.clear(); }
  const m = s.mem();
  for (const map of [kills.by, kills.razed]) for (const [a] of map) if (m.r16(a + 0x1e) & 3) map.delete(a);
  for (const e of ev) {
    if (e.kind !== HK.KILL) continue;
    kills.by.delete(e.b); kills.razed.delete(e.b);
    if (e.d === m.r8(e.a + 0x2c) || e.d >= 8) continue;
    const map = m.r32(A.TypeFlags + 4 * e.c) & 0x20 ? kills.razed : kills.by;
    map.set(e.a, (map.get(e.a) || 0) + 1);
  }
}
function drawInspect(m) {
  const esc = x => String(x).replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
  const el = ui.inspect, r = st.inspect;
  if (!r) { if (!el.hidden) { el.hidden = true; el.innerHTML = ''; el._html = ''; } return; }   // forget the cache: the same card may come back
  const alive = refAlive(m, r);
  let html;
  if (alive === 'gone') html = `<div class="inspHead"><span>${esc(st.inspectName || 'Unit')}</span><button class="inspX" title="Close (Esc)">×</button></div><div class="inspNote">no longer exists</div>`;
  else {
    const I = unitInfo(m, r.addr, { tbl: st.pv.art && st.pv.art.statTxt, tickMs: st.tickMs, names: st.pv.names, extended: !!m.r32(A.Extended),
      kills: kills.session === st.session ? kills.by.get(r.addr) || 0 : null, razings: kills.razed.get(r.addr) || 0 });
    st.inspectName = I.name;
    const c = I.owner < 8 ? st.tileset.rgb[m.r8(A.PlayerColor + I.owner)] || [128, 128, 128] : [160, 160, 160];
    const hpf = I.maxHp ? Math.min(1, I.hp / I.maxHp) : 0, hpc = hpf > 0.5 ? '#2c2' : hpf > 0.25 ? '#dc2' : '#d22';
    html = `<div class="inspHead"><span>${esc(I.name)}</span><button class="inspX" title="Close (Esc)">×</button></div>` +
      `<div class="inspOwner"><i style="background:rgb(${c.join(',')})"></i>${esc(I.ownerName)}${alive === 'dead' ? ' · <b>dead</b>' : ''}</div>` +
      (I.maxHp ? `<div class="inspBar"><b style="width:${(100 * hpf).toFixed(1)}%;background:${hpc}"></b><span>${I.hp} / ${I.maxHp} HP</span></div>` : '') +
      I.bars.map(b => `<div class="inspLbl">${esc(b.label)}</div><div class="inspBar prog"><b style="width:${(100 * b.frac).toFixed(1)}%"></b><span>${esc(b.text)}${b.left ? ` · ${esc(b.left)} left` : ''}</span></div>`).join('') +
      (I.rows.length ? `<table>${I.rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</table>` : '') +
      (I.notes.length ? `<div class="inspNote">${I.notes.map(esc).join(' · ')}</div>` : '');
  }
  if (html !== el._html) { el.innerHTML = html; el._html = html; el.querySelector('.inspX').onclick = () => { st.inspect = null; drawInspect(st.session.mem()); }; }
  el.hidden = false;
}

function drawPlayers(m) {
  const units = readUnits(m), html = [];
  const ended = st.session.ended && st.tracker;
  const w = watched(), cnt = unitCounts(m);   // workers / other units / buildings, also inside buildings and transports
  const title = w >= 0 ? 'Player' : 'Players';
  if ($('sideTitle').textContent !== title) $('sideTitle').textContent = title;
  {   // the upright phone's collapsed sheet shows this line
    const wp = w >= 0 && readPlayers(m, units).find(p => p.id === w), k = wp && cnt[wp.id];
    const sum = wp ? `${wp.name || `Player ${w + 1}`} · ${wp.gold} g · ${wp.lumber} l · ${wp.oil} o · ${k.p}p ${k.u}u ${k.b}b` : `${readPlayers(m, units).length} players`;
    if ($('sideSum').textContent !== sum) $('sideSum').textContent = sum;
  }
  for (const p of readPlayers(m, units)) {
    if (w >= 0 && p.id !== w) continue;   // a watched player: only its card (9 / fog "all": everybody)
    const k = cnt[p.id];
    const c = st.tileset.rgb[p.colorIdx] || [128, 128, 128];
    const ps = playerStats(m, p.id);   // the game's running stats (g_Stat*), as on the end screen
    const oc = ended && st.tracker.players.includes(p.id) ? OUTCOME_TEXT[outcome(m, p.id, st.tracker.left).kind] : '';
    const on = mic.audible(p.id), why = mic.focus >= 0 ? ' (mic follows view: clicking picks microphones by hand)' : '';
    const mb = mic.chunks.has(p.id) && mic.chunks.get(p.id).length
      ? ` <button class="micBtn${mic.talking.has(p.id) ? ' talk' : ''}${on ? ' on' : ''}" data-mic="${p.id}" aria-pressed="${on}" title="${on ? 'Stop listening to' : 'Listen to'} this player's microphone${why}">mic</button>` : '';
    html.push(`<div class="player${p.defeated ? ' out' : ''}"><span class="sw" style="background:rgb(${c})"></span>
      <span class="nm">${esc(p.name || `Player ${p.id + 1}`)}${mb}</span><span class="meta">${p.raceName} · ${p.colorName}${p.ctrl ? ' · ' + p.ctrlName : ''}${p.defeated ? ' · defeated' : ''}${oc ? ' · ' + oc.replace('!', '') : ''}</span>
      <span class="res"><span><i style="background:#e8c547"></i><b>${p.gold}</b></span><span><i style="background:#5f9a45"></i><b>${p.lumber}</b></span><span><i style="background:#4b5563"></i><b>${p.oil}</b></span>
      <span>peons <b>${k.p}</b></span><span>units <b>${k.u}</b></span><span>buildings <b>${k.b}</b></span><span>food <b>${p.food}/${p.foodMax}</b></span></span>
      <span class="res stats"><span>score <b>${ps.score}</b></span><span>kills <b>${ps.kills}</b></span><span>razings <b>${ps.razed}</b></span>
      <span title="units produced, including lost ones (the end screen's Units column)">units made <b>${ps.units}</b></span><span title="buildings produced, including lost ones">buildings made <b>${ps.bldgs}</b></span></span></div>`);
  }
  ui.players.innerHTML = html.join('');
  drawScore(m, units);
}
// ---- score strip (left): the first half of the players is team 1, the rest team 2 (the odd one goes to team 1);
// alliances are ignored (players ally with an enemy for a moment so a right-click into the dark does not attack).
// Per player p = workers (peasants / peons, also inside mines and transports), u = other units, b = buildings.
// A click watches that player (as keys 1-8), a second click goes back to fog "all".
const WORKERS = new Set([2, 3, 16, 17]);
function unitCounts(m) {
  const base = m.r32(A.Units), n = m.r32(A.UnitCount), c = Array.from({ length: 16 }, () => ({ p: 0, u: 0, b: 0 }));
  for (let i = 0; i < n; i++) {
    const u = base + 0x98 * i;
    if (m.r16(u + 0x1e) & 3) continue;   // free / dead
    const t = m.r8(u + 0x27), k = c[m.r8(u + 0x2c) & 15];
    if (m.r32(A.TypeFlags + 4 * t) & 0x20) k.b++; else if (WORKERS.has(t)) k.p++; else k.u++;
  }
  return c;
}
function drawScore(m, units) {
  const ps = readPlayers(m, units), w = watched(), cnt = unitCounts(m), half = Math.ceil(ps.length / 2);
  const card = p => {
    const c = st.tileset.rgb[p.colorIdx] || [128, 128, 128], k = cnt[p.id];
    return `<div class="pc${p.defeated ? ' out' : ''}${p.id === w ? ' sel' : ''}${mic.talking.has(p.id) ? ' talk' : ''}" style="--c:rgb(${c})" data-p="${p.id}" title="${esc(p.name || `Player ${p.id + 1}`)}: ${p.raceName}, ${p.colorName} (key ${p.id + 1}). p workers, u other units, b buildings">` +
      `<span class="n">${esc(p.name || `Player ${p.id + 1}`)}</span><span class="s"><b>${k.p}</b>p <b>${k.u}</b>u <b>${k.b}</b>b</span></div>`;
  };
  const html = [ps.slice(0, half), ps.slice(half)].filter(t => t.length)
    .map((t, i) => `<div class="team"><span class="tl">Team ${i + 1}</span>${t.map(card).join('')}</div>`).join('');
  if (html !== ui.score._html) { ui.score.innerHTML = ui.score._html = html; ui.score.hidden = !ps.length; }
}
ui.score.addEventListener('click', e => {
  const c = e.target.closest('[data-p]'); if (!c || !st.session) return;
  const v = c.dataset.p === ui.fog.value && !st.pv.on ? '-1' : c.dataset.p;
  ui.fog.value = v; ui.fog.onchange(); drawPlayers(st.session.mem());
});
// ---- match stats window (stats.js; K, the stats button): units made and upgrades, kills, economy and units' value
// over time, so far.
// A watched player (keys 1-8, the score strip): that player; fog "all": team 1 against team 2, split as the score
// strip splits them. Live while open (twice a second). Units: the icons, then the economy and army charts; kills: the
// icons, then the killed value chart. Pointing at an icon marks on the charts' time axis when those were made / lost
// / killed / researched.
const mstats = new MatchStats();
const sw = { el: $('statsWin'), body: $('statsBody'), tip: $('statsTip'), btn: $('statsBtn'), tab: 'units', last: 0, key: '', icons: new Map(), charts: null, hover: null };
try { const t = localStorage.getItem('w2v.statsTab'); sw.tab = ['kills', 'dmg', 'voice', 'kurc'].includes(t) ? t : 'units'; } catch { /* private window */ }
const TEAM_RGB = [[106, 162, 255], [255, 107, 90]];   // teams: blue / red (players' own colours can be alike)
const RES_RGB = [[232, 197, 71], [104, 170, 76], [140, 150, 170]], RES_NAME = ['gold', 'lumber', 'oil'], RES_W = [1, 3, 4], SCORE_RGB = [255, 255, 255];
function setStats(on) {
  if (on && !st.session) return;
  sw.el.hidden = !on; sw.btn.classList.toggle('on', on); sw.btn.setAttribute('aria-pressed', String(on));
  sw.tip.hidden = true; sw.hover = null;
  if (on) drawStats(true);
}
sw.btn.onclick = () => setStats(sw.el.hidden);
$('statsX').onclick = () => setStats(false);
for (const b of sw.el.querySelectorAll('.statsTabs button')) b.onclick = () => {
  sw.tab = b.dataset.tab; try { localStorage.setItem('w2v.statsTab', sw.tab); } catch { /* private window */ }
  sw.body.scrollTop = 0; sw.hover = null; sw.tip.hidden = true; drawStats(true);
};
addEventListener('resize', () => { if (!sw.el.hidden) drawStats(true); });
function statsGroups(m) {
  const ps = st.startPlayers || readPlayers(m), w = watched(), rgb = p => st.tileset.rgb[p.colorIdx] || [128, 128, 128], nm = p => p.name || `Player ${p.id + 1}`;
  const p = w >= 0 && ps.find(x => x.id === w), half = Math.ceil(ps.length / 2), teams = [ps.slice(0, half), ps.slice(half)].filter(t => t.length);
  if (p) return [{ name: nm(p), sub: `${p.raceName} · ${p.colorName}`, rgb: rgb(p), members: [p.id], team: teams.find(t => t.includes(p)).map(x => x.id) }];
  return teams.map((t, i) => ({ name: `Team ${i + 1}`, sub: t.map(nm).join(', '), rgb: TEAM_RGB[i], members: t.map(x => x.id), team: t.map(x => x.id) }));
}
// a unit type's or an upgrade's button icon (icons by tileset: Ui_StatusPanel table 0x4a3d58, g_UpgradeIcon) in a
// player's colour (-1: white)
function statsIcon(type, owner, upgrade = false) {
  const f = st.pv.frame; if (!f) return null;
  const m = st.session.mem(), ts = m.r8(A.Tileset) & 3, cb = owner >= 0 ? m.r8(A.PlayerColor + owner) : 0xe8;
  const idx = upgrade ? m.r16(UPGRADE_ICON + 2 * type) : m.r16(0x4a3d58 + 16 * type), key = `${ts}:${idx}:${cb}`;
  let u = sw.icons.get(key);
  if (u === undefined) {
    const s = new Surface(46, 38), c = createCanvas(46, 38);
    f.icon(s, ts, idx, 0, 0, cb);
    c.getContext('2d').putImageData(new ImageData(s.data, 46, 38), 0, 0);
    sw.icons.set(key, u = c.toDataURL());
  }
  return u;
}
function drawStats(force = false) {
  if (sw.el.hidden || !st.session || !st.tileset) return;
  const m = st.session.mem(), tick = st.session.tick, groups = statsGroups(m);
  const vb = sw.el.querySelector('.statsTabs button[data-tab="voice"]'), hasMic = voiceTracks().size > 0;
  vb.hidden = !hasMic; if (!hasMic && sw.tab === 'voice') sw.tab = 'units';
  for (const b of sw.el.querySelectorAll('.statsTabs button')) { const on = b.dataset.tab === sw.tab; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); }
  const bw = sw.body.clientWidth - 28, bh = sw.body.clientHeight - 28;
  const key = `${sw.tab}|${tick}|${groups.map(g => g.members.join()).join('/')}|${bw}x${bh}${sw.tab === 'voice' ? `|${voice.on}|${voice.a.done}/${voice.a.total}` : ''}`;
  if (!force && key === sw.key) return;
  sw.key = key; sw.groups = groups; sw.tick = tick;
  const pinKey = `${sw.tab}|${groups.map(g => g.members.join()).join('/')}`;
  if (sw.pinKey !== pinKey) { sw.pinKey = pinKey; sw.pin = null; sw.mark = null; }
  const tm = $('statsTime'), tt = `${groups.length === 1 ? groups[0].name : 'Team 1 vs Team 2'} · so far: ${fmtTime(tick * st.tickMs)}`;
  if (tm.textContent !== tt) tm.textContent = tt;
  const rgbOf = id => { const p = (st.startPlayers || []).find(x => x.id === id); return p ? st.tileset.rgb[p.colorIdx] || [128, 128, 128] : [128, 128, 128]; };
  const o = { icon: (t, p) => statsIcon(t, p), upIcon: (id, p) => statsIcon(id, p, true), name: t => typeName(t, st.pv.art && st.pv.art.statTxt),
    upName: id => UPGRADE_NAMES[id] || `upgrade ${id}`, building: t => isBuilding(m, t), cost: t => unitCost(m, t), upCost: id => upgradeCost(m, id),
    playerName: id => st.pv.names[id] || `Player ${id + 1}`, playerRgb: rgbOf, clock: k => fmtTime(k * st.tickMs) };
  let html;
  if (sw.tab === 'voice') {
    html = voiceHtml(groups, rgbOf, bw, bh);
    if (html !== sw.body._html) { sw.body.innerHTML = sw.body._html = html; if (sw.hover) statsHover(sw.hover); }
    const lg = $('statsLegend'), legend = voice.on ? groups.flatMap(g => g.members).filter(p => voiceTracks().has(p)).map(p => `<span class="key"><i style="background:rgb(${rgbOf(p)})"></i>${esc(st.pv.names[p] || `Player ${p + 1}`)}</span>`).join('') : '';
    if (lg._html !== legend) lg.innerHTML = lg._html = legend;
    return;
  }
  if (sw.tab === 'kurc') {
    html = kurcTab(m, tick, rgbOf, bw);
    if (html !== sw.body._html) sw.body.innerHTML = sw.body._html = html;
    const lg = $('statsLegend'); if (lg._html !== '') lg.innerHTML = lg._html = '';
    return;
  }
  if (sw.tab === 'dmg') {
    html = damageHtml(o, groups, groups.map(g => mstats.damageBy(tick, g.members, g.team)), groups.map(g => mstats.runesBy(tick, g.members, g.team)));
    if (html !== sw.body._html) { sw.body.innerHTML = sw.body._html = html; if (sw.hover) statsHover(sw.hover); }
    const lg = $('statsLegend'); if (lg._html !== '') lg.innerHTML = lg._html = '';
    return;
  }
  if (sw.tab === 'units') {
    const alive = groups.map(() => new Map()), gOf = new Map(groups.flatMap((g, i) => g.members.map(p => [p, i])));
    const base = m.r32(A.Units), n = m.r32(A.UnitCount);
    for (let i = 0; i < n; i++) {
      const u = base + 0x98 * i, f = m.r16(u + 0x1e), t = m.r8(u + 0x27), gi = gOf.get(m.r8(u + 0x2c));
      if (f & 3 || gi === undefined || t >= 110 || isBuilding(m, t) && !(f & 0x80)) continue;
      alive[gi].set(t, (alive[gi].get(t) || 0) + 1);
    }
    html = unitsHtml(o, groups, groups.map(g => mstats.madeBy(tick, g.members)), alive, groups.map(g => mstats.researchBy(tick, g.members)));
  } else {
    html = killsHtml(o, groups, groups.map(g => mstats.killsBy(tick, g.members, true, g.team)), groups.map(g => mstats.lostValue(tick, g.members, o.cost)));
  }
  html += statsCharts(m, o, groups, sw.tab === 'units' ? ['economy', 'army', 'value'] : ['kills'], bw, bh);
  if (html !== sw.body._html) {
    sw.body.innerHTML = sw.body._html = html;
    if (sw.hover) statsHover(sw.hover);
    if (sw.pin) sw.body.querySelector(`.stTile[data-mk="${sw.pin}"]`)?.classList.add('pin');
    statsMarks(sw.mark || sw.pin);
  }
  const lg = $('statsLegend'), legend = RES_RGB.map((c, k) => `<span class="key"><i class="sq" style="background:rgb(${c})"></i>${RES_NAME[k]}</span>`).join('') +
    (sw.tab === 'units' ? `<span class="key"><i style="background:rgb(${SCORE_RGB})"></i>points (right axis)</span>` : '') +
    (sw.tab === 'units' ? '<span class="key"><i class="mk made"></i>made</span><span class="key"><i class="mk lost"></i>lost</span>' : '<span class="key"><i class="mk lost"></i>killed</span>');
  if (lg._html !== legend) lg.innerHTML = lg._html = legend;
}
// The charts below the icons, per kind a chart per group, one above the other, per game minute:
//   economy  harvested up (smoothed, centred), spent down (each minute's total)
//   army     cost of the units made up (starting units left out), of those lost (killed) down, each minute's total
//   value    cost of what is alive (sampled): combat units and towers up, noncombat (workers, tankers, transports,
//            flying machines / zeppelins, other buildings) down; their points (what killing them scores) as lines on
//            their own scale
//   kills    cost of what the group killed of other teams (units and buildings), each minute's total
// The areas are drawn with lumber and oil weighed by RES_W against gold; the values shown are the amounts. A kind's
// scale is shared by both teams, or (a player watched) by all players, so it stays as players are switched.
function statsCharts(m, o, groups, kinds, bw, bh) {
  const sr = mstats.series(sw.tick, mstats.read(m)), t = sr.t, sm = v => smoothRate(t, v, st.tickMs), mt = v => minuteTotals(t, v, st.tickMs);
  const make = (kind, g) => {
    let pos, neg = [], line = null, title, up, dn;
    if (kind === 'economy') {
      pos = ['hg', 'hl', 'ho'].map(f => sm(sr.get(g.members, f)));
      neg = ['spentGold', 'spentLumber', 'spentOil'].map(f => mt(sr.get(g.members, f)));
      title = `${g.name} · economy: harvested (up) and spent (down) per minute`; up = 'harvested'; dn = 'spent';
    } else if (kind === 'army') {
      const uv = mstats.unitValue(t, g.members, o.cost, o.building, true);
      pos = uv.made.map(mt); neg = uv.lost.map(mt);
      title = `${g.name} · army: cost of units made (up) and lost (down) per minute`; up = 'made'; dn = 'lost';
    } else if (kind === 'value') {
      pos = ['aliveGold', 'aliveLumber', 'aliveOil'].map(f => sr.get(g.members, f));
      neg = ['ncGold', 'ncLumber', 'ncOil'].map(f => sr.get(g.members, f));
      line = { up: sr.get(g.members, 'alivePoints'), down: sr.get(g.members, 'ncPoints') };
      title = `${g.name} · value alive: combat (up), noncombat (down), their points`; up = 'combat'; dn = 'noncombat';
    } else {
      pos = mstats.killedValue(t, g.members, g.team, o.cost).map(mt);
      title = `${g.name} · value killed per minute`; up = 'killed';
    }
    const tip = [...pos.map((v, k) => ({ rgb: RES_RGB[k], label: `${RES_NAME[k]} ${up}`, v })),
      ...neg.map((v, k) => ({ rgb: RES_RGB[k], label: `${RES_NAME[k]} ${dn}`, v })),
      ...(line ? [{ rgb: SCORE_RGB, label: 'combat points', v: line.up }, { rgb: SCORE_RGB, label: 'noncombat points', v: line.down }] : [])];
    const wt = l => l.map((v, k) => v.map(x => x * RES_W[k]));
    return { title, pos: wt(pos), neg: wt(neg), line, tip };
  };
  const sum = (layers, i) => layers.reduce((a, v) => a + v[i], 0);
  const h = Math.max(200, Math.min(360, Math.round(bh * .42)));
  sw.charts = []; sw.charts.t = t;
  let html = '';
  for (const kind of kinds) {
    const cs = groups.map(g => make(kind, g));
    const range = { top: 0, bottom: 0, lineTop: 0, lineBottom: 0 };
    const ps = st.startPlayers || [], half = Math.ceil(ps.length / 2), teamOf = i => ps.slice(i < half ? 0 : half, i < half ? half : ps.length).map(x => x.id);
    const scaleBy = groups.length > 1 ? cs : ps.map((p, i) => make(kind, { name: '', members: [p.id], team: teamOf(i) }));
    for (const c of [...cs, ...scaleBy]) for (let i = 0; i < t.length; i++) {
      range.top = Math.max(range.top, sum(c.pos, i)); range.bottom = Math.max(range.bottom, sum(c.neg, i));
      if (c.line) { range.lineTop = Math.max(range.lineTop, c.line.up[i]); range.lineBottom = Math.max(range.lineBottom, c.line.down[i]); }
    }
    html += cs.map((c, gi) => {
      sw.charts.push(c);
      return `<div data-chart="${sw.charts.length - 1}" data-g="${gi}">${stackChartSvg({ title: c.title, t,
        pos: c.pos.map((v, k) => ({ rgb: RES_RGB[k], v })), neg: c.neg.map((v, k) => ({ rgb: RES_RGB[k], v })),
        line: c.line && { up: { rgb: SCORE_RGB, v: c.line.up }, down: { rgb: SCORE_RGB, v: c.line.down } }, range, w: bw, h, tickMs: st.tickMs, yLabels: false })}</div>`;
    }).join('');
  }
  return `<div class="stCharts">${html}</div>`;
}
// ---- the Voice tab (voice.js), on unless switched off on that tab (remembered in this browser; off: nothing is analysed).
// Per group a chart of each player's voice intensity (pitch and loudness against their own normal so far, in units
// of their own spread) and one of how many seconds a minute each spoke, both over the 15 s around each point.
const voice = { on: false, a: new VoiceAnalysis(), src: null, last: 0 };
voice.on = true; try { voice.on = localStorage.getItem('w2v.voice') !== '0'; } catch { /* private window */ }
voice.a.onUpdate = () => {
  if (performance.now() - voice.last < 400 && !voice.a.ready) return;
  voice.last = performance.now(); drawWave();
  if (!sw.el.hidden && sw.tab === 'voice') drawStats(true);
};
const voiceTracks = () => new Map([...(st.mic || new Map())].filter(([, t]) => t.blocks && t.blocks.length));
function setVoice(on) {
  voice.on = on; try { localStorage.setItem('w2v.voice', on ? '1' : '0'); } catch { /* private window */ }
  if (!on) { voice.a = Object.assign(new VoiceAnalysis(), { onUpdate: voice.a.onUpdate }); voice.src = null; }
  drawStats(true); drawWave(); vuUpdate();
}
// the analysis follows the recordings (a live game's grow)
function voiceEnsure() { if (voice.on && st.mic && voice.src !== st.mic) { voice.src = st.mic; voice.a.update(voiceTracks(), st.tickMs); } }
function voiceHtml(groups, rgbOf, bw, bh) {
  const tracks = voiceTracks(), name = p => st.pv.names[p] || `Player ${p + 1}`;
  const about = `<p class="voiceAbout">How worked up each player sounds compared with their own normal in this game, from their microphone: ` +
    `<b>intensity</b> is how far their pitch and loudness are above their own average (0: as usual for them; in units of their own spread, so a deep voice or a quiet headset does not count), ` +
    `with how many seconds a minute they talked, both over ${WINDOW_S} s. It shows how excited someone sounds, not why: it is no stress or lie detector. ` +
    `These are real people's voices: look at this only with their agreement.</p>`;
  if (!voice.on) {
    sw.charts = []; sw.charts.t = [];
    return `<div class="voiceOpt">${about}<button class="voiceOnBtn">Analyse the voices</button><p class="voiceNote">The voice analysis is switched off in this browser (it runs in the browser only; nothing is sent anywhere).</p></div>`;
  }
  voiceEnsure();
  const step = 5000 / st.tickMs, grid = []; for (let k = 0; k <= sw.tick; k += step) grid.push(Math.round(k));
  if (!grid.length || grid[grid.length - 1] !== sw.tick) grid.push(sw.tick);
  sw.charts = []; sw.charts.t = grid;
  const h = Math.max(180, Math.min(300, Math.round(bh * .36))), lim = 3;
  const ser = new Map([...tracks.keys()].map(p => [p, voiceSeries(voice.a.frames(p), grid, sw.tick, st.tickMs)]));
  const fmtSt = v => Number.isFinite(v) ? `${v > -0.05 ? '+' : '−'}${Math.abs(v).toFixed(1)}` : '–';
  let html = `<div class="stCharts">`, talkTop = 0;
  const parts = groups.map(g => ({ g, ps: g.members.filter(p => tracks.has(p)) }));
  for (const { ps } of parts) for (let i = 0; i < grid.length; i++) talkTop = Math.max(talkTop, ps.reduce((a, p) => a + ser.get(p).talk[i], 0));
  for (const { g, ps } of parts) {
    if (!ps.length) { html += `<div class="voiceNone">${esc(g.name)}: no microphone recorded</div>`; continue; }
    const c = { title: `${g.name} · voice intensity (0 = their own normal)`, tip: ps.map(p => ({ rgb: rgbOf(p), label: name(p), fmt: i => { const s = ser.get(p); return Number.isFinite(s.intensity[i]) ? `${fmtSt(s.intensity[i])} (pitch ${fmtSt(s.pitch[i])} semitones, loudness ${fmtSt(s.loud[i])} dB, ${Math.round(s.talk[i])} s/min)` : s.talk[i] ? `${Math.round(s.talk[i])} s/min talking` : 'quiet'; } })) };
    sw.charts.push(c);
    html += `<div data-chart="${sw.charts.length - 1}">${lineChartSvg({ title: c.title, t: grid, lines: ps.map(p => ({ rgb: rgbOf(p), v: ser.get(p).intensity })), lim, w: bw, h, tickMs: st.tickMs,
      labels: [[2, '+2'], [1, '+1'], [0, 'normal'], [-1, '−1'], [-2, '−2']] })}</div>`;
  }
  for (const { g, ps } of parts) {
    if (!ps.length) continue;
    const c = { title: `${g.name} · talking (seconds per minute)`, tip: ps.map(p => ({ rgb: rgbOf(p), label: name(p), v: ser.get(p).talk.map(Math.round) })) };
    sw.charts.push(c);
    html += `<div data-chart="${sw.charts.length - 1}">${stackChartSvg({ title: c.title, t: grid, pos: ps.map(p => ({ rgb: rgbOf(p), v: ser.get(p).talk })), neg: [],
      line: null, range: { top: Math.max(10, talkTop), bottom: 0, lineTop: 0, lineBottom: 0 }, w: bw, h: Math.round(h * .7), tickMs: st.tickMs, yLabels: true })}</div>`;
  }
  const busy = voice.a.ready ? '' : ` Analysing… ${voice.a.done} of ${voice.a.total} recordings.`;
  return html + `</div><div class="voiceFoot">${about}<p class="voiceNote">${busy} The analysis runs in this browser only; it also colours the waveform under the timeline. <button class="voiceOffBtn">Switch the voice analysis off</button> (remembered here)</p></div>`;
}
// The watched player's voice under the timeline: bars as loud as they spoke, coloured by how worked up they sounded
// (intensityRgb: blue calmer, grey their normal, orange to red worked up); the part not yet played dimmed. Hidden with
// no player watched (fog "all", free view), without their microphone, or with the voice analysis off.
const wave = { el: $('voiceWave'), dataKey: '', key: '', data: null };
const wavePlayer = () => watched() >= 0 ? watched() : st.pv.on ? pvPlayer() : -1;
function drawWave() {
  const p = st.session && voice.on && $('waveShow').checked ? wavePlayer() : -1, show = p >= 0 && voiceTracks().has(p);
  if (wave.el.hidden === show) wave.el.hidden = !show;
  if (!show) { wave.data = null; wave.key = ''; return; }
  voiceEnsure();
  const r = wave.el.getBoundingClientRect(); if (!r.width) return;
  const d = window.devicePixelRatio || 1, W = Math.round(r.width * d), H = Math.round(r.height * d), L = Math.round(7 * d), cw = Math.max(1, Math.round(d)), n = Math.max(1, Math.floor((W - 2 * L) / cw));   // a column a CSS pixel
  const max = +ui.seek.max || 1, cur = st.session.turn;
  const dataKey = `${p}|${n}|${max}|${voice.a.done}/${voice.a.total}|${st.tickMs}`;
  if (dataKey !== wave.dataKey) {
    const edges = Array.from({ length: n + 1 }, (_, i) => tickAtTurn(Math.round(i * max / n)));
    const fr = voice.a.frames(p);
    wave.data = { ...voiceWave(fr, edges, Infinity, st.tickMs), n, max }; wave.dataKey = dataKey; wave.key = '';
  }
  const key = `${dataKey}|${W}x${H}|${cur}`; if (key === wave.key) return; wave.key = key;
  const c = wave.el; if (c.width !== W) c.width = W; if (c.height !== H) c.height = H;
  const g = c.getContext('2d'), { amp, intensity } = wave.data, mid = H / 2, playedTo = cur / max * n;
  g.clearRect(0, 0, W, H);
  g.fillStyle = 'rgba(255,255,255,.12)'; g.fillRect(L, Math.floor(mid), n * cw, Math.max(1, Math.round(d / 2)));
  for (let i = 0; i < n; i++) {
    if (!amp[i]) continue;
    const [R, G, B] = intensityRgb(intensity[i]), h = Math.max(d, amp[i] * (mid - d / 2));
    g.fillStyle = `rgba(${R},${G},${B},${i <= playedTo ? 1 : 0.45})`; g.fillRect(L + i * cw, mid - h, cw, 2 * h);
  }
}
wave.el.addEventListener('click', e => {   // a click on it goes there, as on the seek bar
  if (!st.session || st.busy) return;
  const r = wave.el.getBoundingClientRect(), t = clampTurn(Math.round((e.clientX - r.left - 7) / Math.max(1, r.width - 14) * (+ui.seek.max || 1)));
  seekTip.hidden = true; ui.seek.value = t; seekTo(t);
});
new ResizeObserver(() => drawWave()).observe(ui.seek);
// the checkboxes (remembered): the waveform on unless unticked, the Kmečometar off unless ticked
for (const [id, k, def] of [['waveShow', 'w2v.wave', true], ['vuShow', 'w2v.vu', false]]) {
  const el = $(id); el.checked = def;
  try { const v = localStorage.getItem(k); if (v !== null) el.checked = v === '1'; } catch { /* private window */ }
  el.addEventListener('change', () => { try { localStorage.setItem(k, el.checked ? '1' : '0'); } catch { /* private window */ } drawWave(); vuUpdate(); });
}
// ---- Kmečometar (always above the minimap): an analog meter of how worked up the watched player (fog / player view) sounds now, else one meter
// a team (its member furthest from their normal), in R (Rubelj) from −2 to +2: the frame intensity (frameIntensity:
// against their whole-game normal, in units of their spread) furthest from 0 over the last 120 ms of game time, 0 in
// silence. Positive values hold: the needle stays at a peak 1.5 s and then falls back to 0 over 2 s, unless it goes
// higher meanwhile; below 0 (and once the peak is gone) it shows the value now. The needle has a little inertia
// (~60 ms). Placed by placeVu: above the minimap and its buttons (player view: by the game's own minimap, top left).
const VU_LIM = 2, VU_HOLD = 1500, VU_FALL = 2000, VU_DEG = 45, VU_W = 172, VU_CX = 86, VU_CY = 118, VU_R = 92;
const vu = { el: $('vuPanel'), sig: '', meters: [], cache: new Map(), raf: 0, last: 0, placed: 0 };
function vuFrames(p) {
  const key = `${voice.a.done}/${voice.a.total}`, now = performance.now(); let c = vu.cache.get(p);   // while analysing: at most once a second
  if (!c || c.key !== key && (voice.a.ready || now - c.made > 1000)) { const fr = voice.a.frames(p); vu.cache.set(p, c = { key, made: now, t: Float64Array.from(fr, f => f.t), v: frameIntensity(fr) }); }
  return c;
}
function vuNow(p, tick) {
  const { t, v } = vuFrames(p), from = tick - 120 / st.tickMs;
  let lo = 0, hi = t.length; while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] <= tick) lo = m + 1; else hi = m; }
  let best = 0; for (let i = lo - 1; i >= 0 && t[i] > from; i--) if (Math.abs(v[i]) > Math.abs(best)) best = v[i];
  return best;
}
const vuAngle = x => VU_DEG * Math.max(-1.08, Math.min(1.08, x / VU_LIM));   // a little past the end stops: pinned
const vuPt = (deg, r) => [VU_CX + r * Math.sin(deg * Math.PI / 180), VU_CY - r * Math.cos(deg * Math.PI / 180)];
function vuFace(rgb) {
  const arc = (a, b, r) => { const [x0, y0] = vuPt(vuAngle(a), r), [x1, y1] = vuPt(vuAngle(b), r); return `M${x0.toFixed(1)} ${y0.toFixed(1)}A${r} ${r} 0 0 1 ${x1.toFixed(1)} ${y1.toFixed(1)}`; };
  let s = `<svg class="vuFace" viewBox="0 0 ${VU_W} 104"><rect x="1" y="1" width="${VU_W - 2}" height="102" rx="7" class="vuBg"/>` +
    `<path d="${arc(-2, 2, VU_R)}" class="vuArc"/><path d="${arc(1, 2, VU_R - 3)}" class="vuHot"/><path d="${arc(-2, -1, VU_R - 3)}" class="vuCool"/>`;
  for (let k = -4; k <= 4; k++) {
    const a = vuAngle(k / 2), [x0, y0] = vuPt(a, VU_R), [x1, y1] = vuPt(a, VU_R + (k % 2 ? 5 : 9));
    s += `<line x1="${x0.toFixed(1)}" y1="${y0.toFixed(1)}" x2="${x1.toFixed(1)}" y2="${y1.toFixed(1)}" class="vuTick"/>`;
    if (!(k % 2)) { const [tx, ty] = vuPt(a, VU_R + 17); s += `<text x="${tx.toFixed(1)}" y="${(ty + 3).toFixed(1)}" class="vuNum${k > 0 ? ' hot' : ''}">${k > 0 ? '+' : k < 0 ? '−' : ''}${Math.abs(k / 2)}</text>`; }
  }
  s += `<text x="${VU_CX}" y="62" class="vuUnit">R</text><text x="${VU_CX}" y="78" class="vuBrand">Kmečometar</text>`;
  s += `<g class="vuNd"><line x1="${VU_CX}" y1="${VU_CY}" x2="${VU_CX}" y2="${VU_CY - VU_R + 2}" class="vuNdBack"/><line x1="${VU_CX}" y1="${VU_CY}" x2="${VU_CX}" y2="${VU_CY - VU_R + 2}" stroke="rgb(${rgb})" class="vuNdFront"/></g>`;
  return s + `<rect x="1" y="94" width="${VU_W - 2}" height="9" class="vuFoot"/></svg>`;
}
function vuUpdate() {
  const tracks = st.session && voice.on && $('vuShow').checked ? voiceTracks() : new Map();
  const groups = tracks.size ? statsGroups(st.session.mem()).map(g => ({ ...g, ps: g.members.filter(p => tracks.has(p)) })).filter(g => g.ps.length) : [];
  if (vu.el.hidden !== !groups.length) { vu.el.hidden = !groups.length; if (st.session) requestAnimationFrame(() => { placeVu(); placeHud(); }); }
  if (!groups.length) { cancelAnimationFrame(vu.raf); vu.raf = 0; vu.sig = ''; return; }
  voiceEnsure();
  const sig = groups.map(g => `${g.name}:${g.ps.join()}:${g.rgb}`).join('/');
  if (sig !== vu.sig) {
    vu.sig = sig;
    vu.el.innerHTML = groups.map(g => `<div class="vuMeter">${vuFace(g.rgb)}<div class="vuLegend"><span><i style="background:rgb(${g.rgb})"></i>${esc(g.name)} <b>0.0 R</b></span></div></div>`).join('');
    const els = vu.el.querySelectorAll('.vuMeter');
    vu.meters = groups.map((g, i) => ({ ps: g.ps, nd: els[i].querySelector('.vuNd'), txt: els[i].querySelector('.vuLegend b'), x: 0, held: 0, at: 0, shown: '' }));
    vu.el._k = null; placeVu();
  }
  if (!vu.raf) vu.raf = requestAnimationFrame(vuTick);
}
function placeVu() {
  if (vu.el.hidden) return;
  const par = vu.el.offsetParent; let css = '';
  if (par && !narrow.matches) {
    const flip = document.body.classList.contains('flip') && !st.pv.on, near = flip ? 'right' : 'left', far = flip ? 'left' : 'right';
    if (st.pv.on && st.pv.rect) {
      // the player view: the game's minimap is at its screen's top left: in the margin left of the screen, at the
      // top (stacked); a narrow margin: the top-left corner, smaller
      const d = window.devicePixelRatio || 1, m = st.pv.rect.x / d;
      const w = m >= 132 ? Math.min(VU_W, m - 20) : 120, left = m >= 132 ? Math.round((m - w) / 2) : 12;
      css = `left: ${left}px; right: auto; top: 12px; bottom: auto; transform: none; width: ${Math.round(w)}px; flex-direction: column;`;
    } else {   // above the minimap: over its button row, as wide as the minimap (the players panel ends above it)
      const pr = par.getBoundingClientRect(), b = $('mapBtns').getBoundingClientRect(), w = Math.max(miniCard.offsetWidth, 200);
      css = `${far}: auto; ${near}: 12px; top: auto; bottom: ${Math.round(pr.bottom - b.top + 8)}px; transform: none; width: ${w}px;`;
    }
  }
  if (vu.el._k !== css) { vu.el.style.cssText = css; vu.el._k = css; }
}
function vuTick(now) {
  vu.raf = 0; if (vu.el.hidden || !st.session) return;
  const dt = Math.min(100, now - (vu.last || now)); vu.last = now;
  if (now - vu.placed > 500) { vu.placed = now; placeVu(); }
  const tick = st.session.tick;
  for (const n of vu.meters) {
    let y = 0; for (const p of n.ps) { const v = vuNow(p, tick); if (Math.abs(v) > Math.abs(y)) y = v; }
    const age = now - n.at, pk = age <= VU_HOLD ? n.held : n.held * Math.max(0, 1 - (age - VU_HOLD) / VU_FALL);
    if (y > 0 && y >= pk) { n.held = y; n.at = now; }
    const want = Math.max(y, pk) > 0 ? Math.max(y, pk) : y;   // a positive peak while it lasts, else the value now
    n.x += (want - n.x) * (1 - Math.exp(-dt / 60));
    const k = `${vuAngle(n.x).toFixed(1)}|${want.toFixed(1)}`;
    if (k === n.shown) continue; n.shown = k;
    const [a, txt] = k.split('|');
    n.nd.setAttribute('transform', `rotate(${a} ${VU_CX} ${VU_CY})`);
    n.txt.textContent = `${+txt > 0 ? '+' : +txt < 0 ? '−' : ''}${Math.abs(+txt).toFixed(1)} R`;
  }
  vu.raf = requestAnimationFrame(vuTick);
}
// ---- Kurčometar (kurcometar.js): both teams always (it compares the whole lobby), "so far"
function kurcTab(m, tick, rgbOf, bw) {
  const ps = st.startPlayers || readPlayers(m), half = Math.ceil(ps.length / 2), teams = [ps.slice(0, half), ps.slice(half)].filter(t => t.length);
  const minutes = tick * st.tickMs / 60000, tracks = voice.on ? voiceTracks() : new Map();
  const sr = mstats.series(tick, mstats.read(m)), cost = t => unitCost(m, t);
  const players = [];
  for (const team of teams) for (const p of team) {
    const mm = {}, ids = team.map(x => x.id);
    if (minutes >= 1) {
      if (tracks.has(p.id)) {
        voiceEnsure();
        // R·seconds a minute of speech (R cut at ±2): worked up (above 0) counts fully, calm (below 0) half
        const { t, v } = vuFrames(p.id); let w = 0;
        for (let i = 0; i < t.length && t[i] <= tick; i++) if (Number.isFinite(v[i])) { const r = Math.max(-2, Math.min(2, v[i])); w += r > 0 ? r : r / 2; }
        mm.kmec = w * 0.04 / minutes;
      }
      if (st.tracker && st.tracker.peerOf) mm.epm = st.tracker.commandsUpTo(st.tracker.peerOf[p.id], st.session.turn) / minutes;
      const ap = sr.get([p.id], 'alivePoints'); if (ap.length) mm.army = Math.max(...ap);   // the biggest combat army they ever had
      // fighting away from home: value killed × 2 + value lost (lumber × 3, oil × 4), more the further from where
      // they started (MatchStats.aggression), a minute
      mm.aggro = mstats.aggression(tick, p.id, ids, t => cost(t).reduce((x, c, k) => x + c * RES_W[k], 0)) / minutes;
    }
    players.push({ id: p.id, m: mm });
  }
  const res = kurcometar(players), nm = p => st.pv.names[p.id] || p.name || `Player ${p.id + 1}`;
  return kurcHtml(teams.map((t, i) => ({ name: `Team ${i + 1}`, rgb: TEAM_RGB[i], players: t.map(p => ({ id: p.id, name: nm(p), rgb: rgbOf(p.id), m: null })) })), res, Math.min(bw, 760), minutes);
}
sw.body.addEventListener('click', e => {
  if (e.target.closest('.voiceOnBtn')) setVoice(true);
  else if (e.target.closest('.voiceOffBtn')) setVoice(false);
});
// Pointing at an icon, or a click on it (on and off; phones have no pointing): marks on the time axis of that group's
// charts, when those were made (up) and lost / killed (down; red). mk: the icon's data-mk (u:group:type,
// k:group:type:victims' player, r:group:tick), or null to clear.
function statsMarks(mk) {
  const [kind, gs, a, b] = (mk || '').split(':'), gi = +gs, g = sw.groups && sw.groups[gi];
  let made = [], lost = [];
  if (g && kind === 'u') ({ made, lost } = mstats.typeTimes(sw.tick, g.members, +a));
  else if (g && kind === 'k') lost = mstats.killTimes(sw.tick, g.members, +a, +b);
  else if (g && kind === 'r') made = [+a];
  for (const div of sw.body.querySelectorAll('.stCharts > div')) {
    const svg = div.querySelector('svg.stChart'), gEl = svg && svg.querySelector('g.marks'); if (!gEl) continue;
    if (!g || +div.dataset.g !== gi) { if (gEl.innerHTML) gEl.innerHTML = ''; continue; }
    const L = +svg.dataset.l, W = +svg.dataset.w, tmax = +svg.dataset.tmax, y = +svg.dataset.b, X = k => (L + W * Math.min(k, tmax) / tmax).toFixed(1);
    gEl.innerHTML = made.map(k => `<path class="mk made" d="M${X(k)} ${y - 7}l-4 7h8z"/>`).join('') +
      lost.map(k => `<path class="mk lost" d="M${X(k)} ${y + 7}l-4 -7h8z"/>`).join('');
  }
}
sw.body.addEventListener('pointerover', e => { const t = e.target.closest('.stTile[data-mk]'); if (t) statsMarks(sw.mark = t.dataset.mk); });
sw.body.addEventListener('pointerout', e => { const t = e.target.closest('.stTile[data-mk]'); if (t && !t.contains(e.relatedTarget)) statsMarks((sw.mark = null) || sw.pin); });
sw.body.addEventListener('click', e => {
  const t = e.target.closest('.stTile[data-mk]'); if (!t) return;
  sw.pin = sw.pin === t.dataset.mk ? null : t.dataset.mk;
  for (const x of sw.body.querySelectorAll('.stTile.pin')) x.classList.remove('pin');
  if (sw.pin) t.classList.add('pin');
  statsMarks(sw.pin);
});
// chart hover: a line at the nearest sample and every series' value there
function statsHover(h) {
  const svg = h && sw.charts && document.elementFromPoint(h.x, h.y)?.closest('svg.stChart');
  for (const c of sw.body.querySelectorAll('svg.stChart .cur')) c.setAttribute('visibility', 'hidden');
  if (!svg) { sw.tip.hidden = true; return; }
  const ch = sw.charts[+svg.parentElement.dataset.chart], t = sw.charts.t; if (!ch || !t.length) { sw.tip.hidden = true; return; }
  const r = svg.getBoundingClientRect(), L = +svg.dataset.l, W = +svg.dataset.w, tmax = +svg.dataset.tmax;
  const want = Math.max(0, Math.min(1, (h.x - r.left - L) / W)) * tmax;
  let i = 0; for (let k = 1; k < t.length; k++) if (Math.abs(t[k] - want) < Math.abs(t[i] - want)) i = k;
  const x = L + W * t[i] / tmax, cur = svg.querySelector('.cur');
  cur.setAttribute('x1', x); cur.setAttribute('x2', x); cur.setAttribute('visibility', 'visible');
  sw.tip.innerHTML = `<div class="t">${esc(ch.title)} · ${fmtTime(t[i] * st.tickMs)}</div>` +
    ch.tip.map(s => `<div><i style="background:rgb(${s.rgb})"></i>${esc(s.label)}: <b>${s.fmt ? esc(s.fmt(i)) : fmtNum(s.v[i])}</b></div>`).join('');
  sw.tip.hidden = false;
  const wr = sw.el.getBoundingClientRect(), tw = sw.tip.offsetWidth, th = sw.tip.offsetHeight;
  let lx = h.x - wr.left + 14, ly = h.y - wr.top + 14;
  if (lx + tw > wr.width - 8) lx = h.x - wr.left - tw - 14;
  if (ly + th > wr.height - 8) ly = h.y - wr.top - th - 14;
  sw.tip.style.left = `${Math.max(4, lx)}px`; sw.tip.style.top = `${Math.max(4, ly)}px`;
}
sw.body.addEventListener('pointermove', e => { sw.hover = { x: e.clientX, y: e.clientY }; statsHover(sw.hover); });
sw.body.addEventListener('pointerleave', () => { sw.hover = null; statsHover(null); });

// ---- one HUD column: score strip at the top, the players panel below it, the minimap at the bottom. When the panel
// does not fit between them it goes to the edge (top) and the score strip moves next to it, towards the centre.
// The column sits on the left and moves to the right edge while the view is at the map's left edge, so it does not
// cover it; back when the view leaves it or reaches the right edge (body.flip). 96 px of hysteresis keeps it from
// jumping at the threshold; while the minimap is dragged it waits for the release.
// M picks the side: auto (as above), always left, always right.
const miniCard = $('miniCard');
// the timeline's height (CSS --ctl-h): the panels and the minimap sit above it
new ResizeObserver(() => { document.body.style.setProperty('--ctl-h', `${ui.controls.offsetHeight}px`); if (st.session) placeHud(); if (document.body.classList.contains('setOpen')) placeSetPop(); }).observe(ui.controls);
let hudW = 0, hudSide = 'auto';
try { hudSide = ['left', 'right'].includes(localStorage.getItem('w2v.side')) ? localStorage.getItem('w2v.side') : 'auto'; } catch { /* private window */ }
// The buttons by the minimap in the player view (no minimap of ours there): a row from the bottom-left corner when it
// fits in the margin left of the game's screen, else a column up the edge (a second one when the window is short)
function placeMapBtns() {
  const el = $('mapBtns'), d = window.devicePixelRatio || 1;
  let col = false;
  if (st.pv.on && st.pv.rect && !narrow.matches && !lsPhone.matches) {
    const btns = [...el.children].filter(b => b.offsetParent), rowW = btns.length * 36 + Math.max(0, btns.length - 1) * 5;
    col = rowW + 24 > st.pv.rect.x / d;
  }
  if (el.classList.contains('col') !== col) {
    el.classList.toggle('col', col);
    el.style.maxHeight = col ? 'calc(100vh - var(--hud-b) - 24px)' : '';
  }
}
const FLIP_TILES = 8;
// the watched player's selection, [left, right] in map pixels (null: nobody watched / nothing selected)
function selSpan(m) {
  const p = watched(); if (p < 0) return null;
  const sel = selectionOf(m, p).filter(u => !(m.r16(u + 0x1e) & 8));
  if (!sel.length) return null;
  let x0 = Infinity, x1 = -Infinity;
  for (const u of sel) { const x = m.s16(u), t = m.r8(u + 0x27); x0 = Math.min(x0, x); x1 = Math.max(x1, x + 32 * m.r16(A.TypeSize + 4 * t)); }
  return [x0, x1];
}
// the panels' side: auto (away from the map edge), left, right; M or the settings; remembered
function setHudSide(v) {
  hudSide = ['left', 'right'].includes(v) ? v : 'auto';
  try { localStorage.setItem('w2v.side', hudSide); } catch { /* private window */ }
  $('hudSide').value = hudSide;
  if (hudSide !== 'auto') document.body.classList.toggle('flip', hudSide === 'right');
  if (st.session) placeHud();
}
$('hudSide').value = hudSide;
$('hudSide').onchange = () => setHudSide($('hudSide').value);
function placeSides() {
  if (narrow.matches) { placeHud(); return; }
  if (hudSide !== 'auto') document.body.classList.toggle('flip', hudSide === 'right');
  else if (!miniDrag) {
    // the panels go to the other side only when the map edge on their side is under them, the other edge is off
    // the screen past their width, and the watched player's selection is within FLIP_TILES of their edge; the
    // same for either side, mirrored. Otherwise (no selection near it) they stay where they are
    const d = window.devicePixelRatio || 1, k = st.view.scale / d, W = ui.view.width / d;
    const L = -st.view.x * k, R = L + mapPx() * k, P = hudW + 12;
    const on = document.body.classList.contains('flip'), sp = selSpan(st.session.mem()), E = FLIP_TILES * 32;
    if (!on && L > -P && R > W + P && sp && sp[0] < E) document.body.classList.add('flip');
    else if (on && R < W + P && L < -P && sp && mapPx() - sp[1] < E) document.body.classList.remove('flip');   // the same, mirrored
  }
  placeHud();
}
function placeHud() {
  placeMapBtns();
  if (narrow.matches || st.pv.on) { ui.side.style.cssText = ui.score.style.cssText = ''; ui.side._k = ui.score._k = ''; placeVu(); return; }
  const flip = document.body.classList.contains('flip'), near = flip ? 'right' : 'left', far = flip ? 'left' : 'right';
  const panel = !document.body.classList.contains('sideMin'), Hs = ui.score.offsetHeight;   // 0 while hidden
  // desktop: the buttons are a row above the minimap; a phone on its side has them as a column along the edge, so the
  // panel and the score strip start past it (and may reach down to the minimap)
  const col = lsPhone.matches, x0 = col ? 12 + $('mapBtns').offsetWidth + 8 : 12;
  const vuH = !vu.el.hidden && !col ? vu.el.offsetHeight + 8 : 0;   // the Kmečometar above the minimap's buttons
  const bottom = miniCard.getBoundingClientRect().top - (col ? 8 : 52) - vuH;
  const stack = !panel || 12 + (Hs && Hs + 8) + ui.side.scrollHeight <= bottom, top = stack ? 12 + (Hs && Hs + 8) : 12;
  const sw = panel ? ui.side.offsetWidth : 0, cw = ui.score.offsetWidth;
  const set = (el, css) => { if (el._k !== css) { el.style.cssText = css; el._k = css; } };
  set(ui.side, `${near}: ${x0}px; ${far}: auto; top: ${top}px; max-height: ${Math.max(col ? 80 : 120, bottom - top)}px;`);
  set(ui.score, `${near}: ${stack ? x0 : x0 + sw + 8}px; ${far}: auto;`);
  hudW = Math.max(miniCard.offsetWidth, x0 - 12 + (stack ? Math.max(sw, cw) : sw + 8 + cw));
  placeVu();
}
// ---- the players panel can be folded away (Y, or its button above the minimap); remembered per browser
// Panel / score strip / minimap choices are remembered per mode (desktop, upright phone '.p', phone on its side '.ls');
// on its side they start hidden.
const prefMode = () => narrow.matches ? '.p' : lsPhone.matches ? '.ls' : '';
function prefOn(k, dflt) { try { const v = localStorage.getItem(`w2v.${k}${prefMode()}`); return v === null ? dflt : v === '1'; } catch { return dflt; } }
function setPref(k, on) { try { localStorage.setItem(`w2v.${k}${prefMode()}`, on ? '1' : ''); } catch { /* private window */ } }
function setSideMin(on) {
  document.body.classList.toggle('sideMin', on); ui.sideOpen.classList.toggle('on', !on); ui.sideOpen.setAttribute('aria-pressed', String(!on));
  setPref('sideMin', on);
  if (st.session) placeHud();
}
ui.sideOpen.onclick = () => setSideMin(!document.body.classList.contains('sideMin'));
const miniBtn = $('miniBtn');
function setMiniShown(on) {
  document.body.classList.toggle('miniOff', !on); miniBtn.classList.toggle('on', on); miniBtn.setAttribute('aria-pressed', String(on));
  setPref('miniOff', !on);
  if (st.session) placeHud();
}
miniBtn.onclick = () => setMiniShown(document.body.classList.contains('miniOff'));
// phones: the menu (top bar: replays, Share), the timeline's settings row, the players sheet
$('menuBtn').onclick = () => document.body.classList.toggle('menuOpen');
// the settings popup (the gear): view toggles, the player view's options, sound; closes on Esc or a click on the map
function setSettingsOpen(on) { document.body.classList.toggle('setOpen', on); $('setBtn').setAttribute('aria-expanded', String(on)); if (on) placeSetPop(); }
// right above the gear, its right edge on the gear's (phones: across the screen, CSS)
function placeSetPop() {
  const pop = $('setPop'), par = pop.offsetParent;
  if (!par || narrow.matches || lsPhone.matches) { pop.style.right = pop.style.bottom = ''; return; }
  const pr = par.getBoundingClientRect(), b = $('setBtn').getBoundingClientRect(), c = ui.controls.getBoundingClientRect();
  pop.style.right = `${Math.max(8, Math.round(pr.right - b.right))}px`;
  pop.style.bottom = `${Math.round(pr.bottom - c.top + 8)}px`;
}
addEventListener('resize', () => { if (document.body.classList.contains('setOpen')) placeSetPop(); });
$('setBtn').onclick = () => setSettingsOpen(!document.body.classList.contains('setOpen'));
$('setX').onclick = () => setSettingsOpen(false);
document.querySelector('.sideHead').onclick = e => { if (narrow.matches && !e.target.closest('button')) document.body.classList.toggle('sheetOpen'); };
ui.view.addEventListener('pointerdown', () => { document.body.classList.remove('menuOpen'); setSettingsOpen(false); if (narrow.matches) document.body.classList.remove('sheetOpen'); });
// ---- score strip on / off and the timeline's mode (auto / show / hide), buttons above the minimap; remembered
const scoreBtn = $('scoreBtn'), seekBtn = $('seekBtn');
const SEEK_MODES = { auto: ['show', 'Timeline: auto (fades while playing)'], show: ['hide', 'Timeline: always shown, under the map'], hide: ['auto', 'Timeline: hidden'] };
function setScoreShown(on) {
  document.body.classList.toggle('noScore', !on); scoreBtn.classList.toggle('on', on); scoreBtn.setAttribute('aria-pressed', String(on));
  setPref('noScore', !on);
}
function setSeekMode(mode) {
  if (!SEEK_MODES[mode]) mode = 'auto';
  document.body.classList.toggle('seek-show', mode === 'show'); document.body.classList.toggle('seek-hide', mode === 'hide');
  seekBtn.dataset.mode = mode; seekBtn.title = `${SEEK_MODES[mode][1]} — click / T: ${SEEK_MODES[SEEK_MODES[mode][0]][1].replace('Timeline: ', '')}`;
  try { localStorage.setItem('w2v.seek', mode); } catch { /* private window */ }
  wake();
}
scoreBtn.onclick = () => setScoreShown(document.body.classList.contains('noScore'));
seekBtn.onclick = () => setSeekMode(SEEK_MODES[seekBtn.dataset.mode][0]);
function applyPrefs() {
  const ls = lsPhone.matches;
  setSideMin(prefOn('sideMin', ls)); setScoreShown(!prefOn('noScore', ls)); setMiniShown(!prefOn('miniOff', ls));
  placeInspect();
}
applyPrefs();
for (const q of [narrow, lsPhone]) q.addEventListener('change', applyPrefs);
try { setSeekMode(localStorage.getItem('w2v.seek') || 'auto'); } catch { setSeekMode('auto'); }
// ---- keys: T timeline mode, S score strip, Y players panel, X full screen, M panels' side (auto / left / right)
let toastTimer = 0;
function toast(text) {
  ui.toast.textContent = text; ui.toast.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { ui.toast.hidden = true; }, 1200);
}
const HUD_KEYS = {
  t: () => { setSeekMode(SEEK_MODES[seekBtn.dataset.mode][0]); toast(SEEK_MODES[seekBtn.dataset.mode][1]); },
  s: () => { const on = document.body.classList.contains('noScore'); setScoreShown(on); toast(on ? 'Score strip shown' : 'Score strip hidden'); },
  y: () => { const on = document.body.classList.contains('sideMin'); setSideMin(!on); toast(on ? 'Players panel shown' : 'Players panel hidden'); },
  x: () => fullBtn.click(),
  b: () => copyBalloonStub(),
  k: () => setStats(sw.el.hidden),
  m: () => { setHudSide({ auto: 'left', left: 'right', right: 'auto' }[hudSide]); toast(`Panels: ${hudSide === 'auto' ? 'auto (away from the map edge)' : hudSide}`); },
};
// ---- full screen (timeline button); hidden where the page cannot go full screen (iPhone Safari)
const fullBtn = $('fullBtn');
fullBtn.hidden = !document.fullscreenEnabled;
fullBtn.onclick = () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen().catch(() => {});
document.addEventListener('fullscreenchange', () => fullBtn.firstElementChild.firstElementChild.setAttribute('href', document.fullscreenElement ? '#i-unfull' : '#i-full'));
// ---- timeline fill and the idle fade: while playing, the top bar and the timeline fade after 2.5 s without input
function seekFill() { ui.seek.style.setProperty('--p', `${100 * (ui.seek.value - ui.seek.min) / ((ui.seek.max - ui.seek.min) || 1)}%`); }
ui.seek.addEventListener('input', seekFill);
var idleTimer;   // var: setPlaying / setSeekMode may wake() before this line runs
function wake() {
  document.body.classList.remove('idle'); clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    const over = document.querySelector('#controls:hover, #bar:hover, #side:hover, select:focus');
    if (st.playing && !over && !narrow.matches) document.body.classList.add('idle'); else wake();   // (a docked timeline stays: CSS)
  }, 2500);
}
for (const ev of ['pointermove', 'pointerdown', 'keydown', 'wheel']) addEventListener(ev, wake, { passive: true });
const esc = s => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
ui.players.addEventListener('click', e => {
  const b = e.target.closest('[data-mic]'); if (!b) return;
  if (mic.focus >= 0) {   // linked: switch to picking by hand, starting from what plays now
    mic.picked = new Set([mic.focus]); ui.micLink.checked = false; ui.micLink.onchange();
  }
  mic.toggle(+b.dataset.mic); if (st.session) drawPlayers(st.session.mem());
});
// ---- commentary balloons (balloons.js) over the map, in the free view and in the player view's map pane
ui.balloons = $('balloons');
const balloons = new Balloons(ui.balloons);
function drawBalloons() {
  const s = st.session, d = window.devicePixelRatio || 1;
  // pinned balloons stay above the timeline when it floats over the map, and above the narrator's caption
  const wr = ui.wrap.getBoundingClientRect(), cr = ui.controls.hidden ? null : ui.controls.getBoundingClientRect();
  let bot = cr && cr.height && cr.top < wr.bottom ? cr.top - wr.top - 6 : wr.height;
  const cap = ui.balloons.querySelector('.caption'); if (cap) bot = Math.min(bot, cap.getBoundingClientRect().top - wr.top - 6);
  let project = null;
  if (st.pv.on && st.pv.frame) {
    const r = st.pv.rect, v = st.pv.lastView;
    if (r && v) {
      const L = (r.x + MAP_RECT.x * r.k) / d, T = (r.y + MAP_RECT.y * r.k) / d, k = r.k / d;
      const clip = { l: L, t: T, r: L + MAP_RECT.w * k, b: Math.min(bot, T + MAP_RECT.h * k) };
      project = (x, y) => ({ x: L + (x - v.x) * k, y: T + (y - v.y) * k, clip });
    }
  } else {
    const v = st.view, k = v.scale / d, clip = { l: 0, t: 0, r: wr.width, b: bot };
    project = (x, y) => ({ x: (x - v.x) * k, y: (y - v.y) * k, clip });
  }
  balloons.update(s.mem(), s.tick, st.tickMs, project, !!st.screen || !project);
}
// B: an entry for the balloons file, for the inspected unit (else the view's centre), now, into the clipboard
async function copyBalloonStub() {
  if (!st.session) return;
  const m = st.session.mem(), iu = st.inspect && refAlive(m, st.inspect) !== 'gone' ? st.inspect.addr : 0;
  let at;
  if (iu) at = { unit: (iu - m.r32(A.Units)) / 0x98 };
  else if (st.pv.on && st.pv.lastView) at = { x: st.pv.lastView.x + MAP_RECT.w / 2, y: st.pv.lastView.y + MAP_RECT.h / 2 };
  else at = viewCentre();
  const t = balloonStub({ tickMs: st.tickMs, tick: st.session.tick, ...at });
  toast(await copyText(t) ? `Balloon copied: ${iu ? `unit ${at.unit}` : 'map point'}` : t);
}
// who is talking (over the map, both views): names in their colours
function drawTalkers() {
  const el = ui.talkers, ps = st.session ? [...mic.talking].sort((a, b) => a - b) : [];
  const key = ps.map(p => mic.audible(p) ? p : `-${p}`).join(',');
  if (key === el._key) return;
  el._key = key; el.hidden = !ps.length;
  const m = st.session && st.session.mem();
  el.innerHTML = ps.map(p => {
    const c = st.tileset.rgb[m.r8(A.PlayerColor + p)] || [200, 200, 200];
    return `<span${mic.audible(p) ? '' : ' class="quiet" title="not listening (mic button in the players list)"'}><i style="background:rgb(${c.join(',')})"></i>${esc(st.pv.names[p] || `Player ${p + 1}`)}</span>`;
  }).join('');
}
