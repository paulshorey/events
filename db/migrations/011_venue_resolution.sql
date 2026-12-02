-- Reference reviews and source observations have independent lifetimes.
INSERT INTO catalogue_cities VALUES ('chicago-il-us','Chicago','IL','US','America/Chicago');
ALTER TABLE catalogue_venues
 ADD COLUMN parent_id text REFERENCES catalogue_venues,
 ADD COLUMN venue_type text,
 ADD COLUMN latitude double precision,
 ADD COLUMN longitude double precision,
 ADD COLUMN point_precision text,
 ADD COLUMN verified_at timestamptz,
 ADD COLUMN evidence_hash text REFERENCES evidence_objects,
 ADD COLUMN point_reference_url text,
 ADD COLUMN point_evidence_hash text REFERENCES evidence_objects,
 ADD CHECK (parent_id IS DISTINCT FROM id),
 ADD CHECK ((latitude IS NULL AND longitude IS NULL AND point_precision IS NULL) OR
   (latitude IS NOT NULL AND longitude IS NOT NULL AND point_precision IS NOT NULL AND
    latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180 AND point_precision IN ('building','entrance','approximate')));
CREATE TABLE venue_review_revisions (
 revision text PRIMARY KEY, document jsonb NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE catalogue_venue_aliases ADD COLUMN review_revision text REFERENCES venue_review_revisions;
CREATE TABLE venue_map_context (city_id text PRIMARY KEY REFERENCES catalogue_cities,reference_url text NOT NULL,
 evidence_hash text NOT NULL REFERENCES evidence_objects,footprints jsonb NOT NULL);
CREATE TABLE venue_alias_reviews (
 collection_id text NOT NULL,publisher text NOT NULL,location_signature jsonb NOT NULL,
 revision text NOT NULL REFERENCES venue_review_revisions,details jsonb NOT NULL,
 PRIMARY KEY(collection_id,publisher,location_signature)
);
CREATE TABLE venue_native_reviews (
 collection_id text NOT NULL, publisher text NOT NULL, namespace text NOT NULL, native_id text NOT NULL,
 label text NOT NULL, decision text NOT NULL, venue_id text REFERENCES catalogue_venues,
 revision text NOT NULL REFERENCES venue_review_revisions, details jsonb NOT NULL,
 CHECK ((decision='accepted')=(venue_id IS NOT NULL)),
 PRIMARY KEY(collection_id,publisher,namespace,native_id)
);
CREATE TABLE venue_replay_claims (
 run_id uuid NOT NULL, listing_key text NOT NULL, capture_hash text NOT NULL REFERENCES evidence_objects,
 claims jsonb NOT NULL CHECK (jsonb_typeof(claims)='array'),
 PRIMARY KEY(run_id,listing_key,capture_hash),
 FOREIGN KEY(run_id,listing_key) REFERENCES source_observations(run_id,record_key)
);
CREATE TABLE venue_assignments (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, run_id uuid NOT NULL REFERENCES extraction_runs,
 collection_id text NOT NULL,publisher text NOT NULL,listing_key text NOT NULL,record_key text NOT NULL,
 projection text NOT NULL,payload_digest text NOT NULL,ordinal integer NOT NULL,
 claim jsonb NOT NULL,capture_hash text, review jsonb NOT NULL, resolver_revision text NOT NULL,
 outcome text NOT NULL,venue_id text REFERENCES catalogue_venues,assigned_at timestamptz NOT NULL DEFAULT now(),
 retired_at timestamptz
);
CREATE UNIQUE INDEX venue_assignment_current ON venue_assignments(run_id,listing_key,record_key,ordinal) WHERE retired_at IS NULL;
CREATE INDEX venue_assignment_queue ON venue_assignments(collection_id,run_id,outcome) WHERE retired_at IS NULL;

-- Use the exact page picked by the run_records projection, including resumed expansions.
CREATE VIEW venue_projection_inputs AS
SELECT r.*,cr.config->>'sourceKey' AS publisher,pg.content_hash AS capture_hash,
       encode(sha256(convert_to(r.payload::text,'UTF8')),'hex') AS payload_digest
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
JOIN run_pages pg ON (pg.run_id,pg.page_id)=(r.run_id,coalesce(d.page_id,o.page_id));

CREATE FUNCTION legacy_place_claim(p jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('role','site','label',coalesce(p#>>'{location,venue}',p#>>'{location,formattedAddress}',p#>>'{location,streetAddress}'),
 'location',p->'location','attendance',CASE
 WHEN lower(coalesce(p#>>'{raw,onlineType}',''))='online only' OR
 upper(trim(p#>>'{location,streetAddress}')) IN ('BY PHONE ONLY','VIRTUAL','ZOOM','ONLINE','VIRTUAL VISIT BIT.LY/BPLWESTEND') OR
 upper(trim(p#>>'{location,locality}'))='VIA ZOOM' OR
 (p->>'location' IS NULL AND p->'warnings' ? 'virtual_location_present') THEN 'online'
 WHEN lower(trim(coalesce(p#>>'{location,venue}',p#>>'{location,formattedAddress}',''))) IN ('tba','tbd','location withheld') THEN 'withheld'
 WHEN p->>'location' IS NOT NULL THEN 'physical' ELSE 'unknown' END))
$$;

CREATE FUNCTION resolve_venue_run(wanted uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 -- Serialize receipt processing and independent re-review of the same projections.
 PERFORM 1 FROM extraction_runs WHERE id=wanted FOR UPDATE;
 WITH inputs AS MATERIALIZED (
 SELECT p.*,coalesce(NULLIF(p.payload->'placeClaims','null'::jsonb),b.claims,jsonb_build_array(legacy_place_claim(p.payload))) AS claims
 FROM venue_projection_inputs p LEFT JOIN venue_replay_claims b ON p.projection='listing'
 AND (b.run_id,b.listing_key,b.capture_hash)=(p.run_id,p.listing_key,p.capture_hash)
 WHERE p.run_id=wanted
 ), matches AS (
 SELECT p.*,x.claim,x.ordinal::int,
 n.decision,n.label AS reviewed_label,n.venue_id AS native_venue,n.revision,n.details,ar.details AS alias_details,coalesce(a.review_revision,ar.revision) AS alias_revision,
 a.venue_id AS alias_venue,v.street_address,c.name AS city,c.region,c.country,
 coalesce(x.claim->'address',x.claim->'location') AS address
 FROM inputs p CROSS JOIN LATERAL jsonb_array_elements(p.claims) WITH ORDINALITY x(claim,ordinal)
 LEFT JOIN venue_native_reviews n ON (n.collection_id,n.publisher,n.namespace,n.native_id)=
 (p.collection_id,p.publisher,x.claim->>'namespace',x.claim->>'nativeId')
 LEFT JOIN catalogue_venues v ON v.id=n.venue_id LEFT JOIN catalogue_cities c ON c.id=v.city_id
 CROSS JOIN LATERAL (SELECT jsonb_strip_nulls(coalesce(nullif(x.claim->'location','null'),
 CASE WHEN jsonb_array_length(p.claims)=1 THEN nullif(p.payload->'location','null') END)-'basis'-'address') AS sig) normalized
 LEFT JOIN catalogue_venue_aliases a ON (a.collection_id,a.publisher,a.location_signature)=(p.collection_id,p.publisher,normalized.sig)
 LEFT JOIN venue_alias_reviews ar ON (ar.collection_id,ar.publisher,ar.location_signature)=(p.collection_id,p.publisher,normalized.sig)
 ), decisions AS (
 SELECT m.*,CASE
 WHEN claim->>'role'='virtual' OR claim->>'attendance' IN ('online','withheld','unknown') THEN
   CASE WHEN claim->>'role'='virtual' THEN 'online' ELSE claim->>'attendance' END
 WHEN claim->>'attendance' IS NULL OR claim->>'attendance' NOT IN ('physical','hybrid') THEN 'unknown'
 WHEN capture_hash IS NULL THEN 'missing_evidence'
 WHEN alias_details->>'decision'<>'accepted' THEN alias_details->>'decision'
 WHEN decision IS NOT NULL AND decision<>'accepted' THEN decision
 WHEN native_venue IS NOT NULL AND (reviewed_label IS DISTINCT FROM claim->>'label'
 OR (address->>'locality' IS NOT NULL AND lower(address->>'locality')<>lower(city))
 OR (nullif(claim#>>'{location,formattedAddress}','') IS NOT NULL
     AND NOT (coalesce(details->'sourceAddresses',jsonb_build_array(reviewed_label)) ? (claim#>>'{location,formattedAddress}')))
 OR (address->>'streetAddress' IS NOT NULL AND lower(address->>'streetAddress')<>lower(street_address))
 OR (address->>'region' IS NOT NULL AND lower(address->>'region')<>lower(region))
 OR (address->>'country' IS NOT NULL AND lower(address->>'country')<>lower(country))
 OR (alias_venue IS NOT NULL AND alias_venue<>native_venue)) THEN 'conflict'
 WHEN native_venue IS NOT NULL OR alias_venue IS NOT NULL THEN 'resolved' ELSE 'unresolved' END AS outcome
 FROM matches m
 ), desired AS MATERIALIZED (
 SELECT run_id,collection_id,coalesce(publisher,'') AS publisher,listing_key,record_key,projection,payload_digest,
 ordinal,claim,capture_hash,jsonb_strip_nulls(jsonb_build_object('native',native_venue,'alias',alias_venue,
 'label',reviewed_label,'revision',revision,'aliasRevision',alias_revision,'aliasDetails',alias_details,'details',details)) AS review,'places-v1'::text AS resolver_revision,
 outcome,CASE WHEN outcome='resolved' THEN coalesce(native_venue,alias_venue) END AS venue_id FROM decisions
 ), unchanged AS MATERIALIZED (
 SELECT a.id,d.listing_key,d.record_key,d.ordinal FROM desired d JOIN venue_assignments a ON
 (a.run_id,a.listing_key,a.record_key,a.ordinal)=(wanted,d.listing_key,d.record_key,d.ordinal)
 AND a.retired_at IS NULL AND (a.projection,a.payload_digest,a.claim,a.capture_hash,a.review,a.resolver_revision,a.outcome,a.venue_id)
 IS NOT DISTINCT FROM (d.projection,d.payload_digest,d.claim,d.capture_hash,d.review,d.resolver_revision,d.outcome,d.venue_id)
 ), retired AS (
 UPDATE venue_assignments a SET retired_at=clock_timestamp() WHERE run_id=wanted AND retired_at IS NULL
 AND NOT EXISTS(SELECT FROM unchanged u WHERE u.id=a.id) RETURNING id
 )
 INSERT INTO venue_assignments(run_id,collection_id,publisher,listing_key,record_key,projection,payload_digest,ordinal,claim,
 capture_hash,review,resolver_revision,outcome,venue_id)
 SELECT d.* FROM desired d CROSS JOIN (SELECT count(*) FROM retired) barrier
 WHERE NOT EXISTS (SELECT FROM unchanged u WHERE (u.listing_key,u.record_key,u.ordinal)=(d.listing_key,d.record_key,d.ordinal));
END $$;
CREATE FUNCTION resolve_venue_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN PERFORM resolve_venue_run(NEW.run_id); RETURN NEW; END $$;
CREATE TRIGGER venue_receipt AFTER INSERT ON import_receipts FOR EACH ROW EXECUTE FUNCTION resolve_venue_receipt();

CREATE VIEW venue_catalogue_snapshots AS
WITH candidates AS (
  -- extraction_runs.source_key is the rate-limit key and may be shared.
  SELECT r.collection_id,r.id,r.journal_updated_at,r.created_at,nullif(cr.config->>'sourceKey','') AS publisher,
         NOT EXISTS (SELECT 1 FROM run_pages p LEFT JOIN evidence_objects e ON e.content_hash=p.content_hash
                     WHERE p.run_id=r.id AND p.state='done' AND e.content_gzip IS NULL) AS has_captures
  FROM extraction_runs r JOIN collection_revisions cr ON (cr.collection_id,cr.revision)=(r.collection_id,r.config_revision)
  WHERE (EXISTS (SELECT FROM catalogue_venue_aliases a WHERE a.collection_id=r.collection_id)
    OR EXISTS (SELECT FROM venue_native_reviews n WHERE n.collection_id=r.collection_id AND n.decision='accepted'))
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
) SELECT * FROM selected;
CREATE OR REPLACE VIEW catalogue_claims AS WITH projected AS (
  SELECT l.*, r.record_key,r.listing_key,r.projection,r.payload, p.content_hash AS listing_hash,
         coalesce(p.result->'acquisition'->>'url',p.url) AS listing_page,
         CASE WHEN r.projection='listing' THEN p.content_hash ELSE dp.content_hash END AS capture_hash,
         CASE WHEN r.projection='listing' THEN coalesce(p.result->'acquisition'->>'url',p.url)
              ELSE coalesce(dp.result->'acquisition'->>'url',dp.url) END AS capture_page
  FROM venue_catalogue_snapshots l JOIN run_records r ON r.run_id=l.id AND r.collection_id=l.collection_id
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
            WHEN va.outcome='withheld' THEN 'withheld'
            WHEN va.outcome='online' THEN 'online_without_city_evidence'
            WHEN va.outcome='conflict' THEN 'conflict'
            WHEN v.id IS NOT NULL THEN 'reviewed_venue'
            WHEN p.payload->'location'->>'locality' IS NULL THEN 'unresolved_locality'
            ELSE 'unreviewed_venue' END AS resolution,
       CASE WHEN m.edition_key IS NULL THEN jsonb_build_array(p.publisher,p.collection_id,p.listing_key,p.record_key)
            ELSE jsonb_build_array('reviewed',m.edition_key,m.edition_year) END AS occurrence_key,
       m.review_url AS edition_reference,va.claim->>'attendance' AS attendance,va.claim->>'role' AS role,va.claim->>'label' AS place_label
FROM dated p
LEFT JOIN venue_assignments va ON (va.run_id,va.listing_key,va.record_key,va.projection)=
 (p.id,p.listing_key,p.record_key,p.projection) AND va.retired_at IS NULL
 AND va.payload_digest=encode(sha256(convert_to(p.payload::text,'UTF8')),'hex')
LEFT JOIN catalogue_venues v ON v.id=va.venue_id
LEFT JOIN catalogue_occurrence_links m ON (m.collection_id,m.publisher,m.listing_key,m.record_key,m.event_url,m.venue_id)
   =(p.collection_id,p.publisher,p.listing_key,p.record_key,p.payload->>'url',v.id)
  AND m.edition_year=extract(year FROM p.start_date);

-- Preserve the serving snapshots during the upgrade. Other historical runs can be replayed explicitly.
SELECT resolve_venue_run(id) FROM venue_catalogue_snapshots;
DO $$ BEGIN
 IF EXISTS (SELECT FROM pg_roles WHERE rolname='agent_readonly') THEN
 GRANT SELECT ON venue_assignments,venue_catalogue_snapshots,venue_native_reviews,venue_alias_reviews,venue_review_revisions,venue_replay_claims,venue_map_context TO agent_readonly;
 END IF;
END $$;
