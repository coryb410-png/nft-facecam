// Cheek Beat on Cloudflare Workers: serves the game (files come from the GitHub repo, cached at
// Cloudflare's edge), verifies song runs, and keeps the high scores and whitelist wallets in D1.
// Bindings: DB (D1), ADMIN_KEY (secret), HASH_SALT (secret), ASSET_REF (git commit of the files).
/*__ENGINE__*/
/*__KECCAK__*/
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
