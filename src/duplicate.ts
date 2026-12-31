// ── Original of a duplicate report ────────────────────────────────
// GET /hackers/reports/{id} carries, for a duplicate, attributes.original_report_id
// and relationships.duplicate_of: what the report page shows its reporter about
// the original. Both are structured fields. The triager's message is never
// parsed for a report number.

const NOT_IN_API = {
  severity_score: "The public API returns only the severity rating of the original.",
  bounty_awarded:
    "The public API does not say whether the original was awarded a bounty. This is unknown, not 'no bounty'.",
};

/**
 * The original of a report closed as a duplicate, or null for any other state.
 * Every null field has its reason in `unavailable`.
 */
export function mapDuplicateOf(r: any) {
  if (r?.attributes?.state !== "duplicate") return null;
  const data = r.relationships?.duplicate_of?.data;
  const attrs = data?.attributes;
  const id = data?.id ?? r.attributes.original_report_id ?? null;
  const original = {
    id: id === null ? null : String(id),
    state: attrs?.state ?? null,
    submitted_at: attrs?.submitted_at ?? null,
    severity: attrs?.severity_rating ?? null,
    title: attrs?.title ?? null,
    severity_score: null,
    bounty_awarded: null,
  };
  const missing =
    original.id === null
      ? "HackerOne names no original for this duplicate."
      : attrs
        ? "HackerOne returned no value for this field of the original."
        : "HackerOne returned only the id of the original.";
  const unavailable: Record<string, string> = {};
  for (const [field, value] of Object.entries(original)) {
    if (value === null) unavailable[field] = missing;
  }
  if (original.id !== null) Object.assign(unavailable, NOT_IN_API);
  return { ...original, source: "public_api", unavailable };
}
