import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import pkg from "../package.json" with { type: "json" };

import type { ServerConfig } from "./config.js";
import { loadConfig } from "./config.js";
import { GraylogClient } from "./graylog-client.js";
import { createLogger } from "./logger.js";
import { toolResult } from "./tool-result.js";
import {
  allowedStreamKeys,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_MESSAGE_MAX_CHARS,
  MAX_MESSAGE_MAX_CHARS,
  MIN_POSITIVE_RESPONSE_BYTES,
  normalizeAbsoluteSearch,
  normalizeSearch,
  POLICIES,
  SEARCH_FIELDS,
  SEARCH_SORTS,
  STREAM_METADATA,
} from "./policy.js";

const logger = createLogger();
const config = loadServerConfig();
const graylog = new GraylogClient(config, fetch, logger);
const allowedKeys = allowedStreamKeys(config.profile);
const firstAllowedKey = allowedKeys[0];
if (!firstAllowedKey) {
  throw new Error(`No streams are configured for profile ${config.profile}.`);
}
const streamKeySchema = z.enum([firstAllowedKey, ...allowedKeys.slice(1)]);
const policy = POLICIES[config.profile];
const wildcardRule = `query 默认为 *。独立通配符查询（*、*:* 或 field:*）最长 ${policy.maxWildcardRangeSeconds} 秒。`;
const relativeWindow = `range_seconds 为 1–${policy.maxRangeSeconds} 秒，默认 ${policy.defaultRangeSeconds} 秒。${wildcardRule}`;
const absoluteWindow = "窗口 [from, to) 要求 from < to，to 默认为当前时间。" +
  `按毫秒校验，to - from 不超过 ${policy.maxRangeSeconds} 秒。${wildcardRule}`;
const limitDescription = `每页条数 limit 为 1–${policy.maxLimit}，默认 ${policy.defaultLimit}。`;
const offsetDescription = `结果偏移量 offset 为 0–${policy.maxOffset}，默认 0。`;
const searchErrorHint = "HTTP 400 时检查查询语法和参数。HTTP 401/403 时检查当前 profile 的 API Token 和权限。";
const responseBudgetSchema = z.union([z.literal(0), z.number().int().min(MIN_POSITIVE_RESPONSE_BYTES)]).optional();
const commonSearchSchema = {
  stream_key: streamKeySchema.describe("list_allowed_streams 返回的逻辑 Stream key。"),
  query: z.string().max(1_024).optional().meta({
    default: "*",
    description: `Graylog/Lucene 查询语句。${wildcardRule}`,
  }),
  // Advertise the inclusive integer minimum while preserving the existing Zod validators.
  limit: z.number().int().positive().max(policy.maxLimit).optional().meta({
    minimum: 1,
    default: policy.defaultLimit,
    description: limitDescription,
  }),
  offset: z.number().int().nonnegative().max(policy.maxOffset).optional().meta({
    default: 0,
    description: `${offsetDescription}续查时使用返回的 next_offset。`,
  }),
  fields: z.array(z.enum(SEARCH_FIELDS)).min(1).optional().describe("要返回的字段，默认选择全部六项。"),
  sort: z.enum(SEARCH_SORTS).optional().describe("按 timestamp 排序，默认 desc（最新在前）。"),
  message_max_chars: z.number().int().min(0).max(MAX_MESSAGE_MAX_CHARS).optional()
    .describe(`message 和 full_message 各自的字符上限，默认 ${DEFAULT_MESSAGE_MAX_CHARS}。0 关闭单字段截断。`),
  max_response_bytes: responseBudgetSchema.describe(
    `整页工具结果的 UTF-8 字节上限，包含元数据及外层 JSON 转义，默认 ${DEFAULT_MAX_RESPONSE_BYTES}。0 关闭整页预算，正整数最小为 ${MIN_POSITIVE_RESPONSE_BYTES}。`,
  ),
  max_total_chars: responseBudgetSchema.describe("max_response_bytes 的兼容别名，同样按字节计量。同时传入时优先使用 max_response_bytes。"),
};

logger.info("MCP server started", {
  profile: config.profile,
  base_url_host: config.baseUrl.host,
  streams: allowedKeys.join(","),
});

function createServer(): McpServer {
  const server = new McpServer(
    { name: "graylog43-query-mcp", version: pkg.version },
    {
      instructions:
        "本服务器为只读。仅可搜索返回的逻辑 Stream key。查询条件越具体，允许搜索的时间范围越长；通配符查询的时间范围较短。search_stream 按相对时间范围搜索；search_stream_absolute 按绝对的 from/to 时间窗口搜索。",
    },
  );

  server.registerTool(
    "get_system_info",
    {
      title: "获取 Graylog 系统信息",
      description: "验证所配置的 Graylog profile 是否可达，并返回其上报的版本号。",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => {
      try {
        return toolResult(await graylog.getSystemInfo());
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "list_allowed_streams",
    {
      title: "列出允许的 Graylog Stream",
      description: "列出当前 profile 可用的逻辑 Stream，以及 limits 中的查询默认值和上限。",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => {
      const streams = allowedStreamKeys(config.profile).map((streamKey) => ({
        stream_key: streamKey,
        title: STREAM_METADATA[streamKey].title,
        environment: config.profile === "prd" ? "正式" : "非正式",
      }));
      return toolResult({
        profile: config.profile,
        streams,
        limits: {
          default_range_seconds: policy.defaultRangeSeconds,
          max_range_seconds: policy.maxRangeSeconds,
          max_wildcard_range_seconds: policy.maxWildcardRangeSeconds,
          default_limit: policy.defaultLimit,
          max_limit: policy.maxLimit,
          max_offset: policy.maxOffset,
          default_message_max_chars: DEFAULT_MESSAGE_MAX_CHARS,
          max_message_max_chars: MAX_MESSAGE_MAX_CHARS,
          default_max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
        },
      });
    },
  );

  server.registerTool(
    "search_stream",
    {
      title: "搜索允许的 Graylog Stream",
      description:
        `按相对时间范围搜索一个允许的 Stream。${relativeWindow}${limitDescription}${offsetDescription}` +
        `分页时固定首批结果的 from 和 to，使用 search_stream_absolute 续查。${searchErrorHint}`,
      inputSchema: z.object({
        ...commonSearchSchema,
        range_seconds: z.number().int().positive().max(policy.maxRangeSeconds).optional().meta({
          minimum: 1,
          default: policy.defaultRangeSeconds,
          description: relativeWindow,
        }),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (input) => {
      try {
        const normalized = normalizeSearch(config.profile, input);
        return toolResult(await graylog.search(normalized));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "search_stream_absolute",
    {
      title: "按绝对时间窗口搜索允许的 Graylog Stream",
      description:
        `按绝对时间搜索一个允许的 Stream。${absoluteWindow}${limitDescription}${offsetDescription}` +
        `优先用 next_offset 续查，超过偏移上限时可用返回的 next_window_to 或 next_window_from 缩小窗口并重置 offset。${searchErrorHint}`,
      inputSchema: z.object({
        ...commonSearchSchema,
        from: z.string().describe(`带时区的 ISO 8601 开始时间戳，例如 2026-08-14T10:00:00.000Z。${absoluteWindow}`),
        to: z.string().optional().describe(`带时区的 ISO 8601 结束时间戳。${absoluteWindow}`),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (input) => {
      try {
        const normalized = normalizeAbsoluteSearch(config.profile, input);
        return toolResult(await graylog.searchAbsolute(normalized));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  return server;
}

function toolError(error: unknown) {
  const message = error instanceof Error ? error.message : "Unexpected Graylog tool error.";
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

function loadServerConfig(): ServerConfig {
  try {
    return loadConfig();
  } catch (error) {
    logger.error("Failed to load configuration.", {
      reason: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

serveStdio(createServer);
