import { fieldSummary } from "./event-fields.mjs";

export const coverageFields = [
  "startDate",
  "endDate",
  "startTime",
  "endTime",
  "startBoundary",
  "endBoundary",
  "textLocation",
  "physicalLocation",
  "physicalCity",
  "city",
  "coordinates",
];

const isOnlineOnly = (record) =>
  Array.isArray(record.placeClaims) &&
  record.placeClaims.length > 0 &&
  record.placeClaims.every((c) => c.attendance === "online");

const hasSiteFields = (loc) =>
  Boolean(
    loc &&
      (loc.venue || loc.streetAddress || loc.address || loc.formattedAddress),
  );

// Usable physical site evidence excludes locality/region/postal-only
// fallbacks and withheld/unknown/online claims (such as "TBD").
const hasPhysicalSite = (record) => {
  if (Array.isArray(record.placeClaims) && record.placeClaims.length > 0) {
    return record.placeClaims.some(
      (c) =>
        (c.attendance === "physical" || c.attendance === "hybrid") &&
        c.role !== "virtual" &&
        (hasSiteFields(c.location) || Boolean(c.address?.streetAddress)),
    );
  }
  return hasSiteFields(record.location);
};
export function validateQualityPolicy(policy) {
  if (!policy) return;
  if (!policy.scope || typeof policy.scope !== "string")
    throw new Error("Quality policy requires a scope");
  for (const key of ["minRecords", "baselineMinRecords"])
    if (
      policy[key] != null &&
      (!Number.isSafeInteger(policy[key]) || policy[key] < 1)
    )
      throw new Error(`Invalid quality ${key}`);
  for (const [field, value] of Object.entries(policy.minCoverage ?? {}))
    if (
      !coverageFields.includes(field) ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > 1
    )
      throw new Error(`Invalid quality coverage ${field}`);
  for (const key of ["maxRejectedRate", "maxReviewRate", "maxCoverageDrop"])
    if (
      policy[key] != null &&
      (!Number.isFinite(policy[key]) || policy[key] < 0 || policy[key] > 1)
    )
      throw new Error(`Invalid quality ${key}`);
}

// Rates describe source claims, not independent semantic approval. Unknown values stay null.
export function assessQuality(
  records,
  results,
  policy,
  baseline = null,
  emptyWindow = null,
) {
  validateQualityPolicy(policy);
  const physicalNeeded = records.filter((r) => !isOnlineOnly(r));
  const fields = {
      ...fieldSummary(records),
      startBoundary: records.filter(
        (r) => r.startLocal || (r.allDay === true && r.startDate),
      ).length,
      endBoundary: records.filter(
        (r) => r.endLocal || (r.allDay === true && r.endDate),
      ).length,
      physicalLocation: physicalNeeded.filter(hasPhysicalSite).length,
      physicalCity: physicalNeeded.filter((r) => Boolean(r.location?.locality))
        .length,
    },
    rates = Object.fromEntries(
      coverageFields.map((key) => [
        key,
        key === "physicalLocation" || key === "physicalCity"
          ? physicalNeeded.length
            ? fields[key] / physicalNeeded.length
            : 0
          : records.length
            ? fields[key] / records.length
            : 0,
      ]),
    ),
    // Detail enrichment describes the same listing observations again.
    // Keep both rejection counts on the listing/API population.
    enumeration = results.filter((r) => r.acquisition?.kind !== "detail"),
    rejected = enumeration.reduce((n, r) => n + (r.rejected ?? 0), 0),
    observed = enumeration.reduce((n, r) => n + (r.observedCount ?? 0), 0),
    metrics = {
      fields,
      rates,
      rejected,
      observed,
      rejectedRate: observed ? rejected / observed : 0,
      reviewRate: records.length ? fields.needsReview / records.length : 0,
    },
    failures = [];
  const fail = (rule, actual, expected, field) =>
    failures.push({
      code: "source_quality_failed",
      rule,
      field,
      actual,
      expected,
    });
  if (policy && !emptyWindow) {
    if (records.length < (policy.minRecords ?? 1))
      fail("minRecords", records.length, policy.minRecords ?? 1);
    for (const [field, minimum] of Object.entries(policy.minCoverage ?? {}))
      if (rates[field] < minimum)
        fail("minCoverage", rates[field], minimum, field);
    if (
      policy.maxRejectedRate != null &&
      metrics.rejectedRate > policy.maxRejectedRate
    )
      fail("maxRejectedRate", metrics.rejectedRate, policy.maxRejectedRate);
    if (
      policy.maxReviewRate != null &&
      metrics.reviewRate > policy.maxReviewRate
    )
      fail("maxReviewRate", metrics.reviewRate, policy.maxReviewRate);
    if (
      baseline?.scope === policy.scope &&
      baseline.metrics?.fields.records >= (policy.baselineMinRecords ?? 20) &&
      policy.maxCoverageDrop != null
    )
      for (const field of coverageFields) {
        // Apply physicalLocation/physicalCity baseline drop checks only to
        // sources opting into them, and skip raw textLocation/city drops on
        // those sources so online-share growth does not trip while physical
        // site and locality regressions are still caught on comparable rates.
        const usesPhysicalGate =
          policy.minCoverage?.physicalLocation != null ||
          policy.minCoverage?.physicalCity != null;
        if (
          (field === "physicalLocation" || field === "physicalCity") &&
          !usesPhysicalGate
        )
          continue;
        if (
          usesPhysicalGate &&
          ((field === "textLocation" &&
            policy.minCoverage?.textLocation == null) ||
            (field === "city" && policy.minCoverage?.city == null))
        )
          continue;
        const baselineRate = baseline.metrics.rates[field];
        if (
          Number.isFinite(baselineRate) &&
          baselineRate - rates[field] > policy.maxCoverageDrop
        )
          fail(
            "maxCoverageDrop",
            rates[field],
            baselineRate - policy.maxCoverageDrop,
            field,
          );
      }
  }
  return {
    status: policy ? (failures.length ? "failed" : "passed") : "unconfigured",
    scope: policy?.scope ?? null,
    metrics,
    ...(emptyWindow ? { emptyWindow } : {}),
    failures,
    baselineCompared: !!(
      !emptyWindow &&
      policy &&
      baseline?.scope === policy.scope &&
      baseline.metrics?.fields.records >= (policy.baselineMinRecords ?? 20) &&
      policy.maxCoverageDrop != null
    ),
  };
}
