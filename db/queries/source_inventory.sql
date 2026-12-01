-- Latest delivered state, original listing claims, and per-publisher identity counts.
-- Replace the report-date placeholder to set the event window. Run state is current at query time.
WITH window_start AS (
  SELECT coalesce(/* report-date */ NULL::date,
                  (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date) AS from_date
), runs AS (
  SELECT r.collection_id, coalesce(nullif(c.config->>'sourceKey', ''), r.source_key) AS source_key,
         r.source_key AS rate_key, r.id, r.status, r.requests, r.journal_updated_at,
         r.created_at, r.build_id, r.config_revision,
         coalesce(r.error->>'code', r.result->>'stopReason') AS reason,
         r.result->'quality'->>'status' AS quality,
         CASE r.options->'ignoreRobots' WHEN 'true'::jsonb THEN 'opt_out'
              WHEN 'false'::jsonb THEN 'default' ELSE 'unknown' END AS robots,
         (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date
           - (r.journal_updated_at AT TIME ZONE 'UTC')::date AS age_days,
         EXISTS (SELECT 1 FROM import_receipts i WHERE i.run_id = r.id
                 AND i.run_status = r.status) AS has_status_receipt
  FROM extraction_runs r JOIN collection_revisions c
    ON (c.collection_id, c.revision) = (r.collection_id, r.config_revision)
), latest AS (
  SELECT DISTINCT ON (collection_id) * FROM runs
  ORDER BY collection_id, journal_updated_at DESC, created_at DESC, id DESC
), complete AS (
  SELECT DISTINCT ON (collection_id) * FROM runs WHERE status = 'complete'
  ORDER BY collection_id, journal_updated_at DESC, created_at DESC, id DESC
), qualified AS (
  SELECT DISTINCT ON (collection_id) * FROM runs
  WHERE status = 'complete' AND quality = 'passed' AND robots = 'default'
  ORDER BY collection_id, journal_updated_at DESC, created_at DESC, id DESC
), history AS (
  SELECT collection_id, count(*) AS listing_rows FROM source_observations GROUP BY collection_id
), upcoming AS (
  SELECT c.source_key, c.collection_id, nullif(trim(o.payload->>'sourceRecordId'), '') AS occurrence_id,
         nullif(trim(o.payload->'location'->>'locality'), '') AS locality,
         nullif(trim(o.payload->'location'->>'venue'), '') AS venue
  FROM complete c JOIN source_observations o ON (o.run_id, o.collection_id) = (c.id, c.collection_id)
  CROSS JOIN window_start w
  WHERE o.start_date < w.from_date + 90 AND coalesce(o.end_date, o.start_date) >= w.from_date
), coverage AS (
  SELECT collection_id, count(*) AS claims, count(locality) AS with_locality, count(venue) AS with_venue
  FROM upcoming GROUP BY collection_id
), scopes AS (
  SELECT l.collection_id, to_jsonb(l) AS latest_attempt, to_jsonb(c) AS last_complete,
         to_jsonb(q) AS last_default_quality_pass, coalesce(h.listing_rows, 0) AS historical_listings,
         CASE WHEN c.id IS NOT NULL THEN coalesce(v.claims, 0) END AS upcoming_claims,
         CASE WHEN c.id IS NOT NULL THEN coalesce(v.with_locality, 0) END AS with_locality,
         CASE WHEN c.id IS NOT NULL THEN coalesce(v.with_venue, 0) END AS with_venue
  FROM latest l LEFT JOIN complete c USING (collection_id)
  LEFT JOIN qualified q USING (collection_id) LEFT JOIN history h USING (collection_id)
  LEFT JOIN coverage v USING (collection_id)
), publishers AS (
  SELECT source_key, count(*) AS upcoming_claims, count(DISTINCT occurrence_id) AS distinct_occurrence_ids,
         count(*) FILTER (WHERE occurrence_id IS NULL) AS claims_without_id
  FROM upcoming GROUP BY source_key
)
SELECT 'scope' AS kind, to_jsonb(s) AS data FROM scopes s
UNION ALL SELECT 'publisher', to_jsonb(p) FROM publishers p
ORDER BY kind, data;
