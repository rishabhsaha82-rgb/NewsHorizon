// News Horizon backend: proxies GDELT DOC 2.0 so the browser avoids CORS and rate-limit trouble.
// Run: node server.js   (needs Node 18+, no npm install)
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const GDELT = 'https://api.gdeltproject.org/api/v2/doc/doc';
const MAX_DAYS = 90;          // DOC 2.0 only covers roughly the last 3 months
const MIN_GAP_MS = 6000;      // GDELT asks for about 1 request per 5 seconds
const cache = new Map();      // key -> {t, data}
let lastCall = 0;

// GDELT format: YYYYMMDDHHMMSS
const gdeltTime = d => {
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Every GDELT call waits its turn, so two requests can never fire together.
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
    const text = await queued(async () => {
      const res = await fetch(url, { headers: { 'User-Agent': 'news-horizon-app' } });
      return res.text();
    });
    if (!/limit requests/i.test(text)) return text;
  }
  throw new Error('GDELT is rate-limiting your connection. Wait a minute, then refresh once.');
}

// Wikipedia covers all of history. Free, no key. Used when the timeline is older than GDELT's window.
async function wikiSearch(q, from, to) {
  const y1 = from.getUTCFullYear(), y2 = to.getUTCFullYear();
  const years = [];
  if (y2 - y1 <= 10) for (let y = y1; y <= y2; y++) years.push(y);

  async function run(term) {
    const params = new URLSearchParams({
      action: 'query', format: 'json', formatversion: '2',
      generator: 'search', gsrsearch: term, gsrlimit: '20',
      prop: 'extracts|coordinates|info', exintro: '1', explaintext: '1', exsentences: '2',
      exlimit: '20', colimit: '20', inprop: 'url',
    });
    const res = await fetch(`https://en.wikipedia.org/w/api.php?${params}`, {
      headers: { 'User-Agent': 'NewsHorizon/1.0 (local learning project)' },
    });
    const json = await res.json();
    return (json.query && json.query.pages) || [];
  }

  // Try with the years in the search first, then without them.
  let pages = years.length ? await run(`${q} (${years.join(' OR ')})`) : [];
  if (!pages.length) pages = await run(q);
  pages.sort((a, b) => (a.index || 0) - (b.index || 0));

  const articles = pages.map(p => ({
    title: p.title,
    url: p.fullurl,
    domain: 'en.wikipedia.org',
    sourcecountry: '',
    snippet: p.extract || '',
    coord: p.coordinates && p.coordinates[0] ? [p.coordinates[0].lon, p.coordinates[0].lat] : null,
    wiki: true,
    seendate: '',
  }));
  return { articles, from: from.toISOString(), to: to.toISOString(), clamped: false, source: 'wikipedia' };
}

async function search(q, fromISO, toISO) {
  const now = new Date();
  const earliest = new Date(now.getTime() - MAX_DAYS * 864e5);
  let to = toISO ? new Date(toISO) : now;
  let from = fromISO ? new Date(fromISO) : earliest;
  let clamped = false;
  if (isNaN(from) || isNaN(to)) throw new Error('Bad date range.');
  if (to > now) to = now;
  if (fromISO && from < new Date(earliest.getTime() - 7 * 864e5)) {
    return wikiSearch(q.replace(/\bsourcelang:\w+/gi, '').trim(), from, to);
  }
  if (from < earliest) { from = earliest; clamped = true; }
  if (from >= to) {
    const err = new Error('That timeline is older than GDELT’s 3-month article search window. See the BigQuery note in the README for older history.');
    err.status = 422;
    throw err;
  }

  const key = [q, from.toDateString(), to.toDateString()].join('|');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < 10 * 60e3) return { ...hit.data, cached: true };

  const params = new URLSearchParams({
    query: q,
    mode: 'artlist',
    format: 'json',
    maxrecords: '100',
    sort: 'datedesc',
    startdatetime: gdeltTime(from),
    enddatetime: gdeltTime(to),
  });
  const text = await callGdelt(`${GDELT}?${params}`);
  let json;
  try { json = JSON.parse(text); }
  catch { throw new Error(text.trim().slice(0, 200) || 'GDELT returned an unreadable response.'); }

  // GDELT can return the same story many times; keep one per title.
  const seen = new Set();
  const articles = (json.articles || []).filter(a => {
    const k = (a.title || '').toLowerCase().trim();
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const data = { articles, from: from.toISOString(), to: to.toISOString(), clamped };
  cache.set(key, { t: Date.now(), data });
  return data;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json',
};

const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === '/api/search') {
    const q = (url.searchParams.get('q') || '').trim();
    if (q.length < 3) return send(res, 400, { error: 'Type a topic with at least 3 characters.' });
    try {
      send(res, 200, await search(q, url.searchParams.get('from'), url.searchParams.get('to')));
    } catch (e) {
      send(res, e.status || 502, { error: e.message });
    }
    return;
  }
  const file = path.join(__dirname, 'public', url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
  if (!file.startsWith(path.join(__dirname, 'public'))) return send(res, 403, 'Nope', 'text/plain');
  fs.readFile(file, (err, buf) => err ? send(res, 404, 'Not found', 'text/plain') : send(res, 200, buf, MIME[path.extname(file)] || 'application/octet-stream'));
}).listen(PORT, () => console.log(`News Horizon running at http://localhost:${PORT}`));
