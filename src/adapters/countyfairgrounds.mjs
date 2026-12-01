import { text, eventRecord, validDate } from "../records.mjs";

// countyfairgrounds.net renders each state page from one public JSON request,
// /ajax/ajax_state.php?state=XX&eventtype=all (see js/state_test.js). Each
// response is the complete upcoming list for that state; there is no paging and
// no declared total, so the collection is the fixed set of state entrypoints.
const contractError = (message) =>
  Object.assign(new Error(message), { code: "contract_changed" });
const nonEmpty = (value) => {
  const cleaned = text(value);
  return cleaned && cleaned.toLowerCase() !== "null" ? cleaned : "";
};

export function parseCountyfairgroundsState(body, url, config) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw contractError("Countyfairgrounds state endpoint returned non-JSON");
  }
  if (!Array.isArray(data))
    throw contractError("Expected a Countyfairgrounds event array");
  const request = new URL(url),
    state = (request.searchParams.get("state") ?? "").toUpperCase(),
    records = [],
    sourceItemIds = [],
    acceptedIds = new Set(),
    examples = [],
    issues = [];
  let rejected = 0,
    duplicates = 0;
  if (!/^[A-Z]{2}$/.test(state))
    throw contractError("Countyfairgrounds state parameter missing");
  if (
    data.length &&
    !data.some(
      (event) =>
        event &&
        typeof event === "object" &&
        Object.hasOwn(event, "EventName") &&
        Object.hasOwn(event, "StartDate"),
    )
  )
    throw contractError("Countyfairgrounds event identity or dates changed");
  for (const [index, event] of data.entries()) {
    if (
      !event ||
      !(
        Number.isSafeInteger(event.EventNum) ||
        typeof event.EventNum === "string"
      ) ||
      !/^[1-9]\d{0,19}$/.test(event.EventNum)
    )
      throw contractError("Countyfairgrounds event identity or dates changed");
    const id = String(event.EventNum);
    sourceItemIds.push(id);
    const reject = (reason) => {
      rejected++;
      if (examples.length < 5)
        examples.push({
          candidate: index + 1,
          sourceItemId: id,
          state,
          reason,
          startDate:
            event.StartDate == null
              ? null
              : String(event.StartDate).slice(0, 40),
          endDate:
            event.EndDate == null ? null : String(event.EndDate).slice(0, 40),
        });
    };
    if (typeof event.StartDate !== "string" || !validDate(event.StartDate)) {
      reject("invalid_start_date");
      continue;
    }
    if (
      event.EndDate != null &&
      event.EndDate !== "" &&
      (typeof event.EndDate !== "string" || !validDate(event.EndDate))
    ) {
      reject("invalid_end_date");
      continue;
    }
    if (event.EndDate && event.EndDate < event.StartDate) {
      reject("end_before_start");
      continue;
    }
    const page = new URL(
      `/state.php?state=${encodeURIComponent(state)}#event-${event.EventNum}`,
      config.url,
    ).href;
    const record = eventRecord(
      config,
      {
        id,
        title: event.EventName,
        url: page,
        startDate: event.StartDate,
        endDate: event.EndDate || undefined,
        dateTimeBasis: {
          start: "source StartDate",
          end: event.EndDate ? "source EndDate" : null,
        },
        location: {
          formattedAddress: nonEmpty(event.LocationStreet1),
          locality: nonEmpty(event.LocationCity),
          region: nonEmpty(event.LocationState) || state,
          country: "US",
          basis: "source state listing fields",
        },
        categoryTags: [event.eventType, event.eventType2, event.eventType3]
          .map(nonEmpty)
          .filter(Boolean)
          .map((label) => ({ label, basis: "upstream event type" })),
        raw: {
          eventHours: nonEmpty(event.EventHours) || null,
          county: nonEmpty(event.LocationCounty) || null,
          website: nonEmpty(event.WebSite) || null,
          theme: nonEmpty(event.Theme) || null,
          description: nonEmpty(event.Descriptionsmall) || null,
        },
      },
      { url, jsonPath: `$[EventNum=${event.EventNum}]` },
    );
    if (!record) reject("invalid_event_fields");
    else if (acceptedIds.has(id)) duplicates++;
    else {
      acceptedIds.add(id);
      records.push({ ...record, validationStatus: "parser-validated" });
    }
  }
  if (!data.length) issues.push({ code: "unverified_empty_state", state });
  if (rejected)
    issues.push({
      code: "records_require_parse_review",
      count: rejected,
      examples,
    });
  return {
    records,
    nextRequests: [],
    terminal: true,
    coverage: "api-query",
    method: "countyfairgrounds-state-json",
    // Some states legitimately list no upcoming fairs (ME, NH, RI on Nov 5,
    // 2026); an empty state is recorded for review rather than hidden.
    ...(data.length ? {} : { emptyState: true }),
    issues,
    rejected,
    sourceItemIds,
    observedCount: data.length,
    candidateAccounting: {
      observed: data.length,
      rejected,
      unmatchedCards: 0,
      duplicates,
      unexplained: data.length - records.length - rejected - duplicates,
    },
    scopeWarning:
      "One state's upcoming list as returned by the site's own state page endpoint",
  };
}
