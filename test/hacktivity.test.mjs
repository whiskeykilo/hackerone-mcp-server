import { test } from "node:test";
import assert from "node:assert/strict";

// Synthetic hacktivity rows; no live HackerOne requests.
const row = (id, disclosed, summary) => ({
  id,
  type: "report",
  attributes: disclosed
    ? { title: "Example stored XSS", disclosed: true, disclosed_at: "2020-01-02T00:00:00.000Z", severity_rating: "high" }
    : { disclosed: false },
  relationships: {
    program: { data: { attributes: { handle: "example-corp" } } },
    reporter: { data: { attributes: { username: "example-hacker" } } },
    ...(summary === undefined
      ? {}
      : { report_generated_content: { data: { type: "report_generated_content", attributes: { hacktivity_summary: summary } } } }),
  },
});

test("searchDisclosedReports returns the generated summary as ai_summary", async () => {
  const oldFetch = globalThis.fetch;
  process.env.H1_USERNAME = "test-user";
  process.env.H1_API_TOKEN = "test-token";
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ data: [
      row(1000001, true, "A synthetic summary of the finding."),
      row(1000002, true, undefined),
      row(1000003, false, "Must not leak from an undisclosed row."),
    ] }), { headers: { "content-type": "application/json" } });
  try {
    const { searchDisclosedReports } = await import(`../dist/h1client.js?case=hacktivity`);
    const out = await searchDisclosedReports({ disclosed_only: false });
    assert.equal(out.results[0].ai_summary, "A synthetic summary of the finding.");
    assert.equal(out.results[1].ai_summary, null, "a row without generated content reads null");
    assert.equal(out.results[2].ai_summary, null, "an undisclosed row never carries a summary");
  } finally {
    globalThis.fetch = oldFetch;
  }
});
