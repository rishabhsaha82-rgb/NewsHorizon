# Scoop

Gen Z news search powered by GDELT.

## Run it

1. Install Node 18 or newer.
2. In this folder, run `node server.js`
3. Open http://localhost:3000

No npm install needed.

## How it works

- `public/index.html` is the page with the topic and timeline bars.
- `server.js` takes the topic and date range, calls the GDELT DOC 2.0 API, removes duplicate headlines and sends the results back.
- It waits about 5 seconds between GDELT calls and caches results for 10 minutes, since GDELT rate-limits requests.

## Getting the entire history

The DOC 2.0 API only searches roughly the last 3 months. For older news:

- **BigQuery (best):** the public dataset `gdelt-bq.gdeltv2.gkg` has articles back to early 2015, with URL, themes, people, organizations and tone. Query it by date and keyword, then return the same article shape from `search()` in `server.js`.
- **Raw files:** GDELT publishes downloadable event and GKG files. Good for bulk loading into your own database.
- **Your own archive:** to make older results fast, save each search result into Postgres or Meilisearch as you go.
