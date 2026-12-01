-- Reviewed place identities are independent of immutable publisher observations.
CREATE TABLE catalogue_cities (
  id text PRIMARY KEY, name text NOT NULL, region text NOT NULL, country text NOT NULL,
  time_zone text NOT NULL
);
CREATE TABLE catalogue_venues (
  id text PRIMARY KEY, city_id text NOT NULL REFERENCES catalogue_cities,
  name text NOT NULL, street_address text NOT NULL, reference_url text NOT NULL
);
-- Exact publisher/location signatures fail closed if a venue moves or a source
-- changes its address. location_basis and the legacy address alias are omitted.
CREATE TABLE catalogue_venue_aliases (
  collection_id text NOT NULL, publisher text NOT NULL,
  location_signature jsonb NOT NULL CHECK (jsonb_typeof(location_signature) = 'object' AND location_signature <> '{}'),
  venue_id text NOT NULL REFERENCES catalogue_venues,
  PRIMARY KEY (collection_id, publisher, location_signature)
);
-- A shared key denotes a manually reviewed edition/session. All other claims
-- keep their projected publisher record key. A move or changed URL needs review.
CREATE TABLE catalogue_occurrence_links (
  collection_id text NOT NULL, publisher text NOT NULL, record_key text NOT NULL,
  event_url text NOT NULL, edition_year integer NOT NULL, venue_id text NOT NULL REFERENCES catalogue_venues,
  edition_key text NOT NULL, review_url text NOT NULL,
  PRIMARY KEY (collection_id, publisher, record_key, event_url, edition_year, venue_id)
);

INSERT INTO catalogue_cities VALUES
 ('boston-ma-us','Boston','MA','US','America/New_York'),
 ('houston-tx-us','Houston','TX','US','America/Chicago');
INSERT INTO catalogue_venues VALUES
 ('jamaica-plain-library','boston-ma-us','Jamaica Plain Branch Library','30 South Street','https://www.bpl.org/locations/jamaica-plain/'),
 ('copley-square-park','boston-ma-us','Copley Square Park','560 Boylston Street','https://www.boston.gov/news/city-boston-announces-holidays-square-copley-square-park'),
 ('palmer-street-workshop','boston-ma-us','7 Palmer Street','7 Palmer Street','https://www.boston.gov/calendar/digital-literacy-workshop'),
 ('codman-square-library','boston-ma-us','Codman Square Branch Library','690 Washington Street','https://www.bpl.org/locations/codman-square/'),
 ('paul-revere-house','boston-ma-us','The Paul Revere House','19 North Square','https://www.paulreverehouse.org/hours-prices/'),
 ('houston-city-hall','houston-tx-us','Houston City Hall','901 Bagby','https://www.houstontx.gov/mayor/map'),
 ('wortham-theater-center','houston-tx-us','Wortham Theater Center','501 Texas Avenue','https://www.houstonfirst.com/static/media/uploads/attachments/operations_and_maintenance_services_rfp_%28083120%29.pdf#page=7'),
 ('jones-hall','houston-tx-us','Jones Hall for the Performing Arts','615 Louisiana Street','https://www.houstonfirst.com/static/media/uploads/attachments/operations_and_maintenance_services_rfp_%28083120%29.pdf#page=7'),
 ('hobby-center','houston-tx-us','The Hobby Center for the Performing Arts','800 Bagby Street','https://www.thehobbycenter.org/contact/'),
 ('houston-toyota-center','houston-tx-us','Toyota Center','1510 Polk Street','https://www.toyotacenter.com/venues/detail/venue-main-name');
INSERT INTO catalogue_venue_aliases VALUES
 ('url-054','boston.gov','{"region":"MA","country":"United States","locality":"Jamaica Plain","postalCode":"02130","streetAddress":"Boston Public Library - Jamaica Plain Branch 30 South Street","formattedAddress":"Boston Public Library - Jamaica Plain Branch 30 South Street"}','jamaica-plain-library'),
 ('url-054','boston.gov','{"region":"MA","country":"United States","locality":"Roxbury","postalCode":"02119","streetAddress":"7 palmer street","formattedAddress":"7 palmer street"}','palmer-street-workshop'),
 ('url-054','boston.gov','{"country":"United States","locality":"Boston","streetAddress":"Copley Square Park 560 Boylston Street","formattedAddress":"Copley Square Park 560 Boylston Street"}','copley-square-park'),
 ('url-054','boston.gov','{"streetAddress":"Codman Square Branch of the Boston Public Library 690 Washington Street","formattedAddress":"Codman Square Branch of the Boston Public Library 690 Washington Street","locality":"Boston","region":"MA","country":"United States","postalCode":"02124"}','codman-square-library'),
 ('url-054','boston.gov','{"streetAddress":"Boston Public Library - Codman Square Branch 690 Washington Street","formattedAddress":"Boston Public Library - Codman Square Branch 690 Washington Street","locality":"Dorchester","region":"MA","country":"United States","postalCode":"02124"}','codman-square-library'),
 ('url-099','paulreverehouse.org','{"venue":"The Paul Revere House","streetAddress":"19 N Square","formattedAddress":"19 N Square","locality":"Boston","region":"MA","postalCode":"02113"}','paul-revere-house'),
 ('url-045','houstontx.gov','{"venue":"City Hall","formattedAddress":"City Hall, 901 Bagby"}','houston-city-hall'),
 ('url-045','houstontx.gov','{"venue":"City Hall","formattedAddress":"City Hall, 901 Bagby – https://goo.gl/maps/ENCqL9kwZXw1JS6d6"}','houston-city-hall'),
 ('url-045','houstontx.gov','{"venue":"Wortham Center","formattedAddress":"Wortham Center, 501 Texas Avenue"}','wortham-theater-center'),
 ('url-045','houstontx.gov','{"venue":"Jones Hall","formattedAddress":"Jones Hall, 615 Louisiana"}','jones-hall'),
 ('url-045','houstontx.gov','{"venue":"Hobby Center","formattedAddress":"Hobby Center, 800 Bagby Street"}','hobby-center'),
 ('url-045','houstontx.gov','{"venue":"Toyota Center","formattedAddress":"Toyota Center, 1510 Polk Street"}','houston-toyota-center');

CREATE VIEW catalogue_claims AS
WITH latest AS (
  SELECT DISTINCT ON (r.collection_id) r.collection_id, r.id, r.journal_updated_at, cr.config->>'sourceKey' AS publisher
  FROM extraction_runs r JOIN collection_revisions cr ON (cr.collection_id,cr.revision)=(r.collection_id,r.config_revision)
  WHERE EXISTS (SELECT 1 FROM catalogue_venue_aliases a WHERE a.collection_id=r.collection_id AND a.publisher=cr.config->>'sourceKey')
    AND r.status='complete' AND r.result->'quality'->>'status'='passed' AND r.options->'ignoreRobots'='false'::jsonb
    AND EXISTS (SELECT 1 FROM import_receipts i WHERE i.run_id=r.id AND i.run_status='complete')
  ORDER BY r.collection_id,r.journal_updated_at DESC,r.created_at DESC,r.id DESC
), projected AS (
  SELECT l.*, r.record_key,r.listing_key,r.projection,r.payload, p.content_hash AS listing_hash,
         coalesce(p.result->'acquisition'->>'url',p.url) AS listing_page,
         CASE WHEN r.projection='listing' THEN p.content_hash ELSE dp.content_hash END AS capture_hash,
         CASE WHEN r.projection='listing' THEN coalesce(p.result->'acquisition'->>'url',p.url)
              ELSE coalesce(dp.result->'acquisition'->>'url',dp.url) END AS capture_page
  FROM latest l JOIN run_records r ON r.run_id=l.id AND r.collection_id=l.collection_id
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
)
SELECT p.collection_id,p.publisher,p.id AS run_id,p.record_key,p.listing_key,p.projection,
       p.journal_updated_at AS verified_at,p.listing_page,p.listing_hash,p.capture_page,p.capture_hash,
       p.payload->>'title' AS title,p.payload->>'url' AS event_url,p.payload->'location' AS source_location,
       (p.payload->>'startDate')::date AS start_date,(p.payload->>'endDate')::date AS end_date,
       p.payload->>'startLocal' AS start_local,p.payload->>'endLocal' AS end_local,
       p.payload->>'timeZone' AS time_zone,p.payload->>'timeZoneLabel' AS time_zone_label,
       p.payload->'dateTimePrecision' AS precision,
       (coalesce(p.payload->'warnings' ? 'source_marks_event_canceled',false)
         OR (p.publisher='boston.gov' AND coalesce(p.payload->>'title','') ILIKE 'Canceled: %')) AS cancellation_claim,
       v.city_id,v.id AS venue_id,v.name AS venue,v.street_address,v.reference_url,
       CASE WHEN NOT EXISTS (SELECT 1 FROM evidence_objects e WHERE e.content_hash=p.capture_hash AND e.content_gzip IS NOT NULL)
                  OR NOT EXISTS (SELECT 1 FROM evidence_objects e WHERE e.content_hash=p.listing_hash AND e.content_gzip IS NOT NULL)
                 THEN 'missing_capture'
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
       CASE WHEN m.edition_key IS NULL THEN jsonb_build_array(p.publisher,p.collection_id,p.record_key)
            ELSE jsonb_build_array('reviewed',m.edition_key,m.edition_year) END AS occurrence_key,
       m.review_url AS edition_reference
FROM projected p
LEFT JOIN catalogue_venue_aliases a ON (a.collection_id,a.publisher)=(p.collection_id,p.publisher)
  AND a.location_signature=CASE WHEN jsonb_typeof(p.payload->'location')='object'
    THEN jsonb_strip_nulls((p.payload->'location')-'basis'-'address') END
LEFT JOIN catalogue_venues v ON v.id=a.venue_id
LEFT JOIN catalogue_occurrence_links m ON (m.collection_id,m.publisher,m.record_key,m.event_url,m.venue_id)
   =(p.collection_id,p.publisher,p.record_key,p.payload->>'url',v.id)
  AND m.edition_year=extract(year FROM (p.payload->>'startDate')::date);

-- Grant the existing dev reporting role access to these read models. Test
-- clusters and deployments without that role need no local role provisioning.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='agent_readonly') THEN
    GRANT SELECT ON catalogue_claims,catalogue_cities TO agent_readonly;
  END IF;
END $$;
