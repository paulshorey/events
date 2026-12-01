import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { connect, eventsDatabaseUrl } from "../src/storage/postgres.mjs";
import { targetId } from "../src/storage/outbox.mjs";
import { DEV_TARGET } from "../src/research/data.mjs";
import { importDateReviews } from "../src/organizer-date-reviews.mjs";

const { values } = parseArgs({
  options: {
    run: { type: "string" },
    input: { type: "string" },
    apply: { type: "boolean", default: false },
  },
});
if (!values.run || !values.input)
  throw new Error(
    "Usage: review-organizer-dates --run UUID --input reviews.json [--apply]",
  );
const url = eventsDatabaseUrl({ local: true });
if (targetId(url) !== DEV_TARGET)
  throw new Error("Expected the events development target");
const file = resolve(values.input);
const entries = JSON.parse(await readFile(file, "utf8"));
const db = await connect(url);
try {
  const reviews = await importDateReviews(db, {
    runId: values.run,
    directory: dirname(file),
    entries,
    apply: values.apply,
  });
  console.log(
    JSON.stringify(
      { run: values.run, mode: values.apply ? "apply" : "preview", reviews },
      null,
      2,
    ),
  );
} finally {
  await db.end();
}
