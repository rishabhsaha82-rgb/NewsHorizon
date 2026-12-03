// News Horizon backend: GDELT (live news, last ~3 months) + Wikipedia (all of history), searched together.
// Run: node server.js   (needs Node 18+, no npm install)
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const HEADERS = { 'User-Agent': 'NewsHorizon/1.0 (learning project)' };
const GDELT = 'https://api.gdeltproject.org/api/v2/doc/doc';
const MAX_DAYS = 90;        // GDELT article search covers roughly the last 3 months
const MIN_GAP_MS = 6000;    // GDELT asks for about 1 request per 5 seconds
const GDELT_TIMEOUT = 25000;
const cache = new Map();    // key -> {t, data}
let lastCall = 0;

const fromCache = k => { const h = cache.get(k); return h && Date.now() - h.t < 10 * 60e3 ? h.data : null; };
const toCache = (k, data) => { cache.set(k, { t: Date.now(), data }); return data; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);

/* ---------------- GDELT ---------------- */
const gdeltTime = d => {
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
};

// Every GDELT call waits its turn, so two requests never fire together.
let chain = Promise.resolve();
function queued(fn) {
  const run = chain.then(async () => {
    const wait = lastCall + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    return fn();
  });
  chain = run.catch(() => {});
  return run;
}

// If GDELT says "please limit requests", wait and try again (up to 3 times).
async function callGdelt(url) {
  for (let i = 0; i < 3; i++) {
    const text = await queued(async () => (await fetch(url, { headers: HEADERS })).text());
    if (!/limit requests/i.test(text)) return text;
  }
  throw new Error('GDELT is rate-limiting this connection');
}

// Never throws because of the timeline: ranges older than GDELT's window are simply skipped.
async function gdeltSearch(q, from, to) {
  const now = new Date();
  const earliest = new Date(now.getTime() - MAX_DAYS * 864e5);
  if (!to || to > now) to = now;
  if (!from) from = earliest;
  if (to <= earliest) return { articles: [], skipped: 'older' };
  let clamped = false;
  if (from < earliest) { from = earliest; clamped = true; }
  if (from >= to) return { articles: [], skipped: 'range' };

  const key = `gdelt|${q}|${from.toDateString()}|${to.toDateString()}`;
  const hit = fromCache(key);
  if (hit) return hit;

  const params = new URLSearchParams({
    query: q, mode: 'artlist', format: 'json', maxrecords: '100', sort: 'datedesc',
    startdatetime: gdeltTime(from), enddatetime: gdeltTime(to),
  });
  const text = await callGdelt(`${GDELT}?${params}`);
  let json;
  try { json = JSON.parse(text); }
  catch { throw new Error(text.trim().slice(0, 120) || 'unreadable response'); }

  const seen = new Set();
  const articles = (json.articles || []).filter(a => {
    const k = (a.title || '').toLowerCase().trim();
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return toCache(key, { articles, clamped });
}

/* ---------------- Wikipedia ---------------- */
// If the timeline spans 10 years or less, the years are added to the search.
async function wikiSearch(q, from, to) {
  const years = [];
  if (from && to) {
    const y1 = from.getUTCFullYear(), y2 = to.getUTCFullYear();
    if (y2 - y1 <= 10) for (let y = y1; y <= y2; y++) years.push(y);
  }
  const key = `wiki|${q}|${years.join(',')}`;
  const hit = fromCache(key);
  if (hit) return hit;

  async function run(term) {
    const params = new URLSearchParams({
      action: 'query', format: 'json', formatversion: '2',
      generator: 'search', gsrsearch: term, gsrlimit: '20',
      prop: 'extracts|coordinates|info', exintro: '1', explaintext: '1', exsentences: '2',
      exlimit: '20', colimit: '20', inprop: 'url',
    });
    const res = await fetch(`https://en.wikipedia.org/w/api.php?${params}`, { headers: HEADERS });
    const json = await res.json();
    return (json.query && json.query.pages) || [];
  }

  let pages = years.length ? await run(`${q} (${years.join(' OR ')})`) : [];
  if (!pages.length) pages = await run(q);
  pages.sort((a, b) => (a.index || 0) - (b.index || 0));

  const articles = pages.map(p => ({
    title: p.title, url: p.fullurl, domain: 'en.wikipedia.org', sourcecountry: '',
    snippet: p.extract || '',
    coord: p.coordinates && p.coordinates[0] ? [p.coordinates[0].lon, p.coordinates[0].lat] : null,
    wiki: true,
  }));
  return toCache(key, { articles });
}

// Events that happened on today's date, from any year in history.
async function onThisDay() {
  const d = new Date();
  const mm = d.getUTCMonth() + 1, dd = d.getUTCDate();
  const key = `today|${mm}|${dd}`;
  const hit = fromCache(key);
  if (hit) return hit;

  const res = await fetch(`https://en.wikipedia.org/api/rest_v1/feed/onthisday/events/${mm}/${dd}`, { headers: HEADERS });
  const json = await res.json();
  const articles = (json.events || [])
    .sort((a, b) => (b.year || 0) - (a.year || 0))
    .slice(0, 40)
    .map(e => {
      const p = (e.pages && e.pages[0]) || {};
      const link = p.content_urls && p.content_urls.desktop && p.content_urls.desktop.page;
      return {
        title: e.text, url: link || 'https://en.wikipedia.org/wiki/Main_Page',
        domain: 'en.wikipedia.org', sourcecountry: '', snippet: p.extract || '',
        coord: p.coordinates ? [p.coordinates.lon, p.coordinates.lat] : null,
        wiki: true, year: e.year,
      };
    });
  return toCache(key, { articles });
}

/* ---------------- combine ---------------- */
function interleave(a, b) {
  const out = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) { if (a[i]) out.push(a[i]); if (b[i]) out.push(b[i]); }
  return out;
}

// Both sources run at the same time. One failing never breaks the other.
function combine(g, w) {
  const ga = g.status === 'fulfilled' ? g.value.articles.slice(0, 50) : [];
  const wa = w.status === 'fulfilled' ? w.value.articles : [];
  return {
    articles: interleave(ga, wa),
    sources: {
      gdelt: g.status === 'fulfilled' ? { count: ga.length, skipped: g.value.skipped || null } : { error: g.reason.message },
      wikipedia: w.status === 'fulfilled' ? { count: wa.length } : { error: w.reason.message },
    },
  };
}

/* ---------------- server ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json',
};

const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

function reply(res, g, w) {
  if (g.status === 'rejected' && w.status === 'rejected') {
    return send(res, 502, { error: `News: ${g.reason.message}. Wikipedia: ${w.reason.message}.` });
  }
  send(res, 200, combine(g, w));
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/api/search') {
    const q = (url.searchParams.get('q') || '').trim();
    if (q.length < 2) return send(res, 400, { error: 'Type a topic with at least 2 characters.' });
    const f = url.searchParams.get('from'), t = url.searchParams.get('to');
    const from = f ? new Date(f) : null, to = t ? new Date(t) : null;
    if ((from && isNaN(from)) || (to && isNaN(to))) return send(res, 400, { error: 'Bad date range.' });
    const [g, w] = await Promise.allSettled([
      withTimeout(gdeltSearch(`${q} sourcelang:english`, from, to), GDELT_TIMEOUT, 'GDELT took too long'),
      wikiSearch(q, from, to),
    ]);
    return reply(res, g, w);
  }

  if (url.pathname === '/api/today') {
    const now = new Date();
    const [g, w] = await Promise.allSettled([
      withTimeout(gdeltSearch('(breaking OR crisis OR war OR earthquake OR election OR protest) sourcelang:english', new Date(now.getTime() - 864e5), now), GDELT_TIMEOUT, 'GDELT took too long'),
      onThisDay(),
    ]);
    return reply(res, g, w);
  }

  const root = path.join(__dirname, 'public');
  const file = path.join(root, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
  if (!file.startsWith(root)) return send(res, 403, 'Nope', 'text/plain');
  fs.readFile(file, (err, buf) => err
    ? send(res, 404, 'Not found', 'text/plain')
    : send(res, 200, buf, MIME[path.extname(file)] || 'application/octet-stream'));
}).listen(PORT, () => console.log(`News Horizon running at http://localhost:${PORT}`));
