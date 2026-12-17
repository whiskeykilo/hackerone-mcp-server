// get_disclosed_report: synthetic page and timeline responses; no live HackerOne requests.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getDisclosedReport,
  setPublicReportDeps,
  PublicRateLimitError,
  USER_AGENT,
  MIN_INTERVAL_MS,
} from "../dist/public-report.js";

const ID = 1000010;
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });

const page = (overrides = {}) => ({
  id: ID,
  public: true,
  can_view_report: true,
  disclosed_at: "2020-01-05T00:00:00.000Z",
  submitted_at: "2020-01-01T00:00:00.000Z",
  title: "Example stored XSS",
  visibility: "full",
  vulnerability_information: "## Summary\nA synthetic report body.",
  substate: "resolved",
  severity: { rating: "high", score: 8.1 },
  weakness: { id: 62, name: "Cross-site Scripting (XSS) - Stored" },
  formatted_bounty: "$1,000",
  cve_ids: [],
  structured_scope: { asset_identifier: "app.example.com" },
  team: { handle: "example-corp", profile: { name: "Example Corp" } },
  summaries: [{ category: "team", content: "Team summary.", user: { username: "program_member_a" } }, { category: "researcher" }],
  ...overrides,
});

const timeline = (nodes) =>
  json({
    data: {
      report: {
        _id: String(ID),
        disclosed_at: "2020-01-05T00:00:00.000Z",
        activities: { edges: nodes.map((node) => ({ node })) },
      },
    },
  });

const NODES = [
  { __typename: "ActivitiesBugFiled", created_at: "2020-01-01T00:00:00.000Z", message: null, actor: { username: "example-hacker" } },
  { __typename: "ActivitiesComment", created_at: "2020-01-02T00:00:00.000Z", message: "Thanks, triaging.", actor: { username: "h1_analyst_a" } },
  { __typename: "ActivitiesComment", created_at: "2020-01-02T01:00:00.000Z", message: "hidden", internal: true, actor: { username: "h1_analyst_a" } },
  { __typename: "ActivitiesBugResolved", created_at: "2020-01-03T00:00:00.000Z", message: "Fixed.", actor: { handle: "example-corp" } },
];

let clock;
let calls;
let cacheFile;
function useResponses(responses) {
  const queue = [...responses];
  calls = [];
  setPublicReportDeps({
    fetch: async (url, init) => {
      calls.push({ url, init, at: clock });
      const next = queue.shift();
      if (!next) throw new Error("unexpected request");
      return typeof next === "function" ? next() : next;
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    cacheFile: () => cacheFile,
    runCap: () => 30,
  });
}

beforeEach(() => {
  clock = Date.parse("2020-02-01T00:00:00.000Z");
  cacheFile = join(mkdtempSync(join(tmpdir(), "h1-public-")), "cache", "reports.json");
});

test("a disclosed report returns body, metadata and the public timeline in order, without credentials", async () => {
  useResponses([json(page()), timeline(NODES)]);
  const r = await getDisclosedReport({ report_id: ID });
  assert.equal(r.disclosed, true);
  assert.equal(r.title, "Example stored XSS");
  assert.equal(r.body, "## Summary\nA synthetic report body.");
  assert.deepEqual(r.program, { handle: "example-corp", name: "Example Corp" });
  assert.equal(r.severity.rating, "high");
  assert.equal(r.weakness, "Cross-site Scripting (XSS) - Stored");
  assert.equal(r.bounty, "$1,000");
  assert.equal(r.note, null);
  assert.deepEqual(r.summaries, [{ category: "team", author: "program_member_a", content: "Team summary." }]);
  assert.deepEqual(r.timeline.map((t) => [t.type, t.author, t.message]), [
    ["BugFiled", "example-hacker", null],
    ["Comment", "h1_analyst_a", "Thanks, triaging."],
    ["BugResolved", "example-corp", "Fixed."],
  ]);
  assert.equal(r.cache.hit, false);
  assert.equal(r.cache.changed, null);
  assert.equal(calls[0].url, `https://hackerone.com/reports/${ID}.json`);
  assert.equal(calls[1].url, "https://hackerone.com/graphql");
  for (const c of calls) {
    assert.equal(c.init.credentials, "omit");
    assert.equal(c.init.redirect, "manual");
    assert.equal(c.init.headers["User-Agent"], USER_AGENT);
    assert.ok(!Object.keys(c.init.headers).some((h) => /^(authorization|cookie)$/i.test(h)));
  }
  assert.ok(calls[1].at - calls[0].at >= MIN_INTERVAL_MS, "requests are at least 1 s apart");
  assert.equal(statSync(cacheFile).mode & 0o777, 0o600);
});

test("a limited disclosure has no body and says so", async () => {
  useResponses([json(page({ visibility: "no-content", vulnerability_information: "" })), timeline([])]);
  const r = await getDisclosedReport({ report_id: ID });
  assert.equal(r.body, null);
  assert.match(r.note, /Limited disclosure/);
});

for (const [name, response, reason] of [
  ["a redirect to login", () => new Response(null, { status: 302, headers: { location: "https://hackerone.com/users/sign_in" } }), /redirects/],
  ["a 404", () => new Response("not found", { status: 404, headers: { "content-type": "text/html" } }), /HTTP 404/],
  ["a private report", () => json(page({ public: false, disclosed_at: null, title: "SECRET TITLE" })), /not publicly disclosed/],
  ["an HTML shell", () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }), /did not return report data/],
]) {
  test(`${name} returns only "not disclosed"`, async () => {
    useResponses([response]);
    const r = await getDisclosedReport({ report_id: ID });
    assert.deepEqual(Object.keys(r).sort(), ["disclosed", "reason", "report_id"]);
    assert.equal(r.disclosed, false);
    assert.match(r.reason, reason);
    assert.equal(calls.length, 1, "no timeline query for a report that is not disclosed");
    assert.doesNotMatch(JSON.stringify(r), /SECRET/);
  });
}

test("a short 429 waits Retry-After and retries once", async () => {
  useResponses([json({}, 429, { "retry-after": "3" }), json(page()), timeline(NODES)]);
  const r = await getDisclosedReport({ report_id: ID });
  assert.equal(r.disclosed, true);
  assert.ok(calls[1].at - calls[0].at >= 3000);
});

test("a long 429 stops and blocks further calls until Retry-After passes", async () => {
  useResponses([json({}, 429, { "retry-after": "600" })]);
  await assert.rejects(getDisclosedReport({ report_id: ID }), PublicRateLimitError);
  await assert.rejects(getDisclosedReport({ report_id: ID + 1 }), /wait \d+ s/);
  assert.equal(calls.length, 1);
});

test("the per-run cap refuses further requests", async () => {
  useResponses([json(page()), timeline(NODES)]);
  setPublicReportDeps({
    fetch: async () => json(page()),
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    cacheFile: () => cacheFile,
    runCap: () => 1,
  });
  await assert.rejects(getDisclosedReport({ report_id: ID }), /cap reached: 1/);
});

test("the cache serves a fresh copy and re-reads a stale one, reporting a change", async () => {
  useResponses([json(page()), timeline(NODES)]);
  const first = await getDisclosedReport({ report_id: ID });
  const stored = JSON.parse(readFileSync(cacheFile, "utf8")).reports[String(ID)];
  assert.deepEqual(Object.keys(stored).sort(), ["fetched_at", "report_id", "sha256", "text", "url"]);

  clock += 2 * 86_400_000;
  useResponses([]);
  const hit = await getDisclosedReport({ report_id: ID });
  assert.equal(hit.cache.hit, true);
  assert.equal(hit.cache.sha256, first.cache.sha256);

  clock += 8 * 86_400_000;
  useResponses([json(page({ title: "Example stored XSS (edited)" })), timeline(NODES)]);
  const stale = await getDisclosedReport({ report_id: ID });
  assert.equal(stale.cache.hit, false);
  assert.equal(stale.cache.changed, true);
  assert.equal(stale.cache.previous_sha256, first.cache.sha256);

  useResponses([() => new Response(null, { status: 302, headers: { location: "/users/sign_in" } })]);
  const gone = await getDisclosedReport({ report_id: ID, refresh: true });
  assert.equal(gone.disclosed, false);
  assert.equal(JSON.parse(readFileSync(cacheFile, "utf8")).reports[String(ID)], undefined, "an undisclosed report leaves the cache");
});
