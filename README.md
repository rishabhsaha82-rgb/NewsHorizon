# News Horizon

Search world news by topic and timeline on a live globe.

- Two sources searched together: GDELT (live news, about the last 3 months) and Wikipedia (all of history)
- Results from both are mixed into one list on the globe
- Older timelines skip GDELT automatically and show Wikipedia only
- Installable as an app (PWA)

## Run on your computer

1. Install Node 18 or newer.
2. In this folder run `node server.js`
3. Open http://localhost:3000

## Put it online (Render, free)

1. Upload this folder to a GitHub repository (keep the `public` folder).
2. On render.com choose New, then Web Service, pick the repository.
3. Build command: `npm install`  Start command: `node server.js`  Plan: Free.
4. Open the `onrender.com` link Render gives you.

The free plan sleeps after 15 minutes without visitors, so the first load after a break takes 30 to 60 seconds.

## Notes

- GDELT allows about one request every 5 seconds. The server queues requests and caches results for 10 minutes.
- If one source fails, the other still shows.
- Wikipedia has no date filter, so the timeline works by adding the years to its search.
