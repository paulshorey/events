import { liveWhalePlaceClaims } from "../place-claims.mjs";
import { eventRecord, text, validDate, validTimestamp } from "../records.mjs";

const fields = ["location", "event_types", "last_modified"];

function changed(message) {
  throw Object.assign(new Error(message), { code: "contract_changed" });
}

// LiveWhale's inclusive range and hide_repeats consolidate daily display
// copies. This feed represents one listing per series in the selected window.
function endOfWindow(asOf, days) {
  if (!validDate(asOf) || !Number.isSafeInteger(days) || days < 1)
    changed("Invalid LiveWhale window");
  const last = new Date(asOf + "T00:00:00Z");
  last.setUTCDate(last.getUTCDate() + days - 1);
  return last.toISOString().slice(0, 10);
}

export function liveWhaleWindowUrl(config, asOf) {
  const last = endOfWindow(asOf, config.windowDays);
  return `${config.apiEndpoint}/start_date/${asOf}/end_date/${last}/hide_repeats/true/response_fields/${fields.join(",")}/paginate/${config.apiPageSize}`;
}

function pageNumber(link, seed) {
  if (typeof link !== "string") return null;
  const u = URL.parse(link, seed);
  if (
    !u ||
    u.origin + u.pathname !== seed ||
    u.username ||
    u.password ||
    u.hash
  )
    return null;
  if (!u.search) return 1;
  if (!/^\?page=[1-9]\d*$/.test(u.search)) return null;
  return Number(u.searchParams.get("page"));
}

export function utcMillis(value) {
  if (value == null) return null;
  if (typeof value !== "string") return NaN;
  const iso = value.replace(" ", "T") + "Z";
  return validTimestamp(iso) ? Date.parse(iso) : NaN;
}

export function publicPlace(item, warnings) {
  const label = [text(item.location_title), text(item.location)]
    .filter(Boolean)
    .join(" ");
  if (
    /\bsign[ -]?in\b|after (?:registering|registration)|communicated (?:to|with) registered|\btbd\b|to be (?:determined|announced)/i.test(
      label,
    )
  ) {
    warnings.push("physical_location_withheld_or_unconfirmed");
    return null;
  }
  if (
    /^(?:online(?: event)?|virtual(?: event)?|zoom)(?:\s+(?:online|virtual)(?: event)?)?$/i.test(
      label,
    )
  ) {
    warnings.push("online_or_hybrid_event");
    return null;
  }
  return {
    venue: item.location_title,
    formattedAddress: item.location,
    latitude: item.location_latitude,
    longitude: item.location_longitude,
    basis: "public LiveWhale location fields",
  };
}

// Freeze the path, negotiated page size, page number and terminal cursor. Both
// university feeds return links for a specific query and an exact row count.
export function liveWhalePage(data, url, seed, size, requiredFields) {
  const { meta, links } = data ?? {};
  const total = meta?.total_results;
  const page = pageNumber(url, seed);
  const pages = Math.ceil(total / size);
  if (
    !Number.isSafeInteger(total) ||
    total < 0 ||
    !page ||
    meta?.type !== "events" ||
    meta.page !== page ||
    meta.per_page !== size ||
    meta.total_pages !== pages ||
    page > Math.max(1, pages) ||
    !Array.isArray(meta.response_fields) ||
    !requiredFields.every((f) => meta.response_fields.includes(f)) ||
    !Array.isArray(data.data) ||
    data.data.length !== Math.min(size, total - (page - 1) * size) ||
    pageNumber(links?.self, seed) !== page ||
    (page < pages
      ? pageNumber(links.next, seed) !== page + 1
      : links.next !== null)
  )
    changed(
      "LiveWhale scope, page totals, response fields or continuation changed",
    );

  return { total, page, pages, links };
}

export function parseLiveWhaleWindow(body, url, config) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    changed("LiveWhale returned non-JSON");
  }
  const seed = liveWhaleWindowUrl(config, config.asOf);
  const lastDate = endOfWindow(config.asOf, config.windowDays);
  const { total, page, pages, links } = liveWhalePage(
    data,
    url,
    seed,
    config.apiPageSize,
    fields,
  );
  const records = [],
    sourceItemIds = [],
    excluded = [],
    issues = [];
  for (const [index, item] of data.data.entries()) {
    if (!Number.isSafeInteger(item?.id) || item.id < 1)
      changed("LiveWhale row missing native ID");
    const id = String(item.id);
    sourceItemIds.push(id);
    const start = item.date_iso,
      end = item.date2_iso;
    const day = typeof start === "string" ? start.slice(0, 10) : null;
    const allDay = item.is_all_day === 1;
    const nativeStart = utcMillis(item.repeats_start),
      nativeEnd = utcMillis(item.repeats_end);
    if (
      Number.isNaN(nativeStart) ||
      Number.isNaN(nativeEnd) ||
      !validTimestamp(start) ||
      !/(?:Z|[+-]\d\d:\d\d)$/.test(start) ||
      (end != null &&
        (!validTimestamp(end) || !/(?:Z|[+-]\d\d:\d\d)$/.test(end))) ||
      day < config.asOf ||
      day > lastDate ||
      typeof item.timezone !== "string" ||
      !item.timezone ||
      (item.is_all_day != null && ![0, 1].includes(item.is_all_day)) ||
      (item.event_types != null && !Array.isArray(item.event_types))
    ) {
      issues.push({ code: "invalid_livewhale_fields", id, index });
      continue;
    }
    // A projected date can represent an ongoing listing or a long registration
    // period. Keep conflicting native and display boundaries for detail review.
    const startDiffers =
      nativeStart != null && nativeStart !== Date.parse(start);
    const endDiffers =
      nativeEnd != null && end && nativeEnd !== Date.parse(end);
    if (
      (!item.repeats && (startDiffers || endDiffers)) ||
      (allDay &&
        !end &&
        (startDiffers ||
          (nativeEnd != null && nativeEnd !== Date.parse(start))))
    ) {
      excluded.push({ id, reason: "ambiguous_multiday_display", index });
      continue;
    }
    const warnings = [];
    if (item.is_online) warnings.push("online_or_hybrid_event");
    if (item.is_canceled) warnings.push("source_marks_event_canceled");
    if (item.repeats) warnings.push("recurring_series_representative");
    const record = eventRecord(
      config,
      {
        id: item.repeats ? id + "|" + start : id,
        title: item.title,
        url: item.url,
        startDate: allDay ? day : start,
        endDate: allDay ? end?.slice(0, 10) : end,
        allDay: allDay || null,
        timeZone: item.timezone,
        timeZoneBasis: "LiveWhale timezone",
        dateTimeBasis: {
          start: "LiveWhale date_iso",
          end: end ? "LiveWhale date2_iso" : null,
        },
        location: publicPlace(item, warnings),
        categoryTags: (item.event_types ?? []).map((label) => ({
          label: text(label),
          basis: "upstream event type",
        })),
        warnings,
        raw: {
          id: item.id,
          lastModified: item.last_modified,
          repeats: item.repeats ?? null,
        },
      },
      { url, jsonPath: "data[" + index + "]" },
      {
        // The athletics feed distinguishes “University of Denver … at …” from
        // home “vs …” fixtures. The claim retains the actual reported place.
        placeClaims: liveWhalePlaceClaims(
          item,
          `livewhale:${config.sourceKey}`,
          URL.parse(item.url, config.url)?.pathname.startsWith(
            "/athletics/event/",
          ) && /^University of Denver .+ at .+/i.test(item.title)
            ? "away"
            : "site",
        ),
      },
    );
    if (record) records.push(record);
    else issues.push({ code: "invalid_livewhale_record", id, index });
  }
  return {
    records,
    issues,
    excluded,
    rejected: issues.length,
    sourceItemIds,
    observedCount: data.data.length,
    expectedTotal: total,
    terminal: page >= pages,
    nextRequests:
      page < pages
        ? [
            {
              url: new URL(links.next, seed).href,
              kind: "api",
              depth: 0,
              meta: { pagination: true },
            },
          ]
        : [],
    coverage: "api-query",
    method: "livewhale-window-json",
  };
}
