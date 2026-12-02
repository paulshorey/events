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
  SELECT id FROM latest WHERE NOT EXISTS(SELECT FROM venue_assignments a WHERE a.run_id=latest.id AND a.retired_at IS NULL)
  AND EXISTS(SELECT FROM source_observations o WHERE o.run_id=latest.id) ORDER BY id`)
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
