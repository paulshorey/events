-- A reviewed claim about a rejected listing is separate from the crawler's
-- observations and projections. Both evidence hashes survive a resumed run.
CREATE TABLE organizer_date_reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  collection_id text NOT NULL,
  run_id uuid NOT NULL REFERENCES extraction_runs(id),
  page_id integer NOT NULL,
  source_item_id text NOT NULL,
  source_url text NOT NULL,
  source_hash text NOT NULL REFERENCES evidence_objects(content_hash),
  original_start text NOT NULL,
  original_end text NOT NULL,
  reason text NOT NULL,
  title text NOT NULL,
  organizer_url text NOT NULL,
  organizer_hash text NOT NULL REFERENCES evidence_objects(content_hash),
  observed_at timestamptz NOT NULL,
  excerpt text NOT NULL,
  basis text NOT NULL,
  reviewed_start date,
  reviewed_end date,
  recorded_by text NOT NULL DEFAULT current_user,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  claim_digest text NOT NULL CHECK (claim_digest ~ '^[0-9a-f]{64}$'),
  CHECK ((reviewed_start IS NULL) = (reviewed_end IS NULL)),
  CHECK (reviewed_end >= reviewed_start),
  UNIQUE(run_id,page_id,source_item_id,organizer_url,observed_at)
);
CREATE INDEX organizer_date_reviews_candidates
ON organizer_date_reviews(collection_id,source_item_id,original_start,original_end,reason,observed_at DESC);
