# Research and ingestion dashboard

Open the managed private Events app at **http://127.0.0.1:4700/** from the primary checkout's machine. The local service manager starts the loopback service. The managed Tailscale proxy can also forward dashboard requests for the configured `TAILSCALE_DEV_HOST`, subject to its existing tailnet access controls. For a standalone local session use `npm run dashboard` from the checkout with `.env.local`. The dashboard needs SQLite and the registry at startup. The hosted public service still checks Chromium as part of runtime readiness.

The dashboard verifies that `DB_EVENTS_URL` targets development PostgreSQL and queries it over TLS with read-only sessions and parameterized SELECTs. It uses the checkout's application credential. The separate `events-dev` reporting role has narrower access. Results are paged 40 at a time.

## What arrived or changed?

**Events** includes publisher records from every delivered run, including partial collection. Search by title or collection and select **Last 24 hours** to see identities first ingested in that rolling window. The event date, collection time and first ingestion time can differ by months. Each identity combines the frozen publisher and collection with the listing and occurrence keys. A repeat delivery preserves its first-ingested timestamp. A publisher that changes identifiers can appear twice. These are historical observations; the city catalogue applies its own venue and occurrence review.

Open an event to compare the displayed facts across observations. The latest facts come from the latest observed run, even if an older run arrives later. When a resumed run replaces a listing with occurrences, the listing remains searchable as long as another delivered run still projects it. Its original first-ingestion time survives even if the listing disappears from search and later reappears. The receipt transaction updates the research index, so refreshing the page after import is sufficient. **Sources** includes registered scopes with zero delivered runs.

**Manual previews** opens the dated comparisons from `npm run preview:refresh`, including existing JSON archives. The command collects the Houston and Paul Revere House pilots by default. Add Georgia Tech with `npm run preview:refresh -- --sources url-045,url-099,url-100`. Its local run appears here before any delivery. An initial baseline, a missing comparison, an expired event and an omission have distinct meanings. An omission alone supplies no cancellation evidence.

## Troubleshooting a source

1. Open **Collection runs** and filter by source. All outcomes are shown by default. The local pilot panel reports its last tick, next eligibility and terminal snapshots awaiting a receipt. Use the incomplete filter to narrow the delivered list. A probe, a budget stop and an access block each have a distinct reason.
2. Select the run. Check the stop reason, requests, observation count, parser revision, attempt outcomes, and receipts. Open a problem page to see its URL, retries, rejection counts, available issue examples and capture hashes. A failed request can have zero identified event candidates. A successful HTTP page can contain both valid observations and rejected candidates.
3. Use the displayed replay command in the checkout that holds the named journal and its captures. Replay uses saved bytes and the frozen source configuration with the installed parser code. For an exact historical implementation, use the recorded build when available. Preserve the journal, add a regression fixture, and validate a parser change before re-collecting.
4. When the run has no receipt, open **Local journals**. Inspect the appropriate journal for local attempts and problem pages, including preview runs. A failed database preflight is saved beside each requested journal before run selection. A transaction failure retains the run ID, attempts and error code. A payload conflict records the affected table and publisher key. PostgreSQL rolls back the run transaction and the SQLite observations remain available for retry. Retry the existing delivery after resolving the cause and verify its receipt. A successful retry records the receipt and clears the alert. The outbox keeps resolved failures from superseded copies or earlier digests.
5. Historical captures can carry only a count. Recent supported card parsers also save up to five rejected candidate examples per page. Other adapters expose the diagnostics they actually produced. Legacy outboxes cannot reconstruct a connection failure that occurred before the outbox opened. The local view covers journals under this checkout's .artifacts directory, skipping backups and capture trees.

## Remaining work

- Extend structured rejected-candidate reasons and references to additional adapters as real failures produce regression fixtures.
- Add a cross-source queue for changed event dates, venues and cancellations, ordered by when the changed facts first arrived. Event history and manual preview comparisons already allow inspection of individual changes.
- Add city and venue review queues for ambiguous places, conflicting times and duplicate sessions. Keep source-claim counts and reviewed city occurrence counts distinct.
