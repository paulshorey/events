import pg from "pg";
import { registry } from "../registry.mjs";
import { clientConfig, eventsDatabaseUrl } from "../storage/postgres.mjs";
import { targetId } from "../storage/outbox.mjs";

export const DEV_TARGET = "fb2bfe974d6dd818";
export function devPool() {
  const url = eventsDatabaseUrl({ local: true });
  if (targetId(url) !== DEV_TARGET)
    throw new Error("Unexpected research database");
  const pool = new pg.Pool({
    ...clientConfig(url),
    max: 4,
    idleTimeoutMillis: 10000,
    application_name: "events-private-dashboard",
    statement_timeout: 15000,
    options: "-c default_transaction_read_only=on",
  });
  pool.on("error", () => console.error("Research database connection lost"));
  return pool;
}

export const badInput = () =>
  Object.assign(new Error("Invalid filter or page"), { status: 400 });
const pageSize = 40;
function page(rows) {
  return { rows: rows.slice(0, pageSize), more: rows.length > pageSize };
}
// Compare accepted listing identities only for a source which anchors its baseline
// to one day. Preserve both sides of an unstable publisher sort.
async function compareSameDay(db, runId) {
  const { rows } = await db.query(
    `WITH anchor AS (
    SELECT * FROM extraction_runs WHERE id=$1
  ), prior AS (
    SELECT r.id FROM extraction_runs r JOIN anchor a ON r.collection_id=a.collection_id
    WHERE (r.created_at,r.id)<(a.created_at,a.id) AND r.result->'scope'=a.result->'scope'
      AND r.options->>'probe'='false' AND r.result#>>'{enumeration,terminal}'='true'
      AND r.result->>'pendingPages'='0' AND r.result->>'failedPages'='0'
      AND EXISTS(SELECT FROM import_receipts i WHERE i.run_id=r.id)
    ORDER BY r.created_at DESC,r.id DESC LIMIT 1
  ), earlier AS (
    SELECT record_key,title FROM source_observations WHERE run_id=(SELECT id FROM prior)
  ), current_rows AS (
    SELECT record_key,title FROM source_observations WHERE run_id=$1
  ), membership AS (
    SELECT record_key,coalesce(c.title,e.title) AS title,
           e.record_key IS NOT NULL AS earlier_seen,c.record_key IS NOT NULL AS current_seen
    FROM earlier e FULL JOIN current_rows c USING(record_key)
  )
  SELECT prior.id AS previous_run,
    (SELECT count(*)::int FROM membership WHERE earlier_seen AND current_seen) AS shared,
    (SELECT count(*)::int FROM membership WHERE NOT earlier_seen) AS current_only,
    (SELECT count(*)::int FROM membership WHERE NOT current_seen) AS previous_only,
    ARRAY(SELECT jsonb_build_object('recordKey',record_key,'title',title) FROM membership
          WHERE NOT earlier_seen ORDER BY record_key LIMIT 20) AS current_examples,
    ARRAY(SELECT jsonb_build_object('recordKey',record_key,'title',title) FROM membership
          WHERE NOT current_seen ORDER BY record_key LIMIT 20) AS previous_examples
  FROM prior`,
    [runId],
  );
  return rows[0] ?? null;
}
export async function queryResearch(db, route, params) {
  const source = params.get("source") || null,
    search = params.get("q") || "";
  const offset = Number(params.get("offset") || 0);
  if (
    (source && !/^url-\d{3}$/.test(source)) ||
    search.length > 200 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 10000000
  )
    throw badInput();
  const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
  if (route === "sources") {
    const [registered, latest] = await Promise.all([
      registry(),
      rows(`SELECT DISTINCT ON (collection_id)
      collection_id,id,status,journal_updated_at AS updated,coalesce(error->>'code',result->>'stopReason') AS reason
      FROM extraction_runs ORDER BY collection_id,journal_updated_at DESC,created_at DESC,id DESC`),
    ]);
    const byId = new Map(latest.map((r) => [r.collection_id, r]));
    return registered.map(({ id, sourceKey, group }) => ({
      id,
      publisher: sourceKey,
      group,
      latest: byId.get(id) ?? null,
    }));
  }
  if (route === "events") {
    const after = params.get("after"),
      key = params.get("key");
    if (
      (after === null) !== (key === null) ||
      (after !== null &&
        (!/^\d{4}-\d\d-\d\d[ T][\d:.+-]+Z?$/.test(after) ||
          !Number.isFinite(Date.parse(after)) ||
          !/^\d{1,18}$/.test(key)))
    )
      throw badInput();
    return page(
      await rows(
        `SELECT id,collection_id,publisher,title,event_date,venue,to_char(first_ingested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS first_seen,
      first_ingested_at>=now()-interval '24 hours' AS recent,run_id,observed_at FROM research_events
      WHERE ($1::text IS NULL OR collection_id=$1)
        AND ($2='' OR strpos(lower(coalesce(title,'')),lower($2))>0)
        AND (NOT $3 OR first_ingested_at>=now()-interval '24 hours')
        AND ($4::timestamptz IS NULL OR (first_ingested_at,id)<($4,$5::bigint))
      ORDER BY first_ingested_at DESC,id DESC LIMIT $6`,
        [
          source,
          search,
          params.get("recent") === "1",
          after,
          key,
          pageSize + 1,
        ],
      ),
    );
  }
  if (route.startsWith("events/")) {
    const id = route.slice(7);
    if (!/^\d{1,18}$/.test(id)) throw badInput();
    const [event] = await rows(
      "SELECT id,publisher,collection_id,listing_key,record_key,first_ingested_at,observed_at,run_id,title FROM research_events WHERE id=$1",
      [id],
    );
    if (!event)
      throw Object.assign(new Error("Event not found"), { status: 404 });
    event.places = await rows(
      `SELECT a.outcome,a.claim,a.venue_id,v.name,v.city_id,a.capture_hash,
      a.review#>>'{details,basis}' AS match_basis,
      coalesce(proof.item->>'referenceUrl',a.review#>>'{details,referenceUrl}') AS match_reference,
      coalesce(proof.item->>'evidenceHash',a.review#>>'{details,evidenceHash}') AS match_reference_hash
      FROM venue_assignments a
      LEFT JOIN LATERAL (SELECT item FROM jsonb_array_elements(a.review#>'{details,matchContext,occurrences}') item
       WHERE item->>'recordKey'=a.record_key AND item->>'listingKey'=a.listing_key AND a.outcome='resolved' LIMIT 1) proof ON true
      LEFT JOIN catalogue_venues v ON v.id=a.venue_id WHERE (a.run_id,a.listing_key,a.record_key)=($1,$2,$3)
      AND a.retired_at IS NULL ORDER BY a.ordinal`,
      [event.run_id, event.listing_key, event.record_key],
    );
    const history = await rows(
      `SELECT p.run_id AS id,p.run_created_at AS created_at,r.status,p.projection,
      jsonb_strip_nulls(jsonb_build_object('Title',p.payload->'title','Starts',p.payload->'startDate','Ends',p.payload->'endDate',
        'Local start',p.payload->'startLocal','Local end',p.payload->'endLocal','Time zone',p.payload->'timeZone',
        'Venue',p.payload#>'{location,venue}','Address',p.payload#>'{location,formattedAddress}','Locality',p.payload#>'{location,locality}',
        'URL',p.payload->'url','Warnings',p.payload->'warnings')) AS facts
      FROM research_run_records p JOIN extraction_runs r ON r.id=p.run_id
      WHERE p.collection_id=$1 AND p.publisher=$2 AND p.listing_key=$3 AND p.record_key=$4
      ORDER BY p.observed_at DESC,p.run_created_at DESC,p.run_id DESC LIMIT $5 OFFSET $6`,
      [
        event.collection_id,
        event.publisher,
        event.listing_key,
        event.record_key,
        pageSize + 1,
        offset,
      ],
    );
    return { event, history: page(history), prior: history[pageSize]?.facts };
  }
  if (route === "runs") {
    return page(
      await rows(
        `SELECT id,collection_id,status,options->>'probe' AS probe,journal_updated_at AS updated,
      coalesce(error->>'code',result->>'stopReason') AS reason,result->>'observedRecords' AS observations
      FROM extraction_runs WHERE ($1::text IS NULL OR collection_id=$1) AND ($2 OR status<>'complete')
      ORDER BY journal_updated_at DESC,created_at DESC,id DESC LIMIT $3 OFFSET $4`,
        [source, params.get("all") === "1", pageSize + 1, offset],
      ),
    );
  }
  if (route.startsWith("runs/")) {
    const id = route.slice(5);
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
      throw badInput();
    const [run] = await rows(
      `SELECT r.id,r.collection_id,r.status,r.config_revision,r.build_id,r.created_at,r.journal_updated_at,
      (SELECT c.config->>'baselineWindow' FROM collection_revisions c WHERE c.collection_id=r.collection_id AND c.revision=r.config_revision) AS baseline_window,
      r.requests,r.first_delivered_at,r.last_delivered_at,r.origin->>'journal' AS journal,r.error->>'code' AS code,r.error#>>'{capture,hash}' AS capture_hash,
      left(r.error->>'message',800) AS message,r.result->>'stopReason' AS reason,r.result->>'observedRecords' AS observations,
      (SELECT count(*) FROM source_observations WHERE run_id=r.id) AS saved_listings,
      r.result->'recordAccounting' AS record_accounting,r.result->'scope' AS scope, r.result->'observedSourceItems' AS distinct_items,
      (SELECT issue FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'issues')='array' THEN r.result->'issues' ELSE '[]'::jsonb END) issue WHERE issue->>'code'='duplicate_source_item_identity' LIMIT 1) AS duplicate_issue,
      r.result->'quality'->'metrics' AS quality_metrics,r.result#>'{quality,failures}' AS quality_failures,r.result->'expectedTotal' AS expected_total,
      r.result->'pagesDone' AS pages_done,r.result->'pendingPages' AS pages_pending,r.result->'failedPages' AS pages_failed,
      r.result->'enumeration' AS enumeration,r.result->'quality'->>'status' AS quality,r.options->>'probe' AS probe,
      (SELECT jsonb_agg(i) FROM (SELECT DISTINCT issue->>'code' AS i FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(r.result->'issues')='array' THEN r.result->'issues' ELSE '[]'::jsonb END
      ) issue WHERE issue->>'code' IS NOT NULL ORDER BY i LIMIT 40) q) AS issue_codes,
      (SELECT count(*) FROM import_receipts WHERE run_id=r.id) AS receipts
      FROM extraction_runs r WHERE r.id=$1`,
      [id],
    );
    if (!run) throw Object.assign(new Error("Run not found"), { status: 404 });
    const [attempts, pages, review, membership] = await Promise.all([
      rows(
        `SELECT number,started_at,finished_at,outcome,error->>'code' AS error
      FROM extraction_attempts WHERE run_id=$1 ORDER BY number DESC LIMIT 30`,
        [id],
      ),
      rows(
        `SELECT page_id,kind,state,tries,url,error->>'code' AS code,left(error->>'message',800) AS message,
        result->'issues' AS issues,result->'excluded' AS exclusions,result->>'rejected' AS rejected,content_hash,error_capture_hash,
        organizer_reviews,
        (SELECT content_gzip IS NOT NULL FROM evidence_objects WHERE content_hash=p.content_hash) AS page_archived,
        (SELECT content_gzip IS NOT NULL FROM evidence_objects WHERE content_hash=p.error_capture_hash) AS error_archived
        FROM run_pages p LEFT JOIN LATERAL (
          SELECT jsonb_agg(to_jsonb(d) ORDER BY d.observed_at DESC,d.id DESC) AS organizer_reviews FROM (
            SELECT id,source_item_id,title,source_hash,original_start,original_end,reviewed_start,reviewed_end,
                   organizer_url,organizer_hash,observed_at,recorded_at,excerpt,basis
            FROM organizer_date_reviews WHERE run_id=p.run_id AND page_id=p.page_id
          ) d
        ) reviews ON true
        WHERE run_id=$1 AND (organizer_reviews IS NOT NULL OR state='failed' OR error IS NOT NULL OR error_capture_hash IS NOT NULL
          OR (jsonb_typeof(result->'excluded') IN ('array','object') AND result->'excluded' NOT IN ('[]'::jsonb,'{}'::jsonb))
          OR coalesce(result->'issues','[]'::jsonb)<>'[]'::jsonb OR coalesce(result->>'rejected','0')<>'0')
        ORDER BY (state='failed') DESC,page_id LIMIT $2 OFFSET $3`,
        [id, pageSize + 1, offset],
      ),
      rows(
        `SELECT e.id AS event_id,p.payload->>'title' AS title,p.payload#>'{fieldQuality,issues}' AS issues
        FROM research_run_records p LEFT JOIN research_events e
          ON (e.collection_id,e.publisher,e.listing_key,e.record_key)=(p.collection_id,p.publisher,p.listing_key,p.record_key)
        WHERE p.run_id=$1 AND p.payload#>>'{fieldQuality,needsReview}'='true'
        ORDER BY p.listing_key,p.record_key LIMIT 20`,
        [id],
      ),
      run.baseline_window === "same-as-of" &&
      run.probe === "false" &&
      run.enumeration?.terminal &&
      run.pages_pending === 0 &&
      run.pages_failed === 0
        ? compareSameDay(db, id)
        : null,
    ]);
    return { run, attempts, pages: page(pages), review, membership };
  }
  throw Object.assign(new Error("Not found"), { status: 404 });
}
