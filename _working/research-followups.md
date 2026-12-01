# Organizer evidence and university calendar qualification

## Implementation plan

1. Attach a timestamped organizer date review to a specific rejected publisher row. Keep the original claim, page hash and run ID alongside the organizer URL, excerpt and independently archived bytes. Support a confirmed date range and an unresolved review. Apply a batch transactionally to development, retry it, and verify the result on the same private run-page API.
2. Reproduce Tulane's December 1 pager omission. Inspect the Drupal filters, links, exports and WaveSync directory. Compare independently acquired same-day identities and retain the evidence needed to demonstrate any omission. Qualify only the scope whose membership can be established.
3. Recheck the University of Chicago feed's paging units, recurring rows, time zones and venue claims against its old 1,230-row run and current captures. Add a tested quality contract and execute two bounded passes. Verify receipts, evidence and the change in research identities.

Each collection is operator-triggered. Review web evidence and parser fixtures before final live passes. A source-level repair can still deliver useful records. Record outcomes, remaining uncertainty and the next source or normalization decision below.

## Reviewing a rejected range

From the checkout with the active development `.env.local`, use `npm run review:dates -- --run RUN_UUID --input /path/to/reviews.json`. Add `--apply` after inspecting the preview. The input is an array of operator-reviewed entries. Each contains `sourceItemId`, `title`, HTTPS `url`, UTC `observedAt`, the sibling HTML capture's `file` and `sha256`, a short `excerpt` from that capture, a `basis` for matching the event and edition, and `startDate` and `endDate` as ISO calendar dates. Use two null dates for unresolved evidence. Keep the original bytes and manifest together.

The importer matches an archived, receipted rejection by run and publisher ID, checks the organizer capture and excerpt, and records the batch in one transaction. A repeated observation must agree with its stored review. New evidence gets its own observation time. Open the original run and expand its affected page to see both ranges, the evidence URL and capture hash. The original parser result, repair status and public event projections keep their own semantics.
