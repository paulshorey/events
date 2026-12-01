# Research and ingestion dashboard

## Available now

From the primary checkout, run `npm run preview:refresh`. It collects Houston and the Paul Revere House once, builds a local comparison journal under `.artifacts/manual-refresh/journal`, and prints the paths of the HTML dashboard and a dated JSON report. Run `npm run preview:refresh -- --sources url-045,url-099,url-100` to include Georgia Tech. The browser can open `.artifacts/manual-refresh/index.html` directly. Each dashboard links to its archived predecessors.

The inventory section covers all registered sources using the existing read-only development report. Expand the research queue for each publisher's latest delivered status and next action. The per-run sections compare verified publisher IDs with both the previous successful manual run and the latest complete, quality-passing, receipted development snapshot in the same collection scope. Expand **Updated** to inspect field-by-field old and new values or **Added** to inspect new events. A reschedule with a stable ID appears as an update. A publisher that issues a new ID can appear as an addition and an absence. A disappearance alone carries no cancellation claim. A dated event that has ended appears separately. The first run establishes a local baseline. A failed or partial collection leaves its previous verified comparison intact.

The preview writes its journal, captures and reports locally. Development access is read-only through the registered `events-dev` reporting role. If development is unavailable the report still shows local changes and marks the missing comparison. The command exits nonzero for incomplete sources or unavailable dev reporting. The 90-day city preview is a separate product showing reviewed occurrences and venues. The research dashboard measures publisher observations, including observations still awaiting venue review.

## Improvements in delivery order

| Milestone | Operator question | Implementation and acceptance |
| --- | --- | --- |
| Manual preview (implemented) | What would this refresh add? What changed since my last check? | Retain two independent baselines, old/new field values, full run IDs, access mode, frozen build, source scope and completion result. Verify no database write, robust omission/expiry handling, and no change in scheduled jobs. |
| Evidence and delivery timeline | Did the publisher change, did our parser change, or did delivery stall? | Join each run and parser revision to request costs, page hashes, import receipt and capture-backfill totals. Show discovery, collection and delivery timestamps separately. Link old and new source evidence for each change. Reproduce a parser-only change and a delayed evidence import. |
| City and venue review | Which sources produce usable events in each city? | Show candidate → qualified → delivered → reviewed counts, with explicit units for claims and deduplicated occurrences. Add queues for ambiguous venues, online-only events, duplicate sessions and conflicting hours. Verify the known Copley pairs and Houston venue exclusions end to end. |
| History and prioritization | Where should the next research hour go? | Search across runs by publisher, city, date and status. Plot newly seen IDs and updated occurrences against content requests. Show coverage gaps, changes to feed scope, stale sources and cooldowns. Treat a first baseline and zero newly seen IDs separately when computing yield. |

If refresh scheduling is introduced later, a launcher would choose due sources and invoke the same bounded collection and comparison logic. A separate delivery step would import a terminal run and its captures and verify the receipt. A complete repeat snapshot can add an audit receipt even if every event fact is unchanged. Date, venue and status changes should be visible before enabling that delivery.
