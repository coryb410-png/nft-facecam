// Cheek Beat on Cloudflare Workers: serves the game (files come from the GitHub repo, cached at
// Cloudflare's edge), verifies song runs, and keeps the high scores and whitelist wallets in D1.
// Bindings: DB (D1), ADMIN_KEY (secret), HASH_SALT (secret), ASSET_REF (git commit of the files).
const E=(function(){var module={exports:{}},exports=module.exports;
/* Cheek Beat scoring engine: replays a song run from its input log.
   Shared by the browser (to know what it will send) and the server (to verify a run).
   Input log: [[t, code], ...] with t in song seconds (game clock) and code
   0/1 = slap left/right, 2/3 = let go left/right, 4 = Frenzy started. */
(function(root){
'use strict';
function rng(seed){
  let a=0; for(const c of String(seed)) a=(a*31+c.charCodeAt(0))|0;
  return ()=>{ a=(a+0x6D2B79F5)|0; let t=Math.imul(a^(a>>>15),1|a); t=(t+Math.imul(t^(t>>>7),61|t))^t; return ((t^(t>>>14))>>>0)/4294967296; };
}
function decorate(chart,beatsMs,dk,seed){
  const R=rng(seed), P={easy:[0.12,0.025],medium:[0.18,0.03],hard:[0.2,0.035]}[dk];
  const gaps=beatsMs.slice(1).map((b,i)=>b-beatsMs[i]).sort((a,b)=>a-b);
  const bi=(gaps[gaps.length>>1]||500)/1000;
  const list=[];
  for(const [ms,lane] of chart){ const t=ms/1000; if(lane===2){ list.push({lane:0,t,pair:true}); list.push({lane:1,t,pair:true}); } else list.push({lane,t}); }
  list.sort((a,b)=>a.t-b.t);
  const nextIn=(i,l)=>{ for(let j=i+1;j<list.length;j++) if(list[j].lane===l) return list[j].t; return Infinity; };
  for(let i=0;i<list.length;i++){
    const n=list[i]; if(n.pair) continue;
    const gap=nextIn(i,n.lane)-n.t;
    const r1=R(), r2=R();
    if(gap!==Infinity&&gap>=2*bi&&r1<P[0]) n.dur=Math.min(2*bi,Math.floor((gap-0.5*bi)/(0.5*bi))*0.5*bi);
    else if(r2<P[1]) n.gold=true;
  }
  // turn some single hands into cactus notes, where there's room to react
  const pc={easy:0.05,medium:0.07,hard:0.08}[dk];
  const prevSame=(i,l)=>{ for(let j=i-1;j>=0;j--) if(list[j].lane===l) return list[j].t+(list[j].dur||0); return -Infinity; };
  // a cactus always gets clear space around it in its lane; on busy charts the hand or two crowding it are dropped
  for(let i=0;i<list.length;i++){
    const n=list[i]; if(n.pair||n.dur||n.gold||n.bad||n.drop||n.t<4) continue;
    const r=R(); if(r>=pc) continue;
    const near=[]; let ok=true;
    for(let j=i-1;j>=0&&list[j].t>n.t-0.6;j--){ const m=list[j]; if(m.lane!==n.lane||m.drop) continue; if(m.t+(m.dur||0)>n.t-0.34){ if(m.pair||m.dur||m.bad||m.gold) ok=false; else near.push(m); } }
    for(let j=i+1;j<list.length&&list[j].t<n.t+0.34;j++){ const m=list[j]; if(m.lane!==n.lane||m.drop) continue; if(m.pair||m.dur||m.bad||m.gold) ok=false; else near.push(m); }
    if(!ok||near.length>2) continue;
    n.bad=true; near.forEach(m=>m.drop=true);
  }
  for(let i=list.length-1;i>=0;i--) if(list[i].drop) list.splice(i,1);
  // and add a few more on beats where that cheek is clear
  const pb={easy:0.05,medium:0.08,hard:0.11}[dk];
  const spans=[[],[]]; for(const n of list) spans[n.lane].push([n.t,n.t+(n.dur||0)]);
  const clear=(l,t)=>spans[l].every(([a,b])=>t<a-0.35||t>b+0.35);
  const bads=[];
  for(let i=8;i<beatsMs.length;i++){
    const t=beatsMs[i]/1000, r=R(), l=R()<0.5?0:1;
    if(r<pb&&clear(l,t)){ bads.push({lane:l,t,bad:true}); spans[l].push([t,t]); }
  }
  list.push(...bads); list.sort((a,b)=>a.t-b.t);
  return list;
}
const MODES={
  easy:  {name:'Easy',  travel:1.9, bpm0:80,  bpmStep:2,   bpmMax:132, win:0.18, perf:0.08,  miss:5, meter0:70, lvlOff:0, dens:0.85, offFrom:6, dblFrom:8, sxtFrom:22, holdFrom:3},
  medium:{name:'Medium',travel:1.5, bpm0:96,  bpmStep:2.5, bpmMax:160, win:0.15, perf:0.065, miss:7, meter0:60, lvlOff:0, dens:1.0,  offFrom:2, dblFrom:4, sxtFrom:12, holdFrom:2},
  hard:  {name:'Hard',  travel:1.15,bpm0:112, bpmStep:3,   bpmMax:182, win:0.13, perf:0.05,  miss:9, meter0:55, lvlOff:4, dens:1.05, offFrom:0, dblFrom:2, sxtFrom:6,  holdFrom:1}
};
const LEAD=2.0, SMACK_NEED=30, FRENZY_SECS=10, STEP=1/120;
function buildNotes(S,dk,key){
  const list=decorate(S.charts[dk],S.beats,dk,key+'|'+dk);
  return list.map(n=>({lane:n.lane,t:LEAD+n.t,dur:n.dur||0,bad:!!n.bad,gold:!!n.gold}));
}
function grade(p,failed){
  const n=p.bull+p.close+p.miss, r=n?(p.bull+0.5*p.close)/n:0;
  if(failed) return {g:'F',r};
  return {g:r>=0.95?'S':r>=0.85?'A':r>=0.7?'B':r>=0.55?'C':'D',r};
}
function replay(S,key,dk,log){
  const M=MODES[dk]; if(!M||!S||!S.charts[dk]) throw new Error('bad song');
  const notes=buildNotes(S,dk,key).sort((a,b)=>a.t-b.t);
  let lastT=0; for(const n of notes) lastT=Math.max(lastT,n.t+n.dur);
  const endT=lastT+3;
  const p={score:0,combo:0,maxCombo:0,mult:1,bull:0,close:0,miss:0,gold:0,squeeze:0,dodged:0,ouch:0,frenzies:0};
  let meter=M.meter0, smack=0, frenzy=false, frenzyEnd=0, ready=false, failed=false, failedAt=0;
  const down=[0,0];
  const addSmack=v=>{ if(frenzy||ready) return; smack+=v; if(smack>=SMACK_NEED){ ready=true; smack=SMACK_NEED; } };
  let lo=0;   // first note that might still matter
  function press(lane,now){
    let target=null,bd=1e9,bad=null,bb=1e9,first=null,perfN=null,pd=1e9;
    for(let i=lo;i<notes.length;i++){
      const n=notes[i]; if(n.t>now+1) break;
      if(n.lane!==lane||n.hit||n.missed||n.safe) continue;
      const d=Math.abs(n.t-now);
      if(n.bad){ if(d<bb){bb=d;bad=n;} continue; }
      if(d<bd){bd=d;target=n;}
      if(d<=M.win&&(!first||n.t<first.t)) first=n;
      if(d<=M.perf&&d<pd){pd=d;perfN=n;}
    }
    if(perfN){ target=perfN; bd=pd; } else if(first){ target=first; bd=Math.abs(first.t-now); }
    if(bad&&bb<=M.perf*1.6&&!(target&&bd<=M.win&&bd<=bb)){
      bad.hit=true; p.ouch++; p.combo=0; p.mult=1; meter=Math.max(0,meter-M.miss*1.3);
      if(!frenzy&&!ready) smack=Math.max(0,smack-3); return;
    }
    const fz=frenzy?2:1;
    if(target&&bd<=M.win){
      target.hit=true; const gm=target.gold?5:1;
      if(bd<=M.perf){
        p.combo++; p.bull++; if(p.combo>p.maxCombo) p.maxCombo=p.combo;
        p.mult=1+Math.min(3,Math.floor(p.combo/10));
        p.score+=100*gm*p.mult*fz; meter=Math.min(100,meter+3); addSmack(target.gold?5:1);
      } else {
        p.combo=0; p.mult=1; p.close++; p.score+=40*gm*fz; meter=Math.min(100,meter+1); addSmack(target.gold?2:0.5);
      }
      if(target.gold) p.gold++;
      if(target.dur){ target.holding=true; target.lastTick=now; }
    } else meter=Math.max(0,meter-1.5);
  }
  function tick(now){
    for(let i=lo;i<notes.length;i++){
      const n=notes[i]; if(n.t>now+1) break;
      if(n.holding){
        const end=n.t+n.dur, fz=frenzy?2:1;
        if(down[n.lane]<=0&&now<end-0.12){ n.holding=false; n.done=true; continue; }
        while(n.lastTick+0.1<=Math.min(now,end)){ n.lastTick+=0.1; p.score+=10*p.mult*fz; }
        if(now>=end){ n.holding=false; n.done=true; p.score+=100*p.mult*fz; p.squeeze++; addSmack(1); }
        continue;
      }
      if(n.bad){ if(!n.hit&&!n.safe&&now>n.t+M.win){ n.safe=true; p.dodged++; p.score+=20; } continue; }
      if(!n.hit&&!n.missed&&now>n.t+M.win){
        n.missed=true; p.miss++; p.combo=0; p.mult=1; meter=Math.max(0,meter-M.miss);
        if(!frenzy&&!ready) smack=Math.max(0,smack-2);
      }
    }
    while(lo<notes.length){ const n=notes[lo]; if(n.holding||n.t+n.dur>now-1.5) break; lo++; }
    if(frenzy&&now>=frenzyEnd){ frenzy=false; smack=0; }
    if(meter<=0&&!failed){ failed=true; failedAt=now; }
  }
  const ev=log.slice().sort((a,b)=>a[0]-b[0]);
  let ei=0;
  for(let t=0;t<=endT&&!failed;t+=STEP){
    while(ei<ev.length&&ev[ei][0]<=t){
      const [et,c]=ev[ei++];
      if(c===0||c===1){ down[c]++; press(c,et); }
      else if(c===2||c===3){ down[c-2]=Math.max(0,down[c-2]-1); }
      else if(c===4){ if(ready&&!frenzy){ ready=false; frenzy=true; frenzyEnd=et+FRENZY_SECS; smack=SMACK_NEED; p.frenzies++; } }
      if(failed) break;
    }
    tick(t);
  }
  const G=grade(p,failed);
  return {score:Math.round(p.score),grade:G.g,accuracy:G.r,won:!failed,failedAt,notes:notes.filter(n=>!n.bad).length,
    bull:p.bull,close:p.close,miss:p.miss,maxCombo:p.maxCombo,gold:p.gold,squeeze:p.squeeze,dodged:p.dodged,ouch:p.ouch,frenzies:p.frenzies,endT};
}
const api={replay,buildNotes,decorate,rng,MODES,LEAD};
if(typeof module!=='undefined'&&module.exports) module.exports=api; else root.CBEngine=api;
})(typeof self!=='undefined'?self:this);

return module.exports;}).call({});
const KECCAK=(function(){var module={exports:{}},exports=module.exports;
// Minimal Keccak-256 (the Ethereum variant, original padding), for EIP-55 address checksums.

const RC = ['0x1','0x8082','0x800000000000808a','0x8000000080008000','0x808b','0x80000001','0x8000000080008081','0x8000000000008009','0x8a','0x88','0x80008009','0x8000000a','0x8000808b','0x800000000000008b','0x8000000000008089','0x8000000000008003','0x8000000000008002','0x8000000000000080','0x800a','0x800000008000000a','0x8000000080008081','0x8000000000008080','0x80000001','0x8000000080008008'].map(BigInt);
const ROT = [0,1,62,28,27,36,44,6,55,20,3,10,43,25,39,41,45,15,21,8,18,2,61,56,14];
const M64 = (1n << 64n) - 1n;
const rotl = (x, n) => n ? ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64 : x;
function f(s) {
  for (let r = 0; r < 24; r++) {
    const C = [0, 1, 2, 3, 4].map(x => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
    for (let x = 0; x < 5; x++) { const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1); for (let y = 0; y < 25; y += 5) s[y + x] ^= D; }
    const B = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], ROT[x + 5 * y]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x + 5 * y] = B[x + 5 * y] ^ ((~B[(x + 1) % 5 + 5 * y] & M64) & B[(x + 2) % 5 + 5 * y]);
    s[0] ^= RC[r];
  }
}
function keccak256(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  const rate = 136, s = new Array(25).fill(0n);
  const padded = Buffer.alloc(Math.ceil((bytes.length + 1) / rate) * rate);
  bytes.copy(padded); padded[bytes.length] ^= 0x01; padded[padded.length - 1] ^= 0x80;
  for (let o = 0; o < padded.length; o += rate) {
    for (let i = 0; i < rate / 8; i++) s[i] ^= padded.readBigUInt64LE(o + i * 8);
    f(s);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(s[i], i * 8);
  return out.toString('hex');
}
module.exports = { keccak256 };

return module.exports;})();
const REPO = 'https://raw.githubusercontent.com/coryb410-png/nft-facecam/';
const QUALIFY = 300000, IP_WALLET_CAP = 3;
let CHARTS = null, chartsRef = null, migrated = false;

const J = (obj, code = 200, headers = {}) => new Response(JSON.stringify(obj), { status: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
const T = (txt, code = 200, headers = {}) => new Response(txt, { status: code, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
const hex = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
async function sha(s) { const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join(''); }
const cleanX = v => { let h = String(v || '').trim(); const m = h.match(/^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/([^/?#\s]+)/i); if (m) h = m[1]; h = h.replace(/^@/, ''); return /^[A-Za-z0-9_]{1,15}$/.test(h) ? h : ''; };
const cleanPid = v => /^[a-z0-9-]{8,40}$/i.test(String(v || '')) ? String(v) : '';
const short = w => w.slice(0, 6) + '…' + w.slice(-4);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const csvCell = v => { let s = String(v == null ? '' : v); if (/^[=+\-@]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
function toChecksum(addr) { const a = addr.toLowerCase().replace(/^0x/, ''), h = KECCAK.keccak256(a); let o = '0x'; for (let i = 0; i < 40; i++) o += parseInt(h[i], 16) >= 8 ? a[i].toUpperCase() : a[i]; return o; }
function checkWallet(w) {
  w = String(w || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(w)) return { ok: false, why: 'That isn\'t an Ethereum address. It should start with 0x and have 40 letters and numbers after it.' };
  const sum = toChecksum(w), mixed = /[a-f]/.test(w.slice(2)) && /[A-F]/.test(w.slice(2));
  if (mixed && w !== sum) return { ok: false, why: 'That address has a typo (its capital letters don\'t match). Copy it again from your wallet.' };
  if (/^0x0{40}$/.test(w)) return { ok: false, why: 'That\'s the empty address. Paste your own wallet address.' };
  return { ok: true, lower: w.toLowerCase(), checksum: sum };
}
const buckets = new Map();
function limited(key, max, perMs) { const now = Date.now(), b = buckets.get(key) || { n: 0, t: now }; if (now - b.t > perMs) { b.n = 0; b.t = now; } b.n++; buckets.set(key, b); if (buckets.size > 5000) buckets.clear(); return b.n > max; }

const ext = p => (p.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.mp3': 'audio/mpeg', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.css': 'text/css' };
async function fromRepo(env, file, ttl) {
  const r = await fetch(REPO + env.ASSET_REF + '/' + file, { cf: { cacheTtl: ttl, cacheEverything: true } });
  if (!r.ok) throw new Error('asset ' + file + ' ' + r.status);
  return r;
}
async function charts(env) {
  if (!CHARTS || chartsRef !== env.ASSET_REF) { CHARTS = await (await fromRepo(env, 'charts.json', 31536000)).json(); chartsRef = env.ASSET_REF; }
  return CHARTS;
}
async function serveStatic(env, url, method) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/' || p === '') p = '/index.html';
  if (p.includes('..') || !/^\/[A-Za-z0-9._\/-]+$/.test(p) || p === '/test.html') return T('Not found', 404);
  let r;
  try { r = await fromRepo(env, 'public' + p, 31536000); } catch (e) { return T('Not found', 404); }
  const e = ext(p);
  return new Response(method === 'HEAD' ? null : r.body, { status: 200, headers: { 'Content-Type': TYPES[e] || 'application/octet-stream',
    'Cache-Control': e === '.mp3' ? 'public, max-age=604800' : 'public, max-age=60' } });
}

async function migrate(db) {
  if (migrated) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, song TEXT NOT NULL, diff TEXT NOT NULL, player TEXT NOT NULL, x TEXT,
      started_at INTEGER NOT NULL, finished_at INTEGER, score INTEGER, grade TEXT, won INTEGER DEFAULT 0, qualified INTEGER DEFAULT 0,
      claim_token TEXT UNIQUE, claimed INTEGER DEFAULT 0, ip_hash TEXT, detail TEXT)`),
    db.prepare('CREATE INDEX IF NOT EXISTS runs_board ON runs (song, diff, won, score DESC)'),
    db.prepare('CREATE INDEX IF NOT EXISTS runs_player ON runs (player)'),
    db.prepare(`CREATE TABLE IF NOT EXISTS wallets (wallet TEXT PRIMARY KEY, wallet_checksum TEXT NOT NULL, x TEXT, score INTEGER NOT NULL,
      song TEXT NOT NULL, diff TEXT NOT NULL, run_id TEXT NOT NULL, ip_hash TEXT, player TEXT, created_at INTEGER NOT NULL)`),
    db.prepare('CREATE INDEX IF NOT EXISTS wallets_player ON wallets (player)'),
    db.prepare('CREATE INDEX IF NOT EXISTS wallets_ip ON wallets (ip_hash)'),
  ]);
  await db.prepare('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)').run();
  migrated = true;
}
// one-time move of the runs and wallets saved by the old Render server
async function importOld(env) {
  if (!env.OLD_EXPORT_URL || !/^https:\/\/cheek-beat\.onrender\.com\/admin\/export\.json\?key=/.test(env.OLD_EXPORT_URL)) return;
  const db = env.DB;
  if (await db.prepare("SELECT v FROM meta WHERE k='imported'").first()) return;
  const r = await fetch(env.OLD_EXPORT_URL, { headers: { 'User-Agent': 'cheek-beat-worker' } });
  if (!r.ok) throw new Error('old export ' + r.status);
  const n = await importRows(db, await r.json());
  await db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('imported', ?1)").bind(JSON.stringify({ at: new Date().toISOString(), ...n })).run();
}
async function importRows(db, b) {
  const stmts = [];
  for (const r of b.runs || []) stmts.push(db.prepare(`INSERT OR IGNORE INTO runs (id, song, diff, player, x, started_at, finished_at, score, grade, won, qualified, claim_token, claimed, ip_hash, detail)
    VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)`).bind(r.id, r.song, r.diff, r.player, r.x || null, Date.parse(r.started_at) || Date.now(), r.finished_at ? Date.parse(r.finished_at) : null,
    r.score ?? null, r.grade ?? null, r.won ? 1 : 0, r.qualified ? 1 : 0, r.claim_token || null, r.claimed ? 1 : 0, r.ip_hash || null, r.detail ? JSON.stringify(r.detail) : null));
  for (const w of b.wallets || []) stmts.push(db.prepare(`INSERT OR IGNORE INTO wallets (wallet, wallet_checksum, x, score, song, diff, run_id, ip_hash, player, created_at)
    VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)`).bind(w.wallet, w.wallet_checksum, w.x || null, w.score, w.song, w.diff, w.run_id, w.ip_hash || null, w.player || null, Date.parse(w.created_at) || Date.now()));
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  return { runs: (b.runs || []).length, wallets: (b.wallets || []).length };
}
async function existingClaim(db, player, x, iph) {
  const mine = await db.prepare('SELECT wallet_checksum FROM wallets WHERE player=?1 OR (x IS NOT NULL AND lower(x)=lower(?2)) LIMIT 1').bind(player, x || '').first();
  if (mine) return { wallet: mine.wallet_checksum, why: 'You already added a wallet (' + short(mine.wallet_checksum) + '). It\'s one wallet per person.' };
  const n = (await db.prepare('SELECT count(*) AS n FROM wallets WHERE ip_hash=?1').bind(iph).first()).n;
  if (n >= IP_WALLET_CAP) return { why: 'This internet connection has already added ' + n + ' wallets, which is the limit. It\'s one wallet per person.' };
  return null;
}
async function body(req, limit) {
  const t = await req.text();
  if (t.length > limit) throw Object.assign(new Error('too big'), { code: 413 });
  try { return JSON.parse(t || '{}'); } catch (e) { throw Object.assign(new Error('bad json'), { code: 400 }); }
}

async function api(req, env, url) {
  const db = env.DB; await migrate(db);
  try { await importOld(env); } catch (e) { console.error('import', e); }
  const salt = env.HASH_SALT || env.ADMIN_KEY || 'cheekbeat';
  const ip = req.headers.get('CF-Connecting-IP') || '';
  const iph = (await sha(salt + '|' + ip)).slice(0, 24);
  const C = await charts(env);
  if (req.method === 'POST' && url.pathname === '/api/run/start') {
    if (limited('start:' + iph, 60, 3600e3)) return J({ error: 'Too many games started from here. Try again in a while.' }, 429);
    const b = await body(req, 4e3);
    if (!C[b.song] || !E.MODES[b.diff]) return J({ error: 'Unknown song or difficulty.' }, 400);
    const pid = cleanPid(b.pid); if (!pid) return J({ error: 'Missing player id.' }, 400);
    const id = hex(16);
    await db.prepare('INSERT INTO runs (id, song, diff, player, x, ip_hash, started_at) VALUES (?1,?2,?3,?4,?5,?6,?7)').bind(id, b.song, b.diff, pid, cleanX(b.x) || null, iph, Date.now()).run();
    return J({ runId: id, qualify: QUALIFY });
  }
  if (req.method === 'POST' && url.pathname === '/api/run/finish') {
    if (limited('finish:' + iph, 60, 3600e3)) return J({ error: 'Too many runs from here. Try again in a while.' }, 429);
    const b = await body(req, 600e3);
    const r = await db.prepare('SELECT * FROM runs WHERE id=?1').bind(String(b.runId || '')).first();
    if (!r) return J({ error: 'That run wasn\'t found.' }, 404);
    if (r.finished_at) return J({ error: 'That run was already checked.' }, 409);
    const log = Array.isArray(b.log) ? b.log : [];
    const bad = log.length > 30000 || log.some(e => !Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'number' || !isFinite(e[0]) || e[0] < -5 || e[0] > 900 || ![0, 1, 2, 3, 4].includes(e[1]));
    if (bad) return J({ error: 'That run\'s data was malformed.' }, 400);
    let out;
    try { out = E.replay(C[r.song], r.song, r.diff, log); } catch (e) { return J({ error: 'That run couldn\'t be checked.' }, 400); }
    // a run must take as long as the song really does to play
    const elapsed = (Date.now() - r.started_at) / 1000;
    const minSecs = (out.won ? out.endT - 3 : (out.failedAt || 0)) * 0.95 - 3;
    const lastInput = log.reduce((m, e) => Math.max(m, e[0]), 0);
    const tooFast = elapsed < minSecs || lastInput > elapsed + 5;
    const x = cleanX(b.x) || r.x;
    const qualified = !tooFast && out.won && out.score >= QUALIFY;
    const prior = qualified ? await existingClaim(db, r.player, x, iph) : null;
    const token = qualified && !prior ? hex(24) : null;
    const won = out.won && !tooFast;
    await db.prepare('UPDATE runs SET finished_at=?2, score=?3, grade=?4, won=?5, qualified=?6, claim_token=?7, x=?8, detail=?9 WHERE id=?1')
      .bind(r.id, Date.now(), out.score, out.grade, won ? 1 : 0, qualified ? 1 : 0, token, x || null,
        JSON.stringify({ bull: out.bull, close: out.close, miss: out.miss, maxCombo: out.maxCombo, frenzies: out.frenzies, inputs: log.length, elapsed: Math.round(elapsed), tooFast, client: Number(b.clientScore) || null })).run();
    let rank = null;
    if (won) rank = (await db.prepare('SELECT count(*) AS n FROM (SELECT player, max(score) AS s FROM runs WHERE song=?1 AND diff=?2 AND won=1 GROUP BY player) WHERE s > ?3').bind(r.song, r.diff, out.score).first()).n + 1;
    return J({ verified: !tooFast, score: out.score, grade: out.grade, won: out.won, rank, qualified, claimToken: token, qualify: QUALIFY,
      onList: prior ? (prior.wallet ? short(prior.wallet) : true) : null, onListWhy: prior ? prior.why : null,
      reason: tooFast ? 'This run finished faster than the song plays, so it wasn\'t counted.' : null });
  }
  if (req.method === 'POST' && url.pathname === '/api/claim') {
    if (limited('claim:' + iph, 20, 3600e3)) return J({ error: 'Too many tries from here. Try again in a while.' }, 429);
    const b = await body(req, 4e3);
    const w = checkWallet(b.wallet);
    if (!w.ok) return J({ error: w.why }, 400);
    const r = await db.prepare('SELECT * FROM runs WHERE claim_token=?1').bind(String(b.claimToken || '')).first();
    if (!r || !r.qualified) return J({ error: 'This claim link isn\'t valid. Score 300,000 on a song to qualify.' }, 403);
    if (r.claimed) return J({ error: 'A wallet was already added for this run.' }, 409);
    const x = cleanX(b.x) || r.x || null;
    const dup = await db.prepare('SELECT wallet_checksum FROM wallets WHERE wallet=?1').bind(w.lower).first();
    if (dup) return J({ ok: true, already: true, wallet: dup.wallet_checksum });
    const prior = await existingClaim(db, r.player, x, iph);
    if (prior) return J({ error: prior.why }, 409);
    await db.batch([
      db.prepare('INSERT OR IGNORE INTO wallets (wallet, wallet_checksum, x, score, song, diff, run_id, ip_hash, player, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)')
        .bind(w.lower, w.checksum, x, r.score, r.song, r.diff, r.id, iph, r.player, Date.now()),
      db.prepare('UPDATE runs SET claimed=1 WHERE id=?1').bind(r.id),
    ]);
    return J({ ok: true, wallet: w.checksum });
  }
  if (req.method === 'GET' && url.pathname === '/api/scores') {
    const song = url.searchParams.get('song'), diff = url.searchParams.get('diff');
    if (!C[song] || !E.MODES[diff]) return J({ error: 'Unknown song or difficulty.' }, 400);
    const q = await db.prepare(`SELECT player, x, max(score) AS score, grade, finished_at FROM runs WHERE song=?1 AND diff=?2 AND won=1
      GROUP BY player ORDER BY score DESC, finished_at ASC LIMIT 25`).bind(song, diff).all();
    const rows = [];
    for (const r of q.results) rows.push({ p: (await sha(salt + '|p' + r.player)).slice(0, 10), x: r.x || '', score: r.score, grade: r.grade });
    return J({ rows, you: (await sha(salt + '|p' + cleanPid(url.searchParams.get('pid')))).slice(0, 10) }, 200, { 'Cache-Control': 'public, max-age=10' });
  }
  if (req.method === 'POST' && url.pathname === '/api/handle') {
    const b = await body(req, 2e3);
    const pid = cleanPid(b.pid), x = cleanX(b.x);
    if (!pid) return J({ error: 'Missing player id.' }, 400);
    await db.prepare('UPDATE runs SET x=?2 WHERE player=?1').bind(pid, x || null).run();
    return J({ ok: true });
  }
  return J({ error: 'Not found' }, 404);
}

function adminOk(req, env, url) {
  const given = String(url.searchParams.get('key') || (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''));
  const k = env.ADMIN_KEY || '';
  if (!k || given.length !== k.length) return false;
  let d = 0; for (let i = 0; i < k.length; i++) d |= k.charCodeAt(i) ^ given.charCodeAt(i);
  return d === 0;
}
async function admin(req, env, url) {
  if (!adminOk(req, env, url)) return T('Add ?key=YOUR_ADMIN_KEY to the address.', 401);
  const db = env.DB; await migrate(db);
  if (url.pathname === '/admin/import-status') { try { await importOld(env); } catch (e) { return J({ error: String(e.message || e) }, 502); } return J(await db.prepare("SELECT v FROM meta WHERE k='imported'").first() || {}); }
  if (url.pathname === '/admin/import' && req.method === 'POST') {
    // one-time move of runs and wallets from the old server: body {runs:[...], wallets:[...]}
    return J({ ok: true, ...(await importRows(db, await body(req, 20e6))) });
  }
  const q = (await db.prepare('SELECT wallet_checksum, x, score, song, diff, created_at, run_id FROM wallets ORDER BY created_at').all()).results;
  const iso = ms => new Date(ms).toISOString();
  if (url.pathname === '/admin/wallets.csv') {
    const lines = ['wallet,x_profile,score,song,difficulty,added_utc,run_id'].concat(q.map(r =>
      [r.wallet_checksum, r.x ? 'https://x.com/' + r.x : '', r.score, r.song, r.diff, iso(r.created_at), r.run_id].map(csvCell).join(',')));
    return new Response(lines.join('\n') + '\n', { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="cheek-beat-whitelist.csv"', 'Cache-Control': 'no-store' } });
  }
  const k = encodeURIComponent(url.searchParams.get('key') || '');
  const rows = q.map((r, i) => `<tr><td>${i + 1}</td><td><code>${esc(r.wallet_checksum)}</code></td><td>${r.x ? '@' + esc(r.x) : ''}</td><td>${Number(r.score).toLocaleString('en-US')}</td><td>${esc(r.song)} · ${esc(r.diff)}</td><td>${esc(iso(r.created_at).slice(0, 16).replace('T', ' '))}</td></tr>`).join('');
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cheek Beat whitelist</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:20px 16px;background:#fff6fa;color:#3a0f3f}h1{font-size:24px;margin:0 0 4px}a.b{display:inline-block;background:#ff2e88;color:#fff;padding:10px 16px;border-radius:999px;text-decoration:none;font-weight:700;margin:10px 0 16px}
.s{overflow-x:auto}table{border-collapse:collapse;width:100%;min-width:640px;background:#fff}td,th{border-bottom:1px solid #f0d6e3;padding:8px;text-align:left;white-space:nowrap}th{font-size:13px;color:#8a4f7f}code{font-size:13px}</style>
<h1>Cheek Beat whitelist</h1><div>${q.length} wallet${q.length === 1 ? '' : 's'}, each scored ${QUALIFY.toLocaleString('en-US')}+ on a verified run.</div>
<a class="b" href="/admin/wallets.csv?key=${k}">Download CSV</a>
<div class="s"><table><tr><th>#</th><th>Wallet</th><th>X</th><th>Score</th><th>Song</th><th>Added (UTC)</th></tr>${rows || '<tr><td colspan="6">No wallets yet.</td></tr>'}</table></div>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store' } });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname === '/healthz') return T('ok');
      if (url.pathname.startsWith('/api/')) return await api(req, env, url);
      if (url.pathname.startsWith('/admin')) return await admin(req, env, url);
      if (req.method === 'GET' || req.method === 'HEAD') return await serveStatic(env, url, req.method);
      return T('Method not allowed', 405);
    } catch (e) {
      console.error(e && e.stack || e);
      return J({ error: 'Something went wrong. Try again.' }, e && e.code === 413 ? 413 : 500);
    }
  }
};
