// Cheek Beat web server: serves the game, verifies song runs, keeps the high scores
// and the whitelist wallets. Needs DATABASE_URL and ADMIN_KEY in the environment.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { keccak256 } = require('./keccak.js');
const E = require('./engine.js');
const CHARTS = require('./charts.json');

const PORT = process.env.PORT || 10000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const SALT = process.env.HASH_SALT || ADMIN_KEY || 'cheekbeat';
const QUALIFY = Number(process.env.QUALIFY_SCORE || 300000);
const PUBLIC = path.join(__dirname, 'public');

let pool = null, dbReady = false;
function setPool(p) { pool = p; dbReady = true; }

async function migrate() {
  await pool.query(`CREATE TABLE IF NOT EXISTS runs (
    id text PRIMARY KEY, song text NOT NULL, diff text NOT NULL, player text NOT NULL, x text,
    started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
    score integer, grade text, won boolean, qualified boolean DEFAULT false,
    claim_token text UNIQUE, claimed boolean DEFAULT false, ip_hash text, detail jsonb)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS runs_board ON runs (song, diff, score DESC) WHERE won`);
  await pool.query(`CREATE TABLE IF NOT EXISTS wallets (
    wallet text PRIMARY KEY, wallet_checksum text NOT NULL, x text, score integer NOT NULL,
    song text NOT NULL, diff text NOT NULL, run_id text NOT NULL, ip_hash text,
    created_at timestamptz NOT NULL DEFAULT now())`);
  await pool.query('ALTER TABLE wallets ADD COLUMN IF NOT EXISTS player text');
}
const IP_WALLET_CAP = Number(process.env.IP_WALLET_CAP || 3);
const short = w => w.slice(0, 6) + '…' + w.slice(-4);
// one wallet per person: per device id, per X handle, and a small cap per internet connection
async function existingClaim(player, x, iph) {
  const mine = (await pool.query('SELECT wallet_checksum FROM wallets WHERE player=$1 OR (x IS NOT NULL AND lower(x)=lower($2)) LIMIT 1', [player, x || ''])).rows[0];
  if (mine) return { wallet: mine.wallet_checksum, why: 'You already added a wallet (' + short(mine.wallet_checksum) + '). It\'s one wallet per person.' };
  const n = (await pool.query('SELECT count(*)::int AS n FROM wallets WHERE ip_hash=$1', [iph])).rows[0].n;
  if (n >= IP_WALLET_CAP) return { why: 'This internet connection has already added ' + n + ' wallets, which is the limit. It\'s one wallet per person.' };
  return null;
}

// ---------- helpers ----------
const ipOf = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const hash = s => crypto.createHash('sha256').update(SALT + '|' + s).digest('hex').slice(0, 24);
const cleanX = v => { let h = String(v || '').trim(); const m = h.match(/^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/([^/?#\s]+)/i); if (m) h = m[1]; h = h.replace(/^@/, ''); return /^[A-Za-z0-9_]{1,15}$/.test(h) ? h : ''; };
const cleanPid = v => /^[a-z0-9-]{8,40}$/i.test(String(v || '')) ? String(v) : '';
function toChecksum(addr) {
  const a = addr.toLowerCase().replace(/^0x/, ''), h = keccak256(a);
  let out = '0x';
  for (let i = 0; i < 40; i++) out += parseInt(h[i], 16) >= 8 ? a[i].toUpperCase() : a[i];
  return out;
}
function checkWallet(w) {
  w = String(w || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(w)) return { ok: false, why: 'That isn\'t an Ethereum address. It should start with 0x and have 40 letters and numbers after it.' };
  const sum = toChecksum(w);
  const mixed = /[a-f]/.test(w.slice(2)) && /[A-F]/.test(w.slice(2));
  if (mixed && w !== sum) return { ok: false, why: 'That address has a typo (its capital letters don\'t match). Copy it again from your wallet.' };
  if (/^0x0{40}$/.test(w)) return { ok: false, why: 'That\'s the empty address. Paste your own wallet address.' };
  return { ok: true, lower: w.toLowerCase(), checksum: sum };
}
const buckets = new Map();
function limited(key, max, perMs) {
  const now = Date.now(), b = buckets.get(key) || { n: 0, t: now };
  if (now - b.t > perMs) { b.n = 0; b.t = now; }
  b.n++; buckets.set(key, b);
  return b.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.t > 3600e3) buckets.delete(k); }, 600e3).unref();

function send(res, code, obj, headers) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': typeof obj === 'string' ? 'text/plain; charset=utf-8' : 'application/json', 'Cache-Control': 'no-store' }, headers || {}));
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((ok, no) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { no(new Error('too big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { no(e); } });
    req.on('error', no);
  });
}
const adminOk = (req, url) => {
  const given = String(url.searchParams.get('key') || (req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  if (!ADMIN_KEY || given.length !== ADMIN_KEY.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(ADMIN_KEY));
};
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const csvCell = v => { let s = String(v == null ? '' : v); if (/^[=+\-@]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

// ---------- API ----------
async function api(req, res, url) {
  const ip = ipOf(req), iph = hash(ip);
  if (req.method === 'POST' && url.pathname === '/api/run/start') {
    if (limited('start:' + iph, 60, 3600e3)) return send(res, 429, { error: 'Too many games started from here. Try again in a while.' });
    const b = await readBody(req, 4e3);
    const S = CHARTS[b.song];
    if (!S || !E.MODES[b.diff]) return send(res, 400, { error: 'Unknown song or difficulty.' });
    const pid = cleanPid(b.pid); if (!pid) return send(res, 400, { error: 'Missing player id.' });
    const id = crypto.randomBytes(16).toString('hex');
    await pool.query('INSERT INTO runs (id, song, diff, player, x, ip_hash) VALUES ($1,$2,$3,$4,$5,$6)', [id, b.song, b.diff, pid, cleanX(b.x) || null, iph]);
    return send(res, 200, { runId: id, qualify: QUALIFY });
  }
  if (req.method === 'POST' && url.pathname === '/api/run/finish') {
    if (limited('finish:' + iph, 60, 3600e3)) return send(res, 429, { error: 'Too many runs from here. Try again in a while.' });
    const b = await readBody(req, 600e3);
    const r = (await pool.query('SELECT * FROM runs WHERE id=$1', [String(b.runId || '')])).rows[0];
    if (!r) return send(res, 404, { error: 'That run wasn\'t found.' });
    if (r.finished_at) return send(res, 409, { error: 'That run was already checked.' });
    const log = Array.isArray(b.log) ? b.log : [];
    const bad = log.length > 30000 || log.some(e => !Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'number' || !isFinite(e[0]) || e[0] < -5 || e[0] > 900 || ![0, 1, 2, 3, 4].includes(e[1]));
    if (bad) return send(res, 400, { error: 'That run\'s data was malformed.' });
    const S = CHARTS[r.song];
    let out;
    try { out = E.replay(S, r.song, r.diff, log); } catch (e) { return send(res, 400, { error: 'That run couldn\'t be checked.' }); }
    // a run must take as long as the song really does to play
    const elapsed = (Date.now() - new Date(r.started_at).getTime()) / 1000;
    const minSecs = (out.won ? out.endT - 3 : (out.failedAt || 0)) * 0.95 - 3;
    const lastInput = log.reduce((m, e) => Math.max(m, e[0]), 0);
    const tooFast = elapsed < minSecs || lastInput > elapsed + 5;
    const x = cleanX(b.x) || r.x;
    const qualified = !tooFast && out.won && out.score >= QUALIFY;
    const prior = qualified ? await existingClaim(r.player, x, iph) : null;
    const token = qualified && !prior ? crypto.randomBytes(24).toString('hex') : null;
    await pool.query('UPDATE runs SET finished_at=now(), score=$2, grade=$3, won=$4, qualified=$5, claim_token=$6, x=$7, detail=$8 WHERE id=$1',
      [r.id, out.score, out.grade, out.won && !tooFast, qualified, token, x || null,
       JSON.stringify({ bull: out.bull, close: out.close, miss: out.miss, maxCombo: out.maxCombo, frenzies: out.frenzies, inputs: log.length, elapsed: Math.round(elapsed), tooFast, client: Number(b.clientScore) || null })]);
    let rank = null;
    if (out.won && !tooFast) {
      const q = await pool.query(`SELECT count(*)::int AS n FROM (SELECT player, max(score) s FROM runs WHERE song=$1 AND diff=$2 AND won GROUP BY player) t WHERE s > $3`, [r.song, r.diff, out.score]);
      rank = q.rows[0].n + 1;
    }
    return send(res, 200, { verified: !tooFast, score: out.score, grade: out.grade, won: out.won, rank, qualified, claimToken: token, qualify: QUALIFY,
      onList: prior ? (prior.wallet ? short(prior.wallet) : true) : null, onListWhy: prior ? prior.why : null,
      reason: tooFast ? 'This run finished faster than the song plays, so it wasn\'t counted.' : null });
  }
  if (req.method === 'POST' && url.pathname === '/api/claim') {
    if (limited('claim:' + iph, 20, 3600e3)) return send(res, 429, { error: 'Too many tries from here. Try again in a while.' });
    const b = await readBody(req, 4e3);
    const w = checkWallet(b.wallet);
    if (!w.ok) return send(res, 400, { error: w.why });
    const r = (await pool.query('SELECT * FROM runs WHERE claim_token=$1', [String(b.claimToken || '')])).rows[0];
    if (!r || !r.qualified) return send(res, 403, { error: 'This claim link isn\'t valid. Score 300,000 on a song to qualify.' });
    if (r.claimed) return send(res, 409, { error: 'A wallet was already added for this run.' });
    const x = cleanX(b.x) || r.x || null;
    const dup = (await pool.query('SELECT wallet_checksum FROM wallets WHERE wallet=$1', [w.lower])).rows[0];
    if (dup) return send(res, 200, { ok: true, already: true, wallet: dup.wallet_checksum });
    const prior = await existingClaim(r.player, x, iph);
    if (prior) return send(res, 409, { error: prior.why });
    const ins = await pool.query(`INSERT INTO wallets (wallet, wallet_checksum, x, score, song, diff, run_id, ip_hash, player) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (wallet) DO NOTHING RETURNING wallet`, [w.lower, w.checksum, x, r.score, r.song, r.diff, r.id, iph, r.player]);
    await pool.query('UPDATE runs SET claimed=true WHERE id=$1', [r.id]);
    if (!ins.rows.length) return send(res, 200, { ok: true, already: true, wallet: w.checksum });
    return send(res, 200, { ok: true, wallet: w.checksum });
  }
  if (req.method === 'GET' && url.pathname === '/api/scores') {
    const song = url.searchParams.get('song'), diff = url.searchParams.get('diff');
    if (!CHARTS[song] || !E.MODES[diff]) return send(res, 400, { error: 'Unknown song or difficulty.' });
    const q = await pool.query(`SELECT DISTINCT ON (player) player, x, score, grade, finished_at FROM runs
      WHERE song=$1 AND diff=$2 AND won ORDER BY player, score DESC, finished_at ASC`, [song, diff]);
    const rows = q.rows.sort((a, b) => b.score - a.score || a.finished_at - b.finished_at).slice(0, 25)
      .map(r => ({ p: hash('p' + r.player).slice(0, 10), x: r.x || '', score: r.score, grade: r.grade }));
    return send(res, 200, { rows, you: hash('p' + cleanPid(url.searchParams.get('pid'))).slice(0, 10) }, { 'Cache-Control': 'public, max-age=10' });
  }
  if (req.method === 'POST' && url.pathname === '/api/handle') {
    const b = await readBody(req, 2e3);
    const pid = cleanPid(b.pid), x = cleanX(b.x);
    if (!pid) return send(res, 400, { error: 'Missing player id.' });
    await pool.query('UPDATE runs SET x=$2 WHERE player=$1', [pid, x || null]);
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'Not found' });
}

async function admin(req, res, url) {
  if (!adminOk(req, url)) return send(res, 401, 'Add ?key=YOUR_ADMIN_KEY to the address.');
  if (url.pathname === '/admin/export.json') {
    const runs = (await pool.query('SELECT * FROM runs WHERE finished_at IS NOT NULL ORDER BY started_at')).rows;
    const wallets = (await pool.query('SELECT * FROM wallets ORDER BY created_at')).rows;
    return send(res, 200, { runs, wallets });
  }
  const q = await pool.query('SELECT wallet_checksum, x, score, song, diff, created_at, run_id FROM wallets ORDER BY created_at');
  if (url.pathname === '/admin/wallets.csv') {
    const lines = ['wallet,x_profile,score,song,difficulty,added_utc,run_id'].concat(q.rows.map(r =>
      [r.wallet_checksum, r.x ? 'https://x.com/' + r.x : '', r.score, r.song, r.diff, new Date(r.created_at).toISOString(), r.run_id].map(csvCell).join(',')));
    return send(res, 200, lines.join('\n') + '\n', { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="cheek-beat-whitelist.csv"' });
  }
  const k = encodeURIComponent(url.searchParams.get('key') || '');
  const rows = q.rows.map((r, i) => `<tr><td>${i + 1}</td><td><code>${esc(r.wallet_checksum)}</code></td><td>${r.x ? '@' + esc(r.x) : ''}</td><td>${Number(r.score).toLocaleString()}</td><td>${esc(r.song)} · ${esc(r.diff)}</td><td>${esc(new Date(r.created_at).toISOString().slice(0, 16).replace('T', ' '))}</td></tr>`).join('');
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cheek Beat whitelist</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:20px 16px;background:#fff6fa;color:#3a0f3f}h1{font-size:24px;margin:0 0 4px}a.b{display:inline-block;background:#ff2e88;color:#fff;padding:10px 16px;border-radius:999px;text-decoration:none;font-weight:700;margin:10px 0 16px}
.s{overflow-x:auto}table{border-collapse:collapse;width:100%;min-width:640px;background:#fff}td,th{border-bottom:1px solid #f0d6e3;padding:8px;text-align:left;white-space:nowrap}th{font-size:13px;color:#8a4f7f}code{font-size:13px}</style>
<h1>Cheek Beat whitelist</h1><div>${q.rows.length} wallet${q.rows.length === 1 ? '' : 's'}, each scored ${QUALIFY.toLocaleString()}+ on a verified run.</div>
<a class="b" href="/admin/wallets.csv?key=${k}">Download CSV</a>
<div class="s"><table><tr><th>#</th><th>Wallet</th><th>X</th><th>Score</th><th>Song</th><th>Added (UTC)</th></tr>${rows || '<tr><td colspan="6">No wallets yet.</td></tr>'}</table></div>`;
  return send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex' });
}

// ---------- static files ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.mp3': 'audio/mpeg', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.css': 'text/css' };
function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const f = path.normalize(path.join(PUBLIC, p));
  if (!f.startsWith(PUBLIC + path.sep)) return send(res, 403, 'Forbidden');
  fs.stat(f, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    const ext = path.extname(f);
    res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Content-Length': st.size,
      'Cache-Control': ext === '.mp3' ? 'public, max-age=604800' : 'public, max-age=60' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(f).pipe(res);
  });
}

const ORIGINS = new Set(['https://cheekbeat.onrender.com', 'https://cheek-beat.onrender.com',
  ...String(process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)]);
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const origin = req.headers.origin;
  if (origin && ORIGINS.has(origin) && (url.pathname.startsWith('/api/') || url.pathname === '/healthz')) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  }
  try {
    if (url.pathname === '/healthz') return send(res, 200, 'ok');
    if (!dbReady && (url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin'))) return send(res, 503, { error: 'The score server is still being set up.' });
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname === '/admin' || url.pathname === '/admin/wallets.csv' || url.pathname === '/admin/export.json') return await admin(req, res, url);
    // the game moved to Cloudflare: send visitors there
    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html')) { res.writeHead(301, { Location: 'https://cheek-beat.spacesareus.workers.dev/' }); return res.end(); }
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url);
    send(res, 405, 'Method not allowed');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, e.message === 'too big' ? 413 : 500, { error: 'Something went wrong. Try again.' });
  }
});

async function main() {
  server.listen(PORT, () => console.log('Cheek Beat on port ' + PORT));
  if (!process.env.DATABASE_URL && !pool) { console.error('DATABASE_URL is not set: the game runs, but scores and wallets are off.'); return; }
  if (!pool) {
    const { Pool } = require('pg');
    const dbUrl = process.env.DATABASE_URL || '';
    pool = new Pool({ connectionString: dbUrl, ssl: /\.render\.com/.test(dbUrl) ? { rejectUnauthorized: false } : false });
  }
  for (let i = 1; ; i++) {
    try { await migrate(); dbReady = true; console.log('Database ready'); return; }
    catch (e) { console.error('Database not ready (try ' + i + '): ' + e.message); await new Promise(r => setTimeout(r, Math.min(60e3, 5e3 * i))); }
  }
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { server, setPool, migrate, checkWallet, toChecksum };
