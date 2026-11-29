// Scheduling policy, free of I/O. One rule decides both what `schedule`
// enqueues and what `due` reports, so "why is this source not being collected"
// always has the same answer the scheduler acted on.
//
// Only evidence about the source may hold a source. A worker being stopped, a
// deploy changing the build, or an operator cancelling a run says nothing
// about the publisher, so none of them appears here.

// Collection health values written by Journal.finish that pause scheduling
// until the source is repaired, unblocked or validated.
export const HOLDING_HEALTH = new Set([
  "repair_needed",
  "blocked_access",
  "needs_validation",
  "probation",
]);

// Ticket codes earlier builds opened for worker events. They never described
// the source: they do not hold a schedule, and `repairs resolve` closes them.
export const WORKER_EVENT_CODES = new Set([
  "worker_stopping",
  "adapter_build_changed",
]);

export const holdsSchedule = (repair) =>
  repair.status !== "closed" && !WORKER_EVENT_CODES.has(repair.code);

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

// Where one collection stands at `now`. `collection` is a journal row;
// `repairs` are its tickets; `activeRun`, `lastAttempt` and `lastComplete` are
// `{ runId, status, at, notBefore }` summaries or null.
export function scheduleState(
  collection,
  {
    now,
    repairs = [],
    activeRun = null,
    lastAttempt = null,
    lastComplete = null,
  },
) {
  const intervalMs = collection.config.intervalHours * 3600000,
    enabled = !!collection.enabled,
    holding = repairs.filter(holdsSchedule),
    held = HOLDING_HEALTH.has(collection.health) || holding.length > 0;
  const hold = held
    ? {
        code: HOLDING_HEALTH.has(collection.health)
          ? collection.health
          : "open_repair",
        repairs: holding.map((r) => ({
          id: r.id,
          code: r.code,
          status: r.status,
        })),
      }
    : null;
  const due = collection.next_due <= now;
  return {
    id: collection.id,
    enabled,
    health: collection.health,
    intervalHours: collection.config.intervalHours,
    // Null until the collection has been scheduled once; it is then due now.
    nextDueAt: iso(collection.next_due),
    due,
    hold,
    activeRun: activeRun && {
      runId: activeRun.runId,
      status: activeRun.status,
      notBefore: iso(activeRun.notBefore),
    },
    lastAttempt: lastAttempt && {
      runId: lastAttempt.runId,
      status: lastAttempt.status,
      at: iso(lastAttempt.at),
    },
    lastComplete: lastComplete && {
      runId: lastComplete.runId,
      at: iso(lastComplete.at),
    },
    // Freshness in units of the collection's own interval; alerts and
    // reminders choose their thresholds from this.
    intervalsSinceComplete: lastComplete
      ? Math.floor((now - lastComplete.at) / intervalMs)
      : null,
    action: !enabled
      ? "disabled"
      : hold
        ? "held"
        : activeRun
          ? "active"
          : due
            ? "enqueue"
            : "waiting",
  };
}

// The scheduler enqueues exactly these. A due collection with active work is
// included: the journal coalesces it into that run and advances the due time.
export const schedulable = (state) => state.enabled && state.due && !state.hold;
