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

CREATE FUNCTION index_research_run(wanted uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO research_events AS prior
    (collection_id,publisher,listing_key,record_key,first_ingested_at,run_id,
     observed_at,run_created_at,title,event_date,venue)
  SELECT r.collection_id,coalesce(nullif(c.config->>'sourceKey',''),r.source_key),
         p.listing_key,p.record_key,coalesce(x.first_insert,o.inserted_at),
         r.id,r.journal_updated_at,r.created_at,p.payload->>'title',
         p.payload->>'startDate',p.payload#>>'{location,venue}'
  FROM extraction_runs r
  JOIN collection_revisions c ON (c.collection_id,c.revision)=(r.collection_id,r.config_revision)
  JOIN run_records p ON p.run_id=r.id
  JOIN source_observations o ON (o.run_id,o.record_key)=(r.id,p.listing_key)
  LEFT JOIN LATERAL (
    SELECT min(inserted_at) AS first_insert FROM observation_expansions
    WHERE (run_id,parent_key,record_key)=(r.id,p.listing_key,p.record_key)
      AND p.projection='expansion'
  ) x ON true
  WHERE r.id=wanted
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
  PERFORM index_research_run(NEW.run_id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER research_receipt AFTER INSERT ON import_receipts
FOR EACH ROW EXECUTE FUNCTION index_research_receipt();
SELECT index_research_run(id) FROM extraction_runs r
WHERE EXISTS (SELECT FROM import_receipts WHERE run_id=r.id) ORDER BY created_at,id;
