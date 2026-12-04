<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Thespace Viewer - Project Documentation

> [!IMPORTANT]
> **AI AGENT DIRECTIVE:** This file serves as the core memory and context for this project. Whenever you implement a new feature, modify the architecture, or add new capabilities to the frontend or backend, you MUST append or update the relevant sections in this file to reflect the changes. This ensures continuity across different coding sessions.

NEVER COMMIT OR PUSH CHANGES IF NOT EXPLICITLY REQUESTED

## 1. Overview
A custom dashboard and viewer for "The Space Cinema" (Cerro Maggiore - ID 1016), built with Next.js 15, React, and Tailwind CSS. It proxies undocumented microservices to present a clean, fast, and feature-rich UI.

## 2. Backend / API Proxy (`src/app/api/schedule/route.ts`)
*   **The Problem:** The official API blocks requests without a valid session cookie, and Cloudflare blocks bot traffic.
*   **Schedule retrieval:** The route first requests the cinema homepage directly, forwards its session cookies to the schedule API, and validates that the response contains a movie list. Each direct request has an 8-second wall-clock timeout; the whole retrieval has a 55-second deadline. Cloudflare behavior may differ by deployment IP. Logs identify the successful path, failures, and durations without logging credentials or upstream response bodies.
*   **ZenRows fallback:** If direct access fails, ZenRows requests the schedule API directly with JavaScript rendering and parses its JSON response. This is compatible with the Free plan, whose `AUTH010` rejection was triggered by custom JavaScript instructions. The ZenRows request has a 45-second wall-clock timeout and also shares the overall deadline. `ZENROWS_API_KEY` is required only for this fallback.
*   **ZenRows rejection diagnostics:** Non-200 responses add `upstreamStatus`, the JSON error `zenRowsCode` (for example `AUTH004`), and the `X-Request-Id` header as `zenRowsRequestId` to the existing server error log. Identifiers are validated and filtered against the API key; raw bodies, free-form messages, URLs, and credentials are not logged or returned to the browser. Missing or non-JSON identifiers are logged as null. A 402 alone does not distinguish exhausted credits, key caps, or subscription/feature restrictions; use the error code. Whether rejected requests appear in the ZenRows dashboard is unverified.
*   **Concurrent requests:** Requests within one server instance share an in-flight schedule retrieval, including errors; subsequent requests can retry after a failure. Separate server instances are not coordinated.
*   **Date Optimization:** By explicitly removing the `showingDate` parameter from the query string, the API returns the complete schedule for the next ~15 days for all movies in a single ~270KB payload. This allows for instant client-side date switching.
*   **Caching Strategy:** To prevent rate-limiting and minimize ZenRows usage, the API uses a dual-layer 1-hour cache in production (in-memory variable + `Cache-Control: s-maxage=3600`). When running locally (`NODE_ENV === 'development'`), the Next.js `Response` cache is bypassed (`no-store`) for live testing.
*   **Cache Warming and Movie History (Vercel Cron):** A daily Vercel Cron job (`vercel.json`) calls `/api/cron/record-movie-starts` at 00:00 UTC. The protected route fetches `/api/schedule` (also warming its cache), then stores the earliest scheduled showing date for each movie in Upstash Redis. `HSETNX` keeps the first captured date stable. The route requires `CRON_SECRET` and Upstash REST credentials, either `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` or Vercel integration variables `KV_REST_API_URL` / `KV_REST_API_TOKEN`.

## 3. Frontend Architecture (`src/components/CinemaDashboard.tsx` & sub-components)
*   **Componentization:** The UI is split into modular components (`MovieGrid`, `MovieTimeline`, `MovieCatalog`, `MovieDetail`, `DashboardHeader`, `SeatMapModal`) located in `src/components/`.
*   **Data Fetching:** Uses `swr` for data fetching (`useSWR('/api/schedule')`), providing built-in caching, request deduplication, and background revalidation. A failed refresh keeps already loaded movies visible with a warning and retry action; an initial failure displays an error and retry action.
*   **State & Routing:**
    *   Uses native browser History API (`pushState` / `popstate`) combined with URL hash routing (e.g., `#HO00003471`).
    *   Navigating back and forth using physical browser buttons works flawlessly, seamlessly restoring the dashboard state without reloading.
*   **Date Navigation:**
    *   Dynamically extracts available dates directly from the API payload (no hardcoded limits).
    *   On initial load, if today has no remaining showtimes, automatically selects the earliest date with a future session. Manual date selections are left unchanged.
    *   Horizontal scrollable sticky date picker hides the native scrollbar and keeps smooth-scrolling arrow buttons visible on mobile and desktop.
*   **Views:**
    1.  **Vista per Film (Grid):** Groups showings by movie, displaying all sessions for the selected day.
    2.  **Vista Oraria (Timeline):** A vertical chronological timeline of all showings for the selected day, sorted by start time.
    3.  **Catalogo Completo:** A grid of movie posters displaying all available movies, ordered by the first scheduled showing date saved in Upstash Redis. Favorites remain at the top; titles sharing a date are sorted alphabetically. Each card shows the "Dal [data]" date, falling back to the earliest date in the current schedule if no saved date exists.
        *   A labeled search field instantly filters movie titles client-side, ignoring case, accents, and leading/trailing whitespace. It includes a clear button, an announced result count, and an empty-results message. The dashboard retains the query when switching views or returning from movie details; filtered results preserve the existing favorites/date ordering.
*   **Movie Detail Screen (Full Schedule):**
    *   Clicking a movie title or poster navigates to a dedicated screen showing its schedule across all upcoming days simultaneously.

## 4. UI/UX Details & Styling
*   **Disabled Sessions:** Sessions that are sold out are grayed out using `session.isSoldOut`.
*   **External Booking:** Clicking an active time slot opens the official ticket booking page (`bookingUrl`) in a new tab.
*   **Time Display:** Shows start and end time (when available) on the same line.
*   **Timeline Cards:** On narrow screens, each showing places the time and booking action in a top row, then gives the full movie title and room/language details a full-width row below. Movie titles wrap instead of truncating or overlapping the poster. Desktop cards retain their horizontal layout. The poster appears prominently on the card's right side, with a narrow fade at its left edge. The booking action is an icon-only ticket button with an accessible label.
*   **Image Optimization:** Uses Next.js `<Image>` component for posters to ensure automatic optimization and lazy loading.
*   **Favorites / Watchlist:** Users can star movies. Favorites are persisted in `localStorage` and automatically sorted to the top of the lists.
*   **Seating Maps (Salas):**
    *   Clicking on a "Sala X" badge opens a modal displaying the exact seat map for that room.
    *   The modal clarifies that the image shows the room layout and size, not seats occupied for the selected showing.
    *   Images are stored in `/public/seats/sala_x.png`.
    *   A cache buster (`?v=3`) is appended to the image source to ensure browsers don't load stale images.
    *   Integrates `react-zoom-pan-pinch` to allow interactive zooming and panning of the seat maps.

## 5. Automation Tools (Puppeteer)
*   The `public/seats/` images were automatically generated using a Puppeteer script (`scrape-seats-all.js`).
*   **How it works:** Uses `puppeteer-extra-plugin-stealth` to bypass Cloudflare. It reads the API data, finds the session for each Sala that is scheduled *furthest in the future* (to ensure no seats are booked), injects CSS to force any potentially greyed-out occupied seats to look like normal available seats, and captures a carefully cropped screenshot of the SVG seating map.

## 6. Movie Start-Date History (Upstash Redis)
*   The `cinema:1016:movie-first-showing-dates` Redis hash maps `filmId` to its earliest scheduled showing date first observed by the daily cron.
*   The `cinema:1016:movie-history:last-run` key stores the last successful run time and counts for operational verification.
*   The read-only `/api/movie-start-dates` endpoint returns the saved dates and last successful run metadata to the dashboard. The catalog falls back to the current schedule date until Redis history is available.
*   Configure an Upstash REST credential pair and a random `CRON_SECRET` in the Vercel project environment. Cron runs only on production deployments. Use Vercel Project Settings → Cron Jobs → View Logs to inspect the route response; the successful response and last-run key include `ranAt`, `moviesSeen`, and `datesRecorded`.

## 7. Schedule Update Observations
*   Fresh upstream fetches capture our `fetchedAt` time plus the API's `Last-Modified`, `Date`, and `Age` headers on both direct and ZenRows paths. ZenRows forwards the schedule API headers with a `zr-` prefix. The schedule JSON shape remains unchanged; metadata is exposed in `X-Schedule-Fetched-At`, `X-Schedule-Upstream-Last-Modified` (when available), `X-Schedule-Data-Hash`, and `X-Schedule-Programme-Hash` response headers. Cached responses retain the original fetch metadata.
*   `src/lib/scheduleHistory.ts` fingerprints movie data independently of JSON property and collection ordering. A separate programme fingerprint includes film IDs, showing dates, and session IDs/times/rooms/attributes, excluding availability and booking URLs. Programme changes can include automatic removal of expired sessions, so they do not prove an editorial update.
*   When the existing Upstash credentials are configured, each fresh retrieval atomically compares against the previous snapshot and saves an observation. Redis keys `{cinema:1016:schedule-history}:latest` and `{cinema:1016:schedule-history}:observations` retain the latest state and the last 2,000 observations. Concurrent older observations cannot overwrite a newer baseline. Upstash's Lua JSON encoder omits null fields; the TypeScript reader restores explicit null values in the public schema. Redis requests have a 2.5-second deadline; history failures do not fail schedule retrieval. Without Redis, metadata and structured `Schedule update observation` logs remain available.
*   Read-only `/api/schedule-history` returns `{ configured, observations }` with newest observations first and `Cache-Control: no-store`. Entries contain UTC ISO timestamps, fingerprints, upstream headers, movie/session counts, the latest showing date (useful for spotting schedule extensions), `previousFetchedAt`, `dataChanged`, `programmeChanged`, and the last detected data/programme change times. The initial baseline has null change flags/times because earlier update history is unknown. The schedule response also includes `X-Schedule-Last-Change-Detected-At` and `X-Schedule-Last-Programme-Change-Detected-At` when known.
*   The upstream `Last-Modified` value is reported as supplied; its relationship to editorial publication time is unverified. Detected change times reflect observations, not the exact publication time. Sampling happens only on fresh upstream requests: production instance/CDN caching, stale responses, upstream cache age, and gaps without visitors limit time precision. The existing daily cron is unchanged; no hourly polling or new automation is introduced. Convert UTC times to `Europe/Rome` when looking for local weekday/hour patterns. History begins after deployment and is bounded, rather than a reconstruction of past updates.
*   Verify fingerprint behavior, Redis request handling, cache metadata, concurrent fetch deduplication, and ZenRows JSON retrieval with `node --experimental-strip-types --test tests/schedule-history.test.mjs`.
