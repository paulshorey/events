import { readFileSync } from "node:fs";
import { badInput } from "./data.mjs";

// Keep the operator's map, venue page and city export on the same grouped
// occurrences, including the exporter’s overlap rule for conflicting dates.
const cityFeed = readFileSync(
  new URL("../../db/queries/city_occurrences.sql", import.meta.url),
  "utf8",
)
  .trim()
  .replace(/;$/, "")
  .replace(
    "(CURRENT_TIMESTAMP AT TIME ZONE city.time_zone)::date",
    "coalesce($1::date,(CURRENT_TIMESTAMP AT TIME ZONE city.time_zone)::date)",
  );

export async function reviewPlaces(db, params) {
  const run = params.get("run") || null;
  const source = params.get("source") || null,
    offset = Number(params.get("offset") || 0);
  if (
    (run && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(run)) ||
    (source && !/^url-\d{3}$/.test(source)) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 1e7
  )
    throw badInput();
  const { rows: scopes } = await db.query(
    `SELECT DISTINCT ON (r.collection_id) r.collection_id,r.id AS run_id,
 r.status,EXISTS(SELECT FROM venue_assignments a WHERE a.run_id=r.id AND a.retired_at IS NULL) AS indexed
 FROM extraction_runs r WHERE ($1::uuid IS NULL OR r.id=$1) AND EXISTS (SELECT FROM import_receipts i WHERE i.run_id=r.id)
 ORDER BY r.collection_id,r.journal_updated_at DESC,r.created_at DESC,r.id DESC`,
    [run],
  );
  if (run && !scopes.length)
    throw Object.assign(new Error("Delivered run not found"), { status: 404 });
  const ids = scopes
    .filter((s) => !source || s.collection_id === source)
    .map((s) => s.run_id);
  const { rows: summary } = await db.query(
    `SELECT outcome,count(*)::int AS claims,
  count(DISTINCT (run_id,listing_key,record_key))::int AS occurrences FROM venue_assignments
  WHERE run_id=ANY($1::uuid[]) AND retired_at IS NULL GROUP BY outcome ORDER BY outcome`,
    [ids],
  );
  const { rows } = await db.query(
    `WITH grouped AS (
 SELECT a.collection_id,a.publisher,a.run_id,a.claim->>'namespace' AS namespace,a.claim->>'nativeId' AS native_id,
 CASE WHEN a.claim->>'nativeId' IS NULL THEN (a.claim-'coordinates') END AS signature,
 a.outcome,count(DISTINCT (a.listing_key,a.record_key))::int AS occurrences,min(a.id) AS example_id,
 array_agg(DISTINCT a.claim->>'label') AS labels
 FROM venue_assignments a WHERE a.run_id=ANY($1::uuid[]) AND a.retired_at IS NULL
 AND a.outcome NOT IN ('resolved','online') GROUP BY 1,2,3,4,5,6,7
 ORDER BY occurrences DESC,a.collection_id,namespace,native_id,signature,a.outcome LIMIT 41 OFFSET $2
 ) SELECT g.*,a.claim,a.review,a.record_key,a.capture_hash,p.capture_url,ev.id AS event_id,
 ARRAY(SELECT jsonb_build_object('id',v.id,'name',v.name,'city',c.name,'parent',parent.name,
 'name_match',score.name_match,'address_match',score.address_match,'nearby_point',score.nearby_point)
 FROM catalogue_venues v JOIN catalogue_cities c ON c.id=v.city_id
 LEFT JOIN catalogue_venues parent ON parent.id=v.parent_id
 CROSS JOIN LATERAL (SELECT lower(regexp_replace(coalesce(a.claim->>'label',''),'[^[:alnum:]]+',' ','g')) AS label,
 lower(regexp_replace(v.name,'[^[:alnum:]]+',' ','g')) AS name,
 coalesce(a.claim#>>'{address,streetAddress}',a.claim#>>'{location,streetAddress}') AS address) norm
 CROSS JOIN LATERAL (SELECT length(norm.label)>=4 AND
 (strpos(norm.label,norm.name)>0 OR strpos(norm.name,norm.label)>0) AS name_match,
 lower(norm.address)=lower(v.street_address) AS address_match,
 CASE WHEN jsonb_typeof(a.claim#>'{coordinates,latitude}')='number' AND jsonb_typeof(a.claim#>'{coordinates,longitude}')='number'
 THEN abs((a.claim#>>'{coordinates,latitude}')::numeric-coalesce(v.latitude,parent.latitude))<0.001
 AND abs((a.claim#>>'{coordinates,longitude}')::numeric-coalesce(v.longitude,parent.longitude))*cos(radians(coalesce(v.latitude,parent.latitude)))<0.001
 END AS nearby_point) score
 WHERE score.name_match OR score.address_match OR score.nearby_point
 ORDER BY score.address_match DESC NULLS LAST,score.name_match DESC,score.nearby_point DESC NULLS LAST,v.name,v.id LIMIT 5) AS suggestions
 FROM grouped g JOIN venue_assignments a ON a.id=g.example_id
 LEFT JOIN LATERAL (SELECT p.capture_url FROM venue_projection_inputs p
   WHERE (p.run_id,p.listing_key,p.record_key,p.projection,p.payload_digest,p.capture_hash)
        =(a.run_id,a.listing_key,a.record_key,a.projection,a.payload_digest,a.capture_hash) LIMIT 1) p ON true
 LEFT JOIN research_events ev ON (ev.collection_id,ev.publisher,ev.listing_key,ev.record_key)=(a.collection_id,a.publisher,a.listing_key,a.record_key)
 ORDER BY g.occurrences DESC,g.collection_id,g.namespace,g.native_id,g.signature,g.outcome`,
    [ids, offset],
  );
  return {
    sources: scopes,
    filters: { source, run },
    summary,
    rows: rows.slice(0, 40),
    more: rows.length > 40,
  };
}

function dateFilter(value) {
  if (!value) return null;
  const d = new Date(value + "T12:00:00Z");
  if (
    !/^\d{4}-\d\d-\d\d$/.test(value) ||
    !Number.isFinite(+d) ||
    d.toISOString().slice(0, 10) !== value
  )
    throw badInput();
  return value;
}
function boundsFilter(value) {
  if (value === null) return null;
  const parts = value.split(",");
  const b = parts.map(Number);
  if (
    b.length !== 4 ||
    parts.some((p) => !p.trim()) ||
    b.some((v) => !Number.isFinite(v)) ||
    b[0] < -180 ||
    b[2] > 180 ||
    b[1] < -90 ||
    b[3] > 90 ||
    b[0] >= b[2] ||
    b[1] >= b[3]
  )
    throw badInput();
  return b;
}
export async function venuePage(db, view, params) {
  const venueId = view === "venue" ? params.get("venue") : null;
  const cityId = params.get("city") || "chicago-il-us",
    from = dateFilter(params.get("from"));
  const bounds = boundsFilter(params.get("bbox"));
  const { rows: cities } = await db.query(
    "SELECT id,name,to_char(coalesce($1::date,(CURRENT_TIMESTAMP AT TIME ZONE time_zone)::date),'YYYY-MM-DD') AS from_date FROM catalogue_cities ORDER BY name",
    [from],
  );
  const { rows: places } = await db.query(
    `SELECT v.*,parent.name AS parent_name,
 coalesce(v.latitude,parent.latitude) AS pin_latitude, coalesce(v.longitude,parent.longitude) AS pin_longitude,
 coalesce(v.point_precision,parent.point_precision) AS pin_precision,
 CASE WHEN v.latitude IS NOT NULL THEN 'direct' WHEN parent.latitude IS NOT NULL THEN 'parent' END AS pin_source,
 CASE WHEN v.latitude IS NOT NULL THEN coalesce(v.point_reference_url,v.reference_url) WHEN parent.latitude IS NOT NULL THEN coalesce(parent.point_reference_url,parent.reference_url) END AS pin_reference
 FROM catalogue_venues v LEFT JOIN catalogue_venues parent ON parent.id=v.parent_id AND parent.city_id=v.city_id
 WHERE CASE WHEN $1::text IS NULL THEN v.city_id=$2 ELSE v.id=$1 END ORDER BY v.name,v.id`,
    [venueId, cityId],
  );
  const city = cities.find(
    (c) => c.id === (venueId ? places[0]?.city_id : cityId),
  );
  if (!city || (view === "venue" && !venueId))
    throw Object.assign(new Error("Venue or city not found"), { status: 404 });
  const common = { cities, city, from: city.from_date };
  if (venueId) {
    const offset = Number(params.get("offset") || 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1e7)
      throw badInput();
    const { rows: events } = await db.query(
      `WITH feed AS (${cityFeed})
 SELECT count(*) OVER()::int AS total,f.venue_id,f.occurrence_key,f.title,to_char(f.sort_date,'YYYY-MM-DD') AS date,f.status,
 (SELECT jsonb_agg(jsonb_build_object('publisher',c->>'publisher','url',c->>'url','run',c->>'run','event',e.id,
 'location',c->'source_location','attendance',c->'attendance','role',c->'role','label',c->'place_label') ORDER BY c->>'publisher',c->>'record')
 FROM jsonb_array_elements(f.claims)c LEFT JOIN research_events e ON
 (e.publisher,e.collection_id,e.listing_key,e.record_key)=(c->>'publisher',c->>'collection',c->>'listing_key',c->>'record')) AS sources
 FROM feed f WHERE f.city_id=$2 AND f.venue_id=$3 ORDER BY f.sort_date,f.title,f.occurrence_key LIMIT 41 OFFSET $4`,
      [city.from_date, city.id, venueId, offset],
    );
    return {
      ...common,
      venue: places[0],
      events: events.slice(0, 40),
      total: events[0]?.total ?? 0,
      more: events.length > 40,
    };
  }
  const { rows: events } = await db.query(
    `WITH feed AS (${cityFeed}) SELECT occurrence_key,venue_id FROM feed WHERE city_id=$2`,
    [city.from_date, city.id],
  );
  const keys = new Map();
  for (const e of events) {
    if (!keys.has(e.venue_id)) keys.set(e.venue_id, new Set());
    keys.get(e.venue_id).add(JSON.stringify(e.occurrence_key));
  }
  const represented = places.filter((v) => keys.has(v.id));
  const visible = represented.filter(
    (v) =>
      v.pin_latitude != null &&
      (!bounds ||
        (v.pin_longitude >= bounds[0] &&
          v.pin_latitude >= bounds[1] &&
          v.pin_longitude <= bounds[2] &&
          v.pin_latitude <= bounds[3])),
  );
  const count = (venues) =>
    new Set(venues.flatMap((v) => [...keys.get(v.id)])).size;
  const row = (v) => ({ ...v, occurrences: keys.get(v.id).size });
  const {
    rows: [context],
  } = visible.length
    ? await db.query(
        "SELECT reference_url,footprints FROM venue_map_context WHERE city_id=$1",
        [city.id],
      )
    : { rows: [] };
  return {
    ...common,
    bounds,
    context: context ?? null,
    venues: visible.map(row),
    unmapped: represented.filter((v) => v.pin_latitude == null).map(row),
    counts: {
      cityOccurrences: count(represented),
      mappedOccurrences: count(visible),
      representedVenues: represented.length,
      direct: visible.filter((v) => v.pin_source === "direct").length,
      parent: visible.filter((v) => v.pin_source === "parent").length,
    },
  };
}
