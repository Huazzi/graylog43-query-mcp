import assert from "node:assert/strict";
import test from "node:test";

import { normalizeAbsoluteSearch, normalizeSearch } from "../src/policy.js";

const defaultOutput = {
  fields: ["timestamp", "source", "level", "app_name", "message", "full_message"],
  sort: "desc",
  maxResponseBytes: 180_000,
};

test("applies the confirmed defaults for each profile", () => {
  assert.deepEqual(normalizeSearch("tst", { stream_key: "tst_precision" }), {
    ...defaultOutput,
    streamKey: "tst_precision",
    query: "*",
    rangeSeconds: 5_400,
    limit: 50,
    offset: 0,
    messageMaxChars: 8_192,
  });
  assert.deepEqual(normalizeSearch("prd", { stream_key: "prd_workflow" }), {
    ...defaultOutput,
    streamKey: "prd_workflow",
    query: "*",
    rangeSeconds: 3_600,
    limit: 50,
    offset: 0,
    messageMaxChars: 8_192,
  });
});

test("both search modes validate projection, sort and budget before making a request", () => {
  const stream_key = "tst_workflow";
  const from = "2026-08-14T00:00:00Z";
  const to = "2026-08-14T01:00:00Z";
  const modes = [
    (input: Record<string, unknown>) => normalizeSearch("tst", { stream_key, ...input }),
    (input: Record<string, unknown>) => normalizeAbsoluteSearch("tst", { stream_key, from, to, ...input }),
  ];
  for (const normalize of modes) {
    for (const fields of [[], ["_id"], ["message", "level_name"], ["source,streams"], "source"]) {
      assert.throws(() => normalize({ fields }), /fields/);
    }
    assert.throws(() => normalize({ sort: "timestamp:desc" }), /sort/);
    for (const option of ["max_response_bytes", "max_total_chars"]) {
      for (const value of [-1, 0.5, 1, Infinity]) {
        assert.throws(() => normalize({ [option]: value }), new RegExp(option));
      }
      assert.equal(normalize({ [option]: 2 }).maxResponseBytes, 2);
      assert.equal(normalize({ [option]: 8192 }).maxResponseBytes, 8192);
    }
    assert.equal(normalize({ max_response_bytes: 0, max_total_chars: 8192 }).maxResponseBytes, 0);
    assert.equal(normalize({ max_response_bytes: 4096, max_total_chars: 0 }).maxResponseBytes, 4096);
    const result = normalize({ fields: ["source", "source", "message"], sort: "asc", max_total_chars: 0 });
    assert.deepEqual(result.fields, ["source", "message"]);
    assert.equal(result.sort, "asc");
    assert.equal(result.maxResponseBytes, 0);
  }
});

test("both search modes report the first common validation error before checking the window", () => {
  const stream_key = "tst_workflow";
  const modes = [
    { normalize: (input: Record<string, unknown>) => normalizeSearch("tst", { stream_key, range_seconds: 0, ...input }), window: /^range_seconds/ },
    { normalize: (input: Record<string, unknown>) => normalizeAbsoluteSearch("tst", { stream_key, from: "", ...input }), window: /^from must be a valid/ },
  ];
  const invalidFields = [
    ["stream_key", "prd_workflow", /^Stream/],
    ["query", "x".repeat(1_025), /^query/],
    ["limit", 0, /^limit/],
    ["offset", -1, /^offset/],
    ["message_max_chars", -1, /^message_max_chars/],
    ["fields", [], /^fields/],
    ["sort", "invalid", /^sort/],
    ["max_response_bytes", 1, /^max_response_bytes/],
    ["max_total_chars", 1, /^max_total_chars/],
  ] as const;
  for (const { normalize, window } of modes) {
    const input = Object.fromEntries(invalidFields.map(([name, value]) => [name, value]));
    for (const [name, , message] of invalidFields) {
      assert.throws(() => normalize(input), { message });
      delete input[name];
    }
    assert.throws(() => normalize(input), { message: window });
  }
});

test("rejects streams from the other profile", () => {
  assert.throws(
    () => normalizeSearch("prd", { stream_key: "tst_precision" }),
    /not allowed/,
  );
});

test("allows long ranges only when the query is specific", () => {
  assert.throws(
    () => normalizeSearch("prd", { stream_key: "prd_precision", range_seconds: 7_201 }),
    /query=\*/,
  );
  assert.equal(
    normalizeSearch("prd", {
      stream_key: "prd_precision",
      query: "level:3",
      range_seconds: 86_400,
    }).rangeSeconds,
    86_400,
  );
});

test("enforces result and offset limits", () => {
  assert.throws(
    () => normalizeSearch("tst", { stream_key: "tst_workflow", limit: 501 }),
    /limit/,
  );
  assert.throws(
    () => normalizeSearch("tst", { stream_key: "tst_workflow", limit: 0 }),
    /limit/,
  );
  assert.equal(
    normalizeSearch("tst", { stream_key: "tst_workflow", limit: 500 }).limit,
    500,
  );
  assert.throws(
    () => normalizeSearch("prd", { stream_key: "prd_workflow", offset: 1_001 }),
    /offset/,
  );
});

test("absolute search normalizes from/to and applies defaults", () => {
  assert.deepEqual(
    normalizeAbsoluteSearch("tst", {
      stream_key: "tst_precision",
      from: "2026-08-14T00:00:00.000Z",
      to: "2026-08-14T01:00:00.000Z",
    }),
    {
      ...defaultOutput,
      streamKey: "tst_precision",
      query: "*",
      from: "2026-08-14T00:00:00.000Z",
      to: "2026-08-14T01:00:00.000Z",
      limit: 50,
      offset: 0,
      messageMaxChars: 8_192,
    },
  );
});

test("absolute search rejects streams from the other profile", () => {
  assert.throws(
    () =>
      normalizeAbsoluteSearch("prd", {
        stream_key: "tst_precision",
        from: "2026-08-14T00:00:00.000Z",
        to: "2026-08-14T01:00:00.000Z",
      }),
    /not allowed/,
  );
});

test("absolute search enforces the window limit", () => {
  assert.throws(
    () =>
      normalizeAbsoluteSearch("tst", {
        stream_key: "tst_precision",
        from: "2026-08-10T00:00:00.000Z",
        to: "2026-08-14T00:00:00.000Z",
      }),
    /window/,
  );
});

test("absolute search restricts query=* to the shorter window", () => {
  assert.throws(
    () =>
      normalizeAbsoluteSearch("tst", {
        stream_key: "tst_precision",
        from: "2026-08-13T00:00:00.000Z",
        to: "2026-08-14T00:00:00.000Z",
      }),
    /query=\*/,
  );
  assert.equal(
    normalizeAbsoluteSearch("tst", {
      stream_key: "tst_precision",
      query: "level:3",
      from: "2026-08-13T00:00:00.000Z",
      to: "2026-08-14T00:00:00.000Z",
    }).from,
    "2026-08-13T00:00:00.000Z",
  );
});

test("standalone wildcards use the shorter limit in both search modes", () => {
  const stream_key = "prd_precision";
  const from = "2026-08-14T00:00:00.000Z";
  for (const query of [
    "*", "*:*", "message:*", "app.name : *", " ( * ) ", "(( * : * ))", "( full_message : ( * ) )",
  ]) {
    assert.doesNotThrow(() => normalizeSearch("prd", { stream_key, query, range_seconds: 7_200 }));
    assert.throws(() => normalizeSearch("prd", { stream_key, query, range_seconds: 7_201 }), /7200 seconds/);
    assert.doesNotThrow(() => normalizeAbsoluteSearch("prd", { stream_key, query, from, to: "2026-08-14T02:00:00.000Z" }));
    assert.throws(
      () => normalizeAbsoluteSearch("prd", { stream_key, query, from, to: "2026-08-14T02:00:00.001Z" }),
      /7200 seconds/,
    );
  }
  for (const query of [
    'message:"*"', "message:timeout*", "message:* AND level:3", "(level:3) AND (message:*)", "(*:* OR source:web)",
  ]) {
    assert.equal(normalizeSearch("prd", { stream_key, query, range_seconds: 7_201 }).query, query);
    assert.equal(normalizeAbsoluteSearch("prd", { stream_key, query, from, to: "2026-08-14T02:00:01Z" }).query, query);
  }
});

test("absolute search enforces the general window limit to the millisecond", () => {
  const input = { stream_key: "prd_precision", query: "level:3", from: "2026-08-13T00:00:00.000Z" } as const;
  assert.doesNotThrow(() => normalizeAbsoluteSearch("prd", { ...input, to: "2026-08-14T00:00:00.000Z" }));
  assert.throws(
    () => normalizeAbsoluteSearch("prd", { ...input, to: "2026-08-14T00:00:00.001Z" }),
    /86400 seconds/,
  );
});

test("absolute search requires timezone-qualified ISO timestamps and real calendar dates", () => {
  const input = {
    stream_key: "tst_precision",
    from: "2024-02-29T08:00:00.12+08:00",
    to: "2024-02-28T20:00:01-0400",
  } as const;
  const result = normalizeAbsoluteSearch("tst", input);
  assert.equal(result.from, "2024-02-29T00:00:00.120Z");
  assert.equal(result.to, "2024-02-29T00:00:01.000Z");

  const acrossMidnight = normalizeAbsoluteSearch("tst", {
    ...input,
    from: "2024-03-01T00:00:00+14:00",
    to: "2024-02-29T15:45:00.001+0545",
  });
  assert.equal(acrossMidnight.from, "2024-02-29T10:00:00.000Z");
  assert.equal(acrossMidnight.to, "2024-02-29T10:00:00.001Z");

  for (const invalid of [
    "2026-08-14", "2026/08/14 00:00:00Z", "2026-08-14T00:00:00",
    "2026-02-29T00:00:00Z", "2026-04-31T00:00:00Z", "2026-08-14T00:00:00Z\n",
    "1900-02-29T00:00:00+08:00", "2024-02-29T24:00:00Z", "2024-02-29T00:00:60Z",
    "2024-02-29T00:00:00+08:60", "2024-02-29T00:00:00-2400", "2024-02-29T00:00:00+14:01",
    "2024-02-29T00:00:00-1500", "2024-02-29T00:00:00+8:00", "2024-02-29 00:00:00Z",
  ]) {
    assert.throws(() => normalizeAbsoluteSearch("tst", { ...input, from: invalid }), /from must be a valid ISO 8601/);
    assert.throws(() => normalizeAbsoluteSearch("tst", { ...input, to: invalid }), /to must be a valid ISO 8601/);
  }
});

test("absolute search rejects invalid, inverted, and future timestamps", () => {
  assert.throws(
    () =>
      normalizeAbsoluteSearch("tst", {
        stream_key: "tst_precision",
        from: "not-a-time",
      }),
    /ISO 8601/,
  );
  assert.throws(
    () =>
      normalizeAbsoluteSearch("tst", {
        stream_key: "tst_precision",
        from: "2026-08-14T02:00:00.000Z",
        to: "2026-08-14T01:00:00.000Z",
      }),
    /earlier than/,
  );
  assert.throws(
    () =>
      normalizeAbsoluteSearch("tst", {
        stream_key: "tst_precision",
        from: "2099-01-01T00:00:00.000Z",
        to: "2099-01-02T00:00:00.000Z",
      }),
    /future/,
  );
});

test("absolute search defaults to the current time", () => {
  const from = new Date(Date.now() - 60_000).toISOString();
  const result = normalizeAbsoluteSearch("tst", {
    stream_key: "tst_workflow",
    from,
  });
  assert.equal(result.from, from);
  const toMilliseconds = Date.parse(result.to);
  assert.ok(toMilliseconds >= Date.now() - 5_000);
  assert.ok(toMilliseconds <= Date.now() + 5_000);
});

test("enforces message_max_chars bounds", () => {
  assert.throws(
    () => normalizeSearch("tst", { stream_key: "tst_workflow", message_max_chars: -1 }),
    /message_max_chars/,
  );
  assert.throws(
    () => normalizeSearch("tst", { stream_key: "tst_workflow", message_max_chars: 100_001 }),
    /message_max_chars/,
  );
  assert.equal(
    normalizeSearch("tst", { stream_key: "tst_workflow", message_max_chars: 0 }).messageMaxChars,
    0,
  );
});
