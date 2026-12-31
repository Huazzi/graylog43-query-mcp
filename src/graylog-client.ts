import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_TIMEOUT_MS, type ServerConfig } from "./config.js";
import { discardBody, httpError, networkFailure, retryDelay, RetryableExportError } from "./graylog-errors.js";
import { createLogger, type Logger } from "./logger.js";
import { POLICIES, type NormalizedAbsoluteSearch, type NormalizedSearch, type StreamKey } from "./policy.js";
import { mapSearchResponse, type GraylogSearchResponse, type SearchResult } from "./search-results.js";

export type { SearchResult } from "./search-results.js";

type FetchFunction = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

type RequestOptions = { export?: boolean; queryErrors?: boolean };

export type ExportQuery = {
  streamKey: StreamKey;
  query: string;
  from: string;
  to: string;
  fields?: string[] | undefined;
};

export class GraylogClient {
  readonly #authorization: string;

  public constructor(
    private readonly config: ServerConfig,
    private readonly fetchImpl: FetchFunction = fetch,
    private readonly logger: Logger = createLogger(),
  ) {
    this.#authorization = `Basic ${Buffer.from(`${config.token}:token`).toString("base64")}`;
  }

  public async getSystemInfo(): Promise<{ profile: string; version: string | null }> {
    const response = await this.getJson<Record<string, unknown>>("api/system");
    return {
      profile: this.config.profile,
      version: readString(response.version),
    };
  }

  public async search(search: NormalizedSearch): Promise<SearchResult> {
    return this.runSearch(search);
  }

  public async searchAbsolute(search: NormalizedAbsoluteSearch): Promise<SearchResult> {
    return this.runSearch(search);
  }

  private async runSearch(search: NormalizedSearch | NormalizedAbsoluteSearch): Promise<SearchResult> {
    const streamId = this.requireStreamId(search.streamKey);
    const absolute = "from" in search;
    const url = this.apiUrl(absolute ? "api/search/universal/absolute" : "api/search/universal/relative");
    // Window continuation needs the raw timestamp even when it is not projected.
    const fields = new Set(search.fields);
    fields.add("timestamp");
    // Graylog 4.3 before 4.3.12 ignored offset in legacy searches (graylog2-server#14571).
    // Fetch the bounded prefix on every version, then page the raw rows locally.
    const pageEnd = search.offset + search.limit;
    url.search = new URLSearchParams({
      query: search.query,
      ...(absolute ? { from: search.from, to: search.to } : { range: String(search.rangeSeconds) }),
      limit: String(pageEnd),
      offset: "0",
      sort: `timestamp:${search.sort}`,
      decorate: "false",
      filter: `streams:${streamId}`,
      fields: [...fields].join(","),
    }).toString();

    const response = await this.requestJson<GraylogSearchResponse>(url, true);
    const messages = (response.messages ?? []).slice(search.offset, pageEnd);
    return mapSearchResponse({ ...response, messages }, search, POLICIES[this.config.profile].maxOffset);
  }

  public async exportMessages(query: ExportQuery): Promise<ReadableStream<Uint8Array>> {
    const response = await this.requestStream(this.buildExportUrl(query));
    if (!response.body) {
      throw new Error("Graylog export returned an empty body.");
    }
    return response.body;
  }

  public async probeExport(query: ExportQuery): Promise<void> {
    const response = await this.requestStream(this.buildExportUrl({ ...query, limit: 1 }));
    try {
      await response.body?.cancel();
    } catch {
      throw new Error("Graylog export probe could not close the response body.");
    }
  }

  private buildExportUrl(query: ExportQuery & { limit?: number }): URL {
    const streamId = this.requireStreamId(query.streamKey);
    const url = this.apiUrl("api/search/universal/absolute/export");
    const params = new URLSearchParams({
      query: query.query,
      from: query.from,
      to: query.to,
      format: "json",
      filter: `streams:${streamId}`,
    });
    if (query.limit !== undefined) {
      params.set("limit", String(query.limit));
    }
    if (query.fields !== undefined && query.fields.length > 0) {
      params.set("fields", query.fields.join(","));
    }
    url.search = params.toString();
    return url;
  }

  private requireStreamId(streamKey: string): string {
    const streamId = this.config.streamIds[streamKey as keyof ServerConfig["streamIds"]];
    if (!streamId) {
      throw new Error(`No stream ID is configured for ${streamKey}.`);
    }
    return streamId;
  }

  private async getJson<T>(path: string): Promise<T> {
    return this.requestJson<T>(this.apiUrl(path));
  }

  private apiUrl(path: string): URL {
    return new URL(path, this.config.baseUrl);
  }

  private async requestJson<T>(url: URL, queryErrors = false): Promise<T> {
    const response = await this.request(url, { queryErrors });
    try {
      return (await response.json()) as T;
    } catch (error) {
      const reason = networkFailure(error)?.reason;
      if (reason) throw this.failNetwork(url, "response", reason);
      this.logger.warn("Graylog returned an invalid JSON response.", { path: url.pathname });
      throw new Error("Graylog returned an invalid JSON response.");
    }
  }

  private async request(url: URL, options: RequestOptions = {}): Promise<Response> {
    const label = options.export ? "export" : "request";
    const timeoutMs = options.export ? 300_000 : this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const startedAt = Date.now();
    const timing = (status?: number) => ({ path: url.pathname, status, took_ms: Date.now() - startedAt });

    for (let attempt = 1; ; attempt++) {
      const signal = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          headers: {
            Accept: "application/json",
            Authorization: this.#authorization,
            "X-Requested-By": "graylog43-query-mcp",
          },
          signal,
        });
      } catch (error) {
        const timedOut = signal.aborted;
        const failure = timedOut ? undefined : networkFailure(error);
        const reason = timedOut
          ? `timed out after ${timeoutMs} ms. Narrow the time window or check Graylog availability`
          : failure?.reason ?? "failed before receiving a response. Check connectivity";
        throw this.failNetwork(url, label, reason, options.export && failure?.retryable !== false);
      }

      if (response.ok) {
        this.logger.debug(`Graylog ${label} succeeded.`, timing(response.status));
        return response;
      }

      const waitMs = !options.export && attempt === 1 ? retryDelay(response) : undefined;
      this.logger.warn(`Graylog ${label} failed with an HTTP error status.`, {
        ...timing(response.status), attempt, retry_ms: waitMs,
      });
      if (waitMs === undefined) {
        const exportDelay = options.export ? retryDelay(response) : undefined;
        const error = await httpError(response, label, options.queryErrors === true, attempt > 1);
        if (exportDelay !== undefined) throw new RetryableExportError(error.message, exportDelay);
        throw error;
      }
      discardBody(response);
      await delay(waitMs);
    }
  }

  private failNetwork(url: URL, label: string, reason: string, retryable = false): Error {
    const message = `Graylog ${label} ${reason}.`;
    this.logger.warn(message, { path: url.pathname });
    return retryable ? new RetryableExportError(message) : new Error(message);
  }

  private async requestStream(url: URL): Promise<Response> {
    return this.request(url, { export: true });
  }
}

function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
