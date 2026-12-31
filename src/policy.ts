export type Profile = "tst" | "prd";

export type StreamKey =
  | "tst_precision"
  | "tst_workflow"
  | "prd_precision"
  | "prd_workflow";

export const SEARCH_FIELDS = ["timestamp", "source", "level", "app_name", "message", "full_message"] as const;
export type SearchField = (typeof SEARCH_FIELDS)[number];
export const SEARCH_SORTS = ["asc", "desc"] as const;
type SearchSort = (typeof SEARCH_SORTS)[number];

type CommonSearchArguments = {
  stream_key: StreamKey;
  query?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  message_max_chars?: number | undefined;
  fields?: readonly SearchField[] | undefined;
  sort?: SearchSort | undefined;
  max_response_bytes?: number | undefined;
  max_total_chars?: number | undefined;
};

export type SearchArguments = CommonSearchArguments & {
  range_seconds?: number | undefined;
};

export type AbsoluteSearchArguments = CommonSearchArguments & {
  from: string;
  to?: string | undefined;
};

export type SearchPolicy = {
  defaultRangeSeconds: number;
  maxRangeSeconds: number;
  maxWildcardRangeSeconds: number;
  defaultLimit: number;
  maxLimit: number;
  maxOffset: number;
};

export const POLICIES: Record<Profile, SearchPolicy> = {
  tst: {
    defaultRangeSeconds: 5_400,
    maxRangeSeconds: 259_200,
    maxWildcardRangeSeconds: 43_200,
    defaultLimit: 50,
    maxLimit: 500,
    maxOffset: 1_000,
  },
  prd: {
    defaultRangeSeconds: 3_600,
    maxRangeSeconds: 86_400,
    maxWildcardRangeSeconds: 7_200,
    defaultLimit: 50,
    maxLimit: 500,
    maxOffset: 1_000,
  },
};

export const DEFAULT_MESSAGE_MAX_CHARS = 8_192;
export const MAX_MESSAGE_MAX_CHARS = 100_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 180_000;
export const MIN_POSITIVE_RESPONSE_BYTES = 2;

export const STREAM_METADATA: Record<StreamKey, { title: string; profile: Profile }> = {
  tst_precision: { title: "【非正式】精准教学", profile: "tst" },
  tst_workflow: { title: "【非正式】业务流", profile: "tst" },
  prd_precision: { title: "【正式】精准教学", profile: "prd" },
  prd_workflow: { title: "【正式】业务流", profile: "prd" },
};

type CommonSearch = {
  streamKey: StreamKey;
  query: string;
  limit: number;
  offset: number;
  messageMaxChars: number;
  fields: SearchField[];
  sort: SearchSort;
  maxResponseBytes: number;
};

export type NormalizedSearch = CommonSearch & {
  rangeSeconds: number;
};

export type NormalizedAbsoluteSearch = CommonSearch & {
  from: string;
  to: string;
};

export function allowedStreamKeys(profile: Profile): StreamKey[] {
  return (Object.keys(STREAM_METADATA) as StreamKey[]).filter(
    (streamKey) => STREAM_METADATA[streamKey].profile === profile,
  );
}

function normalizeCommonSearch(profile: Profile, input: CommonSearchArguments): CommonSearch {
  if (!allowedStreamKeys(profile).includes(input.stream_key)) {
    throw new Error(`Stream ${input.stream_key} is not allowed for profile ${profile}.`);
  }

  const query = input.query?.trim() || "*";
  if (query.length > 1_024) {
    throw new Error("query must not exceed 1024 characters.");
  }

  const policy = POLICIES[profile];
  const limit = input.limit ?? policy.defaultLimit;
  assertIntegerInRange("limit", limit, 1, policy.maxLimit);

  const offset = input.offset ?? 0;
  assertIntegerInRange("offset", offset, 0, policy.maxOffset);

  const messageMaxChars = input.message_max_chars ?? DEFAULT_MESSAGE_MAX_CHARS;
  assertIntegerInRange("message_max_chars", messageMaxChars, 0, MAX_MESSAGE_MAX_CHARS);

  const { fields = SEARCH_FIELDS, sort = "desc" } = input;
  if (!Array.isArray(fields) || fields.length === 0 || fields.some((field) => !SEARCH_FIELDS.includes(field))) {
    throw new Error(`fields must be a non-empty array of: ${SEARCH_FIELDS.join(", ")}.`);
  }
  if (!SEARCH_SORTS.includes(sort)) {
    throw new Error("sort must be asc or desc.");
  }
  const maxResponseBytes = normalizeResponseBudget(input);

  return {
    streamKey: input.stream_key,
    query,
    limit,
    offset,
    messageMaxChars,
    fields: [...new Set(fields)],
    sort,
    maxResponseBytes,
  };
}

function normalizeResponseBudget(input: CommonSearchArguments): number {
  for (const name of ["max_response_bytes", "max_total_chars"] as const) {
    const value = input[name];
    if (value !== undefined && value !== 0 && (!Number.isSafeInteger(value) || value < MIN_POSITIVE_RESPONSE_BYTES)) {
      throw new Error(`${name} must be 0 or an integer of at least ${MIN_POSITIVE_RESPONSE_BYTES}.`);
    }
  }
  return input.max_response_bytes ?? input.max_total_chars ?? DEFAULT_MAX_RESPONSE_BYTES;
}

export function normalizeSearch(profile: Profile, input: SearchArguments): NormalizedSearch {
  const common = normalizeCommonSearch(profile, input);
  const policy = POLICIES[profile];
  const rangeSeconds = input.range_seconds ?? policy.defaultRangeSeconds;
  assertIntegerInRange("range_seconds", rangeSeconds, 1, policy.maxRangeSeconds);
  assertWildcardWindow(profile, common.query, rangeSeconds * 1_000);
  return { ...common, rangeSeconds };
}

export function normalizeAbsoluteSearch(profile: Profile, input: AbsoluteSearchArguments): NormalizedAbsoluteSearch {
  const common = normalizeCommonSearch(profile, input);
  const now = Date.now();
  const futureToleranceMs = 5_000;
  const from = parseTimestamp("from", input.from);
  const to = input.to === undefined ? now : parseTimestamp("to", input.to);
  if (from > now + futureToleranceMs) {
    throw new Error("from must not be in the future.");
  }
  if (to > now + futureToleranceMs) {
    throw new Error("to must not be in the future.");
  }
  if (from >= to) {
    throw new Error("from must be earlier than to.");
  }

  const policy = POLICIES[profile];
  const windowMs = to - from;
  if (windowMs > policy.maxRangeSeconds * 1_000) {
    throw new Error(
      `The from/to window must not exceed ${policy.maxRangeSeconds} seconds for profile ${profile}.`,
    );
  }
  assertWildcardWindow(profile, common.query, windowMs);

  return {
    ...common,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
  };
}

function assertWildcardWindow(profile: Profile, query: string, windowMs: number): void {
  const maxSeconds = POLICIES[profile].maxWildcardRangeSeconds;
  if (windowMs > maxSeconds * 1_000 && isStandaloneWildcard(query)) {
    throw new Error(
      `query=* and standalone field wildcards are limited to ${maxSeconds} seconds for profile ${profile}. Add a query condition to search a longer time range.`,
    );
  }
}

function isStandaloneWildcard(query: string): boolean {
  const expression = stripParentheses(query);
  const value = expression.replace(/^(?:\*|[\p{L}\p{N}_.@][\p{L}\p{N}_.@-]*)\s*:\s*/u, "");
  return stripParentheses(value) === "*";
}

function stripParentheses(expression: string): string {
  while (expression.startsWith("(") && expression.endsWith(")")) {
    expression = expression.slice(1, -1).trim();
  }
  return expression;
}

const ISO_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:(?:0\d|1[0-3]):?[0-5]\d|14:?00))$/;

export function parseTimestamp(name: string, value: string): number {
  const date = ISO_TIMESTAMP.exec(value)?.[1];
  if (date !== undefined) {
    // Check the local calendar date before applying the offset. Date.parse can roll invalid days forward.
    const midnight = new Date(`${date}T00:00:00Z`);
    const milliseconds = Date.parse(value);
    if (Number.isFinite(milliseconds) && midnight.getUTCDate() === Number(date.slice(-2))) {
      return milliseconds;
    }
  }
  throw new Error(`${name} must be a valid ISO 8601 timestamp with a timezone (Z or a numeric offset).`);
}

function assertIntegerInRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
}
