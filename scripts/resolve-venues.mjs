import { parseArgs } from "node:util";
import { connect, eventsDatabaseUrl } from "../src/storage/postgres.mjs";
import { targetId } from "../src/storage/outbox.mjs";
import { DEV_TARGET } from "../src/research/data.mjs";
import {
  applyVenueReviews,
  replayVenueRun,
  runLatestVenueReplay,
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
  if (values.latest) {
    const { reports, failures } = await runLatestVenueReplay(db);
    for (const report of reports) console.log(JSON.stringify(report));
    for (const failure of failures) console.error(JSON.stringify(failure));
    if (failures.length) process.exitCode = 1;
  } else {
    await db.query("BEGIN");
    try {
      const report = values.reviews
        ? await applyVenueReviews(
            db,
            new URL("../sources/venue-reviews.json", import.meta.url),
          )
        : await replayVenueRun(db, values.run);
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
