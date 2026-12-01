const params = new URLSearchParams(location.search);
const views = {
  events: "Events",
  runs: "Collection runs",
  sources: "Sources",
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
    output.append(
      el("h2", "Local ingestion pilot"),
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
    for (const source of p.sources ?? []) {
      if (source.action === "held" || source.action === "active")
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
