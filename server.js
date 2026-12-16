import http from 'node:http';
import { readFile } from 'node:fs/promises';

const { BLOCKSCOUT_API_KEY: KEY, PORT = 3000 } = process.env;
const BS = process.env.BLOCKSCOUT_BASE || 'https://api.blockscout.com';
const OS = process.env.OPENSEA_BASE || 'https://api.opensea.io';
const DAILY = +process.env.DAILY_LIMIT || 4500, VISITOR = +process.env.VISITOR_LIMIT || 600, PER_MIN = 90;
const page = await readFile(new URL('./public/index.html', import.meta.url));

const fail = (status, code) => Object.assign(new Error(code), { status, code });
const A = '0x[0-9a-f]{40}';
// Only these lookups can be made with the key, and only with these fields.
const ALLOWED = [
  [new RegExp(`^/api/v2/tokens/${A}$`), {}],
  [new RegExp(`^/api/v2/tokens/${A}/holders$`), {}],
  [/^\/api\/v2\/tokens\/$/, { q: /^[\w .'-]{1,80}$/, type: /^[A-Z0-9,-]{1,40}$/ }],
  [/^\/api$/, { module: /^token$/, action: /^getTokenHolders$/, contractaddress: new RegExp(`^${A}$`), page: /^\d{1,3}$/, offset: /^(500|1000)$/ }],
  [/^\/api\/v2\/advanced-filters$/, { transaction_types: /^[A-Z_,]{1,60}$/, from_address_hashes_to_include: new RegExp(`^${A}(,${A}){0,29}$`, 'i') }],
];

// ---- limits (reset at midnight UTC, like the Blockscout allowance)
let day = '', total = 0, visitors = new Map();
function spend(ip) {
  const now = Date.now(), d = new Date(now).toISOString().slice(0, 10);
  if (d !== day) { day = d; total = 0; visitors = new Map(); }
  const v = visitors.get(ip) || { n: 0, t: now, m: 0 };
  if (now - v.t > 60000) { v.t = now; v.m = 0; }
  if (total >= DAILY) throw fail(429, 'spent');
  if (v.n >= VISITOR) throw fail(429, 'visitor');
  if (v.m >= PER_MIN) throw fail(429, 'slow');
  v.n++; v.m++; total++; visitors.set(ip, v);
}
// Blockscout's free plan allows 5 requests a second, so starts are spaced out.
let next = 0, credits = null;
const turn = () => { const now = Date.now(), at = Math.max(now, next); if (at - now > 20000) throw fail(503, 'busy'); next = at + 230; return new Promise(r => setTimeout(r, at - now)); };

const cache = new Map();
async function cached(key, ms, make) {
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = await make();
  if (cache.size >= 150) cache.delete(cache.keys().next().value);
  cache.set(key, { value, until: Date.now() + ms });
  return value;
}

async function blockscout(body, ip) {
  const ch = String(body.ch || ''), path = String(body.path || '').replace(/0x[0-9a-fA-F]{40}/, x => x.toLowerCase());
  const rule = ALLOWED.find(([re]) => re.test(path));
  if (!/^\d{1,12}$/.test(ch) || !rule) throw fail(400, 'bad_request');
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(body.q || {})) {
    if (!Object.hasOwn(rule[1], k) || !rule[1][k].test(String(v))) throw fail(400, 'bad_request');
    q.set(k, String(v));
  }
  if (body.cursor) {
    let c; try { c = JSON.parse(Buffer.from(String(body.cursor).slice(0, 2000), 'base64url').toString()); } catch { throw fail(400, 'bad_request'); }
    for (const [k, v] of Object.entries(c || {})) if (/^(value|address_hash|token_id|items_count)$/.test(k) && v != null) q.set(k, String(v).slice(0, 90));
  }
  const url = `${BS}/${ch}${path}?${q}`;
  return cached(url, 120000, async () => {
    spend(ip); await turn();
    const r = await fetch(url, { headers: { authorization: `Bearer ${KEY}`, accept: 'application/json' }, signal: AbortSignal.timeout(45000) });
    const left = r.headers.get('x-credits-remaining'); if (left != null) credits = left;
    if (r.status === 402) { const why = await r.text().catch(() => ''); console.error('Blockscout 402 on', path.replace(/0x[0-9a-f]{40}/g, '0x…'), 'chain', ch, 'credits left', left, why.split(KEY).join('[key]').slice(0, 300)); throw /requires one of/i.test(why) ? fail(403, 'plan') : fail(429, 'spent'); }
    if (r.status === 429) throw fail(503, 'busy');
    if (r.status === 401 || r.status === 403) { console.error('Blockscout refused the key, status', r.status); throw fail(502, 'key'); }
    if (r.status === 404 || r.status === 422) throw fail(404, 'not_found');
    if (!r.ok) { console.error('Blockscout status', r.status, 'chain', ch); throw fail(502, 'upstream'); }
    const data = await r.json(), np = data.next_page_params;
    return { data, cursor: np ? Buffer.from(JSON.stringify(np)).toString('base64url') : null };
  });
}

// ---- OpenSea: turns a collection link into its exact contracts
let os = process.env.OPENSEA_API_KEY ? { key: process.env.OPENSEA_API_KEY, until: Infinity } : null, making = null, rest = 0;
function openseaKey() {
  if (os && os.until > Date.now() + 3600000) return os.key;
  if (Date.now() < rest) throw fail(502, 'opensea');
  return making ||= (async () => {
    const r = await fetch(`${OS}/api/v2/auth/keys`, { method: 'POST', signal: AbortSignal.timeout(15000) });
    if (!r.ok) { rest = Date.now() + Math.max(600, +r.headers.get('retry-after') || 0) * 1000; console.error('OpenSea key status', r.status); throw fail(502, 'opensea'); }
    const j = await r.json(), end = Date.parse(j.expires_at);
    if (!j.api_key) throw fail(502, 'opensea');
    os = { key: j.api_key, until: end || Date.now() + 6 * 864e5 };
    return os.key;
  })().finally(() => { making = null; });
}
let osMin = 0, osN = 0;
async function collection(slug) {
  if (!/^[a-z0-9][a-z0-9_-]{0,120}$/.test(slug)) throw fail(400, 'bad_request');
  return cached('os:' + slug, 3600000, async () => {
    if (Date.now() - osMin > 60000) { osMin = Date.now(); osN = 0; }
    if (++osN > 40) throw fail(503, 'busy');
    const r = await fetch(`${OS}/api/v2/collections/${slug}`, { headers: { 'x-api-key': await openseaKey(), accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    if (r.status === 404 || r.status === 400) throw fail(404, 'not_found');
    if (r.status === 401 && !process.env.OPENSEA_API_KEY) os = null;
    if (!r.ok) { console.error('OpenSea status', r.status); throw fail(502, 'opensea'); }
    const j = await r.json();
    return { name: String(j.name || slug), contracts: (j.contracts || []).map(c => ({ address: String(c.address), chain: String(c.chain) })) };
  });
}

// ---- name search, for when OpenSea can't say which contract a link means
const FREE = ['1', '4663', '33139', '42161', '10', '57073', '5042', '2020'];
async function find(slug, ch, ip) {
  if (!/^[a-z0-9][a-z0-9_-]{1,120}$/.test(slug) || (ch && !/^\d{1,12}$/.test(ch))) throw fail(400, 'bad_request');
  return cached(`find:${slug}:${ch}`, 300000, async () => {
    const flat = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const full = slug.replace(/-\d{4,}$/, '').replace(/[-_]+/g, ' ').trim(), head = full.split(' by ')[0].trim();
    const names = [...new Set([full, head])].filter(x => x.length > 2), got = new Map(), errors = new Set();
    await Promise.all((ch ? [ch] : FREE).flatMap(c => names.map(async q => {
      try {
        const { data } = await blockscout({ ch: c, path: '/api/v2/tokens/', q: { q: q.slice(0, 80), type: 'ERC-721,ERC-1155,ERC-404' } }, ip);
        for (const t of data.items || []) if (/^0x[0-9a-f]{40}$/i.test(t.address_hash || '')) got.set(c + t.address_hash, { ch: c, address_hash: t.address_hash, name: t.name, symbol: t.symbol, type: t.type, holders_count: Number(t.holders_count) || 0 });
      } catch (e) { errors.add(e.status ? e.code : 'upstream'); }
    })));
    const rank = t => { const n = flat(t.name); return n === flat(full) ? 3 : n.startsWith(flat(full)) ? 2 : n === flat(head) ? 1 : 0; };
    if (!got.size && errors.size) throw fail(errors.has('plan') ? 403 : 429, [...errors][0]);
    return { searched: names, items: [...got.values()].sort((a, b) => rank(b) - rank(a) || b.holders_count - a.holders_count).slice(0, 12) };
  });
}

// ---- one small run of every lookup, at most every 10 minutes, to show whether the data source works
const check = () => cached('check', 600000, async () => {
  const out = {}, t = '/api/v2/tokens/0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d';
  const run = async (name, body, show) => { try { out[name] = show((await blockscout(body, 'check')).data); } catch (e) { out[name] = 'error: ' + (e.status ? e.code : 'upstream'); } };
  let top = [], hood;
  await run('token', { ch: '1', path: t }, d => `${d.name}, ${d.type}`);
  await run('holders', { ch: '1', path: t + '/holders' }, d => { top = d.items.slice(0, 5).map(x => x.address.hash); return `${d.items.length} rows`; });
  await run('all_holders', { ch: '1', path: '/api', q: { module: 'token', action: 'getTokenHolders', contractaddress: t.slice(-42), page: '1', offset: '1000' } }, d => `${d.result.length} rows`);
  if (top.length) await run('sends', { ch: '1', path: '/api/v2/advanced-filters', q: { transaction_types: 'COIN_TRANSFER,CONTRACT_INTERACTION', from_address_hashes_to_include: top.join(',') } }, d => `${d.items.length} rows, latest ${d.items[0]?.timestamp}`);
  await run('robinhood', { ch: '4663', path: '/api/v2/tokens/', q: { type: 'ERC-721' } }, d => { hood = d.items[0]?.address_hash; return `${d.items.length} collections`; });
  if (hood) await run('robinhood_holders', { ch: '4663', path: `/api/v2/tokens/${hood}/holders` }, d => `${d.items.length} rows`);
  await run('name_search', { ch: '1', path: '/api/v2/tokens/', q: { q: 'pudgy penguins', type: 'ERC-721,ERC-1155,ERC-404' } }, d => `${d.items.length} matches`);
  out.credits_left = credits;
  out.opensea = await collection('boredapeyachtclub').then(c => `${c.contracts.length} contract on ${c.contracts[0]?.chain}`, e => 'error: ' + (e.code || 'upstream'));
  return out;
});

const from = req => req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress;
const read = req => new Promise((ok, no) => { let s = ''; req.on('data', c => { s += c; if (s.length > 8000) { no(fail(413, 'bad_request')); req.destroy(); } }); req.on('end', () => { try { ok(JSON.parse(s)); } catch { no(fail(400, 'bad_request')); } }); req.on('error', no); });
const SAFE = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'strict-transport-security': 'max-age=31536000' };
const CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

http.createServer(async (req, res) => {
  const json = (s, o) => { res.writeHead(s, { ...SAFE, 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
  try {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/healthz') return json(200, { ok: true });
    if (u.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) { res.writeHead(200, { ...SAFE, 'content-security-policy': CSP, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(req.method === 'HEAD' ? undefined : page); }
    if (u.pathname === '/api/lookup' && req.method === 'POST') {
      if (!KEY) throw fail(503, 'key');
      return json(200, await blockscout(await read(req), from(req)));
    }
    if (u.pathname === '/api/collection' && req.method === 'GET') return json(200, await collection((u.searchParams.get('slug') || '').toLowerCase()));
    if (u.pathname === '/api/find' && req.method === 'GET') { if (!KEY) throw fail(503, 'key'); return json(200, await find((u.searchParams.get('slug') || '').toLowerCase(), u.searchParams.get('chain') || '', from(req))); }
    if (u.pathname === '/api/check' && req.method === 'GET') { if (!KEY) throw fail(503, 'key'); return json(200, await check()); }
    throw fail(404, 'not_found');
  } catch (e) {
    if (!e.code || !e.status) console.error('Error:', e.name, e.cause?.code || '');
    if (!res.headersSent) json(e.status || 502, { error: e.status ? e.code : 'upstream' });
  }
}).listen(PORT, '0.0.0.0', () => console.log(`Listening on ${PORT}, key ${KEY ? 'set' : 'missing'}`));
