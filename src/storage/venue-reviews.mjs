import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { parseLiveWhaleWindow } from "../adapters/livewhale.mjs";
import { chicagoPlaceClaims, tribePlaceClaims } from "../place-claims.mjs";

const digest = (body) => createHash("sha256").update(body).digest("hex");
const chicagoDirectory =
  "https://api.mapme.com/api/stories/aggregated/uchicago-directory";

const UNSCOPED_PLACE_CLAIMS_SQL = `NOT EXISTS (
  SELECT 1
  FROM jsonb_array_elements(coalesce(NULLIF(o.payload->'placeClaims','null'::jsonb),'[]'::jsonb)) cl
  WHERE cl->>'namespace' IS NOT NULL
)`;

// Single eligibility predicate shared by replayVenueRun and replayableLatestRuns.
const TEC_REPLAY_CONFIG_SQL = `c.config->>'adapter'='tribe'
  AND nullif(c.config->>'apiEndpoint','') IS NOT NULL
  AND nullif(c.config->>'apiFormat','') IS NULL
  AND nullif(c.config->>'sourceKey','') IS NOT NULL`;

// The caller owns the transaction. Verify all bytes before applying reviews.
export async function applyVenueReviews(db, file) {
  const bytes = await readFile(file),
    doc = JSON.parse(bytes),
    revision = digest(bytes);
  const refs = new Map();
  for (const ref of doc.references) {
    const hash = ref.hash;
    const gzip = await readFile(new URL(ref.path, file));
    const raw = gunzipSync(gzip);
    if (digest(raw) !== hash)
      throw new Error("Venue reference checksum mismatch: " + ref.path);
    refs.set(hash, { ...ref, gzip, raw });
  }
  for (const m of doc.mappings) {
    if (
      Object.hasOwn(m, "sourceStreets") &&
      (!Array.isArray(m.sourceStreets) ||
        !m.sourceStreets.length ||
        m.sourceStreets.some((s) => typeof s !== "string" || !s.trim()))
    )
      throw new Error("Invalid sourceStreets venue review: " + m.nativeId);
    if (!Object.hasOwn(m, "matchContext")) continue;
    if (
      !m.matchContext ||
      typeof m.matchContext !== "object" ||
      Array.isArray(m.matchContext) ||
      Object.keys(m.matchContext).some((key) => key !== "occurrences") ||
      (Object.hasOwn(m.matchContext, "occurrences") &&
        !Array.isArray(m.matchContext.occurrences))
    )
      throw new Error("Invalid contextual venue review: " + m.nativeId);
    if (
      !Array.isArray(m.sourceAddresses) ||
      !m.sourceAddresses.length ||
      m.sourceAddresses.some((s) => typeof s !== "string" || !s.trim())
    )
      throw new Error(
        "Contextual venue review needs source location text: " + m.nativeId,
      );
    for (const o of m.matchContext.occurrences ?? []) {
      if (
        !o ||
        [o.recordKey, o.listingKey, o.title, o.url, o.referenceUrl].some(
          (s) => typeof s !== "string" || !s.trim(),
        ) ||
        refs.get(o.evidenceHash)?.url !== o.referenceUrl
      )
        throw new Error(
          "Unverified occurrence-specific venue review: " + m.nativeId,
        );
    }
  }
  await db.query(
    "SELECT pg_advisory_xact_lock(hashtext('events.venue-reviews'))",
  );
  const scopes = new Set(
    doc.mappings.concat(doc.aliases ?? []).map((x) => x.collectionId),
  );
  const old = await db.query(
    `SELECT collection_id FROM venue_native_reviews
     UNION SELECT collection_id FROM venue_alias_reviews
     UNION SELECT collection_id FROM catalogue_venue_aliases WHERE review_revision IS NOT NULL`,
  );
  for (const s of old.rows) scopes.add(s.collection_id);
  await db.query(
    "INSERT INTO venue_review_revisions VALUES ($1,$2,now()) ON CONFLICT DO NOTHING",
    [revision, doc],
  );
  for (const ref of refs.values()) {
    await db.query(
      `INSERT INTO evidence_objects(content_hash,byte_size,content_gzip) VALUES ($1,$2,$3)
   ON CONFLICT(content_hash) DO UPDATE SET content_gzip=coalesce(evidence_objects.content_gzip,excluded.content_gzip)`,
      [ref.hash, ref.raw.length, ref.gzip],
    );
  }
  for (const city of doc.cities ?? [])
    await db.query(
      `INSERT INTO catalogue_cities(id,name,region,country,time_zone) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(id) DO UPDATE SET (name,region,country,time_zone) =
       (excluded.name,excluded.region,excluded.country,excluded.time_zone)`,
      [city.id, city.name, city.region, city.country, city.timeZone],
    );
  for (const v of [...doc.venues].sort(
    (a, b) => Number(!!a.parentId) - Number(!!b.parentId),
  )) {
    if (
      !refs.has(v.evidenceHash) ||
      (v.latitude != null && !refs.has(v.pointEvidenceHash ?? v.evidenceHash))
    )
      throw new Error("Uncaptured venue reference: " + v.id);
    await db.query(
      `INSERT INTO catalogue_venues(id,city_id,name,street_address,reference_url,parent_id,venue_type,latitude,longitude,point_precision,verified_at,evidence_hash,point_reference_url,point_evidence_hash,address_note)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
   ON CONFLICT(id) DO UPDATE SET (city_id,name,street_address,reference_url,parent_id,venue_type,latitude,longitude,point_precision,verified_at,evidence_hash,point_reference_url,point_evidence_hash,address_note)=
   (excluded.city_id,excluded.name,excluded.street_address,excluded.reference_url,excluded.parent_id,excluded.venue_type,excluded.latitude,excluded.longitude,excluded.point_precision,excluded.verified_at,excluded.evidence_hash,excluded.point_reference_url,excluded.point_evidence_hash,excluded.address_note)`,
      [
        v.id,
        v.cityId,
        v.name,
        v.streetAddress,
        v.referenceUrl,
        v.parentId,
        v.type,
        v.latitude,
        v.longitude,
        v.precision,
        v.verifiedAt,
        v.evidenceHash,
        v.latitude == null ? null : (v.pointReferenceUrl ?? v.referenceUrl),
        v.latitude == null ? null : (v.pointEvidenceHash ?? v.evidenceHash),
        v.addressNote ?? null,
      ],
    );
  }
  // Replacing the reviewed set also withdraws decisions removed from its document.
  // Hand-reviewed pre-pilot aliases are owned by their original migrations.
  await db.query("DELETE FROM venue_native_reviews");
  await db.query("DELETE FROM venue_alias_reviews");
  await db.query(
    "DELETE FROM catalogue_venue_aliases WHERE review_revision IS NOT NULL",
  );
  for (const m of doc.mappings)
    await db.query(
      `INSERT INTO venue_native_reviews(collection_id,publisher,namespace,native_id,label,decision,venue_id,revision,details,match_context)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        m.collectionId,
        m.publisher,
        m.namespace,
        m.nativeId,
        m.label,
        m.decision,
        m.venueId,
        revision,
        m,
        m.matchContext ?? null,
      ],
    );
  for (const a of doc.aliases ?? [])
    await db.query("INSERT INTO venue_alias_reviews VALUES($1,$2,$3,$4,$5)", [
      a.collectionId,
      a.publisher,
      a.signature,
      revision,
      a,
    ]);
  for (const a of doc.aliases ?? [])
    if (a.decision === "accepted")
      await db.query(
        "INSERT INTO catalogue_venue_aliases VALUES($1,$2,$3,$4,$5)",
        [a.collectionId, a.publisher, a.signature, a.venueId, revision],
      );
  // This review owns the Chicago directory layer and can withdraw it.
  const directory = [...refs.values()].find(
    (ref) => ref.url === chicagoDirectory,
  );
  if (directory) {
    const shapes = JSON.parse(directory.raw).scene?.geofeatures;
    if (!shapes) throw new Error("Chicago directory has no map features");
    const polygons = Object.values(shapes)
      .flatMap((g) => (g.drawFeatures?.features ?? []).map((f) => f.geometry))
      .filter((g) => g?.type === "Polygon" || g?.type === "MultiPolygon");
    await db.query(
      `INSERT INTO venue_map_context VALUES('chicago-il-us',$1,$2,$3) ON CONFLICT(city_id) DO UPDATE
   SET (reference_url,evidence_hash,footprints)=(excluded.reference_url,excluded.evidence_hash,excluded.footprints)`,
      [directory.url, directory.hash, JSON.stringify(polygons)],
    );
  } else
    await db.query(
      "DELETE FROM venue_map_context WHERE city_id='chicago-il-us'",
    );
  const runs = await db.query(
    `SELECT DISTINCT run_id FROM venue_assignments WHERE collection_id=ANY($1::text[])
 UNION SELECT id FROM venue_catalogue_snapshots WHERE collection_id=ANY($1::text[])
 UNION SELECT id FROM (SELECT DISTINCT ON (r.collection_id) r.id FROM extraction_runs r WHERE r.collection_id=ANY($1::text[])
 AND EXISTS(SELECT FROM import_receipts i WHERE i.run_id=r.id) ORDER BY r.collection_id,r.journal_updated_at DESC,r.created_at DESC,r.id DESC) latest ORDER BY 1`,
    [[...scopes]],
  );
  for (const { run_id } of runs.rows)
    await db.query("SELECT resolve_venue_run($1)", [run_id]);
  return {
    revision,
    references: refs.size,
    venues: doc.venues.length,
    mappings: doc.mappings.length,
    runs: runs.rowCount,
  };
}

export async function replayVenueRun(db, id) {
  await db.query(
    "SELECT pg_advisory_xact_lock_shared(hashtext('events.venue-reviews'))",
  );
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1::uuid::text))", [
    id,
  ]);
  const {
    rows: [r],
  } = await db.query(
    `SELECT r.collection_id,c.config,c.config->>'sourceKey' AS publisher,r.options->>'asOf' AS as_of,
  (${TEC_REPLAY_CONFIG_SQL}) AS is_tec FROM extraction_runs r
 JOIN collection_revisions c ON (c.collection_id,c.revision)=(r.collection_id,r.config_revision)
 WHERE r.id=$1 AND EXISTS(SELECT FROM import_receipts i WHERE i.run_id=r.id)`,
    [id],
  );
  if (!r) throw new Error("A delivered run is required");
  let restored = 0;
  const chicago =
    r.collection_id === "url-096" && r.publisher === "events.uchicago.edu";
  const denver =
    r.collection_id === "url-101" &&
    r.publisher === "calendar.du.edu" &&
    r.config.apiEndpoint;
  const tec = !!r.is_tec;
  if (chicago || denver || tec) {
    const obs = (
      await db.query(
        `SELECT DISTINCT o.record_key,o.payload->'evidence' AS evidence,p.content_hash,
  coalesce(p.result#>>'{acquisition,url}',p.url) AS url FROM source_observations o
  JOIN run_pages p ON (p.run_id,p.page_id)=(o.run_id,o.page_id)
  JOIN venue_projection_inputs vpi ON (vpi.run_id,vpi.listing_key)=(o.run_id,o.record_key)
  WHERE o.run_id=$1
    AND (vpi.projection='listing' OR ($2::boolean AND vpi.capture_hash=p.content_hash))
    AND (NOT $2::boolean OR p.kind='api')
    AND (NOT (o.payload ? 'placeClaims') OR ($2::boolean AND ${UNSCOPED_PLACE_CLAIMS_SQL}))`,
        [id, tec],
      )
    ).rows;
    const hashes = [...new Set(obs.map((o) => o.content_hash))];
    if (hashes.length) {
      const captures = new Map();
      for (const p of (
        await db.query(
          "SELECT content_hash,content_gzip FROM evidence_objects WHERE content_hash=ANY($1::text[])",
          [hashes],
        )
      ).rows) {
        if (!p.content_gzip)
          throw new Error("Missing frozen venue capture " + p.content_hash);
        const raw = gunzipSync(p.content_gzip);
        if (digest(raw) !== p.content_hash)
          throw new Error("Frozen venue capture checksum mismatch");
        captures.set(p.content_hash, raw.toString("utf8"));
      }
      const pages = new Map();
      for (const o of obs) {
        const page = JSON.stringify([o.content_hash, o.url]);
        if (pages.has(page)) continue;
        const body = captures.get(o.content_hash);
        if (body === undefined)
          throw new Error("Missing frozen venue capture " + o.content_hash);
        if (tec) {
          const parsed = JSON.parse(body);
          if (!parsed || !Array.isArray(parsed.events))
            throw new Error("Invalid frozen TEC capture " + o.content_hash);
          const map = new Map();
          for (const event of parsed.events) {
            const path = `$.events[id=${event.id}]`;
            if (map.has(path))
              throw new Error(
                "Ambiguous duplicate TEC event ID in frozen capture: " +
                  event.id,
              );
            map.set(path, {
              key: String(event.id),
              claims: tribePlaceClaims(event.venue, `tec:${r.publisher}`),
            });
          }
          pages.set(page, map);
        } else {
          const records = denver
            ? parseLiveWhaleWindow(body, o.url, {
                ...r.config,
                asOf: r.as_of,
              }).records.map((e) => [
                e.evidence.jsonPath,
                { key: e.sourceRecordId, claims: e.placeClaims },
              ])
            : JSON.parse(body).data.map((row, index) => [
                "data[" + index + "]",
                {
                  key: row.id + "|" + row.date_iso,
                  claims: chicagoPlaceClaims(row),
                },
              ]);
          pages.set(page, new Map(records));
        }
      }
      const rows = obs.map((o) => {
        const page = JSON.stringify([o.content_hash, o.url]);
        const row = pages.get(page)?.get(o.evidence?.jsonPath);
        if (
          !row ||
          o.url !== o.evidence.url ||
          o.content_hash !== o.evidence.contentHash ||
          row.key !== o.record_key
        )
          throw new Error(
            "Frozen occurrence cannot be verified: " + o.record_key,
          );
        return {
          listing_key: o.record_key,
          capture_hash: o.content_hash,
          claims: row.claims,
        };
      });
      await db.query(
        `INSERT INTO venue_replay_claims SELECT $1,t.* FROM jsonb_to_recordset($2) AS t(listing_key text,capture_hash text,claims jsonb)
    ON CONFLICT(run_id,listing_key,capture_hash) DO UPDATE SET claims=excluded.claims WHERE venue_replay_claims.claims<>excluded.claims`,
        [id, JSON.stringify(rows)],
      );
      restored = rows.length;
    }
  }
  await db.query("SELECT resolve_venue_run($1)", [id]);
  const counts = (
    await db.query(
      `SELECT outcome,count(*)::int AS claims,count(DISTINCT (listing_key,record_key))::int AS occurrences
 FROM venue_assignments WHERE run_id=$1 AND retired_at IS NULL GROUP BY outcome ORDER BY outcome`,
      [id],
    )
  ).rows;
  return { run: id, restored, counts };
}

export async function replayableLatestRuns(db) {
  return (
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
        JOIN venue_projection_inputs vpi ON (vpi.run_id,vpi.listing_key)=(o.run_id,o.record_key)
        WHERE r.id=latest.id
          AND ${TEC_REPLAY_CONFIG_SQL}
          AND p.kind='api'
          AND (vpi.projection='listing' OR vpi.capture_hash=p.content_hash)
          AND (NOT (o.payload ? 'placeClaims') OR ${UNSCOPED_PLACE_CLAIMS_SQL})
          AND NOT EXISTS (
            SELECT 1 FROM venue_replay_claims b
            WHERE (b.run_id,b.listing_key,b.capture_hash)=(r.id,o.record_key,p.content_hash)
          )
      )
    )
  ORDER BY id`)
  ).rows.map((r) => r.id);
}

// Replay each independent candidate in its own transaction so one missing or
// ambiguous capture does not block later candidates in the same batch.
export async function runLatestVenueReplay(db) {
  const ids = await replayableLatestRuns(db);
  const reports = [],
    failures = [];
  for (const id of ids) {
    await db.query("BEGIN");
    try {
      const report = await replayVenueRun(db, id);
      await db.query("COMMIT");
      reports.push(report);
    } catch (error) {
      await db.query("ROLLBACK");
      failures.push({ run: id, error: error.message });
    }
  }
  return { reports, failures };
}
