import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MAX_RESPONSE_BYTES, DEFAULT_MESSAGE_MAX_CHARS, MAX_MESSAGE_MAX_CHARS,
  POLICIES, type Profile,
} from "../src/policy.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

for (const profile of ["tst", "prd"] as const) {
  test(`stdio exposes the ${profile} search policy and keeps upstream errors private`, (context) =>
    verifyTools(context, profile));
}

async function verifyTools(context: test.TestContext, profile: Profile): Promise<void> {
  const prefix = profile.toUpperCase();
  const policy = POLICIES[profile];
  const streamKey = `${profile}_precision`;
  const mockFetch = `
    const responses = [
      new Response("private upstream body", { status: 503 }),
      new Response("private retry body", { status: 503 }),
      new Response("private upstream body"),
      Response.json({ version: "4.3.0", extra: "private upstream body" }),
    ];
    globalThis.fetch = async (url) => {
      if (url.pathname === "/api/system") return responses.shift();
      if (url.searchParams.get("query") === "invalid-query") {
        return Response.json({
          type: "DetailedError",
          message: "private upstream body",
          details: ["private retry body", "invalid-query"],
          line: 1,
          column: 4,
        }, { status: 400 });
      }
      return Response.json({
        messages: [
          { message: { message: url.searchParams.get("sort"), source: "hidden" } },
          { message: { message: "second row".repeat(100) } },
        ],
        total_results: 2,
      });
    };
  `;
  const child = spawn(process.execPath, [
    "--import", `data:text/javascript,${encodeURIComponent(mockFetch)}`,
    resolve(projectRoot, "dist/index.js"), "--profile", profile,
  ], {
    cwd: projectRoot,
    env: {
      ...process.env,
      [`GRAYLOG_${prefix}_BASE_URL`]: "http://graylog.invalid:9000",
      [`GRAYLOG_${prefix}_TOKEN`]: "test-token",
      [`GRAYLOG_${prefix}_PRECISION_STREAM_ID`]: "test-precision-stream-id",
      [`GRAYLOG_${prefix}_WORKFLOW_STREAM_ID`]: "test-workflow-stream-id",
      GRAYLOG_TIMEOUT_MS: "20000",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  context.after(() => child.kill());
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const rpc = createRpcClient(child);

  await rpc.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "stdio-smoke-test", version: "1.0.0" },
  });
  rpc.notify("notifications/initialized", {});

  const listed = await rpc.request("tools/list", {}) as {
    tools: Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean };
      inputSchema: { properties: Record<string, unknown> };
    }>;
  };
  assert.deepEqual(
    listed.tools.map(({ name }) => name).sort(),
    ["get_system_info", "list_allowed_streams", "search_stream", "search_stream_absolute"],
  );
  assert.ok(listed.tools.every(({ annotations }) => annotations?.readOnlyHint === true));

  for (const { name, inputSchema } of listed.tools.filter(({ name }) => name.startsWith("search_stream"))) {
    assert.equal((inputSchema.properties.limit as { maximum: number }).maximum, policy.maxLimit);
    assert.equal((inputSchema.properties.offset as { maximum: number }).maximum, policy.maxOffset);
    if (name === "search_stream") {
      assert.equal((inputSchema.properties.range_seconds as { maximum: number }).maximum, policy.maxRangeSeconds);
    }
    const windowField = name === "search_stream" ? "range_seconds" : "to";
    const { description } = inputSchema.properties[windowField] as { description: string };
    assert.ok(description.includes(`${policy.maxRangeSeconds} 秒`));
    assert.ok(description.includes(`${policy.maxWildcardRangeSeconds} 秒`));
    for (const key of ["fields", "sort"]) assert.ok(inputSchema.properties[key]);
    for (const key of ["max_response_bytes", "max_total_chars"]) {
      const budget = inputSchema.properties[key] as { anyOf: Array<{ const?: number; minimum?: number }> };
      assert.ok(budget.anyOf.some((option) => option.const === 0));
      assert.ok(budget.anyOf.some((option) => option.minimum === 2));
    }
    const search = await rpc.request("tools/call", {
      name,
      arguments: {
        stream_key: streamKey,
        ...(name === "search_stream_absolute" ? { from: "2026-08-14T00:00:00Z", to: "2026-08-14T01:00:00Z" } : {}),
        fields: ["message"],
        sort: "asc",
        ...(name === "search_stream" ? { max_total_chars: 512 } : { max_response_bytes: 512, max_total_chars: 0 }),
      },
    }) as { content: Array<{ text: string }> };
    const page = JSON.parse(search.content[0]!.text);
    assert.ok(Buffer.byteLength(JSON.stringify(search), "utf8") <= 512);
    assert.deepEqual(page.messages, [{ message: "timestamp:asc" }]);
    assert.equal(page.next_offset, 1);
    assert.equal(page.budget_truncated, true);

    const badQuery = await rpc.request("tools/call", {
      name,
      arguments: {
        stream_key: streamKey,
        ...(name === "search_stream_absolute" ? { from: "2026-08-14T00:00:00Z", to: "2026-08-14T01:00:00Z" } : {}),
        query: "invalid-query",
      },
    });
    assert.deepEqual(badQuery, {
      content: [{ type: "text", text: "Graylog request failed with HTTP 400. Lucene query syntax error at line 1, column 4. Check operators, quotes and parentheses." }],
      isError: true,
    });
  }

  const called = await rpc.request("tools/call", {
    name: "list_allowed_streams",
    arguments: {},
  }) as { content: Array<{ type: string; text: string }> };
  const payload = JSON.parse(called.content[0]?.text ?? "null") as {
    profile: string; streams: Array<{ stream_key: string }>; limits: unknown;
  };
  assert.equal(payload.profile, profile);
  assert.deepEqual(payload.streams.map(({ stream_key }) => stream_key), [streamKey, `${profile}_workflow`]);
  assert.deepEqual(Object.keys(payload).sort(), ["limits", "profile", "streams"]);
  assert.deepEqual(payload.limits, {
    default_range_seconds: policy.defaultRangeSeconds,
    max_range_seconds: policy.maxRangeSeconds,
    max_wildcard_range_seconds: policy.maxWildcardRangeSeconds,
    default_limit: policy.defaultLimit,
    max_limit: policy.maxLimit,
    max_offset: policy.maxOffset,
    default_message_max_chars: DEFAULT_MESSAGE_MAX_CHARS,
    max_message_max_chars: MAX_MESSAGE_MAX_CHARS,
    default_max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
  });
  assert.doesNotMatch(JSON.stringify(payload), /test-(?:precision|workflow)-stream-id|test-token/);

  const getSystemInfo = () => rpc.request("tools/call", { name: "get_system_info", arguments: {} });
  for (const text of [
    "Graylog request failed with HTTP 503. Retried once. Check Graylog availability before retrying.",
    "Graylog returned an invalid JSON response.",
  ]) {
    assert.deepEqual(await getSystemInfo(), {
      content: [{ type: "text", text }],
      isError: true,
    });
  }
  assert.deepEqual(await getSystemInfo(), {
    content: [{ type: "text", text: JSON.stringify({ profile, version: "4.3.0" }) }],
  });
  assert.doesNotMatch(stderr, /private upstream body|private retry body|invalid-query/);
}

function createRpcClient(child: ChildProcessWithoutNullStreams) {
  let nextId = 1;
  let buffer = "";
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        const message = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
        if (message.id !== undefined) {
          const waiter = pending.get(message.id);
          pending.delete(message.id);
          if (message.error) {
            waiter?.reject(new Error(message.error.message ?? "MCP request failed."));
          } else {
            waiter?.resolve(message.result);
          }
        }
      }
      newline = buffer.indexOf("\n");
    }
  });

  function send(message: unknown): void {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  return {
    request(method: string, params: unknown): Promise<unknown> {
      const id = nextId++;
      return new Promise((resolvePromise, rejectPromise) => {
        const timeout = setTimeout(() => {
          pending.delete(id);
          rejectPromise(new Error(`Timed out waiting for ${method}.`));
        }, 5_000);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timeout);
            resolvePromise(value);
          },
          reject: (error) => {
            clearTimeout(timeout);
            rejectPromise(error);
          },
        });
        send({ jsonrpc: "2.0", id, method, params });
      });
    },
    notify(method: string, params: unknown): void {
      send({ jsonrpc: "2.0", method, params });
    },
  };
}
