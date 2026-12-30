import { SEARCH_FIELDS, type NormalizedAbsoluteSearch, type NormalizedSearch, type SearchField } from "./policy.js";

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
  truncated_fields?: Array<(typeof TRUNCATABLE_FIELDS)[number]>;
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
  const messages: SearchMessage[] = [];
  let budgetTruncated = false;
  let chars = 2; // Array brackets. Count each serialized row once, including JSON escapes.
  for (const { message } of rows) {
    const row = projectMessage(message ?? {}, search);
    if (search.maxTotalChars > 0) {
      chars += JSON.stringify(row).length + (messages.length ? 1 : 0);
      if (chars > search.maxTotalChars) {
        budgetTruncated = true;
        if (messages.length === 0) {
          const first = fitFirstMessage(row, search.maxTotalChars);
          if (first) messages.push(first);
        }
        break;
      }
    }
    messages.push(row);
  }

  const total = typeof response.total_results === "number" && Number.isFinite(response.total_results)
    ? response.total_results
    : 0;
  const next = search.offset + messages.length;
  const absolute = "from" in search ? search : undefined;
  const result: SearchResult = {
    stream_key: search.streamKey,
    query: search.query,
    total_results: total,
    returned: messages.length,
    from: typeof response.from === "string" ? response.from : absolute?.from ?? null,
    to: typeof response.to === "string" ? response.to : absolute?.to ?? null,
    took_ms: typeof response.time === "number" && Number.isFinite(response.time) ? response.time : null,
    messages,
    has_more: next < total,
  };
  if (budgetTruncated) result.budget_truncated = true;

  if (result.has_more && messages.length > 0) {
    if (next <= maxOffset) {
      result.next_offset = next;
    } else {
      // The last fetched row may have been cut off, and timestamp may be hidden by projection.
      const timestamp = rows[messages.length - 1]?.message?.timestamp;
      if (typeof timestamp === "string" && timestamp) {
        result[search.sort === "desc" ? "next_window_to" : "next_window_from"] = timestamp;
      }
    }
  }
  return result;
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
    const markerCost = row.truncated_fields?.includes(field) ? 0 : JSON.stringify(field).length + 1;
    return [{ field, value, breakEven: JSON.stringify(value).length - markerCost }];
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
      if (JSON.stringify(shortened).length >= breakEven) continue;
      candidate[field] = shortened;
      markers.add(field);
    }
    if (markers.size > 0) candidate.truncated_fields = [...markers];
    if (JSON.stringify([candidate]).length <= budget) {
      best = candidate;
      low = length + 1;
    } else {
      high = length - 1;
    }
  }
  return best;
}
