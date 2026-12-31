import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { ServerConfig } from "../src/config.js";
import { chunkWindows, downloadMessages, parseArgs, readNdJsonLines, resolveStreamKey } from "../src/download.js";
import { GraylogClient } from "../src/graylog-client.js";
import { Logger } from "../src/logger.js";

const config: ServerConfig = {
  profile: "tst",
  baseUrl: new URL("http://graylog.invalid:9000/"),
  token: "test-token",
  streamIds: {
    tst_precision: "p",
    tst_workflow: "w",
    prd_precision: "unused",
    prd_workflow: "unused",
  },
};
const from = Date.UTC(2026, 7, 14, 10, 0, 0);
const downloadOptions = {
  streamKey: "tst_precision",
  query: "*",
  fromMs: from,
  toMs: from + 120_000,
  chunkMinutes: 1,
  dedup: true,
} as const;
const quiet = new Logger("error");

test("parseArgs parses required options and defaults", () => {
  const args = parseArgs([
    "--profile",
    "tst",
    "--stream",
    "precision",
    "--from",
    "2026-08-14T10:00:00.000Z",
    "--to",
    "2026-08-14T12:00:00.000Z",
    "--query",
    "level:3",
    "--fields",
    "app_name,message",
    "--out",
    "logs/out.jsonl",
    "--chunk-minutes",
    "30",
  ]);
  assert.deepEqual(args, {
    profile: "tst",
    streamKey: "tst_precision",
    from: "2026-08-14T10:00:00.000Z",
    to: "2026-08-14T12:00:00.000Z",
    query: "level:3",
    fields: ["app_name", "message"],
    out: "logs/out.jsonl",
    chunkMinutes: 30,
    dedup: true,
  });
});

test("parseArgs defaults query and chunk size, and honours --no-dedup", () => {
  const args = parseArgs([
    "--profile",
    "prd",
    "--stream",
    "workflow",
    "--from",
    "2026-08-14T10:00:00.000Z",
    "--to",
    "2026-08-14T11:00:00.000Z",
    "--no-dedup",
  ]);
  assert.equal(args.query, "*");
  assert.equal(args.chunkMinutes, 60);
  assert.equal(args.dedup, false);
  assert.equal(args.streamKey, "prd_workflow");
});

test("parseArgs rejects invalid input", () => {
  const base = ["--from", "2026-08-14T10:00:00.000Z", "--to", "2026-08-14T11:00:00.000Z"];
  assert.throws(
    () => parseArgs(["--profile", "prod", "--stream", "precision", ...base]),
    /--profile must be tst or prd/,
  );
  assert.throws(
    () => parseArgs(["--profile", "tst", "--stream", "accuracy", ...base]),
    /--stream must be/,
  );
  assert.throws(
    () => parseArgs(["--profile", "tst", "--stream", "precision", "--to", "2026-08-14T11:00:00.000Z"]),
    /Missing required --from/,
  );
  assert.throws(
    () => parseArgs(["--profile", "tst", "--stream", "precision", ...base, "--chunk-minutes", "0"]),
    /--chunk-minutes must be a positive integer/,
  );
  assert.throws(() => parseArgs(["tst", "precision", "extra"]), /Unexpected argument/);
  assert.throws(() => parseArgs(["foo"]), /--profile must be tst or prd/);
  assert.throws(
    () => parseArgs(["tst", "precision", "--from", "not-a-time", "--to", "2026-08-14T11:00:00.000Z"]),
    /--from must be a valid ISO/,
  );
});

test("parseArgs accepts positional profile and stream", () => {
  const args = parseArgs([
    "tst",
    "precision",
    "--from",
    "2026-08-14T10:00:00.000Z",
    "--to",
    "2026-08-14T11:00:00.000Z",
  ]);
  assert.equal(args.profile, "tst");
  assert.equal(args.streamKey, "tst_precision");
  assert.equal(args.from, "2026-08-14T10:00:00.000Z");
});

test("parseArgs rejects mixing positional and flag forms", () => {
  assert.throws(
    () =>
      parseArgs([
        "tst",
        "--profile",
        "tst",
        "--stream",
        "precision",
        "--from",
        "2026-08-14T10:00:00.000Z",
        "--to",
        "2026-08-14T11:00:00.000Z",
      ]),
    /not both/,
  );
});

test("parseArgs supports relative since/until", () => {
  const before = Date.now();
  const args = parseArgs(["tst", "precision", "--since", "3h", "--until", "1h"]);
  const after = Date.now();
  const fromMs = Date.parse(args.from);
  const toMs = Date.parse(args.to);
  assert.ok(fromMs >= before - 3 * 3_600_000 - 5_000);
  assert.ok(fromMs <= after - 3 * 3_600_000 + 5_000);
  assert.ok(toMs >= before - 3_600_000 - 5_000);
  assert.ok(toMs <= after - 3_600_000 + 5_000);
});

test("parseArgs defaults until to now and rejects mixing or bad time forms", () => {
  const args = parseArgs(["tst", "precision", "--since", "30m"]);
  assert.ok(Math.abs(Date.parse(args.to) - Date.now()) < 5_000);
  assert.throws(
    () => parseArgs(["tst", "precision", "--since", "30m", "--from", "2026-08-14T10:00:00.000Z"]),
    /not both/,
  );
  assert.throws(() => parseArgs(["tst", "precision", "--since", "bogus"]), /duration/);
  assert.throws(() => parseArgs(["tst", "precision"]), /Missing time range/);
});

test("resolveStreamKey accepts short names and full keys", () => {
  assert.equal(resolveStreamKey("tst", "precision"), "tst_precision");
  assert.equal(resolveStreamKey("prd", "workflow"), "prd_workflow");
  assert.equal(resolveStreamKey("tst", "tst_precision"), "tst_precision");
  assert.equal(resolveStreamKey("prd", "precision"), "prd_precision");
  assert.throws(() => resolveStreamKey("tst", "prd_precision"), /--stream must be/);
});

test("chunkWindows splits the range and keeps the tail", () => {
  const from = Date.UTC(2026, 7, 14, 10, 0, 0);
  const windows = chunkWindows(from, from + 150_000, 60_000); // 2.5 min in 1-min chunks
  assert.deepEqual(windows, [
    { from: "2026-08-14T10:00:00.000Z", to: "2026-08-14T10:01:00.000Z" },
    { from: "2026-08-14T10:01:00.000Z", to: "2026-08-14T10:02:00.000Z" },
    { from: "2026-08-14T10:02:00.000Z", to: "2026-08-14T10:02:30.000Z" },
  ]);
});

test("readNdJsonLines yields non-empty lines from a response body", async () => {
  const body = new Response('{"_id":"a"}\n\n{"_id":"b"}\n', { status: 200 }).body;
  const lines: string[] = [];
  for await (const line of readNdJsonLines(body!)) {
    lines.push(line);
  }
  assert.deepEqual(lines, ['{"_id":"a"}', '{"_id":"b"}']);
});

test("downloadMessages dedups across chunks and publishes only complete JSONL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "graylog-dl-"));
  const outPath = join(dir, "out.jsonl");
  const options = { ...downloadOptions, outPath };

  let callCount = 0;
  const client = new GraylogClient(config, async () => {
    callCount += 1;
    // Call 1 is the probe; calls 2 and 3 are the two time chunks.
    const body =
      callCount === 1
        ? '{"_id":"probe"}\n'
        : callCount === 2
          ? '{"_id":"a","message":"one"}\n{"_id":"c","message":"three"}\n'
          : '{"_id":"a","message":"one-dup"}\n{"_id":"b","message":"two"}\n';
    return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
  });

  try {
    const summary = await downloadMessages(client, options, quiet);

    assert.equal(summary.total, 3);
    assert.equal(summary.deduped, 1);
    assert.equal(summary.windows, 2);

    const content = await readFile(outPath, "utf8");
    const ids = content
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { _id: string })._id)
      .sort();
    assert.deepEqual(ids, ["a", "b", "c"]);
    await assert.rejects(readFile(`${outPath}.part`), { code: "ENOENT" });

    let retryCalls = 0;
    let targetDuringDownload: string | undefined;
    const failingClient = new GraylogClient(config, async () => {
      retryCalls += 1;
      if (retryCalls === 3) {
        targetDuringDownload = await readFile(outPath, "utf8");
      }
      if (retryCalls >= 3) {
        return new Response("upstream error", { status: 503 });
      }
      return new Response('{"_id":"new"}\n', { status: 200 });
    }, quiet);
    await assert.rejects(downloadMessages(failingClient, options, quiet), /HTTP 503/);
    assert.equal(retryCalls, 5);
    assert.equal(targetDuringDownload, content);
    assert.equal(await readFile(outPath, "utf8"), content);
    assert.deepEqual(await readdir(dir), ["out.jsonl"]);

    await writeFile(`${outPath}.part`, "another download\n", { flag: "wx" });
    await assert.rejects(downloadMessages(client, options, quiet), { code: "EEXIST" });
    assert.equal(await readFile(`${outPath}.part`, "utf8"), "another download\n");
    assert.equal(await readFile(outPath, "utf8"), content);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("retries a failed request and a partial body without committing either attempt", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "graylog-dl-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const outPath = join(dir, "out.jsonl");
  const lines: string[] = [];
  const logger = new Logger("info", (line) => lines.push(line));
  const requested: Array<[string | null, string | null]> = [];
  const client = new GraylogClient(config, async (input) => {
    assert.ok(input instanceof URL);
    const params = input.searchParams;
    if (params.get("limit") === "1") return new Response("probe");
    requested.push([params.get("from"), params.get("to")]);
    switch (requested.length) {
      case 1: return new Response('{"_id":"edge"}\n{"message":"no id"}\n');
      case 2: throw Object.assign(new Error("synthetic upstream detail"), { code: "ECONNRESET" });
      case 3: {
        let pulls = 0;
        return new Response(new ReadableStream({
          pull(controller) {
            if (pulls++ === 0) {
              controller.enqueue(new TextEncoder().encode(
                '{"_id":"edge"}\n{"_id":"failed-only"}\n{"_id":"final","message":"failed version"}\n{"_id":',
              ));
            } else {
              controller.error(new Error("synthetic upstream detail"));
            }
          },
        }));
      }
      case 4: return new Response('{"_id":"edge"}\n{"message":"no id"}\n{"_id":"final"}');
      default: assert.fail("Unexpected retry");
    }
  }, logger);
  const summary = await downloadMessages(client, { ...downloadOptions, outPath }, logger);
  assert.deepEqual(requested, [
    ["2026-08-14T10:00:00.000Z", "2026-08-14T10:01:00.000Z"],
    ...Array.from({ length: 3 }, () => ["2026-08-14T10:01:00.000Z", "2026-08-14T10:02:00.000Z"]),
  ]);
  assert.deepEqual(summary, { file: outPath, total: 4, deduped: 1, windows: 2 });
  assert.equal(await readFile(outPath, "utf8"), '{"_id":"edge"}\n{"message":"no id"}\n{"message":"no id"}\n{"_id":"final"}\n');
  assert.deepEqual(await readdir(dir), ["out.jsonl"]);
  assert.doesNotMatch(lines.join("\n"), /synthetic upstream detail|failed-only|no id/);
  const logs = lines.map((line) => JSON.parse(line));
  assert.deepEqual(logs.filter(({ message }) => message === "Retrying download chunk.")
    .map(({ retry_ms }) => retry_ms), [250, 500]);
  assert.deepEqual(logs.filter(({ message }) => message === "Downloaded chunk.")
    .map(({ completed_windows, total_windows, total, deduped }) => [completed_windows, total_windows, total, deduped]),
  [[1, 2, 2, 0], [2, 2, 4, 1]]);
});

test("download respects Retry-After and aborts permanent failures without replacing the output", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "graylog-dl-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const outPath = join(dir, "out.jsonl");
  await writeFile(outPath, "existing\n");
  const options = { ...downloadOptions, toMs: from + 60_000, outPath };

  for (const { response, error } of [
    { response: () => new Response("synthetic server detail", { status: 429, headers: { "Retry-After": "3" } }), error: /HTTP 429/ },
    { response: () => new Response("synthetic server detail", { status: 401 }), error: /HTTP 401/ },
    { response: () => new Response("synthetic server detail\n"), error: /unexpected line/ },
    {
      response: () => { throw Object.assign(new Error("synthetic server detail"), { code: "CERT_HAS_EXPIRED" }); },
      error: /TLS certificate/,
    },
  ]) {
    let calls = 0;
    const client = new GraylogClient(config, async () => ++calls === 1 ? new Response("probe") : response(), quiet);
    await assert.rejects(downloadMessages(client, options, quiet), error);
    assert.equal(calls, 2);
    assert.equal(await readFile(outPath, "utf8"), "existing\n");
    assert.deepEqual(await readdir(dir), ["out.jsonl"]);
  }

  let retryAt = 0;
  let calls = 0;
  const client = new GraylogClient(config, async () => {
    if (++calls === 2) {
      retryAt = performance.now();
      return new Response("synthetic server detail", { status: 429, headers: { "Retry-After": "1" } });
    }
    if (calls === 3) assert.ok(performance.now() - retryAt >= 990);
    return new Response('{"_id":"ok"}\n');
  }, quiet);
  assert.deepEqual(await downloadMessages(client, options, quiet), { file: outPath, total: 1, deduped: 0, windows: 1 });
  assert.equal(calls, 3);
});

test("a local staging error stops further shard requests", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "graylog-dl-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const outPath = join(dir, "out.jsonl");
  await writeFile(outPath, "existing\n");
  let calls = 0;
  const client = new GraylogClient(config, async () => {
    if (++calls === 2) {
      const stageDir = (await readdir(dir)).find((name) => name.startsWith(".graylog-download-"));
      assert.ok(stageDir);
      const stagePath = join(dir, stageDir, "chunk.jsonl");
      await rm(stagePath);
      await mkdir(stagePath);
      return new Response(null, { status: 503 });
    }
    return new Response("probe");
  }, quiet);
  await assert.rejects(downloadMessages(client, { ...downloadOptions, outPath }, quiet), { code: "EISDIR" });
  assert.equal(calls, 2);
  assert.equal(await readFile(outPath, "utf8"), "existing\n");
  assert.deepEqual(await readdir(dir), ["out.jsonl"]);
});

test("download bounds the recent ID index and preserves records outside it", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "graylog-dl-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const outPath = join(dir, "out.jsonl");
  const longId = "x".repeat(257);
  const first = Array.from({ length: 65_537 }, (_, index) => JSON.stringify({ _id: String(index) })).join("\n");
  const second = ["65536", "0", longId, longId, null, null].map((_id) => JSON.stringify({ _id })).join("\n");
  let calls = 0;
  const client = new GraylogClient(config, async () => new Response(["probe", first, second][calls++]), quiet);
  const summary = await downloadMessages(client, { ...downloadOptions, outPath }, quiet);
  assert.deepEqual(summary, { file: outPath, total: 65_542, deduped: 1, windows: 2 });
  assert.ok((await readFile(outPath, "utf8")).endsWith(second.slice(second.indexOf("\n") + 1) + "\n"));
});

test("download CLI uses the stream key once in the default filename", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "graylog-dl-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const record = '{"_id":"downloaded"}\n'.repeat(2);
  const mockFetch = `globalThis.fetch = async (url) => {
    if (url.searchParams.get("fields") !== "message") process.exit(1);
    return new Response(${JSON.stringify(record)});
  };`;
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [
    "--import", `data:text/javascript,${encodeURIComponent(mockFetch)}`,
    fileURLToPath(new URL("../dist/download.js", import.meta.url)),
    "tst", "precision", "--from", "2026-08-14T10:00:00Z", "--to", "2026-08-14T11:00:00Z",
    "--fields", "message", "--no-dedup",
  ], {
    cwd: dir,
    env: {
      ...process.env,
      GRAYLOG_TST_BASE_URL: "http://graylog.invalid:9000",
      GRAYLOG_TST_TOKEN: "test-token",
      GRAYLOG_TST_PRECISION_STREAM_ID: "p",
      GRAYLOG_TST_WORKFLOW_STREAM_ID: "w",
      GRAYLOG_LOG_LEVEL: "info",
    },
  });
  const file = join("downloads", "tst_precision-20260814T100000Z-20260814T110000Z.jsonl");
  assert.deepEqual(JSON.parse(stdout), { file, total: 2, deduped: 0, windows: 1 });
  assert.equal(await readFile(join(dir, file), "utf8"), record);
  const progress = stderr.trim().split("\n").map((line) => JSON.parse(line))
    .find(({ message }) => message === "Downloaded chunk.");
  assert.equal(progress.completed_windows, 1);
  assert.equal(progress.total_windows, 1);
  assert.equal(progress.total, 2);
  assert.equal(progress.deduped, 0);
  assert.doesNotMatch(stderr, /test-token|downloaded/);
  assert.ok(!stderr.includes(file));
});
