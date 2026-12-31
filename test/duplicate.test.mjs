// Runs against compiled output: `npm test` builds first. All data is synthetic.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { getReportBundle, searchReports } from "../dist/h1client.js";
import { cacheInvalidatePrefix } from "../dist/http.js";

const realFetch = globalThis.fetch;
const realEnv = { ...process.env };
let requests;
let body;

beforeEach(() => {
  process.env.H1_USERNAME = "example-hacker";
  process.env.H1_API_TOKEN = "synthetic";
  // The original must come from the public API alone.
  for (const key of Object.keys(process.env)) if (key.startsWith("H1_V2_")) delete process.env[key];
  cacheInvalidatePrefix("");
  requests = [];
  globalThis.fetch = async (url) => {
    requests.push(new URL(url));
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  process.env = { ...realEnv };
});

const report = (attributes, relationships = {}) => ({
  id: "1000010",
  type: "report",
  attributes: { title: "Example", closed_at: "2020-01-02T00:00:00.000Z", ...attributes },
  relationships,
});
const original = (attributes) => ({
  duplicate_of: { data: { id: "1000011", type: "original-report", attributes } },
});
const read = async (r) => {
  body = { data: r };
  return (await getReportBundle("1000010")).duplicate_of;
};

for (const state of ["triaged", "informative"]) {
  test(`get_report gives the ${state} original of a duplicate in one public API request`, async () => {
    const dup = await read(report(
      { state: "duplicate", original_report_id: "1000011" },
      original({ title: "Earlier example", state, severity_rating: "low", submitted_at: "2020-01-01T00:00:00.000Z" })
    ));
    const { unavailable, ...fields } = dup;
    assert.deepEqual(fields, {
      id: "1000011",
      state,
      submitted_at: "2020-01-01T00:00:00.000Z",
      severity: "low",
      title: "Earlier example",
      severity_score: null,
      bounty_awarded: null,
      source: "public_api",
    });
    assert.deepEqual(Object.keys(unavailable).sort(), ["bounty_awarded", "severity_score"]);
    assert.deepEqual(requests.map((u) => u.host), ["api.hackerone.com"]);
  });
}

test("a hidden title and a missing rating are marked unavailable", async () => {
  const dup = await read(report(
    { state: "duplicate", original_report_id: "1000011" },
    original({ title: null, state: "triaged", severity_rating: null, submitted_at: "2020-01-01T00:00:00.000Z" })
  ));
  assert.equal(dup.state, "triaged");
  assert.deepEqual(Object.keys(dup.unavailable).sort(), ["bounty_awarded", "severity", "severity_score", "title"]);
});

test("only the id is returned when the relationship is absent", async () => {
  const dup = await read(report({ state: "duplicate", original_report_id: 1000011 }));
  assert.equal(dup.id, "1000011");
  assert.equal(dup.state, null);
  assert.match(dup.unavailable.state, /only the id/);
});

test("a number in the triager's message is not taken for the original", async () => {
  const dup = await read(report({ state: "duplicate", original_report_id: null }, {
    activities: { data: [{ id: "50000001", type: "activity-bug-duplicate", attributes: { message: "Duplicate of #1000011" } }] },
  }));
  assert.equal(dup.id, null);
  for (const [field, value] of Object.entries(dup)) {
    if (value === null) assert.match(dup.unavailable[field], /names no original/);
  }
});

test("a report that is not a duplicate has a null duplicate_of", async () => {
  assert.equal(await read(report({ state: "triaged", original_report_id: null })), null);
});

test("search_reports adds the original's id to duplicate rows with no extra request", async () => {
  body = {
    data: [
      report({ state: "duplicate", original_report_id: "1000011" }),
      { ...report({ state: "resolved", original_report_id: null }), id: "1000012" },
    ],
    links: {},
  };
  const { results } = await searchReports({});
  assert.equal(results[0].original_report_id, "1000011");
  assert.equal("original_report_id" in results[1], false);
  assert.equal(requests.length, 1);
});
