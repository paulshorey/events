import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { load } from "cheerio";
import { validDate } from "./records.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const compact = (value) => value.replace(/\s+/gu, " ").trim();

function requireText(value, field, limit) {
  if (typeof value !== "string" || !value.trim() || value.length > limit)
    throw new Error("Invalid review field: " + field);
  return value.trim();
}

// The reviewer attests the event/edition match. This checks the submitted
// facts against an immutable capture and the rejection recorded by the miner.
async function readClaim(input, directory) {
  const claim = {};
  for (const [key, limit] of Object.entries({
    sourceItemId: 256,
    title: 500,
    url: 2048,
    observedAt: 40,
    sha256: 64,
    excerpt: 500,
    basis: 1500,
  }))
    claim[key] = requireText(input[key], key, limit);
  const url = new URL(claim.url);
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("Use an HTTPS organizer URL without credentials");
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(
      claim.observedAt,
    ) ||
    !validDate(claim.observedAt.slice(0, 10)) ||
    !Number.isFinite(Date.parse(claim.observedAt))
  )
    throw new Error("Invalid organizer observation time; use UTC");
  claim.observedAt = new Date(claim.observedAt).toISOString();
  if (
    !(input.startDate === null && input.endDate === null) &&
    !(
      typeof input.startDate === "string" &&
      typeof input.endDate === "string" &&
      validDate(input.startDate) &&
      validDate(input.endDate) &&
      input.startDate <= input.endDate
    )
  )
    throw new Error("Supply a confirmed ISO date range or two null dates");
  claim.startDate = input.startDate;
  claim.endDate = input.endDate;
  if (
    typeof input.file !== "string" ||
    basename(input.file) !== input.file ||
    !input.file.endsWith(".html")
  )
    throw new Error("Expected a sibling HTML capture");
  const bytes = await readFile(join(directory, input.file));
  if (sha(bytes) !== claim.sha256)
    throw new Error(
      "Organizer capture hash mismatch for " + claim.sourceItemId,
    );
  const $ = load(bytes.toString("utf8"));
  $("script,style,noscript,template").remove();
  const body = $("body");
  const originalText = compact(body.text());
  // Preserve document order when text spans several elements.
  body.find("*").before(" ").after(" ");
  claim.excerpt = compact(claim.excerpt);
  if (
    !originalText.includes(claim.excerpt) &&
    !compact(body.text()).includes(claim.excerpt)
  )
    throw new Error(
      "Organizer excerpt absent from capture for " + claim.sourceItemId,
    );
  return { claim, bytes };
}

const archivedReviewSource = `SELECT DISTINCT d.collection_id,d.page_id,d.source_url AS url,
    d.source_hash AS content_hash,d.original_start,d.original_end,d.reason
  FROM organizer_date_reviews d
  JOIN evidence_objects e ON e.content_hash=d.source_hash AND e.content_gzip IS NOT NULL
  WHERE d.run_id=$1 AND d.source_item_id=$2`;

export async function importDateReviews(
  db,
  { runId, entries, directory, apply = false },
) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 200)
    throw new Error("Expected 1–200 organizer reviews");
  const prepared = [];
  for (const entry of entries) prepared.push(await readClaim(entry, directory));
  await db.query("BEGIN");
  try {
    // Share delivery's run lock so the matched page cannot change mid-batch.
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1::uuid::text))", [
      runId,
    ]);
    const result = [];
    const batch = new Map();
    for (const { claim, bytes } of prepared) {
      // A resumed delivery can replace the current page. A repeat of an
      // existing review still refers to the capture it originally reviewed.
      let rows = (
        await db.query(
          `${archivedReviewSource} AND (d.organizer_url,d.observed_at)=($3,$4)`,
          [runId, claim.sourceItemId, claim.url, claim.observedAt],
        )
      ).rows;
      if (!rows.length)
        rows = (
          await db.query(
            `SELECT r.collection_id,p.page_id,p.url,p.content_hash,
               example->>'startDate' AS original_start,example->>'endDate' AS original_end,
               example->>'reason' AS reason
        FROM extraction_runs r JOIN run_pages p ON p.run_id=r.id
        JOIN evidence_objects e ON e.content_hash=p.content_hash AND e.content_gzip IS NOT NULL
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.result->'issues')='array' THEN p.result->'issues' ELSE '[]'::jsonb END) issue
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(issue->'examples')='array' THEN issue->'examples' ELSE '[]'::jsonb END) example
        WHERE r.id=$1 AND issue->>'code'='records_require_parse_review' AND example->>'sourceItemId'=$2
          AND example->>'reason'='end_before_start' AND EXISTS(SELECT FROM import_receipts i WHERE i.run_id=r.id)
        FOR SHARE OF r,p`,
            [runId, claim.sourceItemId],
          )
        ).rows;
      // New evidence can still refer to an archived rejection after a later
      // delivery removes the example. Require a single historical binding.
      if (!rows.length)
        rows = (
          await db.query(`${archivedReviewSource} LIMIT 2`, [
            runId,
            claim.sourceItemId,
          ])
        ).rows;
      if (rows.length !== 1)
        throw new Error(
          "Expected one saved review or archived, receipted rejection example for " +
            claim.sourceItemId,
        );
      const {
        collection_id,
        page_id,
        url,
        content_hash,
        original_start,
        original_end,
        reason,
      } = rows[0];
      const digest = sha(
        JSON.stringify([
          collection_id,
          runId,
          page_id,
          content_hash,
          original_start,
          original_end,
          claim,
        ]),
      );
      const keys = [
        runId,
        page_id,
        claim.sourceItemId,
        claim.url,
        claim.observedAt,
      ];
      const key = JSON.stringify(keys);
      const prior = batch.get(key);
      if (prior && prior !== digest)
        throw new Error(
          "Conflicting review for the same observation: " + claim.sourceItemId,
        );
      if (apply) {
        await db.query(
          `INSERT INTO evidence_objects(content_hash,byte_size,content_gzip) VALUES($1,$2,$3)
          ON CONFLICT(content_hash) DO UPDATE SET byte_size=excluded.byte_size,content_gzip=excluded.content_gzip
          WHERE evidence_objects.content_gzip IS NULL`,
          [claim.sha256, bytes.length, gzipSync(bytes)],
        );
      }
      const archived = (
        await db.query(
          "SELECT byte_size,content_gzip FROM evidence_objects WHERE content_hash=$1",
          [claim.sha256],
        )
      ).rows[0];
      if (
        (apply || archived?.content_gzip != null) &&
        (!archived?.content_gzip ||
          Number(archived.byte_size) !== bytes.length ||
          sha(gunzipSync(archived.content_gzip)) !== claim.sha256)
      )
        throw new Error(
          "Archived organizer evidence failed integrity verification",
        );
      const inserted =
        apply &&
        (
          await db.query(
            `INSERT INTO organizer_date_reviews(run_id,page_id,source_item_id,organizer_url,observed_at,
        collection_id,source_url,source_hash,original_start,original_end,reason,title,organizer_hash,excerpt,basis,reviewed_start,reviewed_end,claim_digest)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT DO NOTHING RETURNING id`,
            [
              ...keys,
              collection_id,
              url,
              content_hash,
              original_start,
              original_end,
              reason,
              claim.title,
              claim.sha256,
              claim.excerpt,
              claim.basis,
              claim.startDate,
              claim.endDate,
              digest,
            ],
          )
        ).rowCount;
      const existing = (
        await db.query(
          `SELECT id,claim_digest FROM organizer_date_reviews WHERE
        (run_id,page_id,source_item_id,organizer_url,observed_at)=($1,$2,$3,$4,$5)`,
          keys,
        )
      ).rows[0];
      if (existing && existing.claim_digest !== digest)
        throw new Error(
          "Conflicting review for the same observation: " + claim.sourceItemId,
        );
      const preview = prior ? "would_reuse" : "would_insert";
      result.push({
        sourceItemId: claim.sourceItemId,
        page: page_id,
        id: existing?.id ?? null,
        decision: claim.startDate ? "confirmed" : "unresolved",
        action: inserted ? "inserted" : existing ? "existing" : preview,
      });
      batch.set(key, digest);
    }
    await db.query(apply ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
