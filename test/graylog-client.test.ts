import assert from "node:assert/strict";
import test from "node:test";

import type { ServerConfig } from "../src/config.js";
import { GraylogClient } from "../src/graylog-client.js";
import { Logger } from "../src/logger.js";
import { normalizeAbsoluteSearch, normalizeSearch } from "../src/policy.js";

function makeConfig(): ServerConfig {
  return {
    profile: "tst",
    baseUrl: new URL("http://graylog.example:9000/"),
    token: "read-only-token",
    streamIds: {
      tst_precision: "precision-stream",
      tst_workflow: "workflow-stream",
      prd_precision: "unused",
      prd_workflow: "unused",
    },
  };
}

const stream_key = "tst_precision";
const window = { from: "2026-08-14T00:00:00.000Z", to: "2026-08-14T01:00:00.000Z" };

function searchResponse(rows: object[], total = rows.length): Response {
  return new Response(JSON.stringify({ messages: rows.map((message) => ({ message })), total_results: total }));
}

// Early Graylog 4.3 legacy searches honor limit but ignore offset.
function prefixResponse(url: URL, rows: object[]): Response {
  return searchResponse(rows.slice(0, Number(url.searchParams.get("limit"))), rows.length);
}

test("search uses the fixed JSON endpoint, Stream filter, and field allowlist", async () => {
  let capturedUrl: URL | undefined;
  let capturedHeaders: Headers | undefined;
  const config = makeConfig();
  const client = new GraylogClient(config, async (input, init) => {
    capturedUrl = new URL(input instanceof Request ? input.url : input.toString());
    capturedHeaders = new Headers(init?.headers);
    return new Response(JSON.stringify({
      messages: [{
        index: "must-not-leak",
        message: {
          timestamp: "2026-08-04T11:14:26.440Z",
          source: "example-host",
          level: 4,
          app_name: "example-app",
          message: "example-message",
          full_message: "example-message\nError: example\n    at example",
          _id: "must-not-leak",
        },
      }],
      total_results: 94,
      from: "2026-08-04T11:09:30.409Z",
      to: "2026-08-04T11:14:30.409Z",
      time: 831,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  const result = await client.search(normalizeSearch("tst", { stream_key, query: "level:3" }));

  assert.equal(capturedUrl?.pathname, "/api/search/universal/relative");
  assert.equal(capturedUrl?.searchParams.get("filter"), "streams:precision-stream");
  assert.equal(
    capturedUrl?.searchParams.get("fields"),
    "timestamp,source,level,app_name,message,full_message",
  );
  assert.equal(capturedUrl?.searchParams.get("decorate"), "false");
  assert.equal(capturedUrl?.searchParams.get("sort"), "timestamp:desc");
  assert.equal(result.has_more, true);
  assert.equal(result.next_offset, 1);
  assert.ok(!("budget_truncated" in result));
  assert.equal(result.took_ms, 831);
  assert.equal(capturedHeaders?.get("Accept"), "application/json");
  assert.equal(
    capturedHeaders?.get("Authorization"),
    `Basic ${Buffer.from("read-only-token:token").toString("base64")}`,
  );
  assert.deepEqual(Object.keys(result.messages[0] ?? {}).sort(), [
    "app_name",
    "full_message",
    "level",
    "level_name",
    "message",
    "source",
    "timestamp",
  ]);
  assert.match(result.messages[0]?.full_message ?? "", /Error: example/);
  assert.equal(JSON.stringify(result).includes("must-not-leak"), false);
});

test("absolute search requests an ascending prefix with from/to and returns only the requested page", async () => {
  const rows = Array.from({ length: 27 }, (_, i) => ({ message: `row ${i}` }));
  let capturedUrl: URL | undefined;
  const client = new GraylogClient(makeConfig(), async (input) => {
    capturedUrl = new URL(input instanceof Request ? input.url : input.toString());
    return prefixResponse(capturedUrl, rows);
  });

  const result = await client.searchAbsolute(normalizeAbsoluteSearch("tst", {
    stream_key, ...window, query: "level:3", offset: 25, limit: 2, sort: "asc",
  }));

  assert.equal(capturedUrl?.pathname, "/api/search/universal/absolute");
  assert.equal(capturedUrl?.searchParams.get("from"), "2026-08-14T00:00:00.000Z");
  assert.equal(capturedUrl?.searchParams.get("to"), "2026-08-14T01:00:00.000Z");
  assert.equal(capturedUrl?.searchParams.has("range"), false);
  assert.equal(capturedUrl?.searchParams.get("sort"), "timestamp:asc");
  assert.equal(capturedUrl?.searchParams.get("offset"), "0");
  assert.equal(capturedUrl?.searchParams.get("limit"), "27");
  assert.deepEqual(result.messages, [{ message: "row 25" }, { message: "row 26" }]);
  assert.equal(result.total_results, 27);
  assert.equal(result.returned, 2);
  assert.equal(result.has_more, false);
  assert.equal(result.next_offset, undefined);
  assert.equal(capturedUrl?.searchParams.get("filter"), "streams:precision-stream");
  assert.equal(capturedUrl?.searchParams.get("fields"), "timestamp,source,level,app_name,message,full_message");
});

test("missing metadata stays nullable and absolute searches recover normalized bounds", async () => {
  const client = new GraylogClient(makeConfig(), async () => searchResponse([{ message: null }]));
  const relative = await client.search(normalizeSearch("tst", { stream_key }));
  assert.deepEqual(relative.messages, [{}]);
  assert.equal(relative.from, null);
  assert.equal(relative.to, null);
  assert.equal(relative.took_ms, null);

  const absolute = await client.searchAbsolute(normalizeAbsoluteSearch("tst", {
    stream_key, from: "2026-08-14T08:00:00+08:00", to: "2026-08-14T09:00:00+08:00",
  }));
  assert.equal(absolute.from, window.from);
  assert.equal(absolute.to, window.to);
  assert.equal(absolute.took_ms, null);
});

test("local paging enforces the exclusive upper bound even if Graylog returns extra rows", async () => {
  const rows = ["before", "first", "second", "after"].map((message) => ({ message }));
  const client = new GraylogClient(makeConfig(), async () => searchResponse(rows));
  const page = await client.search(normalizeSearch("tst", { stream_key, offset: 1, limit: 2 }));
  assert.deepEqual(page.messages, [{ message: "first" }, { message: "second" }]);
  assert.equal(page.total_results, 4);
  assert.equal(page.next_offset, 3);
  assert.ok(!("budget_truncated" in page));
});

test("logs a warning with the HTTP status when Graylog returns an error", async () => {
  const lines: string[] = [];
  const client = new GraylogClient(
    makeConfig(),
    async () => new Response("boom", { status: 503 }),
    new Logger("warn", (line) => lines.push(line)),
  );

  await assert.rejects(
    () => client.search(normalizeSearch("tst", { stream_key })),
    /HTTP 503/,
  );

  const entry = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
  assert.equal(entry.level, "warn");
  assert.equal(entry.status, 503);
  assert.match(String(entry.message), /HTTP error/);
});

test("deduplicates raw message text, omits nulls and marks only shortened fields", async () => {
  const rows = [
    { message: "same", full_message: "same", source: null, level: null },
    { message: "same-A", full_message: "same-B" },
    { message: "same", full_message: "same-B" },
    { message: null, full_message: "kept" },
    { message: "same-A", full_message: "same-A" },
    { message: null, full_message: null },
    { message: "abc🔍def" },
  ];
  const client = new GraylogClient(makeConfig(), async () => searchResponse(rows));
  const result = await client.search(normalizeSearch("tst", { stream_key, message_max_chars: 4 }));
  assert.deepEqual(result.messages, [
    { message: "same" },
    { message: "same…", full_message: "same…", truncated_fields: ["message", "full_message"] },
    { message: "same", full_message: "same…", truncated_fields: ["full_message"] },
    { full_message: "kept" },
    { message: "same…", truncated_fields: ["message"] },
    {},
    { message: "abc…", truncated_fields: ["message"] },
  ]);
  assert.ok(!("budget_truncated" in result));
  const unlimited = await client.search(normalizeSearch("tst", { stream_key, message_max_chars: 0 }));
  assert.deepEqual(unlimited.messages[1], rows[1]);
});

test("projection keeps full_message alone even if the upstream returns equal message and extra fields", async () => {
  const rows = [
    ...Array.from({ length: 12 }, () => ({ full_message: "skipped".repeat(50) })),
    { message: "text", full_message: "text", level: 3, timestamp: window.from, _id: "secret" },
    { full_message: "next" },
  ];
  let url: URL | undefined;
  const client = new GraylogClient(makeConfig(), async (input) => {
    url = new URL(String(input));
    return prefixResponse(url, rows);
  });
  const result = await client.search(normalizeSearch("tst", {
    stream_key, fields: ["full_message"], sort: "asc", offset: 12, limit: 1, max_total_chars: 32,
  }));
  assert.deepEqual(result.messages, [{ full_message: "text" }]);
  assert.equal(result.total_results, 14);
  assert.equal(result.next_offset, 13);
  assert.ok(!("budget_truncated" in result));
  assert.equal(url?.pathname, "/api/search/universal/relative");
  assert.equal(url?.searchParams.get("sort"), "timestamp:asc");
  assert.equal(url?.searchParams.get("offset"), "0");
  assert.equal(url?.searchParams.get("limit"), "13");
  assert.deepEqual(url?.searchParams.get("fields")?.split(",").sort(), ["full_message", "timestamp"]);
});

test("only projected integer syslog levels 0–7 gain names", async () => {
  const levels = [0, 1, 2, 3, 4, 5, 6, 7, 8, -1, 1.5];
  const client = new GraylogClient(makeConfig(), async () => searchResponse(levels.map((level) => ({ level }))));
  const result = await client.search(normalizeSearch("tst", { stream_key, fields: ["level"] }));
  assert.deepEqual(result.messages.map((row) => row.level), levels);
  assert.deepEqual(result.messages.map((row) => row.level_name), [
    "emergency", "alert", "critical", "error", "warning", "notice", "informational", "debug",
    undefined, undefined, undefined,
  ]);
});

test("budget counts escaped JSON, brackets and commas and resumes the exact prefix in a fixed window", async () => {
  const rows = [{ message: '一"\n' }, { message: "二\\" }, { message: "三".repeat(60) }, { message: "四" }];
  const requests: URL[] = [];
  const client = new GraylogClient(makeConfig(), async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    return prefixResponse(url, rows);
  });
  const budget = JSON.stringify(rows.slice(0, 2)).length;
  const page = (offset: number, max_total_chars: number) =>
    client.searchAbsolute(normalizeAbsoluteSearch("tst", { stream_key, ...window, offset, max_total_chars }));
  const first = await page(0, budget);
  assert.deepEqual(first.messages, rows.slice(0, 2));
  assert.equal(first.returned, 2);
  assert.equal(first.has_more, true);
  assert.equal(first.next_offset, 2);
  assert.equal(first.budget_truncated, true);
  const last = await page(first.next_offset, 0);
  assert.deepEqual(requests.map(({ searchParams }) => searchParams.get("offset")), ["0", "0"]);
  assert.deepEqual(requests.map(({ searchParams }) => searchParams.get("limit")), ["50", "52"]);
  assert.deepEqual([...first.messages, ...last.messages], rows);
  assert.equal(last.has_more, false);
  assert.equal(last.next_offset, undefined);
  assert.ok(!("budget_truncated" in last));
  assert.deepEqual((await page(0, budget - 1)).messages, rows.slice(0, 1));
});

test("zero total budget returns a large page while the independent field cap still applies", async () => {
  const rows = [{ message: "a".repeat(70_000) }, { message: "b".repeat(70_000) }];
  const client = new GraylogClient(makeConfig(), async () => searchResponse(rows));
  const result = await client.search(normalizeSearch("tst", {
    stream_key, max_total_chars: 0, message_max_chars: 40_000,
  }));
  assert.equal(result.returned, 2);
  assert.ok(JSON.stringify(result.messages).length > 64_000);
  assert.ok(!("budget_truncated" in result));
  assert.deepEqual(result.messages[1]?.truncated_fields, ["message"]);
  const unlimited = await client.search(normalizeSearch("tst", {
    stream_key, max_total_chars: 0, message_max_chars: 0,
  }));
  assert.deepEqual(unlimited.messages, rows);
});

test("a single oversized first row makes progress within budget and reports budget truncation", async () => {
  const client = new GraylogClient(makeConfig(), async () => searchResponse([{
    message: '⚠️"\n'.repeat(1000), full_message: "stack\n".repeat(1000),
  }]));
  const result = await client.search(normalizeSearch("tst", { stream_key, max_total_chars: 180 }));
  assert.equal(result.returned, 1);
  assert.ok(JSON.stringify(result.messages).length <= 180);
  assert.match(result.messages[0]?.message ?? "", /…$/);
  assert.match(result.messages[0]?.full_message ?? "", /…$/);
  assert.deepEqual(result.messages[0]?.truncated_fields, ["message", "full_message"]);
  assert.equal(result.budget_truncated, true);
  assert.equal(result.has_more, false);
  assert.equal(result.next_offset, undefined);
});

test("first-row fitting includes every marker in the budget and preserves existing markers once", async () => {
  const client = new GraylogClient(makeConfig(), async () => searchResponse([{
    message: "m".repeat(100), full_message: "f".repeat(40), source: "s".repeat(100), app_name: "a".repeat(100),
  }]));
  const minimum = [{
    message: "…", full_message: "…", source: "…", app_name: "…",
    truncated_fields: ["message", "full_message", "source", "app_name"],
  }];
  const budget = JSON.stringify(minimum).length;
  const page = (max_total_chars: number) =>
    client.search(normalizeSearch("tst", { stream_key, message_max_chars: 50, max_total_chars }));
  const exact = await page(budget);
  assert.deepEqual(exact.messages, minimum);
  assert.equal(exact.budget_truncated, true);
  assert.deepEqual((await page(budget - 1)).messages, []);
});

test("short metadata stays intact when its truncation marker costs more than it saves", async () => {
  const client = new GraylogClient(makeConfig(), async () =>
    searchResponse([{ source: "api", message: "x".repeat(100) }]));
  const expected = [{ source: "api", message: "…", truncated_fields: ["message"] }];
  const result = await client.search(normalizeSearch("tst", {
    stream_key, max_total_chars: JSON.stringify(expected).length,
  }));
  assert.deepEqual(result.messages, expected);
});

test("an unrepresentable first row cannot advance the offset or generate a time cursor", async () => {
  const client = new GraylogClient(makeConfig(), async () => searchResponse([{ timestamp: window.to }]));
  const result = await client.search(normalizeSearch("tst", { stream_key, max_total_chars: 2 }));
  assert.deepEqual(result.messages, []);
  assert.equal(result.has_more, true);
  assert.equal(result.budget_truncated, true);
  assert.equal(result.next_offset, undefined);
  assert.equal(result.next_window_to, undefined);
});

test("at the offset cap use the last returned raw timestamp, even when projecting it out", async () => {
  const boundary = "2026-08-14T00:30:00.000Z";
  for (const sort of ["asc", "desc"] as const) {
    const rows = [
      ...Array.from({ length: 1_000 }, () => ({ message: "x", timestamp: sort === "asc" ? window.from : window.to })),
      { message: "a", timestamp: sort === "asc" ? window.from : window.to },
      { message: "b", timestamp: boundary },
      { message: "c", timestamp: sort === "asc" ? window.to : window.from },
    ];
    const requests: URL[] = [];
    const client = new GraylogClient(makeConfig(), async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      return prefixResponse(url, rows);
    });
    const page = (offset: number) => client.searchAbsolute(normalizeAbsoluteSearch("tst", {
      stream_key, ...window, fields: ["message"], offset, sort, limit: 500,
      max_total_chars: JSON.stringify([{ message: "a" }, { message: "b" }]).length,
    }));
    const atLimit = await page(998);
    assert.equal(atLimit.next_offset, 1_000);
    assert.equal(atLimit.next_window_to, undefined);
    assert.equal(atLimit.next_window_from, undefined);
    const beyond = await page(1_000);
    assert.equal(requests[1]?.searchParams.get("offset"), "0");
    assert.equal(requests[1]?.searchParams.get("limit"), "1500");
    assert.equal(requests[1]?.searchParams.get("sort"), `timestamp:${sort}`);
    assert.equal(beyond.total_results, rows.length);
    assert.equal(beyond.budget_truncated, true);
    assert.deepEqual(beyond.messages, [{ message: "a" }, { message: "b" }]);
    assert.equal(beyond.next_offset, undefined);
    assert.equal(beyond.next_window_to, sort === "desc" ? boundary : undefined);
    assert.equal(beyond.next_window_from, sort === "asc" ? boundary : undefined);
  }
});

test("a 500-row page of long messages stays under 200 KB UTF-8 by default", async () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({
    message: String(i) + "错".repeat(9_000),
    full_message: "栈".repeat(9_000),
  }));
  const client = new GraylogClient(makeConfig(), async () => searchResponse(rows));
  const result = await client.search(normalizeSearch("tst", { stream_key, limit: 500 }));
  assert.ok(result.returned > 0 && result.returned < 500);
  assert.equal(result.total_results, 500);
  assert.equal(result.next_offset, result.returned);
  assert.equal(result.budget_truncated, true);
  assert.ok(JSON.stringify(result.messages).length <= 64_000);
  assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") < 200_000);
});
