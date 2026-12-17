// ── Public disclosed-report reader ────────────────────────────────
// The Hacker API returns a disclosed report of another hacker with an empty
// body and no thread, and hacktivity gives only a summary. This module reads
// what the public report page shows, the way a logged-out browser does:
//
//   GET  https://hackerone.com/reports/<id>.json  (the page's report data)
//   POST https://hackerone.com/graphql            (the page's public timeline query)
//
// Limits, all enforced here:
//   - no credentials: no Authorization header, no cookie, redirects not followed
//   - disclosed reports only: anything that is not public and disclosed returns
//     { disclosed: false, reason } and nothing else
//   - read-only: one GET and one read query per report
//   - at most 1 request per second, at most RUN_CAP requests per server process,
//     429 honoured with Retry-After
//   - a local cache of pointer + text (id, url, fetched_at, sha256); an entry
//     older than max_age_days is re-read and the change is reported

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

export const PUBLIC_BASE = "https://hackerone.com";
export const USER_AGENT = `hackerone-mcp-server/${version} (+https://github.com/whiskeykilo/hackerone-mcp-server)`;
export const MIN_INTERVAL_MS = 1000;
export const DEFAULT_RUN_CAP = 30;
export const DEFAULT_MAX_AGE_DAYS = 7;
/** A Retry-After longer than this is reported, not waited out. */
export const MAX_RETRY_WAIT_MS = 30_000;

const TIMELINE_QUERY =
  "query($id:Int!){ report(id:$id){ _id disclosed_at activities(first:100, order_by:{direction:ASC, field:created_at}){ edges{ node{ __typename ... on ActivityInterface { created_at message internal actor{ __typename ... on User{ username } ... on Team{ handle } } } } } } } }";

// ── Injectable dependencies (tests replace them) ──────────────────
type Deps = {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  cacheFile: () => string;
  runCap: () => number;
};
const defaultDeps: Deps = {
  fetch: (...args) => globalThis.fetch(...args),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  cacheFile: () =>
    process.env.H1_PUBLIC_REPORT_CACHE ??
    join(homedir(), ".cache", "hackerone-mcp-server", "disclosed-reports.json"),
  runCap: () => {
    const n = Number(process.env.H1_PUBLIC_REPORT_RUN_CAP);
    return Number.isInteger(n) && n > 0 ? n : DEFAULT_RUN_CAP;
  },
};
let deps: Deps = { ...defaultDeps };
let lastRequestAt = -Infinity;
let requestCount = 0;
let blockedUntil = 0;

export function setPublicReportDeps(overrides: Partial<Deps>): void {
  deps = { ...defaultDeps, ...overrides };
  lastRequestAt = -Infinity;
  requestCount = 0;
  blockedUntil = 0;
}

export class PublicRateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublicRateLimitError";
  }
}

function retryAfterMs(value: string | null): number {
  if (!value) return 5_000;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - deps.now()) : 5_000;
}

async function publicRequest(url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const now = deps.now();
    if (now < blockedUntil) {
      throw new PublicRateLimitError(
        `HackerOne rate-limited the public report reader; wait ${Math.ceil((blockedUntil - now) / 1000)} s before the next call.`
      );
    }
    if (requestCount >= deps.runCap()) {
      throw new PublicRateLimitError(
        `Public report reader cap reached: ${deps.runCap()} requests in this server process. Restart the server for a new run.`
      );
    }
    const wait = lastRequestAt + MIN_INTERVAL_MS - now;
    if (wait > 0) await deps.sleep(wait);
    lastRequestAt = deps.now();
    requestCount++;
    const res = await deps.fetch(url, {
      ...init,
      credentials: "omit",
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
      headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...(init.headers ?? {}) },
    });
    if (res.status !== 429) return res;
    const delay = retryAfterMs(res.headers.get("retry-after"));
    blockedUntil = deps.now() + delay;
    if (attempt === 0 && delay <= MAX_RETRY_WAIT_MS) {
      await deps.sleep(delay);
      continue;
    }
    throw new PublicRateLimitError(
      `HackerOne returned 429 for the public report reader; Retry-After ${Math.ceil(delay / 1000)} s. Not retried.`
    );
  }
  throw new PublicRateLimitError("HackerOne kept returning 429; not retried.");
}

// ── Parsing ───────────────────────────────────────────────────────
export type NotDisclosed = { report_id: number; disclosed: false; reason: string };

function notDisclosed(report_id: number, reason: string): NotDisclosed {
  return { report_id, disclosed: false, reason };
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length ? v : null);

function parseReport(id: number, d: any) {
  const summaries = (Array.isArray(d.summaries) ? d.summaries : [])
    .filter((s: any) => str(s?.content))
    .map((s: any) => ({ category: str(s.category), author: str(s.user?.username), content: s.content }));
  const visibility = str(d.visibility);
  return {
    report_id: id,
    disclosed: true as const,
    url: `${PUBLIC_BASE}/reports/${id}`,
    title: str(d.title),
    program: { handle: str(d.team?.handle), name: str(d.team?.profile?.name) },
    asset: str(d.structured_scope?.asset_identifier),
    severity: { rating: str(d.severity?.rating) ?? str(d.severity_rating), score: d.severity?.score ?? null },
    weakness: str(d.weakness?.name),
    bounty: str(d.formatted_bounty),
    cve_ids: Array.isArray(d.cve_ids) ? d.cve_ids : [],
    substate: str(d.substate),
    submitted_at: str(d.submitted_at),
    disclosed_at: str(d.disclosed_at),
    visibility,
    body: str(d.vulnerability_information),
    summaries,
    note:
      visibility === "full"
        ? null
        : `Limited disclosure (visibility ${visibility ?? "unknown"}): the report body is not public; only the summaries and the public timeline are.`,
  };
}

function parseTimeline(json: any): { timeline: any[]; timeline_error: string | null } {
  const report = json?.data?.report;
  if (!report || !str(report.disclosed_at)) {
    return { timeline: [], timeline_error: "the public timeline query returned no disclosed report" };
  }
  const edges = Array.isArray(report.activities?.edges) ? report.activities.edges : [];
  const timeline = edges
    .map((e: any) => e?.node)
    .filter((n: any) => n && n.internal !== true)
    .map((n: any) => ({
      type: String(n.__typename ?? "").replace(/^Activities/, "") || null,
      created_at: str(n.created_at),
      author: str(n.actor?.username) ?? str(n.actor?.handle),
      message: str(n.message),
    }));
  return { timeline, timeline_error: null };
}

// ── Cache: pointer plus text ──────────────────────────────────────
type CacheEntry = { report_id: number; url: string; fetched_at: string; sha256: string; text: string };
type CacheFile = { reports: Record<string, CacheEntry> };

function readCache(): CacheFile {
  try {
    const data = JSON.parse(readFileSync(deps.cacheFile(), "utf8"));
    return data && typeof data.reports === "object" ? data : { reports: {} };
  } catch {
    return { reports: {} };
  }
}

function writeCache(cache: CacheFile): void {
  const file = deps.cacheFile();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
  renameSync(tmp, file);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// ── Tool entry point ──────────────────────────────────────────────
export async function getDisclosedReport(opts: {
  report_id: number;
  max_age_days?: number;
  refresh?: boolean;
}): Promise<unknown> {
  const id = opts.report_id;
  if (!Number.isInteger(id) || id <= 0) throw new Error("report_id must be a positive integer");
  const maxAgeDays = opts.max_age_days ?? DEFAULT_MAX_AGE_DAYS;
  const cache = readCache();
  const cached = cache.reports[String(id)];
  if (cached && !opts.refresh) {
    const ageDays = (deps.now() - Date.parse(cached.fetched_at)) / 86_400_000;
    if (ageDays < maxAgeDays) {
      return {
        ...JSON.parse(cached.text),
        cache: { hit: true, fetched_at: cached.fetched_at, sha256: cached.sha256, age_days: Number(ageDays.toFixed(2)) },
      };
    }
  }

  const page = await publicRequest(`${PUBLIC_BASE}/reports/${id}.json`, { method: "GET" });
  const contentType = page.headers.get("content-type") ?? "";
  if (page.status !== 200 || !contentType.includes("application/json")) {
    await page.body?.cancel().catch(() => undefined);
    const reason =
      page.status >= 300 && page.status < 400
        ? "the public page redirects (login or private report)"
        : page.status === 200
          ? "the public page did not return report data"
          : `the public page returned HTTP ${page.status}`;
    return dropAndReport(cache, id, reason);
  }
  let data: any;
  try {
    data = await page.json();
  } catch {
    return dropAndReport(cache, id, "the public page returned unreadable data");
  }
  if (data?.public !== true || !str(data?.disclosed_at) || data?.can_view_report === false || Number(data?.id) !== id) {
    return dropAndReport(cache, id, "the report is not publicly disclosed");
  }
  const report = parseReport(id, data);

  const timelineRes = await publicRequest(`${PUBLIC_BASE}/graphql`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: TIMELINE_QUERY, variables: { id } }),
  });
  let timeline: { timeline: any[]; timeline_error: string | null };
  if (timelineRes.status === 200 && (timelineRes.headers.get("content-type") ?? "").includes("application/json")) {
    timeline = parseTimeline(await timelineRes.json().catch(() => null));
  } else {
    await timelineRes.body?.cancel().catch(() => undefined);
    timeline = { timeline: [], timeline_error: `the public timeline query returned HTTP ${timelineRes.status}` };
  }

  const result = { ...report, ...timeline };
  const text = JSON.stringify(result);
  const digest = sha256(text);
  const fetchedAt = new Date(deps.now()).toISOString();
  cache.reports[String(id)] = { report_id: id, url: report.url, fetched_at: fetchedAt, sha256: digest, text };
  writeCache(cache);
  return {
    ...result,
    cache: {
      hit: false,
      fetched_at: fetchedAt,
      sha256: digest,
      previous_sha256: cached?.sha256 ?? null,
      changed: cached ? cached.sha256 !== digest : null,
    },
  };
}

function dropAndReport(cache: CacheFile, id: number, reason: string): NotDisclosed {
  // A report that is no longer public must not be served from the cache.
  if (cache.reports[String(id)]) {
    delete cache.reports[String(id)];
    writeCache(cache);
  }
  return notDisclosed(id, reason);
}
