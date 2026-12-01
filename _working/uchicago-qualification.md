# University of Chicago calendar qualification

The university's public LiveWhale calendar is a research source for events on Chicago campuses, online and elsewhere. The December 1, 2026 feed advertised 1,268 display rows on 13 pages, with December 1 to April 28 dates on its first and last pages. The November 5 run spanned November 5 to January 30. The publisher controls this rolling window. The collector anchors the first-party query with the recorded start date and follows every advertised page. It cannot promise a fixed three-month horizon, public admission or a Chicago venue for every result. [University calendar](https://events.uchicago.edu/) · [Published JSON](https://events.uchicago.edu/live/json/events/response_fields/location,event_types,event_types_audience,event_types_campus,tags)

## Evidence and record identity

The November 5 run reconciled 1,230 display rows across 13 requests but had no source quality policy. Those rows represent 1,000 distinct native IDs. Read-only replay checked all 13 captures against their stored SHA-256 hashes. The revised parser accounted for 1,230 distinct native-ID and display-start pairs. It yielded 980 event records and 250 display copies with ambiguous multiday boundaries. A separate December 1 bounded probe of the first and last pages accounted for all 168 inspected rows, with 150 retained, 18 display copies set aside and zero malformed rows. [Historical dashboard run](http://localhost:4700/?run=63bf0395-f5cb-4170-b256-b23d5eb50bdb&tab=runs)

- A recurring entry with publisher-supported dates is one observed occurrence. Keep the existing native-ID and display-start key across parser versions. A publisher reschedule that changes this key can appear as a new identity. Each record links to the actual source row index.
- LiveWhale also displays an ongoing exhibit or registration period on successive days under the same ID. When a nonrecurring row's displayed boundaries conflict with its native start or end, save the ID, capture row index and exclusion reason. Captures retain the original clocks and range for review.
- The feed's ISO offset can reflect the calendar display zone even for events physically elsewhere. The November data included 15 rows in Europe/Brussels. Timed claims now use the supplied instant in the event's IANA time zone. Single-day all-day claims retain day precision. An absent end stays unknown.
- The November feed marked 126 rows online-only. Forty-three of those still supplied location text. Keep attendance and campus classifications in the payload, and suppress physical venue and coordinates on online-only listings. Keep supported venue and coordinates for hybrid or in-person listings. Leave city unresolved when the feed supplies no locality.

## Acceptance and budget

Require native occurrence identity, at least one accepted event, a known start boundary for every accepted event, and zero rejected malformed rows. Compare consecutive qualified snapshots for a drop of more than 25 percentage points in field coverage once the prior population contains at least 100 events. End times and venue are optional publisher claims. In historical replay, all 980 retained events had a start, 746 had an end, 788 had venue text and 671 had coordinates. None supplied a structured city.

The first live qualification attempt stopped at page 2. Its page 1 declared 1,268 display rows, but page 2 served November 7–10 rows and the archived November 5 total of 1,230. The page 2 bytes matched the old capture exactly (SHA-256 `4f0c1635aeffa895b517d28c331a0d254e1cfa7b62bb6e2b732a4a2c066db2bb`). Adding LiveWhale's native `start_date/2026-12-01` path segment produced two adjacent pages agreeing on 1,268 and with 200 distinct occurrence IDs. A date-qualified run rejects a page containing a row whose displayed interval ended before the frozen date. [Mixed-window run](http://localhost:4700/?run=a3f4c340-f51b-4927-93c1-15aaea1685ea&tab=runs)

Validate the page number, expected row count, exact query path, supported response fields and consecutive cursor. Duplicate occurrence keys, inconsistent published totals, a truncated window or an unexpected cursor prevent completion. Keep both native identity accounting and the independent quality result when inspecting a run.

The attended qualification budget is 20 requests, 2,000 records and five minutes per pass, with two fresh complete runs on one revision. Take changes from the source's page JSON and first-ingestion data after development delivery. Investigate ambiguous listings with their saved captures before attempting detail-page recovery.

## December 1 development qualification

Two passes of the date-qualified query each completed 13 pages, agreed on every accepted occurrence and produced one development receipt apiece. Each pass accounted for 1,268 display rows belonging to 1,000 distinct native event IDs. The parser retained 964 event records from 964 native IDs and recorded 304 ambiguous display rows for review. Thirty-six native IDs appeared exclusively among the exclusions. [First qualified run](http://localhost:4700/?run=d007f08f-b6df-4037-858e-6081e7838a0b&tab=runs) · [Second qualified run](http://localhost:4700/?run=0433f5a2-1e9f-47fe-8bd5-0bc86213903e&tab=runs)

| Publisher evidence on the 964 accepted records | Count |
|---|---:|
| Text location | 704 |
| Named venue | 572 records, 92 distinct venue labels |
| Geographic coordinates | 572 |
| Explicit structured locality | 0 |
| Online only / hybrid | 157 / 110 |
| Audience explicitly includes Public | 366 |
| Event time zone | 951 America/Chicago, 13 Europe/Brussels |

Of the 545 newly indexed UChicago identities, 28 arrived with the initial mixed-window diagnostic and 517 during the first qualified delivery. The second pass added none. Comparing the November snapshot with the first qualified pass yields 419 shared identities, with 43 changes to event facts and 376 sets of matching facts. Among those 376, 306 differed only in how the collector labeled its location evidence. Twenty-one shared records changed physical location facts. Eleven changed the stored local start and end clocks. Fact and provenance differences can occur on the same record. [UChicago research events](http://localhost:4700/?source=url-096&recent=1)

The November-only identities included 683 events past their reported end or start date and 128 further omissions. The new query identified 110 previously retained display keys among its ambiguous multiday exclusions. An omitted key alone provides no evidence of cancellation.

## Future-window boundary check

The **dated** December 1 query ended April 23, 2027 at 12:45 p.m. Chicago time. April 28 was the end seen in the earlier undated preflight. A single separate request anchored on April 23 advertised 414 display rows across five pages. Its first 100 rows had 100 distinct display identities, of which 97 were absent from the qualified December query. The page also contained 84 native IDs absent from that query and 95 rows dated after April 23. The December qualification covers the publisher response for that anchor. The feed can expose additional future events under a later anchor. The November and December full snapshots each had exactly 1,000 native IDs, which suggests a limit. The mechanism remains unverified.

For longer horizons, request overlapping explicit date windows, compare their boundary IDs and retain separate receipts. Verify completeness for a declared horizon before claiming a complete city calendar through its final date. The saved boundary probe is referenced by the [private evidence summary](../.artifacts/collection/uchicago-2026-12-01-sBiYv3/late-window-result.json).
