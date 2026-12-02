-- Keep place evidence tied to the page that supplied the claim when a detail
-- projection changes other occurrence fields or replaces the place.
SELECT pg_advisory_xact_lock(hashtext('events.venue-reviews'));

CREATE OR REPLACE VIEW venue_projection_inputs AS
SELECT r.*,cr.config->>'sourceKey' AS publisher,
       CASE WHEN source.evidence IS NULL THEN pg.content_hash ELSE place.content_hash END AS capture_hash,
       encode(sha256(convert_to(r.payload::text,'UTF8')),'hex') AS payload_digest,
       CASE WHEN source.evidence IS NULL THEN coalesce(pg.result#>>'{acquisition,url}',pg.url)
            ELSE place.acquisition_url END AS capture_url
FROM run_records r
JOIN extraction_runs er ON er.id=r.run_id
JOIN collection_revisions cr ON (cr.collection_id,cr.revision)=(er.collection_id,er.config_revision)
JOIN source_observations o ON (o.run_id,o.record_key)=(r.run_id,r.listing_key)
LEFT JOIN LATERAL (
 SELECT x.page_id FROM observation_expansions x WHERE r.projection='expansion'
 AND (x.run_id,x.parent_key,x.record_key)=(r.run_id,r.listing_key,r.record_key)
 UNION ALL SELECT e.page_id FROM observation_enrichments e WHERE r.projection='enriched'
 AND (e.run_id,e.record_key)=(r.run_id,r.listing_key) ORDER BY page_id DESC LIMIT 1
) d ON true
JOIN run_pages pg ON (pg.run_id,pg.page_id)=(r.run_id,coalesce(d.page_id,o.page_id))
CROSS JOIN LATERAL (
 SELECT CASE WHEN r.projection IN ('enriched','expansion') AND jsonb_typeof(r.payload->'placeClaims')='array'
             THEN coalesce(nullif(r.payload#>'{fieldEvidence,placeClaims}','null'),nullif(r.payload->'evidence','null')) END AS evidence
) source
-- An explicit claim provenance must identify an acquired page in the same run.
-- A contradictory hash/URL pair leaves the assignment without evidence.
LEFT JOIN LATERAL (
 SELECT p.content_hash,coalesce(p.result#>>'{acquisition,url}',p.url) AS acquisition_url
 FROM run_pages p
 WHERE p.run_id=r.run_id AND p.content_hash=source.evidence->>'contentHash'
   AND coalesce(p.result#>>'{acquisition,url}',p.url)=source.evidence->>'url'
 LIMIT 1
) place ON true;

-- Re-resolve only affected runs. The resolver retains unchanged IDs and
-- retires assignments that pointed to the wrong capture.
SELECT resolve_venue_run(run_id)
FROM (
 SELECT DISTINCT a.run_id
 FROM venue_assignments a
 JOIN LATERAL (
  SELECT p.capture_hash FROM venue_projection_inputs p
  WHERE (p.run_id,p.listing_key,p.record_key,p.projection)=(a.run_id,a.listing_key,a.record_key,a.projection)
    AND jsonb_typeof(p.payload->'placeClaims')='array'
  LIMIT 1
 ) p ON true
 WHERE a.retired_at IS NULL AND a.projection IN ('enriched','expansion')
   AND a.capture_hash IS DISTINCT FROM p.capture_hash
 ORDER BY a.run_id
) affected;
