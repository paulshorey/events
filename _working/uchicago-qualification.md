# University of Chicago calendar qualification

The university's public LiveWhale calendar is a research source for events on Chicago campuses, online and elsewhere. The December 1, 2026 feed advertised 1,268 display rows on 13 pages, with December 1 to April 28 dates on its first and last pages. The November 5 run spanned November 5 to January 30. The publisher controls this rolling window. The collector follows every page of that query. It cannot promise a fixed three-month horizon, public admission or a Chicago venue for every result. [University calendar](https://events.uchicago.edu/) · [Published JSON](https://events.uchicago.edu/live/json/events/response_fields/location,event_types,event_types_audience,event_types_campus,tags)

## Evidence and record identity

The November 5 run reconciled 1,230 display rows across 13 requests but had no source quality policy. Those rows represent 1,000 distinct native IDs. Read-only replay checked all 13 captures against their stored SHA-256 hashes. The revised parser accounted for 1,230 distinct native-ID and display-start pairs. It yielded 980 event records and 250 display copies with ambiguous multiday boundaries. A separate December 1 bounded probe of the first and last pages accounted for all 168 inspected rows, with 150 retained, 18 display copies set aside and zero malformed rows. [Historical dashboard run](http://localhost:4700/?run=63bf0395-f5cb-4170-b256-b23d5eb50bdb&tab=runs)

- A recurring entry with publisher-supported dates is one observed occurrence. Keep the existing native-ID and display-start key across parser versions. A publisher reschedule that changes this key can appear as a new identity. Each record links to the actual source row index.
- LiveWhale also displays an ongoing exhibit or registration period on successive days under the same ID. When a nonrecurring row's displayed boundaries conflict with its native start or end, save the ID, capture row index and exclusion reason. Captures retain the original clocks and range for review.
- The feed's ISO offset can reflect the calendar display zone even for events physically elsewhere. The November data included 15 rows in Europe/Brussels. Timed claims now use the supplied instant in the event's IANA time zone. Single-day all-day claims retain day precision. An absent end stays unknown.
- The November feed marked 126 rows online-only. Forty-three of those still supplied location text. Keep attendance and campus classifications in the payload, and suppress physical venue and coordinates on online-only listings. Keep supported venue and coordinates for hybrid or in-person listings. Leave city unresolved when the feed supplies no locality.

## Acceptance and budget

Require native occurrence identity, at least one accepted event, a known start boundary for every accepted event, and zero rejected malformed rows. Compare consecutive qualified snapshots for a drop of more than 25 percentage points in field coverage once the prior population contains at least 100 events. End times and venue are optional publisher claims. In historical replay, all 980 retained events had a start, 746 had an end, 788 had venue text and 671 had coordinates. None supplied a structured city.

Validate the page number, expected row count, exact query path, supported response fields and consecutive cursor. Duplicate occurrence keys, inconsistent published totals, a truncated window or an unexpected cursor prevent completion. Keep both native identity accounting and the independent quality result when inspecting a run.

The attended qualification budget is 20 requests, 2,000 records and five minutes per pass, with two fresh complete runs on one revision. Take changes from the source's page JSON and first-ingestion data after development delivery. Investigate ambiguous listings with their saved captures before attempting detail-page recovery.
