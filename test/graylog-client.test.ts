import assert from "node:assert/strict";
import test from "node:test";

import { loadConfig, type ServerConfig } from "../src/config.js";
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
const metadata = { stream_key, query: "*", from: null, to: null, took_ms: null };

function resultBytes(page: object): number {
  const result = { content: [{ type: "text", text: JSON.stringify(page) }] };
  return Buffer.byteLength(JSON.stringify(result), "utf8");
}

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

test("client reads the token once and sends the cached Basic header on each request", async () => {
  const config = makeConfig();
  let reads = 0;
  const client = new GraylogClient({
    ...config,
    get token() {
      reads += 1;
      return config.token;
    },
  }, async (_input, init) => {
    const expected = `Basic ${Buffer.from(`${config.token}:token`).toString("base64")}`;
    assert.ok(new Headers(init?.headers).get("Authorization") === expected);
    return Response.json({ version: "4.3.0" });
  });
  assert.equal(reads, 1);
  await client.getSystemInfo();
  await client.getSystemInfo();
  assert.equal(reads, 1);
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

test("reports only bounded positions from structured Graylog 400 search errors", async () => {
  const privateText = 'private-query "password"';
  const cases = [
    { response: () => Response.json({ type: "DetailedError", message: privateText, details: [privateText], line: 1, column: 9 }, { status: 400 }),
      expected: /HTTP 400\. Lucene query syntax error at line 1, column 9/ },
    { response: () => Response.json({ type: "ApiError", message: `Cannot parse '${privateText}'` }, { status: 400 }),
      expected: /HTTP 400\. Lucene could not parse the query/ },
    { response: () => Response.json({ line: 7, column: 11, diagnostic: privateText }, { status: 400 }),
      expected: /HTTP 400\. Check the Lucene query syntax and search parameters/ },
    { response: () => Response.json({ line: privateText, column: -1, message: privateText }, { status: 400 }),
      expected: /HTTP 400\. Check the Lucene query syntax and search parameters/ },
    { response: () => Response.json({ line: 1, column: 9, message: privateText, details: [privateText.repeat(1000)] }, { status: 400 }),
      expected: /HTTP 400\. Check the Lucene query syntax and search parameters/ },
    { response: () => new Response(privateText, { status: 400 }),
      expected: /HTTP 400\. Check the Lucene query syntax and search parameters/ },
  ];
  for (const { response, expected } of cases) {
    const lines: string[] = [];
    let attempts = 0;
    const client = new GraylogClient(makeConfig(), async () => {
      attempts++;
      return response();
    }, new Logger("debug", (line) => lines.push(line)));
    await assert.rejects(client.search(normalizeSearch("tst", { stream_key, query: privateText })), (error: Error) => {
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /private-query|password/);
      assert.ok(error.message.length <= 240);
      return true;
    });
    assert.equal(attempts, 1);
    assert.doesNotMatch(lines.join("\n"), /private-query|password/);
  }
});

test("classifies authentication, authorization and transient responses with bounded retry", async () => {
  for (const [status, hint] of [[401, /token is valid/], [403, /token's permissions/]] as const) {
    let attempts = 0;
    const client = new GraylogClient(makeConfig(), async () => {
      attempts++;
      return new Response("private", { status });
    });
    await assert.rejects(client.getSystemInfo(), hint);
    assert.equal(attempts, 1);
  }

  let attempts = 0;
  const client = new GraylogClient(makeConfig(), async () => ++attempts === 1
    ? new Response("private", { status: 429, headers: { "Retry-After": "0" } })
    : Response.json({ version: "4.3.0" }));
  assert.deepEqual(await client.getSystemInfo(), { profile: "tst", version: "4.3.0" });
  assert.equal(attempts, 2);

  let failedAttempts = 0;
  const failure = new GraylogClient(makeConfig(), async () => {
    failedAttempts++;
    return new Response("private", { status: 502 });
  });
  await assert.rejects(failure.getSystemInfo(), /HTTP 502\. Retried once/);
  assert.equal(failedAttempts, 2);

  let deferredAttempts = 0;
  const deferred = new GraylogClient(makeConfig(), async () => {
    deferredAttempts++;
    return new Response("private", { status: 429, headers: { "Retry-After": "30" } });
  });
  await assert.rejects(deferred.getSystemInfo(), /HTTP 429\. Graylog rate limit/);
  assert.equal(deferredAttempts, 1);
});

test("classifies network errors without exposing messages or nested causes", async () => {
  const failures = [
    [new DOMException("private", "TimeoutError"), /timed out/],
    [Object.assign(new Error("private"), { code: "ENOTFOUND" }), /DNS resolution/],
    [new AggregateError([Object.assign(new Error("private"), { code: "ECONNREFUSED" })]), /ECONNREFUSED/],
    [Object.assign(new Error("private"), { code: "ECONNRESET" }), /ECONNRESET/],
    [Object.assign(new Error("private"), { code: "CERT_HAS_EXPIRED" }), /TLS certificate validation failed/],
  ] as const;
  for (const [cause, hint] of failures) {
    const lines: string[] = [];
    const client = new GraylogClient(makeConfig(), async () => {
      throw new TypeError("private", { cause });
    }, new Logger("debug", (line) => lines.push(line)));
    await assert.rejects(client.getSystemInfo(), (error: Error) => {
      assert.match(error.message, hint);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.doesNotMatch(lines.join("\n"), /private/);
  }
});

test("loads a configurable timeout and applies it to a request", async () => {
  const env = {
    GRAYLOG_TST_BASE_URL: "http://graylog.example:9000",
    GRAYLOG_TST_TOKEN: "test-token",
    GRAYLOG_TST_PRECISION_STREAM_ID: "precision",
    GRAYLOG_TST_WORKFLOW_STREAM_ID: "workflow",
  };
  assert.equal(loadConfig(["--profile", "tst"], env).timeoutMs, 20_000);
  assert.throws(() => loadConfig(["--profile", "tst"], { ...env, GRAYLOG_TIMEOUT_MS: "0" }), /GRAYLOG_TIMEOUT_MS/);
  assert.throws(() => loadConfig(["--profile", "tst"], { ...env, GRAYLOG_TIMEOUT_MS: "120001" }), /GRAYLOG_TIMEOUT_MS/);
  const config = loadConfig(["--profile", "tst"], { ...env, GRAYLOG_TIMEOUT_MS: "5" });
  assert.equal(config.timeoutMs, 5);
  const client = new GraylogClient(config, async (_url, init) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(Response.json({ version: "late" })), 2_000);
    init?.signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(init.signal?.reason);
    }, { once: true });
  }));
  await assert.rejects(client.getSystemInfo(), /timed out after 5 ms/);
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
    stream_key, fields: ["full_message"], sort: "asc", offset: 12, limit: 1, max_response_bytes: 350,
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

test("whole-page budget counts metadata, UTF-8 and nested escaping and resumes at the exact prefix", async () => {
  const rows = [{ message: '一"\n' }, { message: "二\\" }, { message: "三".repeat(60) }, { message: "四" }];
  const requests: URL[] = [];
  const client = new GraylogClient(makeConfig(), async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    return prefixResponse(url, rows);
  });
  const query = 'message:"中🧵\\test"';
  const budget = resultBytes({
    ...metadata, ...window, query, messages: rows.slice(0, 2), total_results: rows.length,
    returned: 2, has_more: true, next_offset: 2, budget_truncated: true,
  });
  const page = (offset: number, max_response_bytes: number) =>
    client.searchAbsolute(normalizeAbsoluteSearch("tst", { stream_key, ...window, query, offset, max_response_bytes }));
  const first = await page(0, budget);
  assert.equal(resultBytes(first), budget);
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
  const alias = await client.searchAbsolute(normalizeAbsoluteSearch("tst", {
    stream_key, ...window, query, max_total_chars: budget,
  }));
  assert.deepEqual(alias, first);
});

test("zero total budget returns a large page while the independent field cap still applies", async () => {
  const rows = [{ message: "甲".repeat(70_000) }, { message: "乙".repeat(70_000) }];
  const client = new GraylogClient(makeConfig(), async () => searchResponse(rows));
  const result = await client.search(normalizeSearch("tst", {
    stream_key, max_response_bytes: 0, max_total_chars: 512, message_max_chars: 40_000,
  }));
  assert.equal(result.returned, 2);
  assert.ok(resultBytes(result) > 180_000);
  assert.ok(!("budget_truncated" in result));
  assert.deepEqual(result.messages[1]?.truncated_fields, ["message"]);
  const unlimited = await client.search(normalizeSearch("tst", {
    stream_key, max_total_chars: 0, message_max_chars: 0,
  }));
  assert.deepEqual(unlimited.messages, rows);
});

test("a complete page can fit when a shorter prefix plus continuation metadata would not", async () => {
  const rows = [{ message: "a" }, { message: "b" }];
  const client = new GraylogClient(makeConfig(), async () => searchResponse(rows));
  const complete = { ...metadata, total_results: 2, returned: 2, messages: rows, has_more: false };
  const max_response_bytes = resultBytes(complete);
  const result = await client.search(normalizeSearch("tst", { stream_key, max_response_bytes }));
  assert.deepEqual(result, complete);
});

test("shortening full_message for the whole page preserves the message and counts the next offset", async () => {
  const rows = [
    { message: "short", full_message: '中🧵 "escape"\t\n\\'.repeat(1_000) },
    { message: "next" },
  ];
  const client = new GraylogClient(makeConfig(), async () => searchResponse(rows));
  const page = await client.search(normalizeSearch("tst", {
    stream_key, message_max_chars: 0, max_response_bytes: 8_192,
  }));
  assert.ok(resultBytes(page) <= 8_192);
  assert.equal(page.returned, 1);
  assert.equal(page.messages[0]?.message, "short");
  assert.match(page.messages[0]?.full_message ?? "", /…$/);
  assert.deepEqual(page.messages[0]?.truncated_fields, ["full_message"]);
  assert.equal(page.next_offset, 1);
  assert.equal(page.budget_truncated, true);
});

test("a single oversized first row makes progress within budget and reports budget truncation", async () => {
  const client = new GraylogClient(makeConfig(), async () => searchResponse([{
    message: '⚠️"\n'.repeat(1000), full_message: "stack\n".repeat(1000),
  }]));
  const result = await client.search(normalizeSearch("tst", { stream_key, max_response_bytes: 512, max_total_chars: 0 }));
  assert.equal(result.returned, 1);
  assert.ok(resultBytes(result) <= 512);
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
  const budget = resultBytes({
    ...metadata, messages: minimum, total_results: 1, returned: 1, has_more: false, budget_truncated: true,
  });
  const page = (max_total_chars: number) =>
    client.search(normalizeSearch("tst", { stream_key, message_max_chars: 50, max_total_chars }));
  const exact = await page(budget);
  assert.deepEqual(exact.messages, minimum);
  assert.equal(resultBytes(exact), budget);
  assert.equal(exact.budget_truncated, true);
  const summary = await page(budget - 1);
  assert.equal(summary.returned, 1);
  assert.equal(summary.budget_truncated, true);
  assert.deepEqual(summary.messages[0]?.truncated_fields, minimum[0]?.truncated_fields);
  assert.ok(resultBytes(summary) <= budget - 1);
});

test("short metadata stays intact when its truncation marker costs more than it saves", async () => {
  const client = new GraylogClient(makeConfig(), async () =>
    searchResponse([{ source: "api", message: "x".repeat(100) }]));
  const expected = [{ source: "api", message: "…", truncated_fields: ["message"] }];
  const result = await client.search(normalizeSearch("tst", {
    stream_key, max_response_bytes: resultBytes({
      ...metadata, messages: expected, total_results: 1, returned: 1, has_more: false, budget_truncated: true,
    }),
  }));
  assert.deepEqual(result.messages, expected);
});

test("a 512-byte summary preserves the timestamp, marks omitted text and advances by one", async () => {
  const first = {
    timestamp: window.from, source: "测试", app_name: "fixture", level: 3,
    message: '\u0000长🙂\\"\n'.repeat(1100), full_message: '\u0001详😀\\"\t'.repeat(1100),
  };
  const client = new GraylogClient(makeConfig(), async () => searchResponse([first, { message: "next" }], 500));
  const page = (max_response_bytes: number) =>
    client.searchAbsolute(normalizeAbsoluteSearch("tst", { stream_key, ...window, max_response_bytes }));
  const summary = await page(512);
  assert.ok(resultBytes(summary) <= 512);
  assert.equal(summary.returned, 1);
  assert.equal(summary.budget_truncated, true);
  assert.equal(summary.has_more, true);
  assert.equal(summary.next_offset, 1);
  assert.deepEqual(summary.messages, [{
    timestamp: first.timestamp, source: first.source, app_name: first.app_name, level: 3, level_name: "error",
    truncated_fields: ["message", "full_message"],
  }]);

  const minimal = { truncated_fields: ["message", "full_message", "source", "app_name"] };
  const budget = resultBytes({ ...summary, messages: [minimal] });
  const exact = await page(budget);
  assert.deepEqual(exact.messages, [minimal]);
  assert.equal(resultBytes(exact), budget);
  await assert.rejects(page(budget - 1), /increase.*max_response_bytes/i);
});

test("a real empty result remains valid and an impossible first row raises a budget error", async () => {
  const empty = new GraylogClient(makeConfig(), async () => searchResponse([]));
  const tiny = normalizeSearch("tst", { stream_key, max_response_bytes: 2 });
  await assert.rejects(empty.search(tiny), /too small for the search metadata/);
  const budget = resultBytes({ ...metadata, messages: [], total_results: 0, returned: 0, has_more: false });
  const search = normalizeSearch("tst", { stream_key, max_response_bytes: budget });
  const page = await empty.search(search);
  assert.deepEqual(page.messages, []);
  assert.equal(page.has_more, false);
  assert.ok(!("budget_truncated" in page));
  const nonempty = new GraylogClient(makeConfig(), async () => searchResponse([{ timestamp: window.from }]));
  await assert.rejects(nonempty.search(search), /increase.*max_response_bytes/i);
});

test("a metadata-only projection can still fit a marked summary without exposing unselected text", async () => {
  const row = { timestamp: window.from, level: 3, message: "hidden" };
  const client = new GraylogClient(makeConfig(), async () => searchResponse([row, row]));
  const expected = [{ truncated_fields: ["level", "timestamp"] }];
  const max_response_bytes = resultBytes({
    ...metadata, messages: expected, total_results: 2, returned: 1, has_more: true, next_offset: 1, budget_truncated: true,
  });
  const page = await client.search(normalizeSearch("tst", {
    stream_key, fields: ["timestamp", "level"], max_response_bytes,
  }));
  assert.deepEqual(page.messages, expected);
  assert.equal(page.next_offset, 1);
  assert.equal(resultBytes(page), max_response_bytes);
});

test("offset cap hints use the last returned raw millisecond even when timestamp is hidden", async () => {
  const boundary = "2026-08-14 00:30:00.999";
  for (const sort of ["asc", "desc"] as const) {
    const asc = sort === "asc";
    const previous = asc ? "2026-08-14T00:29:59.999Z" : "2026-08-14T00:30:01.999Z";
    const rows = [
      ...Array.from({ length: 1_000 }, () => ({ message: "x", timestamp: previous })),
      { message: "a", timestamp: previous },
      { message: "b", timestamp: boundary },
      { message: "c".repeat(200), timestamp: boundary },
      { message: "d", timestamp: asc ? "2026-08-14T00:50:00Z" : window.from },
    ];
    const requests: URL[] = [];
    const client = new GraylogClient(makeConfig(), async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      return prefixResponse(url, rows);
    });
    const expectedHint = asc
      ? { next_window_from: "2026-08-14T00:30:00.999Z" }
      : { next_window_to: "2026-08-14T00:30:01.000Z" };
    const budget = resultBytes({
      ...metadata, ...window, total_results: rows.length, returned: 2, budget_truncated: true, has_more: true,
      messages: [{ message: "a" }, { message: "b" }], ...expectedHint,
    });
    const page = (offset: number, limit: number, max_response_bytes: number) =>
      client.searchAbsolute(normalizeAbsoluteSearch("tst", {
        stream_key, ...window, fields: ["message"], offset, sort, limit, max_response_bytes,
      }));
    const atLimit = await page(998, 2, 0);
    assert.equal(atLimit.next_offset, 1_000);
    assert.ok(!("next_window_to" in atLimit));
    assert.ok(!("next_window_from" in atLimit));
    const beyond = await page(1_000, 500, budget);
    assert.equal(requests[1]?.searchParams.get("offset"), "0");
    assert.equal(requests[1]?.searchParams.get("limit"), "1500");
    assert.equal(requests[1]?.searchParams.get("sort"), `timestamp:${sort}`);
    assert.equal(beyond.total_results, rows.length);
    assert.equal(beyond.budget_truncated, true);
    assert.deepEqual(beyond.messages, [{ message: "a" }, { message: "b" }]);
    assert.equal(beyond.next_offset, undefined);
    assert.equal(beyond.next_window_to, expectedHint.next_window_to);
    assert.equal(beyond.next_window_from, expectedHint.next_window_from);
    assert.equal(resultBytes(beyond), budget);
    const narrowed = normalizeAbsoluteSearch("tst", {
      stream_key, from: beyond.next_window_from ?? window.from, to: beyond.next_window_to ?? window.to,
    });
    assert.ok(narrowed.from <= "2026-08-14T00:30:00.999Z" && "2026-08-14T00:30:00.999Z" < narrowed.to);
    const shorter = await page(1_000, 500, budget - 1);
    assert.equal(shorter.returned, 1);
    assert.equal(shorter.next_offset, undefined);
    assert.equal(shorter.next_window_to, asc ? undefined : "2026-08-14T00:30:02.000Z");
    assert.equal(shorter.next_window_from, asc ? previous : undefined);
  }
});

test("relative window bounds use UTC and hints never repeat or expand the current window", async () => {
  for (const [sort, timestamp] of [
    ["asc", "2026-08-14 00:00:00.000"],
    ["desc", "2026-08-14 00:59:59.999"],
    ["desc", "2026-08-14T01:00:00Z"],
    ["asc", "invalid"],
    ["desc", null],
  ] as const) {
    const client = new GraylogClient(makeConfig(), async () => Response.json({
      from: "2026-08-14 00:00:00", to: "2026-08-14 01:00:00.000",
      messages: Array.from({ length: 1_001 }, () => ({ message: { timestamp } })),
      total_results: 1_002,
    }));
    const result = await client.search(normalizeSearch("tst", { stream_key, sort, offset: 1_000, limit: 1 }));
    assert.equal(result.from, window.from);
    assert.equal(result.to, window.to);
    assert.equal(result.has_more, true);
    assert.equal(result.next_offset, undefined);
    assert.equal(result.next_window_from, undefined);
    assert.equal(result.next_window_to, undefined);
  }
});

test("relative responses cannot suggest windows rejected by the absolute time policy", async () => {
  const client = new GraylogClient(makeConfig(), async () => Response.json({
    from: window.from, to: "2026-08-15T00:00:00Z",
    messages: Array.from({ length: 1_001 }, () => ({ message: { timestamp: "2026-08-14 18:00:00.000" } })),
    total_results: 1_002,
  }));
  const result = await client.search(normalizeSearch("tst", { stream_key, offset: 1_000, limit: 1 }));
  assert.equal(result.has_more, true);
  assert.equal(result.next_window_to, undefined);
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
  assert.ok(resultBytes(result) <= 180_000);
  assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") < 200_000);
});
