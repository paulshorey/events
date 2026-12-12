import { chicagoPlaceClaims } from "../place-claims.mjs";
import { parseTulaneList } from "./tulane.mjs";
// Documented public machine feeds that are not The Events Calendar REST API.
// Each parser is deterministic and conservative: it reads only fields the
// publisher supplies, keeps unknown fields unknown, and never expands
// recurrence rules it has not been asked to understand.
import {
  liveWhalePage,
  parseLiveWhaleWindow,
  publicPlace,
  utcMillis,
} from "./livewhale.mjs";
import { parseGeorgiaTech } from "./gatech.mjs";
import { createHash } from "node:crypto";
import { eventRecord, text, validDate, validTimestamp } from "../records.mjs";

const contractChanged = (message) =>
  Object.assign(new Error(message), { code: "contract_changed" });
const sha = (value) =>
  createHash("sha256").update(String(value)).digest("hex").slice(0, 16);

// UChicago's LiveWhale feed emits occurrence times in the calendar's display
// zone. The same instant may have another wall time in the event's own zone.
function eventLocal(instant, zone, formatters) {
  if (
    typeof zone !== "string" ||
    !zone ||
    !validTimestamp(instant) ||
    !/(?:Z|[+-]\d\d:\d\d)$/.test(instant)
  )
    return null;
  let formatter = formatters.get(zone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat("en-GB", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
        timeZoneName: "longOffset",
      });
    } catch {
      return null;
    }
    formatters.set(zone, formatter);
  }
  const p = Object.fromEntries(
    formatter
      .formatToParts(new Date(instant))
      .map(({ type, value }) => [type, value]),
  );
  const offset = p.timeZoneName.replace(/^GMT/, "") || "+00:00";
  const fraction = instant.match(/\.\d+(?=Z|[+-])/)?.[0] ?? "";
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${fraction}${offset}`;
}

export function parseLiveJson(body, url, config) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw contractChanged("Live calendar API returned non-JSON");
  }
  const template = config.entrypoints[0].url;
  const dated = template.includes("{asOf}");
  if (dated && !validDate(config.asOf))
    throw contractChanged("Missing LiveWhale calendar start date");
  const seed = template.replaceAll("{asOf}", config.asOf);
  const { total, page, pages, links } = liveWhalePage(
    data,
    url,
    seed,
    config.apiPageSize ?? 100,
    ["location", "event_types", "tags"],
  );
  const records = [],
    issues = [],
    excluded = [],
    sourceItemIds = [];
  const formatters = new Map();
  for (const [index, e] of data.data.entries()) {
    if (
      !Number.isSafeInteger(e?.id) ||
      e.id < 1 ||
      !validTimestamp(e.date_iso) ||
      !/(?:Z|[+-]\d\d:\d\d)$/.test(e.date_iso)
    )
      throw contractChanged(
        "Live calendar row has no publisher event ID and occurrence instant",
      );
    // This key matches earlier valid observations even when the display zone
    // differs from the event zone. URLs can legitimately link to an organizer.
    const id = `${e.id}|${e.date_iso}`;
    sourceItemIds.push(id);
    const zone = e.timezone,
      hasEnd = e.date2_iso != null;
    const start = eventLocal(e.date_iso, zone, formatters);
    const end = hasEnd ? eventLocal(e.date2_iso, zone, formatters) : null;
    const sourceStart = utcMillis(e.repeats_start),
      sourceEnd = utcMillis(e.repeats_end);
    if (
      !start ||
      (hasEnd && !end) ||
      sourceStart == null ||
      Number.isNaN(sourceStart) ||
      Number.isNaN(sourceEnd) ||
      ![null, undefined, true, false, 1, 0].includes(e.is_all_day) ||
      [e.event_types, e.tags].some((v) => v != null && !Array.isArray(v))
    ) {
      issues.push({ code: "invalid_livewhale_fields", id, index });
      continue;
    }
    // Publishers may cache individual cursors longer than the first page.
    // Check display dates in the same calendar zone as the requested range.
    if (dated && (e.date2_iso ?? e.date_iso).slice(0, 10) < config.asOf)
      throw contractChanged("LiveWhale page contains an event before the requested date window");
    const allDay = e.is_all_day === 1 || e.is_all_day === true;
    // The feed repeats a multi-day exhibit or registration period on each
    // displayed date, sometimes filling the clocks with midnight. A series
    // master also has repeats_start/end, so compare them only on nonrecurring rows.
    if (
      !e.repeats &&
      (sourceStart !== Date.parse(start) ||
        (sourceEnd != null &&
          (end
            ? sourceEnd !== Date.parse(end)
            : allDay && sourceEnd !== sourceStart)))
    ) {
      excluded.push({ id, index, reason: "ambiguous_multiday_display" });
      continue;
    }
    const warnings = [];
    if (e.is_canceled) warnings.push("source_marks_event_canceled");
    if (e.is_online || e.online_type) warnings.push("online_or_hybrid_event");
    if (e.repeats) warnings.push("recurring_series_occurrence");
    const onlineOnly = /^online only$/i.test(e.online_type ?? "");
    const label = text(e.location_title || e.location);
    const virtual =
      /^(?:(?:online|virtual)(?: (?:event|via zoom))?|zoom|tba|tbd)$/i.test(
        label,
      );
    const record = eventRecord(
      config,
      {
        id,
        title: e.title,
        url: e.url,
        startDate: allDay ? start.slice(0, 10) : start,
        endDate: allDay ? end?.slice(0, 10) : end,
        allDay: allDay || null,
        timeZone: zone,
        timeZoneBasis: "upstream timezone field",
        dateTimeBasis: {
          start: allDay
            ? "upstream all-day date"
            : "upstream date_iso in event timezone",
          end: end ? "upstream date2_iso in event timezone" : null,
        },
        location: onlineOnly || virtual ? null : publicPlace(e, warnings),
        categoryTags: [
          ...(e.event_types ?? []).map((label) => ({
            label,
            basis: "upstream event type",
          })),
          ...(e.tags ?? []).map((label) => ({ label, basis: "upstream tag" })),
        ],
        warnings,
        raw: {
          id: e.id,
          date: e.date,
          dateTime: e.date_time,
          repeats: e.repeats ?? null,
          cost: e.cost ?? null,
          audience: e.event_types_audience ?? null,
          campus: e.event_types_campus ?? null,
          onlineType: e.online_type ?? null,
        },
      },
      { url, jsonPath: "data[" + index + "]" },
      { placeClaims: chicagoPlaceClaims(e) },
    );
    if (record) records.push(record);
    else issues.push({ code: "invalid_livewhale_record", id, index });
  }
  return {
    records,
    sourceItemIds,
    issues,
    excluded,
    rejected: issues.length,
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
    expectedTotal: total,
    terminal: page >= pages,
    coverage: "api-query",
    method: "live-calendar-json",
    observedCount: data.data.length,
    scopeWarning: config.scopeBasis,
  };
}

// -- iCalendar (RFC 5545) published calendars (Houston City Outlook feed) -----
function unfold(body) {
  return body.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
}
const unescapeText = (value) =>
  value.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
function parseLine(line) {
  const colon = (() => {
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '"') quoted = !quoted;
      else if (line[i] === ":" && !quoted) return i;
    }
    return -1;
  })();
  if (colon < 0) return null;
  const [name, ...params] = line.slice(0, colon).split(";");
  return {
    name: name.toUpperCase(),
    params: Object.fromEntries(
      params.map((p) => {
        const [k, ...v] = p.split("=");
        return [k.toUpperCase(), v.join("=").replace(/^"|"$/g, "")];
      }),
    ),
    value: line.slice(colon + 1),
  };
}
// Windows zone names used by Microsoft Exchange to IANA identifiers.
const WINDOWS_ZONES = {
  "Central Standard Time": "America/Chicago",
  "Eastern Standard Time": "America/New_York",
  "Mountain Standard Time": "America/Denver",
  "Pacific Standard Time": "America/Los_Angeles",
};
function icsTime(prop, zoneOf) {
  if (!prop) return null;
  const value = prop.value.trim();
  if (prop.params.VALUE === "DATE" || /^\d{8}$/.test(value)) {
    const m = value.match(/^(\d{4})(\d{2})(\d{2})$/);
    const date = m && `${m[1]}-${m[2]}-${m[3]}`;
    return date && validDate(date) ? { date } : null;
  }
  const m = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!m) return null;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  if (!validDate(date) || Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6]) > 59) return null;
  const local = `${date}T${m[4]}:${m[5]}:${m[6]}`;
  if (m[7] === "Z") return { date, instant: `${local}Z` };
  return { date, local, zone: zoneOf(prop.params.TZID) };
}
function addDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export function parseIcs(body, url, config) {
  const events = [], components = [];
  let current = null;
  let calendars = 0;
  for (const line of unfold(body)) {
    const boundary = /^(BEGIN|END):([A-Z0-9-]+)$/i.exec(line);
    if (boundary) {
      const component = boundary[2].toUpperCase();
      if (boundary[1].toUpperCase() === "BEGIN") {
        if ((component === "VCALENDAR") !== (components.length === 0) ||
            (component === "VEVENT" && components.length !== 1))
          throw contractChanged("iCalendar feed has an unexpected component boundary");
        components.push(component);
        if (component === "VEVENT") current = [];
      } else {
        if (components.pop() !== component)
          throw contractChanged("iCalendar feed has an unexpected component boundary");
        if (component === "VCALENDAR") calendars++;
        if (component === "VEVENT") {
          events.push(current);
          current = null;
        }
      }
    } else if (current && components.at(-1) === "VEVENT") {
      const property = parseLine(line);
      if (property) current.push(property);
    }
  }
  if (!calendars || components.length)
    throw contractChanged("iCalendar feed envelope missing or truncated");
  const records = [],
    issues = [];
  const excluded = { past: 0 };
  let rejected = 0,
    unmapped = 0;
  const examples = [];
  const seen = new Set();
  const get = (props, name) => props.find((p) => p.name === name);
  for (const props of events) {
    const uid = get(props, "UID")?.value.trim(),
      summary = get(props, "SUMMARY")?.value,
      startProp = get(props, "DTSTART"),
      endProp = get(props, "DTEND");
    const zoneOf = (tzid) => {
      if (tzid && Object.hasOwn(WINDOWS_ZONES, tzid)) return WINDOWS_ZONES[tzid];
      if (!/^[A-Za-z_]+\/[A-Za-z_]+/.test(tzid ?? "")) return null;
      try {
        new Intl.DateTimeFormat("en", { timeZone: tzid });
        return tzid;
      } catch {
        return null;
      }
    };
    // A past master can still generate future dates. Check recurrence before
    // applying the cutoff, including detached exceptions and date sets.
    if (props.some(p => ["RRULE","RDATE","EXDATE","RECURRENCE-ID","EXRULE"].includes(p.name))) {
      issues.push({ code: "recurrence_rule_not_expanded", uid: sha(uid) });
      continue;
    }
    if (uid) {
      if (seen.has(uid)) {
        issues.push({ code: "duplicate_calendar_identity", uid: sha(uid) });
        continue;
      }
      seen.add(uid);
    }
    const start = icsTime(startProp, zoneOf),
      end = icsTime(endProp, zoneOf);
    const allDay = Boolean(start?.date && !start.local && !start.instant);
    const mixedBoundaryTypes = start && end &&
      allDay !== Boolean(end.date && !end.local && !end.instant);
    const duration = get(props, "DURATION");
    let endDate = null,
      endLocal = null;
    if (end?.date) {
      if (allDay)
        endDate = addDays(end.date, -1); // DTEND is exclusive for dates
      else {
        endDate = end.date;
        endLocal = end.local ?? null;
      }
    }
    const unknownClock = start?.instant || end?.instant ||
      (start?.local && !start.zone) || (end?.local && (!end.zone || start?.zone !== end.zone));
    // Leave one day for dates near the cutoff when the clock cannot be mapped.
    // An unparsed explicit end or duration cannot establish that a listing is past.
    const cutoff = config.asOf && unknownClock ? addDays(config.asOf, -1) : config.asOf;
    if (start?.date && cutoff && start.date < cutoff && (!endProp || end) &&
        (!endDate || endDate < cutoff) && !duration && !mixedBoundaryTypes) {
      excluded.past++;
      continue;
    }
    if (unknownClock) {
      unmapped++;
      continue;
    }
    if (!uid || !summary || !start || (endProp && !end) || mixedBoundaryTypes ||
        (endDate && endDate < start.date) || (endProp && duration)) {
      rejected++;
      examples.push({ title: summary?.slice(0, 60), dtstart: startProp?.value, dtend: endProp?.value });
      continue;
    }
    if (duration) {
      issues.push({ code: "calendar_duration_not_expanded", uid: sha(uid) });
      continue;
    }
    const allDayFlag = get(props, "X-MICROSOFT-CDO-ALLDAYEVENT")?.value;

    const key = `${uid}|${startProp.value}`;
    const locationRaw = get(props, "LOCATION")?.value;
    const loc = locationRaw ? unescapeText(locationRaw) : "";
    const withoutMap = loc.replace(/\s+-{1,2}\s+https?:\/\/\S+\s*$/, "").trim();
    const mapUrl = loc.match(/\s-{1,2}\s+(https?:\/\/\S+)\s*$/)?.[1];
    const parts = withoutMap.split(/,\s*/);
    const description = get(props, "DESCRIPTION")?.value;
    const status = get(props, "STATUS")?.value;
    const record = eventRecord(
      config,
      {
        id: key,
        title: unescapeText(summary),
        // The feed has no per-event page; the fragment keeps identity stable
        // on the city's published events page.
        url: `${config.url.replace(/#.*$/, "")}#ics-event=${sha(uid)}`,
        startDate: start.date,
        endDate: endDate ?? undefined,
        startLocal: allDay ? undefined : start.local,
        endLocal: allDay ? undefined : (endLocal ?? undefined),
        allDay: allDay ? true : allDayFlag === "FALSE" ? false : null,
        timeZone: start.zone ?? undefined,
        timeZoneLabel: startProp.params.TZID,
        timeZoneBasis: start.zone
          ? "iCalendar TZID mapped to IANA zone"
          : undefined,
        dateTimeBasis: {
          start: allDay
            ? "iCalendar DATE value"
            : "iCalendar DTSTART with TZID",
          end: endDate ? "iCalendar DTEND" : null,
        },
        location: withoutMap
          ? {
              venue: parts[0],
              formattedAddress: withoutMap,
              basis: "iCalendar LOCATION text",
            }
          : undefined,
        warnings: [
          ...(status && /^CANCEL/i.test(status)
            ? ["source_marks_event_canceled"]
            : []),
        ],
        raw: {
          uid,
          dtstart: startProp.value,
          dtend: endProp?.value ?? null,
          status: status ?? null,
          mapUrl: mapUrl ?? null,
          description: description
            ? unescapeText(description).slice(0, 2000)
            : null,
        },
      },
      { url, jsonPath: `VEVENT[${sha(uid)}]` },
    );
    if (record) records.push(record);
    else {
      rejected++;
      examples.push({
        title: summary?.slice(0, 60),
        dtstart: startProp.value,
        dtend: endProp?.value,
      });
    }
  }
  if (rejected)
    issues.push({
      code: "records_require_parse_review",
      count: rejected,
      examples: examples.slice(0, 5),
    });
  if (unmapped)
    issues.push({ code: "events_with_unmapped_time_zone", count: unmapped });
  const qualified = Boolean(config?.quality) || config?.coverage === "api-query";
  return {
    records,
    nextRequests: [],
    // One document, no pagination: terminal once the feed's coverage or quality
    // contract is configured; unconfigured imports stay partial until qualified.
    terminal: qualified,
    coverage: qualified ? "api-query" : "unverified",
    method: "icalendar-feed",
    issues,
    rejected,
    observedCount: events.length,
    excluded: excluded.past ? { pastEvents: excluded.past } : undefined,
    scopeWarning:
      "The published calendar document as served; it is a curated selection, not every Houston event",
  };
}

// -- XML sitemap of event pages (houston.com) -------------------------------
export function parseEventSitemap(body, url, config) {
  if (!/<urlset[\s>]/.test(body))
    throw contractChanged("Sitemap urlset envelope missing");
  const pattern = new RegExp(config.detailPattern);
  const locs = [...body.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) =>
    text(m[1]),
  );
  const origin = new URL(url).origin;
  const urls = [
    ...new Set(
      locs.filter((loc) => {
        try {
          const u = new URL(loc);
          return (
            u.origin === origin &&
            pattern.test(u.pathname) &&
            u.pathname.replace(/\/+$/, "") !== "/events"
          );
        } catch {
          return false;
        }
      }),
    ),
  ];
  return {
    records: [],
    nextRequests: urls.map((u) => ({
      url: u,
      kind: "detail",
      depth: 1,
      meta: { discoveredOn: url, sitemap: true },
    })),
    terminal: false,
    // A sitemap lists published pages; it does not prove a complete calendar.
    coverage: "discovery",
    method: "event-sitemap",
    issues: [],
    rejected: 0,
    observedCount: urls.length,
  };
}

export const feedParsers = {
  "tulane-drupal": parseTulaneList,
  "gatech-rss": parseGeorgiaTech,
  "livewhale-window": parseLiveWhaleWindow,
  "live-json": parseLiveJson,
  ics: parseIcs,
  sitemap: parseEventSitemap,
};
