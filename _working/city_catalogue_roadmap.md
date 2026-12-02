# From publisher research to a Boston event catalogue

The first product milestone is a 90-day Boston feed in development. Each occurrence needs a source-supported date, a defensible connection to Boston, a source link, and a last verification time. A reader should be able to follow the evidence behind a venue match or a changed date. Use the same contract for the next city after the Boston pilot has handled real refreshes.

The [organizer and university follow-up plan](research-followups.md) tracks corrections, Tulane busy-day coverage, and Chicago occurrence quality.

The [venue matching plan](venue_matching_plan.md) defines the Chicago pilot, reviewed place identities, and the requirements for venue pages and map pins.

## 1. Measure the starting inventory

The first implementation delivers the [source report](../db/queries/source_inventory.sql), its [registry and scheduler join](../scripts/source-inventory.py), and the Javits date-window regression fix. Run the command in the [README](../README.md#source-inventory-and-implementation-roadmap) before selecting each batch. Keep the dated output with the campaign evidence so later deliveries can be compared against the same event window.

In the December 1, 2026 baseline before the new publisher batch, all 98 registered scopes had a delivered attempt. Of those, 59 had ever produced listing observations and 36 had ever completed. Latest outcomes were 35 complete, 22 partial, 27 access-blocked and 14 needing repair. The 90-day window starting that day contained 6,510 original claims in the latest complete snapshots: 222 under default access, 3,717 under the recorded robots opt-out and 2,571 with an unknown access policy. The Mac pilot had two enabled scopes, Boston.gov every 12 hours and NYC Tourism every 24. A separate count of completed runs in the local journal found 15 and eight respectively. The frozen Mac release has its own update cycle.

Use zero-row scopes to direct research. All local Atlanta, Denver and New Orleans seeds had zero delivered observations. Look for a city, university, organizer or venue calendar with an identifiable maintainer and a published feed. Record the candidate URL, publisher, discovery evidence, geographic coverage, access and reuse terms, event and venue IDs, update signals, declared paging and proposed request budget. Attach leads to their city and existing publisher where applicable. A directory page can identify several first-party sources without becoming a scheduled collector.

## 2. Validate a three-publisher batch

| Publisher | Implementation sequence | Acceptance evidence |
| --- | --- | --- |
| Choose Chicago, url-039 | Revalidate the existing TEC adapter, default access and page totals for the requested start-date range. The pre-batch December 1 window had 2,473 listing claims, 2,419 with locality, from a snapshot with an unknown access policy. The publisher's start-date filter excludes earlier-starting ongoing events. | Two quality-passing runs of one frozen revision with reconciled totals; counts, requests, receipts, capture hashes and locality coverage. |
| City of Houston, url-045 | Inspect the existing city iCalendar fixture and published feed under default access. Define quality thresholds for identity, recurrence, date-only boundaries, time zone and location evidence. Check one venue against a first-party address. | A fixture for each supported date/recurrence case and two qualifying live runs, or an access hold with a documented next route. |
| Helsinki Linked Events, new publisher | Research the city's event and place interfaces, reuse and attribution, translations, stable IDs, paging, cancellations and venue municipality. Begin with a bounded probe. Register a scope, executable and deterministic adapter once those facts are supported. | Deliver a repeatable event-and-place sample. Confirm one multilingual event keeps a single publisher identity and location evidence supports its assigned city. Apply the same two-run acceptance process. |

Deliver each terminal campaign result, including a hold. Read back the receipts and evidence and repeat delivery to verify idempotence. For accepted revisions compare extracted occurrence IDs against the preceding complete snapshot over the same 90 dates. Report requests and newly seen IDs together. Label the first snapshot as a baseline and leave the cost per new ID empty when there are none. A new URL for an existing publisher can add occurrences while publisher count stays constant. Use the [batch procedure](review_and_next_steps.md) and [validation workflow](source_validation_workflow.md).

**December 1, 2026.** Choose Chicago passed twice under default access on build `d10766f5` and configuration `4508a369`. Each pass collected 5,290 records in 106 requests. Dev has a receipt and 106 pages with capture bytes for each run, with one capture hash verified per run (`afae1645-8a47-4fed-b831-374c11314cae` and `8fd573b0-6043-4914-9386-5e6062232d28`). In the same 90-day window, Chicago rose from 2,473 to 2,954 occurrence IDs, with 492 newly seen and 11 previous-only. Total claims across all scopes rose from 6,510 to 6,991. Start Houston qualification and Boston venue research next. Helsinki is the third publisher in the batch.

**Houston and Boston, December 1.** The City of Houston's published Outlook feed passed twice on reviewed build `df336476` with 64 records and one request per pass. The December 1 90-day window contained the same 35 IDs as the earlier snapshot. The default-policy runs were `5f7bb1a1-eea9-4a35-b08c-cdc04ba9bb22` and `73db0b85-67f0-44ad-b5db-4bf8cb3f585a`. The fixture's Miller Outdoor Theatre address agrees with the [city's venue page](https://www.houstontx.gov/events/miller). Recurrence sets, unexpanded event durations, conflicting calendar identities and ambiguous clocks near or after the cutoff hold enumeration. Floating times require review instead of inheriting a venue clock from the collection. Invalid explicit date boundaries fail the quality check.

The [Paul Revere House calendar](https://www.paulreverehouse.org/events/list/) supplies an independent Boston venue. Its public TEC start-date query passed twice on the same build with five upcoming listings and one request each, including distinct sessions on adjacent dates. Runs `22785138-4f50-4dbb-baa7-378ec85b36a4` and `ea11073b-a423-4640-8903-720013d803a2` establish the baseline for url-099. All four Houston and Boston runs have verified receipts and matching capture hashes in dev. Repeat delivery skipped both pairs. The library remains a first-party venue reference. Its [catalogue terms](https://bpl.bibliocommons.com/info/terms) restrict automated collection and identify a limited feed exception. Research any permitted feed before onboarding it.

**Helsinki access hold.** The [city's production endpoint](https://github.com/City-of-Helsinki/palvelutarjotin) redirects its robots request from api.hel.fi to dev.hel.fi. That HTTPS connection returned `ECONNREFUSED` during qualification. A second client independently reproduced the redirect and refusal. The [official dataset catalogue](https://avoindata.suomi.fi/data/en_GB/dataset/linked-events-tapahtumarajapinta) identifies CC BY 4.0 and image-specific restrictions. Recheck default access or a publisher-documented replacement before registering live data.

The [December 1 collection follow-up](2026-12-01-collection-feedback.md) records the Denver and Tulane qualifications alongside Network.Vegas, San Diego, and Countyfairgrounds.

## 3. Build the Boston feed in dev

Audit Boston.gov using the pilot's existing captures and start the search for an independent Boston calendar while the three-publisher batch runs.

1. **Audit the evidence.** Sample recurring, one-off, online, multi-session and ambiguous Boston.gov entries from the installed pilot. The December 1 window had 147 listing rows, 139 with a locality and zero with a structured venue name. Compare listing and detail captures for usable venue names, addresses, descriptions and organizer links. Record permitted reuse and attribution before displaying editorial text or images.
2. **Resolve places.** Create a dev migration for cities, venues and their publisher identifiers or aliases. Keep the source address and evidence link beside each reviewed mapping. Represent neighborhoods, nearby municipalities, ambiguous places and virtual events explicitly. Include one independent Boston venue or organizer calendar and validate it through the same batch process.
3. **Resolve occurrences.** Build reversible mappings from publisher records to editions and individual sessions. Preserve source date precision, times and time zones, explicit cancellations, disputed fields and the last complete snapshot. Include detail enrichments and expansions. Use the Javits Boat Show and TravMedia as a same-date collision test; review the ICSC and AI Summit pairs separately. Use Las Vegas TISE for disagreement on end dates.
4. **Ship the query.** Return one row per reviewed city occurrence overlapping the window. Expose the venue or online status, source URL, last verification, and evidence for displayed claims. Track listings excluded for unresolved locality, venue or identity. Sample the included and excluded rows against their captures and record errors.

The feed is ready for client development when a new event, a date change, an explicit cancellation, duplicate listings and a failed refresh all have verified outcomes. Each fixture must preserve the link to the publisher claim. A partial run cannot remove a previously verified event. Show stale records with their verification date and retain ambiguous mappings for review.

## 4. Operate the pilot and build the client

Measure age of the last quality-passing default-policy run, pending deliveries, request cost, capture availability and time in cooldown. Rehearse supervisor restart on the intended persistent worker host with a disposable journal and two-page publisher. Confirm the first checkpoint survives, the old lease is fenced, and final delivery is idempotent. The [existing restore rehearsal](tise-and-recovery.md) provides the baseline.

Build the first read-only Boston page on the feed contract. Offer a date window, venue, source link and last verification. Exercise unknown times, ongoing events and changed dates in the UI. Use the same feed query for a second city before generalizing the interface. Expand refresh schedules and promote the production schema through their separate owner-authorized releases.

The [Boston and Houston pilot](city_pilot.md) documents the development feed, local preview, remaining Helsinki access check, and Mac worker recovery results.
