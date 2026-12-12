-- Allow verified frozen-capture replay to supersede generic unscoped listing
-- placeClaims while preserving detail-page projections and scoped live claims,
-- and allow scoped native reviews to list reviewed street-address variants
-- without disabling the street-address conflict guard.
SELECT pg_advisory_xact_lock(hashtext('events.venue-reviews'));

CREATE OR REPLACE FUNCTION resolve_venue_run(wanted uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 -- Serialize receipt processing and independent re-review of the same projections.
 PERFORM 1 FROM extraction_runs WHERE id=wanted FOR UPDATE;
 WITH inputs AS MATERIALIZED (
 SELECT p.*,
 CASE
   WHEN b.claims IS NOT NULL AND NOT EXISTS (
     SELECT 1
     FROM jsonb_array_elements(coalesce(NULLIF(p.payload->'placeClaims','null'::jsonb),'[]'::jsonb)) c
     WHERE c->>'namespace' IS NOT NULL
   ) THEN b.claims
   ELSE coalesce(NULLIF(p.payload->'placeClaims','null'::jsonb),jsonb_build_array(legacy_place_claim(p.payload)))
 END AS claims
 FROM venue_projection_inputs p LEFT JOIN venue_replay_claims b ON p.projection='listing'
 AND (b.run_id,b.listing_key,b.capture_hash)=(p.run_id,p.listing_key,p.capture_hash)
 WHERE p.run_id=wanted
 ), matches AS (
 SELECT p.*,x.claim,x.ordinal::int,
 n.decision,n.label AS reviewed_label,n.venue_id AS native_venue,n.revision,n.details,n.match_context,proof.item AS occurrence_proof,
 ar.details AS alias_details,coalesce(a.review_revision,ar.revision) AS alias_revision,
 a.venue_id AS alias_venue,v.street_address,c.name AS city,c.region,c.country,
 coalesce(x.claim->'address',x.claim->'location') AS address
 FROM inputs p CROSS JOIN LATERAL jsonb_array_elements(p.claims) WITH ORDINALITY x(claim,ordinal)
 LEFT JOIN venue_native_reviews n ON (n.collection_id,n.publisher,n.namespace,n.native_id)=
 (p.collection_id,p.publisher,x.claim->>'namespace',x.claim->>'nativeId')
 LEFT JOIN LATERAL (
 SELECT item FROM jsonb_array_elements(n.match_context->'occurrences') WITH ORDINALITY candidates(item,position)
 WHERE item @> jsonb_build_object('listingKey',p.listing_key,'recordKey',p.record_key,
                                  'url',p.payload->>'url','title',p.payload->>'title')
 ORDER BY position LIMIT 1
 ) proof ON true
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
 OR (address->>'streetAddress' IS NOT NULL
     AND lower(address->>'streetAddress')<>lower(street_address)
     AND NOT coalesce(details->'sourceStreets' ? (address->>'streetAddress'),false))
 OR (address->>'region' IS NOT NULL AND lower(address->>'region')<>lower(region))
 OR (address->>'country' IS NOT NULL AND lower(address->>'country')<>lower(country))
 OR (alias_venue IS NOT NULL AND alias_venue<>native_venue)) THEN 'conflict'
 WHEN match_context IS NOT NULL AND (
   nullif(claim#>>'{location,formattedAddress}','') IS NULL
   OR NOT coalesce(details->'sourceAddresses' ? (claim#>>'{location,formattedAddress}'),false)
   OR (match_context ? 'occurrences' AND occurrence_proof IS NULL)
 ) THEN 'ambiguous'
 WHEN native_venue IS NOT NULL OR alias_venue IS NOT NULL THEN 'resolved' ELSE 'unresolved' END AS outcome
 FROM matches m
 ), desired AS MATERIALIZED (
 SELECT run_id,collection_id,coalesce(publisher,'') AS publisher,listing_key,record_key,projection,payload_digest,
 ordinal,claim,capture_hash,jsonb_strip_nulls(jsonb_build_object('native',native_venue,'alias',alias_venue,
 'label',reviewed_label,'revision',revision,'aliasRevision',alias_revision,'aliasDetails',alias_details,'details',details,
 'occurrenceProof',CASE WHEN outcome='resolved' THEN occurrence_proof END)) AS review,
 CASE WHEN match_context IS NULL THEN 'places-v1' ELSE 'places-context-v1' END AS resolver_revision,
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
