# Organizer evidence and university calendar qualification

## Implementation plan

1. Attach a timestamped organizer date review to a specific rejected publisher row. Keep the original claim, page hash and run ID alongside the organizer URL, excerpt and independently archived bytes. Support a confirmed date range and an unresolved review. Apply a batch transactionally to development, retry it, and verify the result on the same private run-page API.
2. Reproduce Tulane's December 1 pager omission. Inspect the Drupal filters, links, exports and WaveSync directory. Compare independently acquired same-day identities and retain the evidence needed to demonstrate any omission. Qualify only the scope whose membership can be established.
3. Recheck the University of Chicago feed's paging units, recurring rows, time zones and venue claims against its old 1,230-row run and current captures. Add a tested quality contract and execute two bounded passes. Verify receipts, evidence and the change in research identities.

Each collection is operator-triggered. Review web evidence and parser fixtures before final live passes. A source-level repair can still deliver useful records. Record outcomes, remaining uncertainty and the next source or normalization decision below.

## Reviewing a rejected range

From the checkout with the active development `.env.local`, use `npm run review:dates -- --run RUN_UUID --input /path/to/reviews.json`. Add `--apply` after inspecting the preview. The input is an array of operator-reviewed entries. Each contains `sourceItemId`, `title`, HTTPS `url`, UTC `observedAt`, the sibling HTML capture's `file` and `sha256`, a short `excerpt` from that capture, a `basis` for matching the event and edition, and `startDate` and `endDate` as ISO calendar dates. Use two null dates for unresolved evidence. Keep the original bytes and manifest together.

The importer matches an archived, receipted rejection example by run and publisher ID, checks the organizer capture and excerpt, and records the batch in one transaction. A repeated observation must agree with its stored review, including its title, excerpt and basis. Record the actual capture time for new evidence. If a later delivery removes the rejection example, the importer can still use a single archived binding established by a prior review. Open the original run and expand its affected page to see both ranges, the evidence URL and capture hash. The original parser result, repair status and public event projections keep their own semantics.

## December 1 outcome

| Workstream | Evidence delivered to development | Remaining question |
| --- | --- | --- |
| Fair directory | Four organizer-supported date ranges and one unresolved review. Both original and organizer captures are archived. Repeat application recognized the same five reviews. [Rejected rows and organizer evidence](http://localhost:4700/?tab=runs&run=8a32013a-b77f-4b77-9385-b56bccb4f71f) · [Dated evidence](fair-date-evidence.md) | Jackson County still needs an explicit edition and end date. |
| Tulane | Two independent reads of Dec 1 saved 20 nodes each. They shared 19 and each had one unique node. The second read added the missing screening, bringing the observed union to 21. [Run comparison](http://localhost:4700/?tab=runs&run=8dcceda1-c8c0-413d-a60b-76dcebcf7113) · [Export and pager investigation](tulane-coverage.md) | The university’s public WaveSync export and Drupal calendar cover different populations. Busy-day completeness remains open. |
| University of Chicago | The first attempt detected a stale November page. Explicit publisher start-date cursors then passed twice. Each pass enumerated 1,268 display rows from 1,000 native IDs, retained 964 occurrences and accounted for 304 ambiguous display rows. [First dated pass](http://localhost:4700/?tab=runs&run=d007f08f-b6df-4037-858e-6081e7838a0b) · [Repeat](http://localhost:4700/?tab=runs&run=0433f5a2-1e9f-47fe-8bd5-0bc86213903e) · [Quality and scope](uchicago-qualification.md) | The feed supplied coordinates on 572 records but zero structured localities. Campus, online and overseas occurrences need distinct handling. |

The four new runs produced 2,030 observations and 546 first-seen research identities, including one new Tulane node. Each run has one receipt. A second delivery skipped all four. The [private capture audit](../.artifacts/collection/uchicago-2026-12-01-sBiYv3/followup-capture-audit.json) records hash and byte-length checks. None of the five organizer reviews contributes to the new-identity count.

## Next implementation decisions

1. Match Chicago's most frequent physical venue labels and coordinates against the university’s official place directory. Record the matching place and locality evidence. Prioritize the 92 distinct venue labels before considering records without a named place.
2. For Tulane, seek an organizer-provided countable Drupal export or documented stable secondary ordering. Use December 1 as the regression day. A larger union of partial reads still lacks a completion guarantee.
3. Recheck Jackson County when an official page publishes an explicitly dated 2027 edition. Apply a new observed review and retain the earlier unresolved result. If reviewed organizer ranges are later admitted to a city catalogue, require a reviewed edition and place match.
