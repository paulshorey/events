-- Re-resolve runs whose active enriched or expansion assignments match a saved
-- listing capture in venue_replay_claims (for example, runs replayed under
-- migration 014 before migration 015 extended replay matching to inherited
-- detail projections).
SELECT pg_advisory_xact_lock(hashtext('events.venue-reviews'));

SELECT resolve_venue_run(run_id)
FROM (
  SELECT DISTINCT a.run_id
  FROM venue_assignments a
  JOIN venue_replay_claims b
    ON (b.run_id, b.listing_key, b.capture_hash) = (a.run_id, a.listing_key, a.capture_hash)
  WHERE a.retired_at IS NULL
    AND a.projection IN ('enriched', 'expansion')
  ORDER BY a.run_id
) affected;
