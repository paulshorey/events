// Place evidence belongs to an occurrence. The singular legacy location stays
// intact for existing aliases. Only an adapter that knows the publisher's ID
// system assigns a native ID or declares ordered stops/alternative locations.
import { cleanPlaceText, locationFields } from "./event-fields.mjs";

const virtualLabel =
  /^(?:(?:online|virtual)(?: event| via zoom)?|(?:via )?zoom|by phone only|phone only|webinar|virtual visit bit\.ly\/bplwestend)$/i;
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

const virtualMeetingHosts =
  /(?:^|\.)(?:meet\.google\.com|zoom\.us|zoomgov\.com|teams\.microsoft\.com|webex\.com)$/i;
const bostonEventNoun =
  "(?:workshop|meeting|event|session|class|webinar|clinic|forum|hearing|briefing|orientation|program|office\\s+hours)";
const bostonAttendanceVerb =
  "(?:join(?:\\s+us\\s+for)?|attend|sign\\s+up\\s+for|register\\s+for|holds?|hosts?|offers?)";
const bostonEventClauseBoundary =
  "(?=$|[.,;!?]|\\s+(?:via|on|for|about|with|to|just|every)\\b)";
const bostonOnlineOnlyBoundary =
  "(?=$|[.,;!?]|\\s+(?:via|on)\\s+(?:zoom|google\\s+meet|microsoft\\s+teams|teams|webex|phone)\\b)";
const bostonVirtualEvent = new RegExp(
  `\\b${bostonAttendanceVerb}\\s+(?:(?:a|an|this|the|our|weekly|monthly)\\s+)?virtual\\s+(?:[a-z]+\\s+){0,2}${bostonEventNoun}${bostonEventClauseBoundary}`,
  "i",
);
const bostonOnlineOnlyEvent = new RegExp(
  `(?:\\b(?:this|the)\\s+${bostonEventNoun}\\s+(?:is|will\\s+be)\\s+(?:(?:held|offered|hosted|conducted)\\s+)?(?:online[- ]only|virtual[- ]only|(?:virtually|online)\\s+only|exclusively\\s+(?:online|virtually))${bostonOnlineOnlyBoundary}|\\b${bostonAttendanceVerb}\\s+(?:(?:a|an|this|the|our)\\s+)?(?:online[- ]only|virtual[- ]only)\\s+(?:[a-z]+\\s+){0,2}${bostonEventNoun}${bostonEventClauseBoundary}|(?:^|[.!?]\\s+)(?:(?:a|an)\\s+)?(?:online[- ]only|virtual[- ]only)\\s+${bostonEventNoun}(?=$|[.,;!?]|\\s+(?:via|on)\\b))`,
  "i",
);
const bostonHybridAttendance = new RegExp(
  `\\b(?:in[- ]person\\s+(?:and|or)\\s+(?:virtual(?:ly)?|online)|(?:virtual(?:ly)?|online)\\s+(?:and|or)\\s+in[- ]person|(?:this|the)\\s+${bostonEventNoun}\\s+(?:is|will\\s+be)\\s+(?:(?:held|offered|hosted|conducted)\\s+)?(?:in\\s+a\\s+)?hybrid(?:\\s+format)?(?=$|[.,;!?]|\\s+(?:via|on|at|in|with)\\b)|(?:held|offered|hosted|conducted|available)\\s+(?:in\\s+a\\s+)?hybrid\\s+format|hybrid\\s+(?:format|attendance))\\b`,
  "i",
);
const bostonInPersonOrHybrid = /\b(?:in[- ]person|hybrid)\b/i;
const weekdayPattern =
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?\b/gi;
const hasMultipleWeekdays = (text) =>
  new Set(
    (text.match(weekdayPattern) ?? []).map((w) =>
      w.toLowerCase().replace(/s$/, ""),
    ),
  ).size > 1;

const countryAliases = {
  "united states": "US",
  "united states of america": "US",
  usa: "US",
};

function normalizeCountry(value) {
  const cleaned = cleanPlaceText(value);
  if (!cleaned) return null;
  return countryAliases[cleaned.toLowerCase()] ?? cleaned;
}

export function tribePlaceClaims(venue, namespace) {
  const v =
    venue && typeof venue === "object" && !Array.isArray(venue) ? venue : null;
  const name = cleanPlaceText(v?.venue);
  const street = cleanPlaceText(v?.address);
  const locality = cleanPlaceText(v?.city);
  const region = cleanPlaceText(v?.stateprovince ?? v?.state);
  const country = normalizeCountry(v?.country);
  const postalCode = cleanPlaceText(v?.zip);
  const fallbackLabel =
    [street, locality, region, postalCode].filter(Boolean).join(", ") || null;
  const label = name ?? fallbackLabel;
  const id = stableId(v?.id);
  const virtual =
    virtualLabel.test(name ?? "") ||
    (!name && virtualLabel.test(street ?? "")) ||
    virtualLabel.test(label ?? "");
  const withheld = withheldLabel.test(
    [name, street, fallbackLabel].filter(Boolean).join(" "),
  );
  let claim;
  if (virtual) {
    const virtualText = name ?? (virtualLabel.test(street ?? "") ? street : label);
    claim = emptyClaim("online", "virtual", virtualText);
  } else if (withheld) {
    claim = emptyClaim("withheld", "site", label);
  } else if (label) {
    // Preserve streetAddress and formattedAddress as the raw street text so
    // exact alias signatures match legacy TEC records and street guards apply.
    const { location, geoCoordinates } = locationFields({
      venue: name,
      address: street,
      locality,
      region,
      country,
      postalCode,
      latitude: v?.geo_lat ?? v?.latitude,
      longitude: v?.geo_lng ?? v?.longitude,
      basis: "public TEC venue fields",
    });
    claim = physicalClaim(location, geoCoordinates, "physical", "site", label);
    const url = publicUrl(v?.url);
    if (url) claim.url = url;
  } else {
    claim = emptyClaim("unknown", "site", null);
  }
  claim.namespace = namespace;
  claim.nativeId = id;
  return [claim];
}

export function bostonPlaceClaims(
  location,
  eventUrls,
  description = null,
  title = null,
) {
  const urls = Array.isArray(eventUrls)
    ? eventUrls
    : typeof eventUrls === "string"
      ? [eventUrls]
      : [];
  const isVideoHost = urls.some((u) => {
    const parsed = typeof u === "string" ? URL.parse(u) : null;
    return (
      !!parsed &&
      ["https:", "http:"].includes(parsed.protocol) &&
      virtualMeetingHosts.test(parsed.hostname)
    );
  });
  const textParts = [cleanPlaceText(title), cleanPlaceText(description)].filter(
    Boolean,
  );
  const cardText = textParts.join(" ");
  const baseClaims = claimsFromLocations(location);
  const physicalBase = baseClaims.find((c) => c.attendance === "physical");
  if (physicalBase) {
    // Never discard an explicit physical site claim based on description text;
    // only mark hybrid when both a card video link and explicit same-session
    // hybrid attendance wording are present.
    if (
      isVideoHost &&
      textParts.some((part) => bostonHybridAttendance.test(part))
    ) {
      return [
        { ...physicalBase, attendance: "hybrid" },
        emptyClaim("hybrid", "virtual", null),
      ];
    }
    return undefined;
  }
  if (
    baseClaims.some(
      (c) => c.attendance === "online" || c.attendance === "withheld",
    )
  ) {
    return undefined;
  }
  // Require affirmative attendance wording about the occurrence itself
  // (never infer online-only from a video-meeting URL alone or non-attendance
  // wording like registration/check-in, so lost addresses cannot hide).
  if (
    textParts.some((part) => bostonOnlineOnlyEvent.test(part)) &&
    !bostonInPersonOrHybrid.test(cardText)
  ) {
    return [emptyClaim("online", "virtual", null)];
  }
  if (hasMultipleWeekdays(cardText) || bostonInPersonOrHybrid.test(cardText))
    return undefined;
  if (textParts.some((part) => bostonVirtualEvent.test(part))) {
    return [emptyClaim("online", "virtual", null)];
  }
  return undefined;
}
