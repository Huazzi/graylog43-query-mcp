import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("long-log search stays under 200 KB and resumes at the first omitted record", { timeout: 15_000 }, async (context) => {
  const from = "2025-01-01T00:00:00.000Z";
  const to = "2025-01-01T00:10:00.000Z";
  const logs = Array.from({ length: 500 }, (_, index) => ({
    timestamp: new Date(Date.parse(to) - (index + 1) * 1_000).toISOString(),
    source: "worker-1",
    level: 3,
    app_name: "workflow",
    message: `任务 ${index} 处理失败 "重试" 🔍\n${"队列处理超时，等待重试。".repeat(45)}`,
    full_message: `任务 ${index}\n${'  at workflow("异步任务处理失败")\n'.repeat(280)}`,
  }));
  const requests: URL[] = [];
  const graylog = createServer((request, response) => {
    const url = new URL(request.url ?? "", "http://127.0.0.1");
    requests.push(url);
    const limit = Number(url.searchParams.get("limit"));
    const fields = url.searchParams.get("fields")?.split(",") ?? [];
    // The legacy JSON search in Graylog 4.3 always starts at zero (graylog2-server#14571).
    const messages = logs.slice(0, limit).map((log) => ({
      message: Object.fromEntries(Object.entries(log).filter(([field]) => fields.includes(field))),
    }));
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ from, to, time: 1, total_results: logs.length, messages }));
  });
  await once(graylog.listen(0, "127.0.0.1"), "listening");
  context.after(() => { graylog.close(); });
  const address = graylog.address();
  assert.ok(address && typeof address === "object");
  const child = spawn(process.execPath, [resolve(projectRoot, "dist/index.js"), "--profile", "tst"], {
    cwd: projectRoot,
    env: {
      ...process.env,
      GRAYLOG_TST_BASE_URL: `http://127.0.0.1:${address.port}`,
      GRAYLOG_TST_TOKEN: "test-token",
      GRAYLOG_TST_PRECISION_STREAM_ID: "67e3ccf43ed2537593dc8b6d",
      GRAYLOG_TST_WORKFLOW_STREAM_ID: "66d81be43ed253759370e307",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const replies = lines[Symbol.asyncIterator]();
  context.after(() => {
    lines.close();
    child.kill();
  });

  let nextId = 1;
  function send(message: Record<string, unknown>) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  async function request(method: string, params: unknown) {
    const id = nextId++;
    send({ id, method, params });
    const reply = await replies.next();
    assert.equal(reply.done, false, `stdio closed while waiting for ${method}`);
    const line = reply.value;
    assert.ok(typeof line === "string");
    const parsed = JSON.parse(line) as { id: number; result: unknown; error?: unknown };
    assert.equal(parsed.id, id);
    assert.equal(parsed.error, undefined);
    return { result: parsed.result, wireBytes: Buffer.byteLength(line, "utf8") + 1 };
  }

  await request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "m1-response-test", version: "1.0.0" },
  });
  send({ method: "notifications/initialized", params: {} });
  const args = { stream_key: "tst_precision", query: "app_name:workflow", limit: logs.length };

  async function search(name: string, searchArgs: Record<string, unknown>) {
    const { result, wireBytes } = await request("tools/call", {
      name,
      arguments: searchArgs,
    }) as { result: { content: Array<{ text: string }>; isError?: boolean }; wireBytes: number };
    const body = result.content[0]?.text ?? "";
    assert.ok(!result.isError, body);
    const page = JSON.parse(body) as {
      total_results: number;
      returned: number;
      from: string;
      to: string;
      budget_truncated?: boolean;
      has_more: boolean;
      next_offset: number;
      messages: Array<{ timestamp?: string; message?: string; full_message?: string; truncated_fields?: string[] }>;
    };
    return {
      page, wireBytes, textBytes: Buffer.byteLength(body, "utf8"),
      resultBytes: Buffer.byteLength(JSON.stringify(result), "utf8"),
    };
  }

  const defaultResult = await search("search_stream", args);
  const projectedResult = await search("search_stream", { ...args, fields: ["timestamp", "message"] });
  for (const [label, result] of [["default", defaultResult], ["fields", projectedResult]] as const) {
    context.diagnostic(`${label}: ${result.page.returned}/${logs.length} records; ` +
      `${result.textBytes} text bytes; ${result.resultBytes} ToolResult bytes; ${result.wireBytes} JSON-RPC bytes`);
  }

  for (const { page, wireBytes, resultBytes } of [defaultResult, projectedResult]) {
    assert.ok(resultBytes <= 180_000, `ToolResult is ${resultBytes} bytes`);
    assert.ok(wireBytes < 200_000, `JSON-RPC response is ${wireBytes} bytes`);
    assert.equal(page.total_results, logs.length);
    assert.ok(page.returned > 0 && page.returned < logs.length);
    assert.deepEqual(page.messages.map((log) => log.timestamp),
      logs.slice(0, page.returned).map((log) => log.timestamp));
    assert.equal(page.budget_truncated, true);
    assert.equal(page.has_more, true);
    assert.equal(page.next_offset, page.returned);
  }
  assert.ok(defaultResult.page.messages.every((log, index) => log.full_message === logs[index]?.full_message));
  assert.ok(projectedResult.page.messages.every((log, index) =>
    Object.keys(log).sort().join(",") === "message,timestamp" && log.message === logs[index]?.message));
  assert.ok(projectedResult.page.returned > defaultResult.page.returned);

  const first = defaultResult.page;
  const next = await search("search_stream_absolute", {
    ...args,
    from: first.from,
    to: first.to,
    offset: first.next_offset,
  });
  const resumed = requests.at(-1);
  assert.equal(resumed?.pathname, "/api/search/universal/absolute");
  assert.equal(resumed?.searchParams.get("from"), from);
  assert.equal(resumed?.searchParams.get("to"), to);
  assert.equal(resumed?.searchParams.get("query"), args.query);
  assert.equal(resumed?.searchParams.get("sort"), requests[0]?.searchParams.get("sort"));
  assert.equal(resumed?.searchParams.get("filter"), requests[0]?.searchParams.get("filter"));
  assert.equal(resumed?.searchParams.get("offset"), "0");
  assert.equal(resumed?.searchParams.get("limit"), String(first.returned + args.limit));
  assert.ok(next.resultBytes <= 180_000, `ToolResult continuation is ${next.resultBytes} bytes`);
  assert.ok(next.wireBytes < 200_000, `JSON-RPC continuation is ${next.wireBytes} bytes`);
  assert.ok(next.page.returned > 0);
  assert.deepEqual(next.page.messages.map((log) => log.timestamp),
    logs.slice(first.returned, first.returned + next.page.returned).map((log) => log.timestamp));
  assert.equal(next.page.next_offset, first.returned + next.page.returned);
  context.diagnostic(`absolute continuation: offset ${first.next_offset}, ` +
    `first record ${next.page.messages[0]?.timestamp}, next offset ${next.page.next_offset}`);

  const small = await search("search_stream", { ...args, max_response_bytes: 512 });
  assert.ok(small.resultBytes <= 512);
  assert.equal(small.page.returned, 1);
  assert.equal(small.page.next_offset, 1);
  assert.equal(small.page.budget_truncated, true);
  assert.equal(small.page.messages[0]?.timestamp, logs[0]?.timestamp);
  assert.deepEqual(small.page.messages[0]?.truncated_fields, ["message", "full_message"]);

  const { result } = await request("tools/call", {
    name: "search_stream", arguments: { ...args, max_response_bytes: 256 },
  }) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? "", /increase.*max_response_bytes/i);
});
