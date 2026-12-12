# Plan: Incorporating Nimble WebRouter and Multi-Provider Venue/Event Discovery

Date: 2026-12-11
Reference project inspected: `~/git/events-houston` (`webrouter==0.18.0`, Apache 2.0)

## 1. Recommendation: Should we incorporate WebRouter?

**Yes — incorporate `Nimbleway/webrouter` as a bounded Discovery, Structured Data-API, and Document-Parsing layer alongside the existing deterministic collector, not as a replacement for it.**

### What `events-houston` actually proves

Inspecting `~/git/events-houston/houston_events/sources.py` and its December 11, 2026 run artifacts (`results/full-provider-collection-2026-12-11`, `results/expanded-publisher-verified-2026-12-11`, `results/provider-extraction-2026-12-11`) reveals an important architectural distinction:

1. **Direct publisher calendars, municipal GIS layers, and OpenStreetMap Overpass in `events-houston` do NOT run through WebRouter search/extract.** They use direct HTTP + deterministic JSON-LD / iCalendar / HTML / GeoJSON parsing (with WebRouter only wrapping local Playwright Chromium when `--browser` is passed).
2. **Where WebRouter delivered real, differentiated value:**
   - **Multi-provider Discovery Search (`router.search`)**: Running 5 Houston queries across keyless and keyed backends (`exa-mcp`, `parallel-mcp`, `nimble`, `tavily`, `keenable`, `you-mcp`, `perplexity`, `parallel`) surfaced **243 deduplicated leads** (`$0.00` on priced keyless calls; `$0.005/call` on Perplexity; note that **8 attempts returned `routed_cost_usd: null`** — 5 successful keyed `parallel` calls and 3 failed `you-mcp` calls — and must be reported as unpriced attempts rather than `$0.00`). Reviewing those leads yielded four new verified Houston calendars (Levy Park, Memorial Park Conservancy, Hobby Center, Children's Museum Houston), nearly doubling Houston's verified upcoming output from 105 to **205 events**.
   - **475 Pinned Structured Data APIs (`router.call_data_api`)**: One uniform interface to diverse, legitimate event and venue data providers without maintaining dozens of bespoke REST clients:
     - **Ticketing**: `ticketmaster` (Ticketmaster, Universe, FrontGate events + venues with coordinates)
     - **Civic GIS**: `arcgis` (**keyless** — discovers public municipal park, library, community center, and cultural facility layers in any city)
     - **POI & Venue Directories**: `foursquare`, `yelp`, `google-maps` (Places API New), `geoapify`, `here-maps`, `mapbox`, `tomtom`, `ridb` (Recreation.gov federal venues/parks), `atly` (**keyless**)
   - **Deterministic Document/PDF Extraction (`router.extract` via `liteparse`)**: Free conversion of municipal special-event permit PDFs into structured text/markdown (verified on `houstontx.gov/.../EventCalendar-120326.pdf`, yielding 51 KB of dated street-closure/permit listings).
   - **Cost & Provider Observability**: Unified provider selection, fallback, strict parameter contracts, and per-call cost accounting.

### Why we should NOT replace the existing `events` collector runtime

This repository (`~/git/events`) already has capabilities `events-houston` lacks and must keep:

- Durable SQLite WAL frontier, fenced worker/hostname leases, per-host pacing, and crash recovery.
- Immutable raw capture archives (`evidence_objects` with SHA-256 verification) in PostgreSQL.
- Schema v3 field-quality gates, two-run probation acceptance, and evidence-backed venue resolution (`venue_assignments`, `venue-reviews.json`).
- Strict policy compliance: no LLM calls in miners, no stealth/CAPTCHA bypass/stored login profiles/proxy rotation.

### Critical policy boundary to preserve

WebRouter also exposes commercial `live-data` scrapers (Apify, Bright Data, Oxylabs, Nimble Templates) and hosted stealth extractors. Because `AGENTS.md` explicitly prohibits stealth, CAPTCHA bypass, stored login profiles, and proxy rotation:

- **Default policy (safe, authorized now):** Use WebRouter for **multi-provider search**, **official structured `data_apis`** (`ticketmaster`, `arcgis`, Places/POI APIs, `ridb`), and **free local/document extractors** (`liteparse` for public PDFs). Keep direct publisher calendar collection in our deterministic Node.js `Transport` (`src/runtime/transport.mjs`).
- **Explicit owner decision needed before enabling `live-data`:** Do not route the 27 access-blocked first-party/DMO URLs through commercial scraping/unblocking vendors unless Paul explicitly updates the access policy for vendor-supplied data feeds (e.g., Eventbrite/Meetup/Luma via Apify or Nimble templates).

---

## 2. Target City Rollout (Focus First on Cities with Strong Existing Data)

Based on the live `events-dev` inventory (`npm run report:sources -- --from-date 2026-12-01`, 7,125 total upcoming claims across 102 scopes):

### Wave 1 — Anchor Cities (7 cities; immediate focus)

| City | Existing Complete Scopes | Upcoming Claims (Dec 1 + 90d) | Why Wave 1 |
| --- | ---: | ---: | --- |
| **Chicago** | 3 (`url-039`, `url-096`, `url-042`) | 3,555 | Largest dataset; active venue-resolution pilot (28 reviewed venues) |
| **Washington, DC** | 2 (`url-049`, `url-051`) | 432 | Strong DMO/Events DC base; rich museum/embassy/civic venue upside |
| **Las Vegas** | 4 (`url-019`, `url-020`, `url-021`, `url-098`) | 165 | Active edition-comparison queries; strong entertainment venue density |
| **Los Angeles** | 3 (`url-036`, `url-037`, `url-038`) | 142 | Complete city/convention base; Discover LA blocked -> venue-direct bypasses DMO gap |
| **Boston** | 2 (`url-054`, `url-099`) | 133 | Mac pilot city + existing city preview & venue aliases |
| **New York City** | 6 (`url-024`, `url-025`, `url-027`, `url-028`, `url-033`, `url-085`) | 105 | Mac pilot city + Javits comparison; huge independent venue upside |
| **Houston** | 1 (`url-045`) + **16 imported today** (`url-103`–`url-118`, needs validation) | 33 | Research already completed in `events-houston` (separate 30-day sample `2026-12-11`–`2027-01-10` observed 205 unverified publisher events; not directly comparable to 90-day qualified inventory) |

### Wave 2 — Secondary Active Cities (8 cities)

San Francisco (59), Denver (54), Orlando (51), San Diego (20), Dallas (15), Seattle (9), Atlanta (4), New Orleans (2).

### Wave 3 — Zero-Data & Global Expansion

Miami (0), Helsinki (access hold), plus any new global metro using the same repeatable city-discovery template.

---

## 3. Architecture: The Two-Loop Flywheel (Events + Venues -> Venue Websites)

```
  ┌─────────────────────────────────────────────────────────────────────┐
  │  LOOP A: Multi-Provider Discovery (Python/uv + WebRouter sidecar)   │
  │                                                                     │
  │  1. Venue Providers (per city):                                     │
  │     • OpenStreetMap Overpass (free, direct)                         │
  │     • Municipal GIS layers via WebRouter `arcgis` (keyless)         │
  │     • POI APIs via WebRouter `call_data_api` (Foursquare, Geoapify, │
  │       Google Maps Places, Yelp, HERE, RIDB — opt-in by API key)     │
  │     • Venue records extracted from Ticketmaster & existing runs     │
  │                                                                     │
  │  2. Calendar & Aggregator Discovery (per city):                     │
  │     • WebRouter `search` across multiple providers (exa-mcp,        │
  │       parallel-mcp, nimble, tavily, keenable, perplexity, brave)    │
  │       using category-specific query packs                           │
  │     • WebRouter `extract` (`liteparse`) for municipal permit PDFs   │
  │                                                                     │
  │  3. Document Extraction & Discovery:                                │
  │     • WebRouter `extract` (`liteparse`) for municipal permit PDFs   │
  │     • (Event acquisition, raw captures, and qualification stay in   │
  │       Loop B's Node.js collector — including Ticketmaster API.)     │
  └──────────────────────────┬──────────────────────────────────────────┘
                             │ writes candidate_venues + discovery_leads
                             ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │  BRIDGE: Deterministic Venue Website Prober (Node.js)               │
  │                                                                     │
  │  For each candidate venue with an official website URL:             │
  │  • Bounded 1-3 request probe on the venue's own domain              │
  │  • Discovers /events, /calendar, /shows, RSS, iCal (?ical=1, .ics)  │
  │  • Fingerprints shared calendar platforms:                          │
  │      TEC (/wp-json/tribe/events/v1/events), LiveWhale, iCalendar,   │
  │      Schema.org Event JSON-LD, TicketWeb, Squarespace, Localist,    │
  │      LibCal, OpenCities, Drupal                                     │
  │  • Ranks ready-to-onboard venue calendars by platform + event count │
  └──────────────────────────┬──────────────────────────────────────────┘
                             │ reviewed promotion -> sources/registry.json
                             ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │  LOOP B: Existing Deterministic Collector (Node.js + SQLite + PG)   │
  │                                                                     │
  │  • Fenced leases, pacing, SHA-256 captures in `evidence_objects`    │
  │  • Shared deterministic adapters (`src/adapters/`)                  │
  │  • Two-run probation & quality gates                                │
  │  • Evidence-backed venue resolution (`venue_assignments`)           │
  └─────────────────────────────────────────────────────────────────────┘
```

### Why a Python/uv sidecar for WebRouter instead of porting WebRouter to Node.js

- `Nimbleway/webrouter` (`web_router` Python package) is where the open-source multi-provider router, keyless MCP adapters, `liteparse`, and all **475 pinned `data_apis`** live. Nimble's JS SDK (`@nimble-way/nimble-js`) only wraps Nimble's own paid cloud API.
- This repository already uses Python scripts for operational workflows (`scripts/source-inventory.py`, `scripts/city-preview.py`, `scripts/manual-refresh.py`).
- Keeping WebRouter in a pinned `discovery/` Python package managed by `uv` (`pyproject.toml` + `uv.lock`, `--locked`) gives immediate access to all providers with zero runtime coupling to the Node.js worker loop (`src/worker.mjs`) and zero impact on Railway container startup.

---

## 4. Concrete Code & Schema Changes

### 4.1 Per-City Discovery Configs (`sources/city-discovery/<city>.json`)

Seeded today with `sources/city-discovery/houston.json`. Add matching configs for the other 6 Wave 1 cities (`chicago.json`, `washington-dc.json`, `las-vegas.json`, `los-angeles.json`, `boston.json`, `new-york-city.json`), each containing:

- `cityId`, `group`, `timeZone`, `center` (`[lat, lon]`), `radiusMiles`
- `overpassEndpoints` and venue OSM tag groups (arts, theater, live music, museums, galleries, libraries, community centers, stadiums, parks, convention/exhibition centers)
- `municipalVenueLayers`: ArcGIS / Socrata / open-data endpoints for libraries, parks, community centers, civic theaters (discoverable automatically via WebRouter's keyless `arcgis` data API!)
- `searchQueries`: 6–8 category-targeted queries per city covering:
  1. Independent music halls, clubs, comedy, performing arts
  2. Museums, galleries, cultural centers
  3. Libraries, parks, rec centers, civic calendars
  4. Markets, food pop-ups, street fairs, festivals
  5. Universities, colleges, lectures, talks
  6. Sports arenas, stadiums, convention centers
  7. Community calendars & organizer hubs (Luma / Eventbrite / Meetup discovery leads)
- `ticketmaster`: geoPoint/radius/window settings
- `venueSeeds`: single-venue metadata (`address`, `website`, `category`, `onsiteRooms`, `virtualLocations`) linked to `collectionId`s.

### 4.2 WebRouter Discovery & Multi-Provider Sidecar (`discovery/`)

Add a small, tested Python package (`pyproject.toml` + `uv.lock` pinning `webrouter[all]==0.18.0`, `beautifulsoup4`, `icalendar`, `recurring-ical-events` — or minimal required extras):

- `discovery/venues.py`:
  - `fetch_osm_venues(city_config)` — ported from `events-houston`, chunked Overpass tag groups with mirror fallback and ODbL attribution.
  - `fetch_municipal_gis_venues(city_config)` — ArcGIS GeoJSON query + helper using `router.call_data_api("arcgis....")` to discover new municipal layers for Wave 1 cities.
  - `fetch_place_api_venues(city_config, providers)` — unified caller over WebRouter's `foursquare`, `geoapify`, `yelp`, `google-maps`, `here-maps`, `tomtom`, and `ridb` APIs (only runs providers whose credentials exist; respects explicit request & cost caps). Normalizes name, street address, city, lat/lon, category, external ID, and **official website URL**.
- `discovery/search.py`:
  - `run_city_search(city_config, providers, max_cost_usd)` — fans out `searchQueries` across providers whose per-call cost has a **known upper bound before dispatch** (keyless defaults with `$0` upper bound plus optional keyed providers like `perplexity`, `brave`, `exa`), recording per-call `provider`, `cost_usd`, `unpriced_calls`, latency, and errors. Reserve each provider's upper bound before every attempt (including retries and fallbacks) and keep the reservation charged if the returned `routed_cost_usd` is missing (`null`, as observed on 5 keyed `parallel` calls and 3 failed `you-mcp` calls in the Dec 11 Houston run). Providers without a known pre-dispatch upper bound require explicit opt-in with a hard call-count cap, and `coverage.json` reports known spend and unpriced attempts separately.
- `discovery/pdf_extract.py`:
  - `extract_pdf_calendar(url)` — runs WebRouter `extract` with `provider="liteparse"` to produce deterministic markdown + raw PDF SHA-256 capture for municipal special-event permit calendars (like Houston's `EventCalendar-*.pdf`).
- `discovery/__main__.py`:
  - CLI: `uv run --locked python -m discovery --city chicago --budget-usd 0.50 --out .artifacts/discovery/<run>/`
  - Produces `venues.json`, `leads.json`, `coverage.json` (with exact provider counts, priced spend, `unpriced_calls` count, failures, and unique contributions per provider).
  - **Single-owner boundary**: The Python sidecar produces reviewable discovery artifacts (`venues.json`, `leads.json`, `coverage.json`) only; event acquisition, raw SHA-256 capture journaling, and qualification (including Ticketmaster Discovery API collections) stay in the existing Node.js collector (`src/worker.mjs` + `src/adapters/`).

### 4.3 Deterministic Venue Website Prober (`scripts/probe-venue-websites.mjs`)

To turn discovered venues into actual event calendars at scale:

1. Reads `venues.json` (or PostgreSQL `candidate_venues` where `website_url IS NOT NULL` and `probe_status = 'pending'`).
2. Uses normalized registrable domain / host for **per-host pacing and sharing homepage probe results**, while deduplicating candidate promotion by **normalized calendar endpoint and scope** (preserving calendar-selecting query parameters such as `cid=...` or `ical=1`) rather than skipping every domain already in `sources/registry.json` (e.g., `calendar.houstonlibrary.org` hosts both the HTML calendar `url-108` and the `cid=15272` iCal feed `url-107`).
3. For each candidate venue website (bounded concurrency, per-host pacing, strict 1–3 HTTP GET budget, no stealth/bypass):
   - Fetches the homepage and looks for calendar/event links (`/events`, `/calendar`, `/shows`, `/schedule`, `/programs`, `/performances`, `rel="alternate"` RSS/ICS).
   - Probes high-signal machine-readable endpoints in order:
     1. `/wp-json/tribe/events/v1/events?per_page=1` -> tags `platform: "tribe"` (immediately runnable with existing `adapter: "tribe"`!)
     2. `/live/json/v2/events` -> tags `platform: "livewhale"` (compatible with `livewhale` adapter!)
     3. `/events/list/?ical=1` or linked `.ics` / `ical_subscribe.php` -> tags `platform: "icalendar"`
     4. `/api/2/events` -> tags `platform: "localist"`
     5. Squarespace `?format=json` on detected event collections -> tags `platform: "squarespace"`
     6. Schema.org `Event` JSON-LD / Microdata on the calendar page or first detail link -> tags `platform: "jsonld"` / `"microdata"`
     7. `.tw-section` markup -> tags `platform: "ticketweb"`
     8. RSS/Atom feeds or linked PDF event calendars -> tags `platform: "rss"` / `"pdf"`
4. Writes a prioritized onboarding report (`probe-results.json`) grouping venues by detected platform so an engineer or agent can batch-register 10–30 TEC/iCal/JSON-LD/TicketWeb venues in a single PR!

### 4.4 High-Leverage Shared Adapters in `src/adapters/`

Validating the 16 newly imported Houston sources + Wave 1 venue probes immediately pays off across every city if we add/upgrade 4 shared adapters:

1. **Bounded iCalendar `RRULE` expansion, `VEVENT` `URL` permalinks, & qualification hygiene in `src/adapters/feeds.mjs` (`parseIcs`)**:
   - Currently `parseIcs` flags `RRULE`/`RDATE`/`EXDATE` as `recurrence_rule_not_expanded`, ignores per-event `VEVENT` `URL` links (emitting a `#ics-event=` fragment on the feed URL instead — e.g., losing Hobby Center's individual performance permalinks), and hardcodes a Houston-city `scopeWarning`. Unconfigured `coverage: "unverified"` feeds (`url-107`, `url-115`, `url-117`) now stay non-complete (`partial` when populated, `repair_needed` with `no_event_contract_found` when empty) until a `quality` policy (or verified `api-query` coverage) is configured, while `url-045` keeps its configured behavior.
   - **Qualification & promotion rule**: Enabling any imported feed (`url-107`, `url-115`, `url-117`) requires an explicit `quality` policy, a frozen `npm run validate:collectors` report showing two `quality.status === "passed"` complete live runs on the same frozen revision (`--as-of YYYY-MM-DD`), and matching `db:deliver` receipts in `events-dev`.
   - Adding bounded, deterministic expansion over `[asOf, asOf + windowDays]` (e.g., 90 days) with explicit tests, preserving publisher `VEVENT` `URL` permalinks alongside stable occurrence identity, and generalizing `scopeWarning` per collection unlocks **Levy Park (`url-115`)**, **Hobby Center (`url-117`)**, **Houston Public Library (`url-107`)**, and hundreds of WordPress TEC `?ical=1` and LibCal `.ics` feeds nationwide.
2. **Shared TicketWeb adapter (`src/adapters/ticketweb.mjs`)**:
   - Deterministic parser for `.tw-section` listings (referencing the pattern verified in `events-houston` for **White Oak Music Hall (`url-110`)**). Unlocks independent live-music venues across Chicago, NYC, LA, Boston, DC, and Houston.
3. **JSON-LD listing + bounded detail-follow mode (`src/adapters/document.mjs`)**:
   - Many independent venues (Discovery Green `url-103`, MATCH `url-104`, Houston Arboretum `url-105`, CAMH `url-106`, Children's Museum Houston `url-118`) list event links on an index page and embed complete `schema.org/Event` JSON-LD on each detail page. Ensure `adapter: "jsonld"` with `detailPattern` and `maxDepth: 1` handles detail-only JSON-LD cleanly with deterministic stop/pagination rules and optional single-venue fallback metadata.
4. **Shared Ticketmaster Discovery API collector (`src/adapters/ticketmaster.mjs`)**:
   - Runs as a normal `api` collection per city (e.g., `ticketmaster-houston`, `ticketmaster-chicago`, ...) with raw JSON responses saved to `evidence_objects`, full `placeClaims` (including Ticketmaster venue ID, street address, city, and lat/lon), and idempotent observation keys (`tm:<event_id>`). Also handles `localist` and `squarespace` shared adapters as Wave 1 venue probing identifies clusters of venues on those platforms.

*(Note: `url-NNN` gives headroom up to `url-999` and should be retained throughout the pilot. Expanding past `url-999` or adopting structured IDs requires a dedicated, backward-compatible change across four places: `src/registry.mjs`, a PostgreSQL migration relaxing `collections.id` `CHECK (id ~ '^url-[0-9]{3}$')` in `db/migrations/001_source_observations.sql`, and both dashboard source filters in `src/research/data.mjs` and `src/research/venues.mjs`.)*

### 4.5 PostgreSQL Storage & Research Dashboard (`db/migrations/` & `src/research/`)

Keep discovery separate from verified `source_observations` and `catalogue_venues`:

- **New migration (sequenced after migrations 014–016):**
  - `discovery_runs` (`id`, `city_id`, `started_at`, `finished_at`, `providers_json`, `cost_usd`, `counts_json`, `coverage_json`)
  - `candidate_venues` (`id`, `city_id`, `name`, `street_address`, `locality`, `region`, `latitude`, `longitude`, `category`, `website_url`, `source_provider`, `source_url`, `source_native_id`, `first_seen_at`, `last_seen_at`, `probe_status`, `detected_platform`, `detected_calendar_url`, `promoted_collection_id`, `matched_venue_id`)
  - `discovery_leads` (`id`, `city_id`, `url`, `title`, `kind`, `providers_json`, `queries_json`, `status`, `notes`, `promoted_collection_id`)
- **Research Dashboard (`src/research/pages.mjs` + `src/research/research.js`)**:
  - Add `?tab=discovery&city=<city_id>` (strictly 1 API request per page per `AGENTS.md`).
  - Displays: discovered candidate venues (filterable by `has_website`, `detected_platform`, `probe_status`), search leads, provider cost/coverage summary, and exact CLI commands to probe or promote candidates.

---

## 5. Phased Execution Plan

| Phase | Scope | Concrete Deliverables | Verification Gate |
| --- | --- | --- | --- |
| **Phase 0 (Done now)** | Import Houston research from `events-houston` | Register `url-103`..`url-118` + `scrapers/url-103.mjs`..`url-118.mjs` + `sources/city-discovery/houston.json` + unit tests | `npm run registry:build`, `npm run registry:pin`, `npm test` |
| **Phase 1** | Validate Houston batch + shared adapters | Add bounded iCal `RRULE` expansion, `VEVENT` `URL` permalink preservation, per-source `scopeWarning`, shared `ticketweb` adapter, JSON-LD detail-follow polish, and explicit `quality` policies for each validated Houston source (`url-103`, `104`, `105`, `106`, `110`, `115`, `116`, `117`, `118`) | Fixtures (including `VEVENT` `URL` permalinks) + frozen `npm run validate:collectors` report with 2 `quality.status === "passed"` complete live runs on the same revision (`--as-of YYYY-MM-DD`) + matching `db:deliver` receipts in `events-dev` |
| **Phase 2** | WebRouter Python sidecar (Houston pilot first, then Wave 1) | Add `discovery/` (`pyproject.toml` + `uv.lock`, `webrouter==0.18.0`) starting with one bounded Houston discovery pilot (pre-boundable providers only, explicit `unpriced_calls` reporting) writing `venues.json`, `leads.json`, and `coverage.json` to measure how many new publisher calendars survive review; then expand to OSM + ArcGIS + Places APIs + multi-provider search + `liteparse` PDF extractor across `sources/city-discovery/*.json` for Chicago, DC, Las Vegas, LA, Boston, NYC | Unit tests + bounded Houston pilot yield/cost/unpriced-call report before scaling to all 7 Wave 1 cities |
| **Phase 3** | Venue Website Prober + Ticketmaster API | Build `scripts/probe-venue-websites.mjs` + `src/adapters/ticketmaster.mjs`; probe Wave 1 discovered venue websites; batch-onboard top TEC/iCal/JSON-LD/TicketWeb/LiveWhale venues | Prober unit tests + live Ticketmaster validation in 2 cities + first batch of auto-discovered venue calendars passing 2-run probation |
| **Phase 4** | PostgreSQL Discovery Pipeline + Dashboard | Add `candidate_venues` & `discovery_leads` migration, importer script, and `?tab=discovery` dashboard view | Postgres migration/delivery tests + dashboard 1-request-per-page test |
| **Phase 5** | Wave 2 & Global Scale | Add Wave 2 city configs (SF, Denver, Orlando, San Diego, Dallas, Seattle, Atlanta, New Orleans), add recurring discovery/re-probe cadence; retain `url-NNN` until approaching `url-999`, then scope a coordinated backward-compatible ID migration across `src/registry.mjs`, `db/migrations/`, `src/research/data.mjs`, and `src/research/venues.mjs` | Per-city coverage & unique-event-yield reports |

---

## 6. Decisions Needed Before Phase 2

1. **API keys & monthly discovery budget**: Which keyed providers should we configure in `.env.local` for Wave 1?
   - Recommended free/low-cost starting set: `TICKETMASTER_API_KEY` (free developer tier — highest event ROI), keyless `arcgis` + OSM Overpass (free venue baseline), keyless WebRouter search (`exa-mcp`, `parallel-mcp`, `nimble`, `tavily`, `keenable`), plus optionally one commercial Places API (`GEOAPIFY_API_KEY` or `FOURSQUARE_API_KEY` or `GOOGLE_MAPS_API_KEY`) to fill missing venue website URLs.
2. **Commercial `live-data` scrapers (Apify / Nimble Templates / Bright Data / Oxylabs)**: Confirm whether we keep them **disabled** under the current `AGENTS.md` policy (recommended initially) or authorize a separate policy carve-out for major aggregators like Eventbrite/Meetup/Luma.
3. **Registry ID scaling**: Retain `url-NNN` for the Wave 1/2 pilot (headroom up to `url-999`); before exceeding `url-999`, confirm whether a coordinated migration across `src/registry.mjs`, PostgreSQL `collections.id` `CHECK`, `src/research/data.mjs`, and `src/research/venues.mjs` should widen to `url-NNNN` or adopt readable IDs like `houston-discovery-green`.
4. **Journal-wide repair-closure qualification semantics**: `parseIcs` keeps unconfigured `coverage: "unverified"` feeds (`url-107`, `url-115`, `url-117`) non-complete (`partial` when populated, `repair_needed` when empty) so ordinary runs and retries cannot mark them `complete` before qualification, and Phase 1 requires the frozen `validate:collectors` report plus matching `db:deliver` receipts for promotion. Confirm whether a broader journal-wide rule should also gate `finish()` direct-resume and `resolveRepairs()` re-probation on `quality.status === "passed"` for all source types.
