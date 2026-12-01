-- One research row per publisher identity seen in a delivered projection.
-- Historical, partial and blocked runs remain inspectable. This is not the
-- quality-gated city catalogue. The receipt and index commit together.
CREATE TABLE research_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  collection_id text NOT NULL,
  publisher text NOT NULL,
  listing_key text NOT NULL,
  record_key text NOT NULL,
  first_ingested_at timestamptz NOT NULL,
  run_id uuid NOT NULL REFERENCES extraction_runs(id),
  observed_at timestamptz NOT NULL,
  run_created_at timestamptz NOT NULL,
  title text,
  event_date text,
  venue text,
  UNIQUE(collection_id,publisher,listing_key,record_key)
);
CREATE INDEX research_events_recent ON research_events(first_ingested_at DESC,id DESC);
CREATE INDEX research_events_source_recent ON research_events(collection_id,first_ingested_at DESC,id DESC);

-- Retain first ingestion for a listing that may disappear from every run's
-- current projection when a resumed run replaces it with occurrences.
CREATE TABLE research_replaced_listings (
  collection_id text NOT NULL,
  publisher text NOT NULL,
  listing_key text NOT NULL,
  first_ingested_at timestamptz NOT NULL,
  PRIMARY KEY (collection_id,publisher,listing_key)
);

-- Receipts written with the first expansion never projected the parent alone.
CREATE VIEW research_replaced_run_listings AS
  SELECT r.id AS run_id,r.collection_id,coalesce(nullif(c.config->>'sourceKey',''),r.source_key) AS publisher,
         o.record_key AS listing_key,x.expanded_at,d.first_ingested_at
  FROM (
    SELECT run_id,parent_key,min(inserted_at) AS expanded_at
    FROM observation_expansions GROUP BY run_id,parent_key
  ) x
  JOIN source_observations o ON (o.run_id,o.record_key)=(x.run_id,x.parent_key)
  JOIN extraction_runs r ON r.id=o.run_id
  JOIN collection_revisions c ON (c.collection_id,c.revision)=(r.collection_id,r.config_revision)
  JOIN LATERAL (
    SELECT min(delivered_at) AS first_ingested_at FROM import_receipts i
    WHERE i.run_id=r.id AND i.delivered_at>=o.inserted_at AND i.delivered_at<x.expanded_at
  ) d ON d.first_ingested_at IS NOT NULL;

CREATE VIEW research_run_records AS
  SELECT r.collection_id,coalesce(nullif(c.config->>'sourceKey',''),r.source_key) AS publisher,
         p.listing_key,p.record_key,coalesce(x.first_insert,o.inserted_at) AS first_ingested_at,
         r.id AS run_id,r.journal_updated_at AS observed_at,r.created_at AS run_created_at,
         p.payload,p.projection
  FROM extraction_runs r
  JOIN collection_revisions c ON (c.collection_id,c.revision)=(r.collection_id,r.config_revision)
  JOIN run_records p ON p.run_id=r.id
  JOIN source_observations o ON (o.run_id,o.record_key)=(r.id,p.listing_key)
  LEFT JOIN LATERAL (
    SELECT min(inserted_at) AS first_insert FROM observation_expansions
    WHERE (run_id,parent_key,record_key)=(r.id,p.listing_key,p.record_key)
      AND p.projection='expansion'
  ) x ON true
  WHERE EXISTS (SELECT FROM import_receipts i WHERE i.run_id=r.id);

CREATE FUNCTION index_research_run(wanted uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO research_events AS prior
    (collection_id,publisher,listing_key,record_key,first_ingested_at,run_id,
     observed_at,run_created_at,title,event_date,venue)
  SELECT p.collection_id,p.publisher,p.listing_key,p.record_key,least(p.first_ingested_at,h.first_ingested_at),p.run_id,
         p.observed_at,p.run_created_at,p.payload->>'title',p.payload->>'startDate',p.payload#>>'{location,venue}'
  FROM research_run_records p
  LEFT JOIN research_replaced_listings h ON (h.collection_id,h.publisher,h.listing_key)=
    (p.collection_id,p.publisher,p.listing_key) AND p.record_key=p.listing_key
  WHERE p.run_id=wanted
  ORDER BY p.listing_key,p.record_key
  ON CONFLICT (collection_id,publisher,listing_key,record_key) DO UPDATE SET
    first_ingested_at=least(prior.first_ingested_at,excluded.first_ingested_at),
    (run_id,observed_at,run_created_at,title,event_date,venue)=(
      SELECT run_id,observed_at,run_created_at,title,event_date,venue FROM
        (VALUES (excluded.run_id,excluded.observed_at,excluded.run_created_at,excluded.title,excluded.event_date,excluded.venue,1),
                (prior.run_id,prior.observed_at,prior.run_created_at,prior.title,prior.event_date,prior.venue,0))
        AS versions(run_id,observed_at,run_created_at,title,event_date,venue,preferred)
      ORDER BY observed_at DESC,run_created_at DESC,run_id DESC,preferred DESC LIMIT 1);
$$;
CREATE FUNCTION index_research_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO research_replaced_listings AS prior (collection_id,publisher,listing_key,first_ingested_at)
  SELECT collection_id,publisher,listing_key,first_ingested_at
  FROM research_replaced_run_listings WHERE run_id=NEW.run_id AND expanded_at=NEW.delivered_at
  ON CONFLICT (collection_id,publisher,listing_key) DO UPDATE SET
    first_ingested_at=least(prior.first_ingested_at,excluded.first_ingested_at);

  PERFORM index_research_run(NEW.run_id);

  -- A resumed run can replace a projected listing with occurrence records.
  -- Use the latest remaining facts and preserve the identity's first time.
  -- If nothing still projects it, removing the summary keeps it out of search.
  WITH affected AS (
    SELECT DISTINCT e.id,e.collection_id,e.publisher,e.listing_key,e.record_key
    FROM extraction_runs r
    JOIN collection_revisions c ON (c.collection_id,c.revision)=(r.collection_id,r.config_revision)
    JOIN observation_expansions x ON x.run_id=r.id AND x.inserted_at=NEW.delivered_at
    JOIN research_events e ON (e.collection_id,e.publisher,e.listing_key,e.record_key)=
      (r.collection_id,coalesce(nullif(c.config->>'sourceKey',''),r.source_key),x.parent_key,x.parent_key)
    WHERE r.id=NEW.run_id
  ), latest AS (
    SELECT DISTINCT ON (a.id) a.id,p.run_id,p.observed_at,p.run_created_at,p.payload
    FROM affected a JOIN research_run_records p USING (collection_id,publisher,listing_key,record_key)
    ORDER BY a.id,p.observed_at DESC,p.run_created_at DESC,p.run_id DESC
  ), refreshed AS (
    UPDATE research_events e SET run_id=l.run_id,observed_at=l.observed_at,run_created_at=l.run_created_at,
      title=l.payload->>'title',event_date=l.payload->>'startDate',venue=l.payload#>>'{location,venue}'
    FROM latest l WHERE e.id=l.id
  )
  DELETE FROM research_events e USING affected a
  WHERE e.id=a.id AND NOT EXISTS (SELECT FROM latest l WHERE l.id=e.id);

  RETURN NEW;
END;
$$;
CREATE TRIGGER research_receipt AFTER INSERT ON import_receipts
FOR EACH ROW EXECUTE FUNCTION index_research_receipt();
INSERT INTO research_replaced_listings (collection_id,publisher,listing_key,first_ingested_at)
SELECT collection_id,publisher,listing_key,min(first_ingested_at)
FROM research_replaced_run_listings GROUP BY collection_id,publisher,listing_key;
SELECT index_research_run(id) FROM extraction_runs r
WHERE EXISTS (SELECT FROM import_receipts WHERE run_id=r.id) ORDER BY created_at,id;
