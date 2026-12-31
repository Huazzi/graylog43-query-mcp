const MAX_ERROR_BODY_BYTES = 16_384;
const RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 2_000;

export class RetryableExportError extends Error {
  public constructor(message: string, public readonly retryAfterMs = 0) {
    super(message);
  }
}

export function retryDelay(response: Response): number | undefined {
  const { status } = response;
  if (status !== 429 && (status < 500 || status > 599)) return;

  const header = response.headers.get("retry-after")?.trim();
  if (!header) return RETRY_DELAY_MS;
  const requestedMs = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
  // If the server requests a longer delay, let the caller retry later.
  if (requestedMs > MAX_RETRY_DELAY_MS) return;
  return Number.isNaN(requestedMs) ? RETRY_DELAY_MS : Math.max(RETRY_DELAY_MS, requestedMs);
}

type NetworkFailure = { reason: string; retryable: boolean };

export function networkFailure(error: unknown, depth = 0): NetworkFailure | undefined {
  if (!(error instanceof Error) || depth >= 4) return;
  const code = (error as NodeJS.ErrnoException).code;
  if (error.name === "TimeoutError" || error.name === "AbortError") {
    return { reason: "timed out. Narrow the time window or check Graylog availability", retryable: true };
  }
  switch (code) {
    case "ETIMEDOUT":
    case "UND_ERR_CONNECT_TIMEOUT":
    case "UND_ERR_BODY_TIMEOUT":
    case "UND_ERR_HEADERS_TIMEOUT":
      return { reason: `timed out (${code}). Narrow the time window or check Graylog availability`, retryable: true };
    case "ENOTFOUND":
    case "EAI_AGAIN":
    case "EAI_FAIL":
      return { reason: `failed DNS resolution (${code}). Check the configured Graylog host and network`, retryable: code === "EAI_AGAIN" };
    case "ECONNREFUSED":
      return { reason: "connection was refused (ECONNREFUSED). Check the Graylog host, port and service", retryable: true };
    case "ECONNRESET":
    case "UND_ERR_SOCKET":
      return { reason: `connection was closed (${code}). Check the network and Graylog availability`, retryable: true };
    case "CERT_HAS_EXPIRED":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return { reason: `TLS certificate validation failed (${code}). Check the Graylog certificate and hostname`, retryable: false };
  }
  if (error instanceof AggregateError) {
    for (const cause of error.errors.slice(0, 4)) {
      const failure = networkFailure(cause, depth + 1);
      if (failure) return failure;
    }
  }
  return networkFailure(error.cause, depth + 1);
}

export function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

export async function httpError(response: Response, label: string, queryErrors: boolean, retried: boolean): Promise<Error> {
  const { status } = response;
  let hint: string;
  if (status === 400 && queryErrors) {
    hint = await queryErrorHint(response) ?? "Check the Lucene query syntax and search parameters.";
  } else {
    discardBody(response);
    switch (status) {
      case 400: hint = "Check the request parameters."; break;
      case 401: hint = "Check that the configured Graylog API token is valid."; break;
      case 403: hint = "Check the configured Graylog API token's permissions for this operation."; break;
      case 429: hint = "Graylog rate limit reached. Wait before making another request."; break;
      default: hint = status >= 500 ? "Check Graylog availability before retrying." : "";
    }
  }
  return new Error(`Graylog ${label} failed with HTTP ${status}.${retried ? " Retried once." : ""}${hint ? ` ${hint}` : ""}`);
}

async function queryErrorHint(response: Response): Promise<string | undefined> {
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    discardBody(response);
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) return;
  try {
    const buffer = new Uint8Array(MAX_ERROR_BODY_BYTES);
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > buffer.byteLength) return;
      buffer.set(value, length);
      length += value.byteLength;
    }
    return summarizeQueryError(JSON.parse(new TextDecoder().decode(buffer.subarray(0, length))));
  } catch {
    // Unreadable or unknown upstream errors use the fixed HTTP 400 hint.
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function summarizeQueryError(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return;
  const { type, line, column, message, details } = error as Record<string, unknown>;
  // QueryParseError and ApiError can echo query values in free-text fields.
  // Only bounded numeric positions and locally written descriptions reach the caller.
  const position = [["line", line], ["column", column]].flatMap(([name, value]) =>
    typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647
      ? [`${name} ${value}`] : []).join(", ");
  const hasDetailedErrorShape = (type === "DetailedError" || type === undefined)
    && typeof message === "string" && Array.isArray(details);
  if (position && (type === "QueryParseError" || hasDetailedErrorShape)) {
    return `Lucene query syntax error at ${position}. Check operators, quotes and parentheses.`;
  }
  if ((type === "ApiError" || type === "DetailedError") && typeof message === "string" &&
      /^(?:Cannot parse |Failed to parse query\b|Lexical error at line )/.test(message)) {
    return "Lucene could not parse the query. Check operators, quotes, parentheses and escaping.";
  }
}
