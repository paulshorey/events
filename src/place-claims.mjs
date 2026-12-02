// Place evidence belongs to an occurrence. The singular legacy location stays
// intact for existing aliases. Only an adapter that knows the publisher's ID
// system assigns a native ID or declares ordered stops/alternative locations.
import { cleanPlaceText, locationFields } from "./event-fields.mjs";

const virtualLabel =
  /^(?:(?:online|virtual)(?: event| via zoom)?|(?:via )?zoom|by phone only|phone only|webinar)$/i;
const withheldLabel =
  /\b(?:tba|tbd|to be (?:announced|determined)|(?:sign|log) in to (?:view|download)|(?:location|address) (?:shared|sent|provided|announced) (?:after|upon)|communicated to registered)\b/i;
const siteRoles = new Set(["site", "stop", "alternative", "away"]);
const stableId = (value) =>
  (Number.isSafeInteger(value) && value > 0) ||
  (typeof value === "string" && /^[1-9]\d*$/.test(value))
    ? String(value)
    : null;

function publicUrl(value, base) {
  if (typeof value !== "string" || !value.trim()) return null;
  const url = URL.parse(value, base);
  return url &&
    ["https:", "http:"].includes(url.protocol) &&
    !url.username &&
    !url.password
    ? url.href
    : null;
}

function emptyClaim(attendance, role, label = null) {
  return { namespace: null, nativeId: null, label, attendance, role };
}

function physicalClaim(location, point, attendance, role, label) {
  const claim = emptyClaim(attendance, role, label);
  if (location) {
    claim.location = location;
    const address = Object.fromEntries(
      ["streetAddress", "locality", "region", "country", "postalCode"]
        .filter((k) => location[k])
        .map((k) => [k, location[k]]),
    );
    if (Object.keys(address).length) claim.address = address;
  }
  if (point) claim.coordinates = point;
  return claim;
}

export function claimsFromLocations(
  input,
  point,
  { attendanceMode, base, placeRole } = {},
) {
  const mode =
    typeof attendanceMode === "string"
      ? attendanceMode.split(/[\/#]/).at(-1)
      : null;
  const online = mode === "OnlineEventAttendanceMode",
    mixed = mode === "MixedEventAttendanceMode";
  const places = Array.isArray(input) ? input : [input];
  const isVirtual = (p) =>
    [p?.["@type"]]
      .flat()
      .some(
        (t) =>
          typeof t === "string" &&
          t.split(/[\/#]/).at(-1) === "VirtualLocation",
      );
  const includesVirtual = places.some(isVirtual);
  const physicalCount = places.filter((p) => p && !isVirtual(p)).length;
  const hybrid = mixed || (includesVirtual && physicalCount > 0 && !online);
  const claims = [];
  for (const place of places) {
    if (!place) continue;
    const role = siteRoles.has(place.role)
      ? place.role
      : siteRoles.has(placeRole)
        ? placeRole
        : "site";
    if (isVirtual(place)) {
      const label = cleanPlaceText(place.name) ?? null;
      claims.push(emptyClaim(hybrid ? "hybrid" : "online", "virtual", label));
      continue;
    }
    const { location, geoCoordinates } = locationFields(
      place,
      physicalCount === 1 ? point : null,
    );
    const label =
      location?.venue ??
      location?.formattedAddress ??
      location?.streetAddress ??
      location?.locality ??
      null;
    if (!location && !geoCoordinates) continue;
    if (online || virtualLabel.test(label ?? "")) {
      claims.push(emptyClaim(hybrid ? "hybrid" : "online", "virtual", label));
      continue;
    }
    if (withheldLabel.test(label ?? "")) {
      claims.push(emptyClaim("withheld", role, label));
      continue;
    }
    const claim = physicalClaim(
      location,
      geoCoordinates,
      hybrid ? "hybrid" : "physical",
      role,
      label,
    );
    const url = publicUrl(place.url, base);
    if (url) claim.url = url;
    if (typeof place.room === "string") claim.room = cleanPlaceText(place.room);
    if (typeof place.building === "string")
      claim.building = cleanPlaceText(place.building);
    claims.push(claim);
  }
  if ((mixed || online) && !claims.some((c) => c.role === "virtual"))
    claims.push(emptyClaim(mixed ? "hybrid" : "online", "virtual"));
  if (!claims.length) {
    const { geoCoordinates } = locationFields(null, point);
    claims.push(
      geoCoordinates
        ? physicalClaim(null, geoCoordinates, "unknown", "site", null)
        : emptyClaim("unknown", "site"),
    );
  }
  return claims;
}

export function liveWhalePlaceClaims(row, namespace, role = "site") {
  const name = cleanPlaceText(row.location_title);
  const wording = cleanPlaceText(row.location);
  const label = name ?? wording;
  const id = stableId(row.location_id);
  const online = /^online only$/i.test(row.online_type ?? "");
  const hybrid = /^hybrid$/i.test(row.online_type ?? "");
  const unclassifiedOnline = !!row.is_online && !online && !hybrid;
  const virtual = virtualLabel.test(label ?? "");
  const withheld = withheldLabel.test(
    [name, wording].filter(Boolean).join(" "),
  );
  let claim;
  if (online || virtual) {
    claim = emptyClaim(
      hybrid ? "hybrid" : "online",
      "virtual",
      label ?? cleanPlaceText(row.online_type),
    );
  } else if (unclassifiedOnline) {
    claim = emptyClaim("unknown", role, label);
  } else if (withheld) {
    claim = emptyClaim("withheld", role, label);
  } else if (label) {
    const { location, geoCoordinates } = locationFields({
      venue: name,
      formattedAddress: wording,
      latitude: row.location_latitude,
      longitude: row.location_longitude,
      basis: "public LiveWhale location fields",
    });
    claim = physicalClaim(
      location,
      geoCoordinates,
      hybrid ? "hybrid" : "physical",
      role,
      label,
    );
  } else if (hybrid && !id) {
    claim = emptyClaim("hybrid", "virtual", null);
  } else {
    claim = emptyClaim("unknown", "site", null);
  }
  claim.namespace = namespace;
  claim.nativeId = id;
  return hybrid && claim.role !== "virtual"
    ? [claim, emptyClaim("hybrid", "virtual")]
    : [claim];
}

export function chicagoPlaceClaims(row) {
  return liveWhalePlaceClaims(row, "livewhale:events.uchicago.edu");
}
