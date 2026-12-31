# Graylog 4.3 只读 MCP

这是一个面向公司自建 Graylog 4.3 的本地 stdio MCP。两个搜索工具分别调用以下只读 JSON 接口。

```text
GET /api/search/universal/relative
GET /api/search/universal/absolute
```

它不包含 CSV 导出、`/views/*`、告警管理、配置修改或其他写操作。

## 工具

- `get_system_info`：验证连接并读取 Graylog 报告的版本。
- `list_allowed_streams`：列出当前进程允许使用的逻辑 Stream 和当前 profile 的查询默认值与上限。
- `search_stream` 按相对时间窗（`range_seconds`）查询一个允许的 Stream。
- `search_stream_absolute` 按绝对时间窗（`from` 和 `to`）查询一个允许的 Stream。两个工具共用[字段、排序和分页参数](#搜索结果与分页)。

一个 MCP 进程只加载一个环境：

- `--profile tst`：仅允许两个非正式 Stream。
- `--profile prd`：仅允许两个正式 Stream。

## 安装与构建

要求 Node.js 20 或更高版本。在项目根目录执行：

```bash
npm install
npm test
```

`npm test` 会先完成 TypeScript 构建，再运行策略测试和 stdio 协议冒烟测试。编译入口为项目根下的 `dist/index.js`。

### CI

[.github/workflows/ci.yml](./.github/workflows/ci.yml) 在 push 到 `main` 及所有 PR 上运行，按 Node 22 / 24 两个版本矩阵执行 `npm ci && npm test`。测试全部自包含（不访问真实 Graylog），因此无需在 GitHub Secrets 中配置任何 Token。

## 凭据与环境变量

为正式和非正式环境分别申请只读 API Token。Token 继承所属 Graylog 用户权限，因此 Graylog 用户本身也必须只能读取相应 Stream。

不要把真实 Token 写入源码、README 或 Git。本项目支持把以下变量放在项目根目录的 `.env` 中；该文件已被 `.gitignore` 排除。也可改用用户环境变量或公司密钥管理工具：

```text
GRAYLOG_TST_BASE_URL
GRAYLOG_TST_TOKEN
GRAYLOG_TST_PRECISION_STREAM_ID
GRAYLOG_TST_WORKFLOW_STREAM_ID

GRAYLOG_PRD_BASE_URL
GRAYLOG_PRD_TOKEN
GRAYLOG_PRD_PRECISION_STREAM_ID
GRAYLOG_PRD_WORKFLOW_STREAM_ID
```

变量清单与占位示例已整理在 [.env.example](./.env.example)，复制为 `.env` 后替换其中的 `replace-with-...` 占位符。`BASE_URL` 填 Graylog 根地址，不要在结尾添加 `/api`。例如：

```text
http://graylog.example.internal:9000
```

服务使用 Graylog API Token 的 Basic Auth 形式：用户名为 Token，密码固定为 `token`。普通账号密码不会被读取。

## 注册到 Claude Code

推荐用 **`--scope user` 注册一次**，即可在**所有项目**中调用（写入 `~/.claude.json`，仅本机、不入库）。在项目根目录运行：

```bash
# $PWD 展开为当前目录绝对路径；注册后任意目录的项目都能用
claude mcp add --transport stdio --scope user graylog_tst \
  -- node --env-file="$PWD/.env" "$PWD/dist/index.js" --profile tst
claude mcp add --transport stdio --scope user graylog_prd \
  -- node --env-file="$PWD/.env" "$PWD/dist/index.js" --profile prd

# 从任意目录确认两个 server 已连接
claude mcp list
```

两个 server 应显示 `✔ Connected`。新加入的 server 首次会弹批准提示；改过配置后需**重启 Claude Code 会话**才生效。

如果只想在某个项目内使用、或希望配置随仓库入库（同事 clone 后即可用），则改用 `--scope project`，会写入项目根 [.mcp.json](./.mcp.json)，其中的路径用 `${CLAUDE_PROJECT_DIR:-.}` 展开，Windows 与 macOS 通用，不包含 Token。注意：同一个名字**不要同时**在 user 和 project 两个范围注册，否则 `claude mcp list` 会提示 scope 冲突；保留一个即可（`claude mcp remove <名字> -s <scope>` 删除多余的）。

```bash
# 仅本项目使用（随仓库入库）
claude mcp add --transport stdio --scope project graylog_tst \
  -- node --env-file="$PWD/.env" "$PWD/dist/index.js" --profile tst
claude mcp add --transport stdio --scope project graylog_prd \
  -- node --env-file="$PWD/.env" "$PWD/dist/index.js" --profile prd
```

## 注册到 Codex

推荐使用 Codex CLI 注册（`codex mcp add` 与 Claude 的 `claude mcp add` 相互独立，两边各自维护配置）：

```bash
# 在项目根目录运行；$PWD 展开为当前目录绝对路径
codex mcp add graylog_tst -- node --env-file="$PWD/.env" "$PWD/dist/index.js" --profile tst
codex mcp add graylog_prd -- node --env-file="$PWD/.env" "$PWD/dist/index.js" --profile prd
codex mcp list
```

如果你通过 `config.toml` 管理 MCP，可参考 [codex-config.example.toml](./codex-config.example.toml)。放入项目级配置（项目根 `.codex/config.toml`）时，`cwd="."` 即项目根，相对路径 `--env-file=.env` 与 `./dist/index.js` 直接可用；放进全局 `~/.codex/config.toml` 则需改为绝对路径或调整 `cwd`。模板不包含 Token 值。

注册后重新启动 Codex，并先发起 Stream 探测指令：

```text
调用 graylog_tst 的 list_allowed_streams
```

确认只出现两个非正式 Stream，再调用 `get_system_info` 和一条 `limit=1` 的测试查询。正式环境同理。Claude Code 下工具通过 `mcp__graylog_tst__<工具名>` 命名空间调用，效果一致。

## 日志下载 CLI

MCP 查询工具适合交互式检索（小结果集、裁剪字段、限时限量）。需要把某时间窗的完整日志批量下载到本地做离线分析时，请用独立 CLI `dist/download.js`。`npm run build && npm link` 一次后可直接用简写 `graylog-dl`。它复用同一份 `.env` 与 Stream 映射，按时间分块导出、逐行追加写入一个 JSONL 文件，并按消息 `_id` 去重。

```bash
# 相对时间（最近 3 小时）——最短写法
graylog-dl tst precision --since 3h --query 'level:3'

# 绝对时间（指定窗口）——等效
node dist/download.js tst precision --from 2026-08-14T10:00:00.000Z --to 2026-08-14T12:00:00.000Z
```

`profile` 和 `stream` 可写成位置参数 `graylog-dl tst precision ...`，也可用显式 `--profile tst --stream precision`（二选一，不要混用）。`stream` 支持 `precision` / `workflow` 或完整 key（如 `tst_precision`）。

时间范围两种形式二选一：

| 形式 | 参数 | 说明 |
|---|---|---|
| 相对 | `--since 3h` | 必填；单位 `m`/`h`/`d`，`from = 当前 − 时长` |
| 相对 | `--until 1h` | 可选；窗口终点，缺省为当前时刻；支持相对时长或 ISO 时间戳 |
| 绝对 | `--from` / `--to` | ISO 8601 起止时间，`from` 必须早于 `to` |

其他参数：

| 参数 | 必填 | 说明 |
|---|---|---|
| `--query` | ⭕ | Graylog/Lucene 查询，缺省 `*`，≤1024 字符 |
| `--fields` | ⭕ | 逗号分隔的导出字段；缺省导出全字段；开启去重时自动补 `_id` |
| `--out` | ⭕ | 输出文件路径；缺省 `downloads/<stream_key>-<from>-<to>.jsonl` |
| `--chunk-minutes` | ⭕ | 时间分块大小（分钟），缺省 60，避免单次导出过大 |
| `--no-dedup` | ⭕ | 关闭按 `_id` 去重 |

行为说明：

- 输出为 JSON Lines（每行一条消息），默认导出**全字段**（含 `_id`、自定义字段）。
- 先探测一次导出接口确认可用，再分块下载。每个分块先流式写入目标目录下的私有暂存目录，成功读完后才解析、去重并追加到输出。
- 去重索引在整个下载期间保留最近登记的 65536 个不同字符串 `_id`，每个 ID 最多 256 个 UTF-16 代码单元。索引跨相邻分块，按登记顺序淘汰，命中时不刷新顺序。已淘汰的 ID、过长的 ID、缺失或非字符串的 ID 对应的记录会照常写入。`--no-dedup` 会写入所有记录。
- 完成时在 **stdout** 输出一行 JSON 摘要 `{"file","total","deduped","windows"}`，供自动化读取。设 `GRAYLOG_LOG_LEVEL=info` 可在 **stderr** 查看已完成分块数、总分块数、累计写入和去重条数。
- 输出先排他创建同目录的 `.part` 文件，完整写入后才原子改名为目标文件。失败时清理临时文件并保留已有目标文件。进程被强制终止时可能留下 `.part` 和 `.graylog-download-*` 暂存目录，确认没有其他下载在运行后可清理再重试。
- 下载的是完整原始消息，可能含敏感自定义字段，请按公司规范存放。

首次使用前建议在你的 Graylog 实例上验证导出接口（本仓库测试未覆盖真实实例）：先跑一个很短的 `--from/--to` 范围试一次，确认 `format=json` 返回 JSON Lines。

## 查询限制

| 环境 | 默认时间窗 | 最大时间窗 | 单独使用 `*`、`*:*` 或 `field:*` 的最大时间窗 | 最大结果数 |
|---|---:|---:|---:|---:|
| 非正式 | 90 分钟 | 72 小时 | 12 小时 | 500 |
| 正式 | 1 小时 | 24 小时 | 2 小时 | 500 |

`list_allowed_streams` 返回 `profile`、`streams` 和 `limits`。其中 `limits` 提供当前 profile 的查询约束。

| 字段 | 含义 |
|---|---|
| `default_range_seconds`、`max_range_seconds`、`max_wildcard_range_seconds` | 默认相对窗口、通用窗口上限、独立通配符窗口上限，均以秒计 |
| `default_limit`、`max_limit`、`max_offset` | 默认返回条数、条数上限、偏移上限 |
| `default_message_max_chars`、`max_message_max_chars` | 单消息字段的默认字符预算 8192，上限 100000 |
| `default_max_response_bytes` | 整页工具结果的默认 UTF-8 字节预算 180000 |

`tools/list` 的 `inputSchema` 用 `minimum`、`maximum` 和 `default` 标明以下整数参数的闭区间与默认值。

- `search_stream` 的 `range_seconds` 为 1 到 `max_range_seconds`，默认 `default_range_seconds`。
- 两个搜索工具的 `limit` 为 1 到 `max_limit`，默认 `default_limit`。`offset` 为 0 到 `max_offset`（当前为 1000），默认 0。

两个搜索工具还遵循以下规则。

- `query` 最多 1024 个字符，省略或留空时默认为 `*`。独立的 `*`、`*:*` 或 `field:*` 受 `max_wildcard_range_seconds` 限制。超限时可拆成相邻的绝对窗口或增加具体条件。
- Stream ID 由服务端根据 `stream_key` 映射，调用方不能传入或覆盖 Graylog `filter`。
- 查询固定使用 `decorate=false`。
- `search_stream_absolute` 使用左闭右开窗口 `[from, to)`，按毫秒校验 `to - from`，上限与相对查询一致。`from`/`to` 使用带时区的 ISO 8601 时间戳，且 `from` 必填并早于 `to`。`to` 默认为当前时间。服务端允许最多 5 秒的未来时钟偏差。

## 请求失败与重试

系统信息和搜索每次 HTTP 尝试默认超时 20 秒。进程环境变量 `GRAYLOG_TIMEOUT_MS` 接受 1 至 120000 的整数毫秒值。下载导出使用 300 秒超时。

| 错误 | 调用方处理 |
|---|---|
| HTTP 400 | 检查查询语法和参数。能识别结构化 Lucene 解析错误时，提示会给出固定语法摘要或有效的数字行列号。 |
| HTTP 401 / 403 | 401 检查 Token 是否有效，403 检查当前 Token 的操作权限。 |
| HTTP 429 / 5xx | 工具最多退避重试一次，默认等待 250 毫秒。`Retry-After` 要求等待超过 2 秒时直接返回错误，请稍后再试或检查服务。 |
| 超时、DNS 解析失败、连接被拒绝或断开、TLS 证书错误 | 按提示检查时间窗、网络、Graylog 地址、证书或服务状态。 |

错误和日志只输出本地生成的提示。400 摘要最多读取 16 KiB 的上游 JSON，识别失败时提示检查语法和参数。原始响应体、查询文本和服务端自由文本均不输出。

下载分块最多尝试 3 次。遇到可重试的请求失败、读流中断、HTTP 429 或 5xx 时，分别等待 250 和 500 毫秒后重试。有效的 `Retry-After` 可延长等待，要求超过 2 秒时直接报错。其他 HTTP 错误、已识别的证书错误与非临时 DNS 错误、无响应体、非法 NDJSON 和本地文件操作错误均立即失败。导出探测只请求一次，分块重试由下载层统一处理。

## 搜索结果与分页

| 两个搜索工具的共同参数 | 默认值 | 作用 |
|---|---|---|
| `fields` | 全部六项 | 非空数组，只能选择 `timestamp`、`source`、`level`、`app_name`、`message`、`full_message` |
| `sort` | `desc` | 按 `timestamp` 排序，`desc` 最新在前，`asc` 最早在前 |
| `limit` / `offset` | 50 / 0 | 请求的最多条数和已跳过的条数 |
| `message_max_chars` | 8192 | 分别限制 `message` 和 `full_message` 的长度，设为 `0` 关闭单字段截断 |
| `max_response_bytes` | 180000 | 整页 MCP 工具结果的 UTF-8 字节上限。设为 `0` 关闭整页预算，正整数最小为 `2` |
| `max_total_chars` | 同上 | 兼容别名，按与 `max_response_bytes` 相同的字节口径计量。两者同时传入时，优先使用 `max_response_bytes`，包括值为 `0` 时 |

每条消息省略缺失和 `null` 字段。选中 `level` 且值为 0–7 的整数时，消息会附带 syslog `level_name`。默认保留内容不同的 `full_message`。只有同时返回 `message` 且两者原文相同，才省略 `full_message`。单独选择 `["full_message"]` 可保留该字段。

响应顶层始终保留 `from`、`to` 和 `took_ms`。绝对查询中，若 Graylog 未返回某个时间边界，服务会用请求中规范化后的对应时间补全。无法确定的元数据为 `null`。

整页预算包括消息、查询和时间等元数据、续查提示、截断标记以及外层 JSON 转义。设 `page` 为返回的搜索结果，计量方式如下。

```js
Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(page) }] }), "utf8")
```

JSON-RPC 的请求 ID、协议外壳和换行另占空间。默认预算为这些开销留出余量，500 条长日志的 stdio 回归测试要求完整帧小于 200000 字节。提高或关闭预算可能产生更大的帧。

服务按顺序返回能放下的前几条。若首条就超限，会尝试缩短其 `message`、`full_message`、`source` 或 `app_name` 并追加 `…`。若仍然超限，会返回一条精简摘要，按需省略正文和其他字段，尽量保留所选的时间戳。缩短或省略的文本字段在 `truncated_fields` 中各列一次。若该条只有时间和级别，则标记省略的 `timestamp` 或 `level`。

仅当整页预算导致少返回记录、缩短首条或改用摘要时，响应才包含 `"budget_truncated": true`。摘要计入 `returned`，续查从下一条开始。需要查看该条原文时，请增大预算并使用原偏移量重试。如果预算放不下必要的分页信息和最小摘要，工具会明确报错并提示增大 `max_response_bytes`。查询确实没有记录时，只要能容纳空页元数据，仍会正常返回空页。

### 续查同一个时间窗

Graylog 4.3.0 至 4.3.11 的旧版相对和绝对搜索接口会忽略 `offset`，导致翻页时重复返回开头的记录。上游在 4.3.12 修复了这个问题，详见 [Graylog 问题 #14571](https://github.com/Graylog2/graylog2-server/issues/14571) 和[修复补丁 #14575](https://github.com/Graylog2/graylog2-server/pull/14575/files)。

两个工具在所有版本上都从 `offset=0` 请求前 `offset + limit` 条记录，在本地跳过前 `offset` 条，最多取 `limit` 条，再筛选字段并应用整页字节预算。`total_results` 保留 Graylog 报告的匹配总数。偏移越大，每页重复传输和解析的记录越多。取最大值 `offset=1000`、`limit=500` 时，单次最多向 Graylog 请求 1500 条。整页预算只约束 MCP 返回给调用方的结果。

1. **固定时间窗。** 若首查使用 `search_stream`，用响应中的 `from` 和 `to` 改调 `search_stream_absolute`。翻页时显式传入这两个时间，保持 Stream、查询条件和排序不变。重复使用相对时间或省略 `to` 会让时间窗移动。
2. **按实际条数翻页。** 仅当 `offset + returned < total_results` 时，`has_more` 为 `true`。还有结果、已返回至少一条且新偏移量不超过 1000 时，用 `next_offset` 作为下一页的 `offset`。例如请求 50 条，预算只容纳 7 条，首批从 0 开始时下一页从 7 开始。
3. **超过偏移上限后缩小窗口。** 续查提示互斥。新偏移量正好为 1000 且还有结果时，只返回 `next_offset`。超过 1000 时才尝试给出候选窗口。使用候选窗口时，将 `offset` 重置为 0，降序用 `next_window_to` 替换 `to`，升序用 `next_window_from` 替换 `from`，另一端保持不变。

Graylog 4.3 的 [ES6](https://github.com/Graylog2/graylog2-server/blob/4.3.0/graylog-storage-elasticsearch6/src/main/java/org/graylog/storage/elasticsearch6/TimeRangeQueryFactory.java) 和 [ES7](https://github.com/Graylog2/graylog2-server/blob/4.3.0/graylog-storage-elasticsearch7/src/main/java/org/graylog/storage/elasticsearch7/TimeRangeQueryFactory.java) 查询窗口均为 `[from, to)`，含起点、不含终点。即使没有选择 `timestamp`，服务也会读取最后一条已返回消息的原始时间戳。上游形如 `2026-08-14 00:30:00.999` 的无时区时间按 UTC 解析。降序的候选终点为该时间加 1 毫秒（例中为 `2026-08-14T00:30:01.000Z`），升序的候选起点为该时间本身。

**同毫秒记录可能重复。** 这样续查能保留边界毫秒内尚未读取的记录，也会再次读到该毫秒已返回的记录。仅在时间有效且新窗口严格缩小时提供提示。若没有可用提示，请细化查询条件。需要完整批量日志时，可用[日志下载 CLI](#日志下载-cli) 按 `_id` 去重。

## 诊断与日志

服务器把诊断日志写入 **stderr**（MCP 协议只占用 stdout），因此不会干扰协议流量。日志是每行一个 JSON 对象，包含 `ts`、`level`、`logger`、`message` 及结构化字段。

- `GRAYLOG_LOG_LEVEL=debug|info|warn|error`，缺省 `warn`。
- `warn`（缺省）：只输出配置错误与请求失败告警（HTTP 错误状态、无响应、非法 JSON）。
- `info`：额外输出启动摘要（profile、Graylog 主机、允许的 Stream）和下载进度。
- `debug`：额外输出每次请求成功的详情（接口路径、状态码、耗时），便于定位慢查询。
- 日志**绝不包含 Token 或日志消息内容**。

排查 server 无法启动或查询异常时，先用 `claude mcp list` 确认连接状态，再把 `GRAYLOG_LOG_LEVEL` 调为 `debug` 重启会话观察 stderr。

## 已知限制

- Graylog 4.3 已移除旧版聚合接口（`/search/universal/relative/terms`、`stats`、`histogram`，自 4.0 起），本项目因此不提供按字段统计、直方图等聚合工具；相关能力需要 Graylog Views API，不在本项目范围内。
- 需要关闭两种截断时，同时传入 `message_max_chars=0` 和 `max_response_bytes=0`。建议配合较小的 `limit` 控制响应大小。

## 网络安全

当前公司实例使用内网 HTTP 时，MCP 只能在受控内网设备上运行。条件允许时，应在 Graylog 前配置公司可信的 HTTPS 反向代理；不要为了兼容自签名证书而关闭 TLS 校验。
