-- The private city read model accepts both recorded acquisition policies.
-- Preserve the quality, evidence, locality and identity requirements of 005.
INSERT INTO catalogue_cities VALUES
 ('atlanta-ga-us','Atlanta','GA','US','America/New_York');
INSERT INTO catalogue_venues VALUES
 ('gatech-west-village-concert-hall','atlanta-ga-us','West Village Concert Hall, Room 175','532 8th St NW','https://sites.gatech.edu/cafemomus/plan-your-visit/'),
 ('gatech-ehmer-theater','atlanta-ga-us','Walter G. Ehmer Theater','351 Ferst Drive NW','https://studentcenter.gatech.edu/contact'),
 ('gatech-couch-building','atlanta-ga-us','J. Allen Couch Building','840 McMillan St NW','https://avservices.gatech.edu/buildings/GA/ATLANTA/');
INSERT INTO catalogue_venue_aliases VALUES
 ('url-100','calendar.gatech.edu','{"venue":"Room 175, West Village Building"}','gatech-west-village-concert-hall'),
 ('url-100','calendar.gatech.edu','{"venue":"Walter G. Ehmer Theater, Student Center"}','gatech-ehmer-theater'),
 ('url-100','calendar.gatech.edu','{"venue":"Ehmer Theater, John Lewis Student Center, Georgia Tech"}','gatech-ehmer-theater'),
 ('url-100','calendar.gatech.edu','{"venue":"Couch 115"}','gatech-couch-building');

CREATE OR REPLACE VIEW catalogue_claims AS
WITH candidates AS (
  -- extraction_runs.source_key is the rate-limit key and may be shared.
  SELECT r.collection_id,r.id,r.journal_updated_at,r.created_at,nullif(cr.config->>'sourceKey','') AS publisher,
         NOT EXISTS (SELECT 1 FROM run_pages p LEFT JOIN evidence_objects e ON e.content_hash=p.content_hash
                     WHERE p.run_id=r.id AND p.state='done' AND e.content_gzip IS NULL) AS has_captures
  FROM extraction_runs r JOIN collection_revisions cr ON (cr.collection_id,cr.revision)=(r.collection_id,r.config_revision)
  WHERE EXISTS (SELECT 1 FROM catalogue_venue_aliases a WHERE a.collection_id=r.collection_id)
    AND r.status='complete' AND r.result->'quality'->>'status'='passed' AND jsonb_typeof(r.options->'ignoreRobots')='boolean'
    AND EXISTS (SELECT 1 FROM import_receipts i WHERE i.run_id=r.id AND i.run_status='complete')
), latest AS (
  SELECT DISTINCT ON (collection_id) * FROM candidates
  ORDER BY collection_id,journal_updated_at DESC,created_at DESC,id DESC
), verified AS (
  -- Keep the previous evidenced snapshot while the latest delivery awaits
  -- capture backfill. A publisher revision must begin with its own evidence.
  SELECT DISTINCT ON (r.collection_id) r.*
  FROM candidates r JOIN latest l ON r.collection_id=l.collection_id AND r.publisher IS NOT DISTINCT FROM l.publisher
  WHERE r.has_captures
    AND NOT EXISTS (
      SELECT 1 FROM candidates intervening
      WHERE intervening.collection_id=r.collection_id
        AND (intervening.journal_updated_at,intervening.created_at,intervening.id)>(r.journal_updated_at,r.created_at,r.id)
        AND intervening.publisher IS DISTINCT FROM r.publisher
    )
  ORDER BY r.collection_id,r.journal_updated_at DESC,r.created_at DESC,r.id DESC
), selected AS (
  SELECT * FROM verified
  UNION ALL
  SELECT * FROM latest WHERE NOT has_captures
), projected AS (
  SELECT l.*, r.record_key,r.listing_key,r.projection,r.payload, p.content_hash AS listing_hash,
         coalesce(p.result->'acquisition'->>'url',p.url) AS listing_page,
         CASE WHEN r.projection='listing' THEN p.content_hash ELSE dp.content_hash END AS capture_hash,
         CASE WHEN r.projection='listing' THEN coalesce(p.result->'acquisition'->>'url',p.url)
              ELSE coalesce(dp.result->'acquisition'->>'url',dp.url) END AS capture_page
  FROM selected l JOIN run_records r ON r.run_id=l.id AND r.collection_id=l.collection_id
  JOIN source_observations o ON o.run_id=l.id AND o.record_key=r.listing_key
  JOIN run_pages p ON p.run_id=l.id AND p.page_id=o.page_id
  LEFT JOIN LATERAL (
    SELECT x.page_id FROM observation_expansions x WHERE r.projection='expansion'
      AND x.run_id=l.id AND x.parent_key=r.listing_key AND x.record_key=r.record_key
    UNION ALL SELECT e.page_id FROM observation_enrichments e WHERE r.projection='enriched'
      AND e.run_id=l.id AND e.record_key=r.listing_key
    ORDER BY page_id DESC LIMIT 1
  ) detail ON true
  LEFT JOIN run_pages dp ON dp.run_id=l.id AND dp.page_id=detail.page_id
), dated AS (
  SELECT p.*,
         CASE WHEN p.payload->>'startDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
                    AND pg_input_is_valid(p.payload->>'startDate','date') THEN (p.payload->>'startDate')::date END AS start_date,
         CASE WHEN p.payload->>'endDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
                    AND pg_input_is_valid(p.payload->>'endDate','date') THEN (p.payload->>'endDate')::date END AS end_date
  FROM projected p
)
SELECT p.collection_id,p.publisher,p.id AS run_id,p.record_key,p.listing_key,p.projection,
       p.journal_updated_at AS verified_at,p.listing_page,p.listing_hash,p.capture_page,p.capture_hash,
       p.payload->>'title' AS title,p.payload->>'url' AS event_url,p.payload->'location' AS source_location,
       p.start_date,p.end_date,
       p.payload->>'startLocal' AS start_local,p.payload->>'endLocal' AS end_local,
       p.payload->>'timeZone' AS time_zone,p.payload->>'timeZoneLabel' AS time_zone_label,
       p.payload->'dateTimePrecision' AS precision,
       (coalesce(p.payload->'warnings' ? 'source_marks_event_canceled',false)
         OR (p.publisher='boston.gov' AND coalesce(p.payload->>'title','') ILIKE 'Canceled: %')) AS cancellation_claim,
       v.city_id,v.id AS venue_id,v.name AS venue,v.street_address,v.reference_url,
       CASE WHEN NOT EXISTS (SELECT 1 FROM evidence_objects e WHERE e.content_hash=p.capture_hash AND e.content_gzip IS NOT NULL)
                  OR NOT EXISTS (SELECT 1 FROM evidence_objects e WHERE e.content_hash=p.listing_hash AND e.content_gzip IS NOT NULL)
                 THEN 'missing_capture'
            WHEN NOT p.has_captures THEN 'incomplete_snapshot'
            WHEN p.start_date IS NULL OR (p.end_date IS NULL AND p.payload->>'endDate' IS NOT NULL)
                 OR p.end_date<p.start_date THEN 'invalid_source_dates'
            WHEN p.publisher IS NULL THEN 'unresolved_publisher'
            WHEN (p.collection_id,p.publisher)=('url-054','boston.gov')
                 AND upper(trim(p.payload->'location'->>'streetAddress'))='BY PHONE ONLY'
                 THEN 'remote_without_city_evidence'
            WHEN upper(trim(p.payload->'location'->>'locality'))='VIA ZOOM'
                 OR upper(trim(p.payload->'location'->>'streetAddress'))='VIRTUAL'
                 OR (p.payload->>'location' IS NULL AND p.payload->'warnings' ? 'virtual_location_present')
                 OR ((p.collection_id,p.publisher)=('url-054','boston.gov') AND
                     upper(trim(p.payload->'location'->>'streetAddress')) IN ('ZOOM','ONLINE','VIRTUAL VISIT BIT.LY/BPLWESTEND'))
                 THEN 'online_without_city_evidence'
            WHEN v.id IS NOT NULL THEN 'reviewed_venue'
            WHEN p.payload->'location'->>'locality' IS NULL THEN 'unresolved_locality'
            ELSE 'unreviewed_venue' END AS resolution,
       CASE WHEN m.edition_key IS NULL THEN jsonb_build_array(p.publisher,p.collection_id,p.listing_key,p.record_key)
            ELSE jsonb_build_array('reviewed',m.edition_key,m.edition_year) END AS occurrence_key,
       m.review_url AS edition_reference
FROM dated p
LEFT JOIN catalogue_venue_aliases a ON (a.collection_id,a.publisher)=(p.collection_id,p.publisher)
  AND a.location_signature=CASE WHEN jsonb_typeof(p.payload->'location')='object'
    THEN jsonb_strip_nulls((p.payload->'location')-'basis'-'address') END
LEFT JOIN catalogue_venues v ON v.id=a.venue_id
LEFT JOIN catalogue_occurrence_links m ON (m.collection_id,m.publisher,m.listing_key,m.record_key,m.event_url,m.venue_id)
   =(p.collection_id,p.publisher,p.listing_key,p.record_key,p.payload->>'url',v.id)
  AND m.edition_year=extract(year FROM p.start_date);
