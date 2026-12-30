import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("stdio exposes only four read-only tools and keeps system info errors private", async (context) => {
  const mockFetch = `
    const responses = [
      new Response("private upstream body", { status: 503 }),
      new Response("private upstream body"),
      Response.json({ version: "4.3.0", extra: "private upstream body" }),
    ];
    globalThis.fetch = async (url) => {
      if (url.pathname === "/api/system") return responses.shift();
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
    resolve(projectRoot, "dist/index.js"), "--profile", "tst",
  ], {
    cwd: projectRoot,
    env: {
      ...process.env,
      GRAYLOG_TST_BASE_URL: "http://graylog.invalid:9000",
      GRAYLOG_TST_TOKEN: "test-token",
      GRAYLOG_TST_PRECISION_STREAM_ID: "67e3ccf43ed2537593dc8b6d",
      GRAYLOG_TST_WORKFLOW_STREAM_ID: "66d81be43ed253759370e307",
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
    for (const key of ["fields", "sort"]) assert.ok(inputSchema.properties[key]);
    for (const key of ["max_response_bytes", "max_total_chars"]) {
      const budget = inputSchema.properties[key] as { anyOf: Array<{ const?: number; minimum?: number }> };
      assert.ok(budget.anyOf.some((option) => option.const === 0));
      assert.ok(budget.anyOf.some((option) => option.minimum === 2));
    }
    const search = await rpc.request("tools/call", {
      name,
      arguments: {
        stream_key: "tst_precision",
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
  }

  const called = await rpc.request("tools/call", {
    name: "list_allowed_streams",
    arguments: {},
  }) as { content: Array<{ type: string; text: string }> };
  const payload = JSON.parse(called.content[0]?.text ?? "null") as { streams: unknown[] };
  assert.equal(payload.streams.length, 2);

  const getSystemInfo = () => rpc.request("tools/call", { name: "get_system_info", arguments: {} });
  for (const text of ["Graylog request failed with HTTP 503.", "Graylog returned an invalid JSON response."]) {
    assert.deepEqual(await getSystemInfo(), {
      content: [{ type: "text", text }],
      isError: true,
    });
  }
  assert.deepEqual(await getSystemInfo(), {
    content: [{ type: "text", text: JSON.stringify({ profile: "tst", version: "4.3.0" }) }],
  });
  assert.doesNotMatch(stderr, /private upstream body/);
});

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
