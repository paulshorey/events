# Atlanta, Boston and Houston development pilot

Run the following from the primary checkout to build the private, self-contained 90-day preview using the registered read-only development role. Open the printed HTML file in a browser. Omitting the date starts the window on today's date in each city. Rerun the export to pick up changes.

```sh
npm run --silent preview:cities -- --from-date 2026-12-01
```

The [city query](../db/queries/city_occurrences.sql) reads the most recent delivered, complete, quality-passing snapshot with a recorded access policy with capture bytes for each participating scope. While an import awaits capture backfill, the prior verified snapshot for the same publisher stays in the feed and the newer claims appear in the review queue. A publisher key change requires a matching venue review under that key. Each row links to publisher claims, the listing and projected capture hashes, and the venue review reference. The preview shows source links and verification dates. Its initial view hides explicit cancellations. It includes factual listing fields. Reuse of images and editorial material still needs publisher-specific review.

The [original dev migration](../db/migrations/005_reviewed_city_catalogue.sql) seeds five venues each for Boston and Houston. [Migration 007](../db/migrations/007_private_catalogue_policy.sql) adds three reviewed Atlanta venues from the Georgia Tech Arts and Performance feed. Georgia Tech identifies Room 175 at West Village Concert Hall, Walter G. Ehmer Theater inside the John Lewis Student Center, and the J. Allen Couch Building with building number 115. [West Village](https://sites.gatech.edu/cafemomus/plan-your-visit/) · [Ehmer Theater](https://studentcenter.gatech.edu/student-center-reservable-spaces) · [Student Center address](https://studentcenter.gatech.edu/contact) · [Couch Building](https://avservices.gatech.edu/building/115/)

A reviewed alias matches an exact location signature within its publisher and scope. A changed signature returns to review. An explicit edition mapping can combine independently supported records at the same venue. When a refresh changes a mapped record ID or URL, the new claim has its own occurrence until reviewed. When publishers disagree, their dates, times and status remain visible in the claim details. Inspect exclusions for any date window with the read-only role:

```sql
SELECT collection_id, resolution, count(*)
FROM catalogue_claims
WHERE start_date < DATE '2026-12-01' + 90
  AND coalesce(end_date,start_date) >= DATE '2026-12-01'
GROUP BY collection_id,resolution ORDER BY collection_id,resolution;
```

If `agent_readonly` is created or its grants reset after this migration, a development database administrator can restore the view with `GRANT SELECT ON catalogue_claims TO agent_readonly`. The registered read-only role provisioning grants access to the catalogue tables.

On December 1 the Boston audit found online events with a Boston mailing address and recurring digital literacy workshops whose publisher explicitly prefixed their titles with “Canceled”. The venue rules and status display cover both cases. The Paul Revere House supplies an independent Boston calendar. Houston's iCalendar feed tests the same query and preview with five reviewed venue addresses. [Boston workshop](https://content.boston.gov/calendar/digital-literacy-workshop-1) · [Paul Revere House calendar](https://www.paulreverehouse.org/events/list/) · [Houston City Hall](https://www.houstontx.gov/mayor/map)

The December 1, 2026 read-only audit covered 90 calendar days through February 28, 2027. After edition review it found 18 listed Boston occurrences, 38 with explicit cancellations and 30 listed Houston occurrences. The initial export counted six duplicate Boston sessions. Boston.gov listed the same Copley Square holiday program at 2 a.m. and 2 p.m. on each of six dates. The organizer announced one afternoon program from 2 to 6 p.m. Each reviewed date now retains both source claims under one occurrence, with the time disagreement visible in the preview. [City announcement](https://www.boston.gov/news/city-boston-announces-holidays-square-copley-square-park) The three participating scopes also held 44 Boston online and two phone-only claims without city evidence, 8 Boston and 5 Houston claims with unresolved locality, and 36 Boston claims awaiting venue review. All claims evaluated in the window had capture bytes in development. Eight claims sampled across the initial review groups matched their publisher capture and stored capture hash.

The first Helsinki probe attempted the earlier robots-checking policy. Its default access check redirected from api.hel.fi/robots.txt to dev.hel.fi, which refused the connection. The later [direct API probe](next_market_sources.md#december-1-feed-follow-up) returned structured events and places under the current private research policy. The dataset's CC BY 4.0 description has exceptions for images. [Publisher dataset](https://avoindata.suomi.fi/data/en_GB/dataset/linked-events-tapahtumarajapinta)

The [next-market research queue](next_market_sources.md) records the first bounded probes for Atlanta, Denver and New Orleans.

## Worker recovery and delivery

The December 1 Mac launchd rehearsal used a disposable two-page loopback publisher, a separate journal and a temporary Postgres database. The first worker checkpointed page one. Its replacement requested page two again, rejected the old lease and completed the same run in 61 seconds. Read-back found two records, two verified capture hashes and one receipt. Repeat delivery skipped the run. The temporary service was removed after the rehearsal. Run ID: `422eeb6a-2b9c-4904-8fef-b7963e525f4b`.

Inspect the active Mac pilot from the primary checkout:

```sh
cat .artifacts/local-ingestion/latest.json
node scripts/deliver.mjs --local --dry-run --root .artifacts/local-ingestion/journal
sqlite3 -readonly .artifacts/local-ingestion/journal/journal.sqlite \
  'SELECT key, max(0,(next_allowed-unixepoch()*1000)/1000) AS cooldown_seconds FROM rate_limits'
npm run --silent report:sources -- --from-date 2026-12-01
```

At the December 1 check the installed journal had 23 already delivered runs, zero pending deliveries and zero seconds of active cooldown on both hosts. The extra Houston and museum passes were one-off campaigns. Adding a recurring publisher requires updating the frozen Mac worker and enabling its cadence with owner authorization. Public hosting and production schema promotion are separate release decisions.
