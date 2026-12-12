const params = new URLSearchParams(location.search);
const views = {
  events: "Events",
  runs: "Collection runs",
  sources: "Sources",
  venues: "Venue map",
  "venue-review": "Venue review",
  local: "Local journals",
  previews: "Manual previews",
};
const tab = Object.hasOwn(views, params.get("tab"))
  ? params.get("tab")
  : "events";
const $ = (s) => document.querySelector(s),
  output = $("#output"),
  filters = $("#filters");
function el(tag, ...children) {
  const n = document.createElement(tag);
  for (const child of children.flat())
    if (child !== null && child !== undefined)
      n.append(child instanceof Node ? child : String(child));
  return n;
}
function link(label, values) {
  const a = el("a", label);
  a.href = "?" + new URLSearchParams(values);
  return a;
}
const runLink = (r, label) => link(label ?? r.id, { tab: "runs", run: r.id });
const time = (v) =>
  v == null
    ? "—"
    : new Date(v).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
const val = (v) =>
  v == null ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v);
function details(title, ...nodes) {
  return el("details", el("summary", title), ...nodes);
}
function pairs(items) {
  return el(
    "dl",
    Object.entries(items).flatMap(([k, v]) => [
      el("dt", k),
      el("dd", v instanceof Node ? v : val(v)),
    ]),
  );
}
function table(headers, rows) {
  const wrap = el("div");
  wrap.className = "table";
  wrap.append(
    el(
      "table",
      el(
        "thead",
        el(
          "tr",
          headers.map((h) => el("th", h)),
        ),
      ),
      el("tbody", rows),
    ),
  );
  return wrap;
}
const tr = (...cells) =>
  el(
    "tr",
    cells.map((c) => el("td", c ?? "—")),
  );
const title = (heading, info) => {
  $("h1").textContent = heading;
  $("#intro").textContent = info;
};
function pager(links) {
  const bar = el("div");
  bar.className = "paging";
  const labels = {
    newest: "Back to newest",
    previous: "← Previous",
    next: "Next 40 →",
  };
  for (const [direction, href] of Object.entries(links)) {
    const anchor = el("a", labels[direction]);
    anchor.href = href;
    bar.append(anchor);
  }
  if (bar.childElementCount) output.append(bar);
}
function showError(message) {
  const note = el("p", message + ". ", link("Retry", params));
  note.className = "notice";
  output.append(note);
}
function select(label, name, choices, current) {
  const s = el("select");
  s.name = name;
  for (const [v, text] of choices) {
    const o = el("option", text);
    o.value = v;
    s.append(o);
  }
  s.value = current ?? "";
  return el("label", label, s);
}
function form(...fields) {
  const f = el("form"),
    hidden = el("input");
  hidden.type = "hidden";
  hidden.name = "tab";
  hidden.value = tab;
  f.append(hidden, ...fields, el("button", "Apply"));
  filters.append(f);
}
function scopeSelect(sources, selected) {
  return select(
    "Source",
    "source",
    [
      ["", "All registered sources"],
      ...sources.map((s) => [s.id, s.id + " · " + s.publisher]),
    ],
    selected,
  );
}
function eventList(data) {
  title(
    "Event records",
    "Publisher records from delivered runs, ordered by first ingestion. Select an event to compare its observations.",
  );
  const q = el("input");
  q.name = "q";
  q.type = "search";
  q.value = data.filters.q;
  form(
    el("label", "Title contains", q),
    scopeSelect(data.sources, data.filters.source),
    select(
      "First ingested",
      "recent",
      [
        ["", "Any time"],
        ["1", "Last 24 hours"],
      ],
      data.filters.recent ? "1" : "",
    ),
  );
  if (!data.rows.length) {
    output.append(el("p", "No records match these filters."));
    pager(data.pagination);
    return;
  }
  output.append(
    table(
      [
        "Event",
        "Source",
        "Event date",
        "Venue",
        "First ingested",
        "Last observed",
      ],
      data.rows.map((r) => {
        const name = el(
          "span",
          link(r.title || "Untitled record", { tab, event: r.id }),
        );
        if (r.recent) {
          const badge = el("span", "New · 24h");
          badge.className = "badge";
          name.append(badge);
        }
        const row = tr(
          name,
          r.publisher + " · " + r.collection_id,
          r.event_date,
          r.venue,
          time(r.first_seen),
          runLink({ id: r.run_id }, time(r.observed_at)),
        );
        if (r.recent) row.className = "recent";
        return row;
      }),
    ),
  );
  pager(data.pagination);
}
function eventHistory({ event: e, history, pagination }) {
  title(e.title || "Untitled record", e.publisher + " · " + e.collection_id);
  output.append(
    pairs({
      "First ingested": time(e.first_ingested_at),
      "Last observed": runLink({ id: e.run_id }, time(e.observed_at)),
      "Publisher record": e.record_key,
    }),
  );
  if (e.places?.length)
    output.append(
      el("h2", "Places"),
      ...e.places.map((p) =>
        el(
          "div",
          p.venue_id ? venueLink({ id: p.venue_id, name: p.name }) : p.outcome,
          " · " +
            [p.claim.attendance, p.claim.role, p.claim.label]
              .filter(Boolean)
              .join(" · "),
          p.venue_id && p.match_basis
            ? details(
                "Venue match evidence",
                el("p", p.match_basis),
                pairs({
                  "Source wording": p.claim.location?.formattedAddress,
                  "Source capture": p.capture_hash,
                  Reference: external("Open reference", p.match_reference),
                  "Reference capture": p.match_reference_hash,
                }),
              )
            : null,
        ),
      ),
    );
  output.append(el("h2", "Observation history"));
  history.rows.forEach((r, i) => {
    const summary =
      time(r.created_at) +
      " · " +
      (r.changes
        ? r.changes.length
          ? r.changes.length + " changed fields"
          : "Same displayed facts"
        : "First observation");
    const entry = details(
      summary,
      runLink(r, "Open collection run"),
      pairs(r.facts),
    );
    if (r.changes?.length)
      entry.append(
        table(
          ["Field", "Earlier", "This observation"],
          r.changes.map(({ field, before, after }) =>
            tr(field, val(before), val(after)),
          ),
        ),
      );
    entry.open = i === 0;
    output.append(entry);
  });
  pager(pagination);
}
function runs(result) {
  title(
    "Collection runs",
    "Inspect delivered runs, local collection activity and saved evidence.",
  );
  form(
    scopeSelect(result.sources, result.filters.source),
    select(
      "Outcome",
      "all",
      [
        ["1", "All outcomes"],
        ["0", "Incomplete runs"],
      ],
      result.filters.all ? "1" : "0",
    ),
  );
  const p = result.pilot;
  if (p) {
    output.append(el("h2", "Local ingestion pilot"));
    for (const alert of p.alerts ?? []) {
      const node = el("p", "Pilot alert: ");
      node.className = alert.severity === "error" ? "notice error" : "notice";
      if (alert.source) {
        node.append(
          link(alert.source, { tab: "runs", source: alert.source }),
          " · ",
          alert.code ?? alert.kind,
        );
      } else {
        node.append(alert.message);
      }
      if (alert.since) node.append(" · since ", time(alert.since));
      output.append(node);
    }
    output.append(
      pairs({
        "Last tick started": time(p.tick?.started),
        "Last tick finished": time(p.tick?.finished),
        "Worker exit": p.tick?.workerExit,
        "Enqueued last tick": p.tick?.enqueued,
        "Delivery last tick": p.tick?.delivery
          ?.map(
            (d) =>
              d.error ??
              d.delivered +
                " delivered, " +
                d.skipped +
                " skipped, " +
                d.failed +
                " failed",
          )
          .join(" · "),
        "Worker error": p.tick?.error,
        "Enabled sources": p.enabled,
        "Ready to enqueue": p.due?.join(", ") || (p.due ? "None" : null),
        "Next eligible": p.next
          ? p.next.id + " · " + time(p.next.nextDueAt)
          : null,
        "Terminal runs awaiting a dev receipt": p.pendingDelivery,
        "Latest unresolved delivery error": p.lastDeliveryFailure
          ? p.lastDeliveryFailure.stage +
            " · " +
            p.lastDeliveryFailure.code +
            " · " +
            time(p.lastDeliveryFailure.at)
          : null,
      }),
    );
    const alertedHolds = new Set(
      (p.alerts ?? [])
        .filter((a) => a.kind === "source_held" && a.source)
        .map((a) => a.source),
    );
    for (const source of p.sources ?? []) {
      if (
        (source.action === "held" && !alertedHolds.has(source.id)) ||
        source.action === "active"
      )
        output.append(
          el(
            "p",
            link(source.id, { tab: "runs", source: source.id }),
            " · ",
            source.hold?.code ?? source.activeRun?.status ?? source.action,
          ),
        );
    }
    for (const warning of p.warnings) output.append(el("p", warning));
  }
  output.append(el("h2", "Delivered runs"));
  if (!result.rows.length && !result.sectionError)
    output.append(el("p", "No matching runs."));
  else
    output.append(
      table(
        ["Source", "Outcome", "Reason", "Records observed", "Run updated"],
        result.rows.map((r) =>
          tr(
            runLink(r, r.collection_id),
            r.status + (r.probe === "true" ? " · probe" : ""),
            r.reason,
            r.observations,
            time(r.updated),
          ),
        ),
      ),
    );
  pager(result.pagination);
}
function inspectRun({
  run: r,
  attempts,
  pages,
  pagination,
  review,
  membership,
}) {
  const local = tab === "local";
  title("Run details", r.collection_id + " · " + r.id);
  if (!local)
    output.append(
      link("Review this run’s venue assignments", {
        tab: "venue-review",
        run: r.id,
      }),
    );
  output.append(
    pairs({
      Outcome: r.status,
      Reason: r.code ?? r.reason,
      Message: r.message,
      "Run issues": r.issue_codes?.join(", "),
      "Collection scope": r.scope?.basis,
      "All discovered page tasks exhausted": r.enumeration?.frontierExhausted,
      "Distinct publisher items": r.distinct_items,
      "Repeated publisher identities": r.duplicate_issue?.examples,
      "Terminal listing page reached": r.enumeration?.terminal,
      "Pages completed": r.pages_done,
      "Pages pending": r.pages_pending,
      "Pages failed": r.pages_failed,
      "Publisher total": r.expected_total,
      "Publisher total matched":
        r.expected_total == null ? null : r.enumeration?.countMatches,
      Quality: r.quality,
      "Records with conflicting or invalid fields":
        r.quality_metrics?.fields?.needsReview,
      "Records with location text": r.quality_metrics?.fields?.textLocation,
      "Records with publisher locality": r.quality_metrics?.fields?.city,
      "Records with coordinates": r.quality_metrics?.fields?.coordinates,
      "Records missing details": r.quality_metrics?.fields?.needsDetail,
      "Listing candidates observed": r.quality_metrics?.observed,
      "Listing candidates rejected": r.quality_metrics?.rejected,
      "Scope exclusions by reason": r.record_accounting?.exclusions,
      "Repeated listing writes": r.record_accounting?.listingDuplicates,
      "Duplicate candidates on a page":
        r.record_accounting?.candidateBalance?.duplicates,
      "Cards without a matching event link":
        r.record_accounting?.candidateBalance?.unmatchedCards,
      "Unexplained candidate balance":
        r.record_accounting?.candidateBalance?.unexplained,
      "Observed records": r.observations,
      "Saved listing records": r.saved_listings,
      Requests: r.requests,
      Started: time(r.created_at),
      "Last updated": time(r.journal_updated_at),
      ...(local
        ? {}
        : {
            "First delivery": time(r.first_delivered_at),
            Receipts: r.receipts,
          }),
      "Parser revision": r.config_revision,
      Build: r.build_id,
      Journal: r.journal,
      ...(r.capture_hash ? { "Run error capture": r.capture_hash } : {}),
    }),
  );
  if (membership) {
    output.append(
      el("h2", "Same-day listing comparison"),
      pairs({
        "Previous run": runLink({ id: membership.previous_run }),
        "Observed in both runs": membership.shared,
        "Only in this run": membership.current_only,
        "Only in the previous run": membership.previous_only,
      }),
    );
    const examples = [
      ...membership.current_examples.map((x) => ["This run", x]),
      ...membership.previous_examples.map((x) => ["Previous run", x]),
    ];
    if (examples.length)
      output.append(
        table(
          ["Observed only in", "Publisher identity", "Title"],
          examples.map(([side, x]) => tr(side, x.recordKey, x.title)),
        ),
      );
  }
  if (r.quality_failures?.length) {
    output.append(
      el("h2", "Failed quality rules"),
      table(
        ["Rule", "Field", "Measured", "Threshold"],
        r.quality_failures.map((failure) =>
          tr(failure.rule, failure.field, failure.actual, failure.expected),
        ),
      ),
    );
  }
  if (review?.length) {
    output.append(
      el("h2", "Records requiring field review"),
      table(
        ["Event", "Issues on this run"],
        review.map((row) =>
          tr(
            row.event_id
              ? link(row.title, { tab: "events", event: row.event_id })
              : row.title,
            row.issues?.join(", "),
          ),
        ),
      ),
    );
    if (r.quality_metrics?.fields?.needsReview > review.length)
      output.append(
        el("p", "Showing the first " + review.length + " affected records."),
      );
  }
  if (attempts.length)
    output.append(
      el("h2", "Attempts"),
      table(
        ["Attempt", "Started", "Finished", "Outcome"],
        attempts.map((a) =>
          tr(
            a.number,
            time(a.started_at),
            time(a.finished_at),
            a.outcome ?? a.error,
          ),
        ),
      ),
    );
  output.append(el("h2", "Page failures and extraction issues"));
  if (!pages.rows.length)
    output.append(
      el(
        "p",
        "No page-level failure or rejection was recorded for this run. Check its stop reason and run issues above.",
      ),
    );
  for (const p of pages.rows) {
    const archived = (value) =>
      value == null ? "Unknown" : value ? "Yes" : "Metadata only";
    const entry = details(
      "Page " +
        p.page_id +
        " · " +
        p.kind +
        " · " +
        (p.code ?? p.state) +
        (p.organizer_reviews?.length
          ? " · " + p.organizer_reviews.length + " organizer date review(s)"
          : ""),
      pairs({
        URL: p.url,
        Tries: p.tries,
        Error: p.message,
        "Rejected candidates": p.rejected,
        "Scope exclusions": p.exclusions,
        "Page capture": p.content_hash,
        "Error capture": p.error_capture_hash,
        ...(!local && p.content_hash
          ? { "Page bytes in PostgreSQL": archived(p.page_archived) }
          : {}),
        ...(!local && p.error_capture_hash
          ? { "Error bytes in PostgreSQL": archived(p.error_archived) }
          : {}),
      }),
    );
    for (const issue of Array.isArray(p.issues)
      ? p.issues.filter((item) => item && typeof item === "object")
      : [])
      entry.append(
        el("h3", issue.code ?? "Parser issue"),
        pairs(
          Object.fromEntries(
            Object.entries(issue).filter(([k]) => k !== "code"),
          ),
        ),
      );
    for (const claim of p.organizer_reviews ?? []) {
      const organizer = el("a", claim.organizer_url);
      organizer.href = claim.organizer_url;
      entry.append(
        el("h3", claim.title + " · " + claim.source_item_id),
        pairs({
          "Publisher date range":
            claim.original_start + " – " + claim.original_end,
          "Original publisher capture": claim.source_hash,
          "Organizer date review": claim.reviewed_start
            ? claim.reviewed_start + " – " + claim.reviewed_end
            : "Unresolved",
          "Organizer evidence": organizer,
          Observed: time(claim.observed_at),
          "Date evidence": claim.excerpt,
          "Review basis": claim.basis,
          "Organizer capture": claim.organizer_hash,
        }),
      );
    }
    if (p.replay) entry.append(el("pre", p.replay));
    entry.open = pages.rows.length === 1;
    output.append(entry);
  }

  pager(pagination);
  if (r.replay)
    output.append(
      el("h2", "Replay saved inputs"),
      el(
        "p",
        "From the project checkout that holds this journal and its captures, run the frozen parser configuration against the saved pages.",
      ),
      el("pre", r.replay),
    );
}
function sources({ sources: rows }) {
  title(
    "Source coverage",
    "Every registered collection and its latest delivered run.",
  );
  output.append(
    table(
      [
        "Collection",
        "Publisher",
        "Market or group",
        "Latest delivery outcome",
        "Reason",
      ],
      rows.map((s) =>
        tr(
          link(s.id, { tab: "events", source: s.id }),
          s.publisher,
          s.group,
          s.latest ? runLink(s.latest, s.latest.status) : "No delivered run",
          s.latest?.reason,
        ),
      ),
    ),
  );
}
function local(data) {
  title(
    "Local journals",
    "Delivery failures are recorded beside the crawler journal. These records are available during a database outage.",
  );
  if (data.warnings.length)
    output.append(
      el("p", "Could not inspect these outboxes: " + data.warnings.join(", ")),
    );
  output.append(el("h2", "Recorded delivery failures"));
  if (data.failures.length)
    output.append(
      table(
        ["Stage", "Journal", "Run", "Error", "Last attempt"],
        data.failures.map((r) =>
          tr(
            r.stage,
            r.journal,
            r.run_id
              ? link(r.run_id, { tab, journal: r.key, run: r.run_id })
              : "Before run selection",
            r.detail ? details(r.error, pairs(r.detail)) : r.error,
            time(r.updated),
          ),
        ),
      ),
    );
  else
    output.append(
      el(
        "p",
        "No unresolved delivery failures in the readable development outboxes.",
      ),
    );
  const key = data.selected;
  form(
    select(
      "Inspect a local journal",
      "journal",
      [["", "Select a journal"], ...data.journals.map((j) => [j.key, j.label])],
      key,
    ),
  );
  if (data.runs) {
    const r = data.runs;
    output.append(
      el("h2", "Journal runs"),
      table(
        ["Source", "Outcome", "Reason", "Updated"],
        r.rows.map((x) =>
          tr(
            link(x.collection_id, { tab, journal: key, run: x.id }),
            x.status,
            x.code ?? x.reason,
            time(x.updated),
          ),
        ),
      ),
    );
    pager(data.pagination);
  }
}
function previews({ reports: list, selected: key, report }) {
  title(
    "Manual previews",
    "Compare a foreground collection with its previous verified run and the delivered development baseline.",
  );
  if (!key) {
    output.append(
      el(
        "p",
        "No saved preview. Run npm run preview:refresh from the primary checkout.",
      ),
    );
    return;
  }
  form(
    select(
      "Saved preview",
      "report",
      list.map((k) => [k, k]),
      key,
    ),
  );
  if (!report) return;
  if (report.dev_error)
    output.append(el("p", "Development comparison unavailable."));
  for (const s of report.sources) {
    output.append(
      el("h2", s.source + " · " + s.status),
      el("p", (s.count ?? "Unknown") + " verified records"),
    );
    if (s.reason || s.error) output.append(el("p", s.reason ?? s.error));
    if (s.run)
      output.append(
        link("Inspect preview run", {
          tab: "local",
          journal: report.journal,
          run: s.run,
        }),
      );
    for (const [name, label] of [
      ["previous", "Previous manual run"],
      ["development", "Delivered baseline"],
    ]) {
      const c = s[name];
      if (!c) continue;
      const section = details(label + " · " + c.state);
      if (c.state === "compared") {
        section.append(
          el(
            "p",
            c.unchanged +
              " records with unchanged event facts, including " +
              c.provenance_only.length +
              " with location evidence changes.",
          ),
        );
        for (const [kind, label] of [
          ["added", "added"],
          ["changed", "with changed event facts"],
          ["provenance_only", "with location evidence changes only"],
          ["absent", "absent"],
          ["expired", "expired"],
        ]) {
          section.append(
            details(
              c[kind].length + " " + label,
              ...c[kind].map((row) =>
                el(
                  "div",
                  el("strong", row.title ?? row.id),
                  pairs(row.fields ?? row),
                ),
              ),
            ),
          );
        }
      }
      output.append(section);
    }
    if (s.baseline_records?.length)
      output.append(
        details(
          "Baseline records",
          ...s.baseline_records.map((r) => el("p", r.title ?? r.id)),
        ),
      );
  }
}
function venueLink(v, from) {
  return link(v.name, {
    tab: "venues",
    venue: v.id,
    ...(from ? { from } : {}),
  });
}
function external(label, href) {
  try {
    const url = new URL(href);
    if (url.protocol === "https:" || url.protocol === "http:") {
      const a = el("a", label);
      a.href = url.href;
      return a;
    }
  } catch {}
  return label;
}
function venueDetail({ venue: v, city, from, events, total, pagination }) {
  title(v.name, [v.street_address, city.name].filter(Boolean).join(" · "));
  output.append(
    pairs({
      "Place type": v.venue_type,
      "Parent place": v.parent_name,
      ...(v.address_note ? { "Address evidence": v.address_note } : {}),
      "Verified point": v.pin_source
        ? v.pin_source + " · " + v.pin_precision
        : "Awaiting review",
      "Last place verification": time(v.verified_at),
      "Place reference": external("Open directory", v.reference_url),
      City: link(city.name + " venue map", {
        tab: "venues",
        city: city.id,
        from,
      }),
    }),
    el("h2", "Upcoming events"),
    el("p", total + " occurrences in the 90-day window starting " + from + "."),
    table(
      ["Date", "Event", "Publisher", "Attendance / location"],
      events.map((e) =>
        tr(
          e.date,
          e.sources[0]?.event
            ? link(e.title, { event: e.sources[0].event })
            : e.title,
          el(
            "div",
            e.sources.map((s) => el("div", external(s.publisher, s.url))),
          ),
          e.sources
            .map((s) =>
              [s.attendance, s.role, s.label].filter(Boolean).join(" · "),
            )
            .join(" / "),
        ),
      ),
    ),
  );
  pager(pagination);
}
function venueReview(data) {
  title(
    "Venue review",
    "Latest delivered run per source. Open an example to inspect its location claim and collection evidence.",
  );
  form(
    select(
      "Source",
      "source",
      [
        ["", "All delivered sources"],
        ...data.sources.map((s) => [
          s.collection_id,
          s.collection_id + " · " + s.status,
        ]),
      ],
      data.filters.source,
    ),
  );
  if (data.filters.run)
    output.append(
      el("p", "Selected run · ", runLink({ id: data.filters.run })),
    );
  if (data.summary.length)
    output.append(
      table(
        ["Venue outcome", "Place claims", "Occurrences"],
        data.summary.map((r) => tr(r.outcome, r.claims, r.occurrences)),
      ),
    );
  const unindexed = data.sources.filter(
    (s) =>
      !s.indexed &&
      (!data.filters.source || s.collection_id === data.filters.source),
  );
  if (unindexed.length)
    output.append(
      details(
        "Scopes with no indexed place claims (" + unindexed.length + ")",
        ...unindexed.map((s) =>
          el(
            "p",
            runLink({ id: s.run_id }, s.collection_id + " · " + s.status),
          ),
        ),
      ),
    );
  if (!data.rows.length)
    output.append(el("p", "No open place claims in this selection."));
  else
    output.append(
      table(
        ["Occurrences", "Source location", "Decision", "Evidence"],
        data.rows.map((r) =>
          tr(
            r.occurrences,
            el(
              "div",
              r.labels.filter(Boolean).join(" / ") || "No location supplied",
              el(
                "small",
                r.publisher + " · " + (r.native_id ?? r.collection_id),
              ),
            ),
            el(
              "div",
              r.outcome,
              r.suggestions.length
                ? el(
                    "small",
                    "Candidates: " +
                      r.suggestions
                        .map((v) => v.name + " (" + v.city + ")")
                        .join(", "),
                  )
                : null,
            ),
            details(
              "Inspect claim",
              pairs({
                Event: r.event_id
                  ? link("Open event", { event: r.event_id })
                  : r.record_key,
                Run: runLink({ id: r.run_id }),
                "Source page": external("Open source", r.capture_url),
                "Capture SHA-256": r.capture_hash,
                Observed: r.claim,
                Review: r.review,
              }),
            ),
          ),
        ),
      ),
    );
  pager(data.pagination);
}
function cityVenues(data) {
  const { city, from, counts } = data;
  title("Venue map", city.name + " · 90 days starting " + from);
  const day = el("input");
  day.type = "date";
  day.name = "from";
  day.value = from;
  const bounds = el("input");
  bounds.name = "bbox";
  bounds.placeholder = "west,south,east,north";
  if (data.bounds) bounds.value = data.bounds.join(",");
  // Omit a blank optional filter from the submitted URL.
  form(
    select(
      "City",
      "city",
      data.cities.map((c) => [c.id, c.name]),
      city.id,
    ),
    el("label", "From", day),
    el("label", "Map bounds", bounds),
  );
  bounds.form.addEventListener("submit", () => {
    if (!bounds.value.trim()) bounds.disabled = true;
  });
  output.append(
    el(
      "p",
      counts.mappedOccurrences +
        " mapped occurrences · " +
        counts.cityOccurrences +
        " across all reviewed venues in this city. " +
        counts.direct +
        " direct pins · " +
        counts.parent +
        " parent-building pins.",
    ),
  );
  if (data.bounds && !data.venues.length)
    output.append(
      link("Show all city venues", { tab: "venues", city: city.id, from }),
    );
  if (data.venues.length) {
    const width = 720,
      height = 330,
      ns = "http://www.w3.org/2000/svg";
    const node = (tag, attrs) => {
      const n = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
      return n;
    };
    const svg = node("svg", {
      viewBox: "0 0 720 330",
      class: "venue-map",
      "aria-label": city.name + " venue locations, north up",
    });
    const lon = data.venues.map((v) => v.pin_longitude),
      lat = data.venues.map((v) => v.pin_latitude);
    const [w, s, e, n] = data.bounds ?? [
      Math.min(...lon),
      Math.min(...lat),
      Math.max(...lon),
      Math.max(...lat),
    ];
    const aspect = Math.max(0.01, Math.cos(((n + s) * Math.PI) / 360)),
      scale = Math.min(
        (width - 70) / Math.max(0.001, (e - w) * aspect),
        (height - 60) / Math.max(0.001, n - s),
      );
    const cx = (w + e) / 2,
      cy = (s + n) / 2,
      dx = Math.max(0.001, e - w),
      dy = Math.max(0.001, n - s);
    const zoom = (label, factor) =>
      link(label, {
        tab: "venues",
        city: city.id,
        from,
        bbox: [
          Math.max(-180, cx - dx * factor),
          Math.max(-90, cy - dy * factor),
          Math.min(180, cx + dx * factor),
          Math.min(90, cy + dy * factor),
        ]
          .map((v) => v.toFixed(6))
          .join(","),
      });
    output.append(
      el(
        "p",
        zoom("Zoom in", 0.3),
        " · ",
        zoom("Zoom out", 0.9),
        " · ",
        link("All city venues", { tab: "venues", city: city.id, from }),
      ),
    );
    const point = (x, y) => [
      width / 2 + (x - (e + w) / 2) * aspect * scale,
      height / 2 - (y - (n + s) / 2) * scale,
    ];
    for (const geometry of data.context?.footprints ?? []) {
      const polygons =
        geometry.type === "MultiPolygon"
          ? geometry.coordinates
          : [geometry.coordinates];
      for (const rings of polygons) {
        const d = rings
          .map(
            (r) =>
              r
                .map(
                  ([lon, lat], i) =>
                    (i ? "L" : "M") +
                    point(lon, lat)
                      .map((n) => n.toFixed(2))
                      .join(" "),
                )
                .join(" ") + "Z",
          )
          .join(" ");
        svg.append(
          node("path", { d, class: "footprint", "fill-rule": "evenodd" }),
        );
      }
    }
    const venuesByPoint = new Map();
    for (const [i, venue] of data.venues.entries()) {
      const key = JSON.stringify([venue.pin_longitude, venue.pin_latitude]);
      if (!venuesByPoint.has(key)) venuesByPoint.set(key, []);
      venuesByPoint.get(key).push({ venue, number: i + 1 });
    }
    for (const venues of venuesByPoint.values()) {
      const [{ venue }] = venues;
      const [x, y] = point(venue.pin_longitude, venue.pin_latitude);
      const marker =
        venues.length === 1
          ? node("a", {
              href:
                "?" +
                new URLSearchParams({ tab: "venues", venue: venue.id, from }),
              "aria-label": venue.name,
            })
          : node("g", {
              role: "img",
              "aria-label":
                "Shared point for pins " +
                venues.map(({ number }) => number).join(", "),
            });
      const tip = node("title", {});
      tip.textContent = venues
        .map(
          ({ venue, number }) =>
            `${number}. ${venue.name} · ${venue.occurrences} occurrences`,
        )
        .join("\n");
      const label = node("text", {
        x: x + (x <= width / 2 ? 8 : -8),
        y: y - 5,
        "text-anchor": x <= width / 2 ? "start" : "end",
      });
      label.textContent = venues.map(({ number }) => number).join(" / ");
      marker.append(tip, node("circle", { cx: x, cy: y, r: 5 }), label);
      svg.append(marker);
    }
    output.append(
      svg,
      el(
        "small",
        "North ↑ · Labels list the pins at each reviewed point. Open each venue from the table below.",
      ),
    );
  }
  if (data.context)
    output.append(
      el(
        "p",
        external(
          "University of Chicago campus map data",
          data.context.reference_url,
        ),
      ),
    );
  const rows = data.venues.map((v, i) =>
    tr(
      i + 1,
      venueLink(v, from),
      v.occurrences,
      v.pin_source + " · " + v.pin_precision,
      external(
        "Street map",
        "https://www.openstreetmap.org/?mlat=" +
          v.pin_latitude +
          "&mlon=" +
          v.pin_longitude +
          "#map=18/" +
          v.pin_latitude +
          "/" +
          v.pin_longitude,
      ),
    ),
  );
  if (rows.length)
    output.append(table(["Pin", "Venue", "Occurrences", "Point", "Map"], rows));
  if (data.unmapped.length)
    output.append(
      el("h2", "Venues awaiting a verified point"),
      table(
        ["Venue", "Occurrences"],
        data.unmapped.map((v) => tr(venueLink(v, from), v.occurrences)),
      ),
    );
  if (!counts.representedVenues)
    output.append(el("p", "No reviewed venues have events in this window."));
}

for (const [key, label] of Object.entries(views)) {
  const a = link(label, { tab: key });
  if (tab === key) a.setAttribute("aria-current", "page");
  $("nav").append(a);
}
output.textContent = "Loading…";
try {
  const response = await fetch($("#page-json").href);
  const page = await response.json();
  if (!response.ok && !page.sectionError) throw new Error(page.error);
  output.textContent = "";
  const render = {
    events: eventList,
    source: eventList,
    event: eventHistory,
    collections: runs,
    collection: inspectRun,
    sources,
    venues: cityVenues,
    venue: venueDetail,
    "venue-review": venueReview,
    journals: local,
    journal: local,
    "local-run": inspectRun,
    previews,
    preview: previews,
  };
  render[page.view](page);
  if (page.sectionError) showError(page.sectionError.message);
} catch (error) {
  output.textContent = "";
  showError(error.message);
}
