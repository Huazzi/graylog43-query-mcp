import {
  normalizeAbsoluteSearch,
  parseTimestamp,
  SEARCH_FIELDS,
  STREAM_METADATA,
  type NormalizedAbsoluteSearch,
  type NormalizedSearch,
  type SearchField,
} from "./policy.js";
import { toolResultBytes } from "./tool-result.js";

const LEVEL_NAMES = ["emergency", "alert", "critical", "error", "warning", "notice", "informational", "debug"];
const TRUNCATABLE_FIELDS = ["message", "full_message", "source", "app_name"] as const;

type Search = NormalizedSearch | NormalizedAbsoluteSearch;
type RawMessage = Partial<Record<SearchField, unknown>>;

export type GraylogSearchResponse = {
  messages?: Array<{ message?: RawMessage }>;
  total_results?: unknown;
  from?: unknown;
  to?: unknown;
  time?: unknown;
};

type SearchMessage = {
  timestamp?: string;
  source?: string;
  level?: number;
  level_name?: string;
  app_name?: string;
  message?: string;
  full_message?: string;
  truncated_fields?: SearchField[];
};

export type SearchResult = {
  stream_key: string;
  query: string;
  total_results: number;
  returned: number;
  from: string | null;
  to: string | null;
  took_ms: number | null;
  messages: SearchMessage[];
  budget_truncated?: true;
  has_more: boolean;
  next_offset?: number;
  next_window_to?: string;
  next_window_from?: string;
};

export function mapSearchResponse(response: GraylogSearchResponse, search: Search, maxOffset: number): SearchResult {
  const rows = response.messages ?? [];
  const absolute = "from" in search ? search : undefined;
  const metadata = {
    stream_key: search.streamKey,
    query: search.query,
    total_results: typeof response.total_results === "number" && Number.isFinite(response.total_results)
      ? response.total_results
      : 0,
    from: graylogTime(response.from) ?? absolute?.from ?? null,
    to: graylogTime(response.to) ?? absolute?.to ?? null,
    took_ms: typeof response.time === "number" && Number.isFinite(response.time) ? response.time : null,
  };

  function pageFor(returned: number, truncated = returned < rows.length): SearchResult {
    const next = search.offset + returned;
    const page: SearchResult = { ...metadata, returned, messages: [], has_more: next < metadata.total_results };
    if (truncated) page.budget_truncated = true;
    if (page.has_more && returned > 0) {
      if (next <= maxOffset) page.next_offset = next;
      else addWindowHint(page, search, rows[returned - 1]?.message?.timestamp);
    }
    return page;
  }

  const budget = search.maxResponseBytes;
  const messages: SearchMessage[] = [];
  const prefixBytes = [0];
  for (const { message } of rows) {
    const row = projectMessage(message ?? {}, search);
    messages.push(row);
    if (budget === 0) continue;
    const bytes = prefixBytes.at(-1)! + escapedBytes(row) + (messages.length > 1 ? 1 : 0);
    prefixBytes.push(bytes);
    if (bytes > budget) break;
  }

  // Metadata can shrink on the last page. Check the longest prefixes first, counting
  // the row bytes inside the empty [] already serialized by toolResultBytes.
  for (let count = messages.length; count > 0; count--) {
    const page = pageFor(count);
    if (budget === 0 || prefixBytes[count]! + toolResultBytes(page) <= budget) {
      page.messages = messages.slice(0, count);
      return page;
    }
  }

  if (messages[0]) {
    const page = pageFor(1, true);
    const remaining = budget - toolResultBytes(page);
    const first = fitFirstMessage(messages[0], remaining) ?? summarizeFirstMessage(messages[0], remaining);
    if (!first) {
      throw new Error("Cannot fit the first message summary and page metadata. Increase max_response_bytes or use 0.");
    }
    page.messages.push(first);
    return page;
  }
  const empty = pageFor(0);
  if (budget > 0 && toolResultBytes(empty) > budget) {
    throw new Error("max_response_bytes is too small for the search metadata. Increase it or use 0.");
  }
  return empty;
}

// One JSON value embedded in a JSON string, excluding the two surrounding quotes.
function escapedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(value)), "utf8") - 2;
}

function graylogTime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // Only upstream Graylog timestamps may omit the zone. Absolute tool inputs stay strict.
  const iso = value.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/, "$1T$2Z");
  try {
    return new Date(parseTimestamp("timestamp", iso)).toISOString();
  } catch {
    return null;
  }
}

function addWindowHint(page: SearchResult, search: Search, rawTimestamp: unknown): void {
  const timestamp = graylogTime(rawTimestamp);
  if (!timestamp || !page.from || !page.to) return;
  // Graylog uses [from, to). Keep ties at the last returned millisecond in either direction.
  const descending = search.sort === "desc";
  const boundary = Date.parse(timestamp) + (descending ? 1 : 0);
  if (boundary <= Date.parse(page.from) || boundary >= Date.parse(page.to)) return;
  const iso = new Date(boundary).toISOString();
  try {
    // Upstream bounds (especially on relative searches) must also pass the absolute tool's policy.
    const window = normalizeAbsoluteSearch(STREAM_METADATA[search.streamKey].profile, {
      stream_key: search.streamKey,
      query: search.query,
      from: descending ? page.from : iso,
      to: descending ? iso : page.to,
    });
    if (descending) page.next_window_to = window.to;
    else page.next_window_from = window.from;
  } catch {
    // Still return the page if the server's times would produce an unusable hint.
  }
}

function projectMessage(raw: RawMessage, search: Search): SearchMessage {
  const row: SearchMessage = {};
  for (const field of SEARCH_FIELDS) {
    if (!search.fields.includes(field)) continue;
    const value = raw[field];
    if (field === "level") {
      if (typeof value === "number" && Number.isFinite(value)) {
        row.level = value;
        const name = LEVEL_NAMES[value];
        if (name) row.level_name = name;
      }
      continue;
    }
    if (typeof value !== "string") continue;
    // Compare originals: two distinct strings can have the same truncated prefix.
    if (field === "full_message" && search.fields.includes("message") && value === raw.message) continue;
    if (
      (field === "message" || field === "full_message") &&
      search.messageMaxChars > 0 &&
      value.length > search.messageMaxChars
    ) {
      row[field] = shorten(value, search.messageMaxChars);
      (row.truncated_fields ??= []).push(field);
    } else {
      row[field] = value;
    }
  }
  return row;
}

function shorten(value: string, length: number): string {
  // Do not split a surrogate pair at the character limit.
  const last = value.charCodeAt(length - 1);
  if (last >= 0xd800 && last <= 0xdbff) length--;
  return `${value.slice(0, length)}…`;
}

function fitFirstMessage(row: SearchMessage, budget: number): SearchMessage | undefined {
  const fields = TRUNCATABLE_FIELDS.flatMap((field) => {
    const value = row[field];
    if (!value) return [];
    // Only shorten when the savings cover the new marker (quoted name and comma).
    // Otherwise a shorter prefix could make the serialized row larger.
    const markerCost = row.truncated_fields?.includes(field) ? 0 : escapedBytes(field) + 1;
    return [{ field, value, breakEven: escapedBytes(value) - markerCost }];
  });

  // Find a common prefix length for the text fields. Escaped JSON can cost more than the input text.
  let low = 0;
  let high = budget;
  let best: SearchMessage | undefined;
  while (low <= high) {
    const length = Math.floor((low + high) / 2);
    const candidate = { ...row };
    const markers = new Set(row.truncated_fields);
    for (const { field, value, breakEven } of fields) {
      if (value.length <= length) continue;
      const shortened = shorten(value, length);
      if (escapedBytes(shortened) >= breakEven) continue;
      candidate[field] = shortened;
      markers.add(field);
    }
    if (markers.size > 0) candidate.truncated_fields = [...markers];
    if (escapedBytes(candidate) <= budget) {
      best = candidate;
      low = length + 1;
    } else {
      high = length - 1;
    }
  }
  return best;
}

function summarizeFirstMessage(row: SearchMessage, budget: number): SearchMessage | undefined {
  // If even ellipses cost too much, omit text fields and keep the timestamp as long as possible.
  const summary = { ...row };
  const hasText = TRUNCATABLE_FIELDS.some((field) => row[field] !== undefined);
  const markers = new Set(row.truncated_fields);
  for (const field of ["full_message", "message", "app_name", "source", "level", "timestamp"] as const) {
    if (summary[field] === undefined) continue;
    delete summary[field];
    if (field === "level") delete summary.level_name;
    markers.add(field);
    // A projection of just timestamp/level has no text fields to identify the omission.
    summary.truncated_fields = hasText ? TRUNCATABLE_FIELDS.filter((name) => markers.has(name)) : [...markers];
    if (escapedBytes(summary) <= budget) return summary;
  }
  return undefined;
}
