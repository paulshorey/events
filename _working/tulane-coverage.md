# Tulane calendar coverage on December 1, 2026

The 20 Drupal nodes saved in run `896aba25-d947-494e-aeca-0dd45c2a7659` leave at least one event missing. The independent Drupal AJAX page included **Green Wave Films Screening + Study Break**, node `38731`, with a December 1 interval of 7–9 p.m. CST. Its linked detail agrees with the AJAX listing start. The original run returned the same concert on two pages at the 7 p.m. boundary. The intervening requests can order other events with that start time differently. [Original run](http://localhost:4700/?tab=runs&run=896aba25-d947-494e-aeca-0dd45c2a7659) · [Verified additional node](https://events.tulane.edu/content/green-wave-films-screening-study-break)

| Public route tested | Observed response |
| --- | --- |
| Drupal day form at `/` and its action `/upcoming` | The form exposes dates, search text, category and organization. An explicit `items_per_page=50&sort_by=nid&sort_order=ASC` request still returned ten rows with a continuation, in event start-time order. A request for 18:30–19:00 still returned the 08:00 listing. Echoing these query parameters does not prove the requested ordering or date precision. [Day form](https://events.tulane.edu/upcoming) |
| Drupal's advertised `/views/ajax` view `calendar/page_1` | The site's inline view settings identify this endpoint. A date-filtered page 1 request (the second page) returned an AJAX HTML insertion containing ten listing rows and a link to page 2. It exposed node 38731's link but also used offset pagination. The month tab likewise returned ten rows and a continuation. [Calendar](https://events.tulane.edu/) · [Month view](https://events.tulane.edu/this-month) |
| Drupal JSON:API | The service index and event node collection each returned HTTP 404 HTML. [Service index](https://events.tulane.edu/jsonapi) |
| WaveSync public RSS and iCalendar | Both links on Tulane's public WaveSync directory returned 158 entries. The RSS feed declared a public window from December 1 at 4:05 p.m. CST until March 11 at 4:05 p.m. CST. Tulane documents that Drupal can also show campus-only activities. These scopes cannot establish the total for the whole Drupal day. [WaveSync](https://tulane.campuslabs.com/engage/events) · [RSS](https://tulane.campuslabs.com/engage/events.rss) · [iCalendar](https://tulane.campuslabs.com/engage/events.ics) · [Tulane visibility rules](https://communications.tulane.edu/drupal-guide/content-types/wavesync-event-feed) |

Nine RSS intervals overlapped the local day. Eight started that day and had exact title, start and end matches among the 20 Drupal observations. The ninth, WaveSync event `12674983`, was a recruitment registration period spanning September 1 through December 31. Twelve saved Drupal nodes had no matching RSS occurrence. A Drupal node and a WaveSync GUID remain separate identities, including when their visible facts match. [WaveSync registration period](https://tulane.campuslabs.com/engage/event/12674983)

## Compare a saved run, a repeat and a public export

From the project root, save a timestamped snapshot of the public RSS export and pass it to the read-only comparison. A comparison can use one Drupal run plus an RSS export, two independent Drupal runs of the same day, or all three. In this example, `FIRST_ROOT` and `SECOND_ROOT` are the directories that contain each run's journal.

```sh
rss_file="wavesync-$(date -u +%Y%m%dT%H%M%SZ).rss"
curl --fail --show-error --silent --location --max-time 30 \
  'https://tulane.campuslabs.com/engage/events.rss' --output "$rss_file"

node scripts/framework.mjs compare-tulane "$FIRST_RUN" "$SECOND_RUN" \
  --root "$FIRST_ROOT" --other-root "$SECOND_ROOT" --wavesync-rss "$rss_file"
```

`drupalMembership` separates listing URLs unique to one run from saved nodes unique to that run. A renamed slug can produce a URL difference with the same stable node ID. Repeated rows point to their journal page IDs and each page lists its capture hash. `waveSyncPublicExport` includes the publisher's scope, export hash, candidate matches and unmatched IDs. Exact title and both time instants can be shared by multiple activities. Every candidate remains visible. The output preserves the status of each original run. A union measures how many distinct items were seen across reads.

The December 1 RSS, ICS, AJAX response, verified extra detail, and tested filter responses are saved locally under `.artifacts/research/2026-12-01-tulane-coverage/`. The RSS SHA-256 is `f7c2a5d67660a01f96a234f2eae83f0632ca4922f189b87efc0803a23978cc20`. The supplemental AJAX response hash is `356ee64a82a7eda6acc3de2b642fb5e23dcafe850e3ea7356406ce203ea90b1a`.
