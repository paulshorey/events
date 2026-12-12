import { parseArgs } from "node:util";
import { connect, eventsDatabaseUrl } from "../src/storage/postgres.mjs";
import { targetId } from "../src/storage/outbox.mjs";
import { DEV_TARGET } from "../src/research/data.mjs";
import {
  applyVenueReviews,
  replayVenueRun,
} from "../src/storage/venue-reviews.mjs";
const { values } = parseArgs({
  options: {
    run: { type: "string" },
    reviews: { type: "boolean" },
    latest: { type: "boolean" },
  },
});
if (
  Number(!!values.run) + Number(!!values.reviews) + Number(!!values.latest) !==
  1
)
  throw new Error("Choose --run RUN_UUID or --reviews or --latest");
const url = eventsDatabaseUrl({ local: true });
if (targetId(url) !== DEV_TARGET)
  throw new Error("Unexpected venue development database");
const db = await connect(url);
try {
  const ids = values.latest
    ? (
        await db.query(`WITH latest AS (
  SELECT DISTINCT ON (r.collection_id) r.id FROM extraction_runs r WHERE EXISTS(SELECT FROM import_receipts i WHERE i.run_id=r.id)
  ORDER BY r.collection_id,r.journal_updated_at DESC,r.created_at DESC,r.id DESC)
  SELECT id FROM latest
  WHERE EXISTS(SELECT FROM source_observations o WHERE o.run_id=latest.id)
    AND (
      NOT EXISTS(SELECT FROM venue_assignments a WHERE a.run_id=latest.id AND a.retired_at IS NULL)
      OR EXISTS(
        SELECT FROM extraction_runs r
        JOIN collection_revisions c ON (c.collection_id,c.revision)=(r.collection_id,r.config_revision)
        JOIN source_observations o ON o.run_id=r.id
        JOIN run_pages p ON (p.run_id,p.page_id)=(o.run_id,o.page_id)
        JOIN run_records rr ON (rr.run_id,rr.listing_key,rr.record_key)=(o.run_id,o.record_key,o.record_key)
        WHERE r.id=latest.id
          AND c.config->>'adapter'='tribe'
          AND c.config->>'apiEndpoint' IS NOT NULL
          AND c.config->>'apiFormat' IS NULL
          AND c.config->>'sourceKey' IS NOT NULL
          AND p.kind='api' AND rr.projection='listing'
          AND NOT EXISTS (
            SELECT 1
            FROM jsonb_array_elements(coalesce(NULLIF(o.payload->'placeClaims','null'::jsonb),'[]'::jsonb)) cl
            WHERE cl->>'namespace' IS NOT NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM venue_replay_claims b
            WHERE (b.run_id,b.listing_key,b.capture_hash)=(r.id,o.record_key,p.content_hash)
          )
      )
    )
  ORDER BY id`)
      ).rows.map((r) => r.id)
    : [values.run];
  for (const id of ids) {
    await db.query("BEGIN");
    try {
      const report = values.reviews
        ? await applyVenueReviews(
            db,
            new URL("../sources/venue-reviews.json", import.meta.url),
          )
        : await replayVenueRun(db, id);
      await db.query("COMMIT");
      console.log(JSON.stringify(report));
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    }
  }
} finally {
  await db.end();
}
