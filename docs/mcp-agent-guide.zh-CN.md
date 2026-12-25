[English](mcp-agent-guide.md) | [简体中文](mcp-agent-guide.zh-CN.md)

# BulletMCP AI Agent 接入与使用指南

本指南用于帮助用户将 AI Agent（Codex、Claude Code、Cursor 或任意支持 Streamable HTTP 的 MCP 客户端）接入自托管的 BulletMCP 服务，并为 AI Agent 提供一份严格基于服务端真实实现的 12 个工具调用参考与最佳实践。

> **连接与认证速览**
> - **端点地址**：`<YOUR_SERVER_URL>/mcp`（`<YOUR_SERVER_URL>` 为不含末尾斜杠的服务根地址）
> - **传输协议**：无状态 MCP Streamable HTTP（`Content-Type: application/json`，`Accept: application/json, text/event-stream`）
> - **认证头**：`Authorization: Bearer <YOUR_MCP_TOKEN>`
> - **默认只读保护**：`MCP_READ_ONLY=true`（仍可发现全部 12 个工具，但调用 7 个写工具会返回 `isError: true` 与 `MCP is read only`，需服务端显式设置 `MCP_READ_ONLY=false` 并重建服务后才允许写入）

---

## 1. 直接复制发给你的 AI 即可完成接入

将下面这段提示词复制发给你的 AI 助手（请先将 `<YOUR_SERVER_URL>` 替换为你的服务根地址；不要在可共享的对话中粘贴真实 `<YOUR_MCP_TOKEN>`，建议写入本机环境变量或用户级私有 MCP 配置文件）：

```text
请通过 MCP Streamable HTTP 接入我自托管的 BulletMCP 手帐服务，并将其作为我的任务、笔记与习惯工作区：

- MCP 端点：<YOUR_SERVER_URL>/mcp
- 认证方式：从我本机的 MCP 客户端配置或环境变量中读取 Bearer Token（不要在对话中回显或打印密钥）
- 可选参考：如需完整 12 个工具参数说明，可一并附上本指南文档或贴入对应 GitHub 文档链接

接入与工作要求：
1. 如果我的 MCP 客户端尚未配置 BulletMCP，请先帮我添加最小 Streamable HTTP 配置（优先使用用户级配置或环境变量，严禁把真实密钥写入项目仓库文件）。
2. 连接完成后，先调用 `tools/list` 确认能发现全部 12 个工具，再执行一次只读检查（例如查询今天的 `get_daily_focus` 或 `list_entries`）验证连通性。
3. 后续操作我的手帐时，请严格遵守以下规范：
   - 读写前先确认目标日期、时间层级（`scope`）与 `scope_key` 格式（`YYYY-MM-DD`、`YYYY-Www`、`YYYY-MM`、`YYYY`）。
   - 修改条目正文 `content_md` 前必须先调用 `get_entry_detail`，并把返回的 `version` 作为 `base_version` 传入 `update_entry`；修改每日重点前先调用 `get_daily_focus`，返回 `null` 时传 `base_version: 0`，已有记录时传其 `version`。
   - 每次新的写操作都生成独立的 `idempotency_key`；仅在超时或结果不确定需要重试时，使用完全相同的键与参数重试。
   - 严格区分 `migrate_entry`（顺延迁移并保留原时间线记录）、`move_entry`（原地移动顶层条目不留历史）与 `set_entry_status`（完成、取消、归档、软删除）。
   - 如果写工具返回 `MCP is read only`，立即停止写入并告知我当前服务端处于只读模式。
   - 严禁编造不存在的工具或参数；重要写入完成后回读确认最终状态。
```

---

## 2. 主流 MCP 客户端最小配置示例

将下方占位符 `<YOUR_SERVER_URL>` 替换为你的服务根地址（公网请务必使用 HTTPS 反向代理，明文 HTTP 仅限可信局域网或 VPN），将 `<YOUR_MCP_TOKEN>` 替换为对应用户的 MCP 令牌（**不可**使用 `API_TOKEN`）。若管理员分发的是 `EXTRA_MCP_TOKENS` 中的 `user_id:token` 格式，请**只填写冒号 `:` 后面的纯密钥**，不要带 `user_id:` 前缀。

### Codex

合并到 `~/.codex/config.toml`（如设置了 `CODEX_HOME`，则为 `$CODEX_HOME/config.toml`）：

```toml
[mcp_servers.bulletmcp]
url = "<YOUR_SERVER_URL>/mcp"
bearer_token_env_var = "BULLETMCP_TOKEN"
```

在本机用户环境变量中设置 `BULLETMCP_TOKEN=<YOUR_MCP_TOKEN>`（填令牌原值，**不要**带 `Bearer ` 前缀），然后完全退出并重启 Codex。配置文件中只保存环境变量名，不落盘明文密钥。

### Claude Code

推荐使用 CLI 添加到用户级配置：

```sh
claude mcp add --transport http --scope user bulletmcp "<YOUR_SERVER_URL>/mcp" \
  --header "Authorization: Bearer <YOUR_MCP_TOKEN>"
```

或者合并到本机私有 MCP 配置文件（如 `~/.claude.json`；避免把真实令牌写入会被提交的仓库 `.mcp.json`）：

```json
{
  "mcpServers": {
    "bulletmcp": {
      "type": "http",
      "url": "<YOUR_SERVER_URL>/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_MCP_TOKEN>"
      }
    }
  }
}
```

### Cursor

合并到用户级 `~/.cursor/mcp.json`（优先放在用户级而非项目级 `.cursor/mcp.json`，避免误提交密钥）：

```json
{
  "mcpServers": {
    "bulletmcp": {
      "url": "<YOUR_SERVER_URL>/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_MCP_TOKEN>"
      }
    }
  }
}
```

### Antigravity

合并到全局配置文件 `~/.gemini/config/mcp_config.json`（Windows 为 `%USERPROFILE%\.gemini\config\mcp_config.json`，注意**不是** `~/.gemini/antigravity/`）。地址字段支持 `serverUrl` 或 `url`，无需填写 `type` 字段：

```json
{
  "mcpServers": {
    "bulletmcp": {
      "serverUrl": "<YOUR_SERVER_URL>/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_MCP_TOKEN>"
      }
    }
  }
}
```

保存后在 Antigravity App 左侧边栏进入 `Plugins`（旧版为 `Customizations`）> `Installed` > `MCP Servers` 点击 `Refresh`，或从系统托盘彻底退出并重启客户端生效。如同时有测试环境与正式环境，避免在同一客户端同时挂载两个同名后端以免写串。

### 通用 Streamable HTTP 客户端

大多数基于 JSON 配置的 MCP 客户端使用 `url` 与 `headers`（部分客户端使用 `type: "streamable-http"` 或 `type: "http"`，部分客户端如 Antigravity 使用 `serverUrl` 替代 `url`；按客户端 schema 调整键名，保持 `/mcp` 路径与 `Authorization` 请求头不变）：

```json
{
  "mcpServers": {
    "bulletmcp": {
      "type": "streamable-http",
      "url": "<YOUR_SERVER_URL>/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_MCP_TOKEN>"
      }
    }
  }
}
```

可选连通性检查（确认 `tools/list` 返回 12 个工具）：

```sh
curl -sS -X POST "<YOUR_SERVER_URL>/mcp" \
  -H "Authorization: Bearer <YOUR_MCP_TOKEN>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

> **全局规则建议**：建议 Antigravity、Claude Code、Cursor 用户将第 1 节的核心使用规则写入客户端全局规则文件（如 `~/.gemini/config/GEMINI.md`、`CLAUDE.md` 或 Cursor Rules），这样新开任意对话无需重复粘贴文档也能自动遵守规范。

---

## 3. 全部 12 个工具速查（基于服务端真实实现）

以下清单严格对应 [`server/src/mcp/tools.ts`](../server/src/mcp/tools.ts) 及领域逻辑（`server/src/entries.ts`、`server/src/focus.ts`、`server/src/habits.ts`）。

- **返回结构**：
  - 成功：`content[0].text` 为 JSON 字符串（值为 `null` 时序列化为 `"null"`）。
  - 失败：`isError: true`，`content[0].text` 为错误消息文本。
- **通用参数约定**：
  - 参数后带 `?` 表示可选。
  - 分页参数：`limit?`（整数 `1..200`，默认 `50`）、`cursor?`（整数 `>= 0`，默认 `0`）。返回 `{ items, next_cursor }`，当 `next_cursor` 为 `null` 时结束翻页。
  - 写入幂等：全部 7 个写工具均接受可选的 `idempotency_key?`（长度 `1..200` 的字符串）。

### 只读工具（5 个）

| 工具 | 参数 | 行为与约束 |
| --- | --- | --- |
| `list_entries` | `scope`, `scope_key`, `status?`, `include_subentries?`, `include_children?`, `limit?`, `cursor?` | 列出当前认证用户未归档（`archived = 0`）、未删除（`deleted_at IS NULL`）的**顶层条目**，按 `sort_order, created_at, id` 排序。`status` 按字符串精确匹配（`open` / `completed` / `cancelled` / `migrated` / `scheduled`）。`include_subentries`（默认 `false`）在每条结果下附带直属有效子条目 `children`；`include_children`（默认 `false`）扩展下级时间范围（`year` 含 `month`，`month` 含 `day`，`week` 含 `day`）。状态为 `migrated`/`scheduled` 的条目会附带 `forwarded_to` 去向摘要。 |
| `get_entry_detail` | `id` | 返回未删除条目的完整字段（含 `content_md`、`version`、若已顺延则含 `forwarded_to`）、直属有效子条目 `children` 及迁移来源链 `history`（沿 `migrated_from` 回溯；已软删除的祖先以 `{ id, scope, scope_key, deleted: true }` 占位返回）。条目不存在、已删除或属于其他用户时报错。 |
| `get_daily_focus` | `date` | 读取指定日期（`YYYY-MM-DD`）的每日重点记录（`user_id`、`date`、`content`、`version`、`updated_at`）；尚未创建时返回 `null`。 |
| `list_habits` | `date?`, `limit?`, `cursor?` | 列出当前用户的有效（未归档）习惯，按 `sort_order` 排序。传入 `date`（`YYYY-MM-DD`）时，仅返回当天 ISO 星期（`1=周一..7=周日`）计划执行的习惯并附带当天打卡次数 `count`（未打卡为 `0`）。本工具不返回已暂停的习惯。 |
| `get_habit_heatmap` | `habit_id`, `days?` | 返回截至服务端 `USER_TIMEZONE`“今天”的 `{ logs: [{ date, count }], streak }`。`days` 为 `1..3660` 的整数（默认 `365`）。`streak` 按计划打卡日统计连续达标（`count >= daily_goal`）天数，当天尚未打卡不会提前中断连续记录。 |

### 写入工具（7 个）

> 当服务端 `MCP_READ_ONLY=true` 时全部拒绝写入（返回 `isError: true` 与 `"MCP is read only"`）。每次非回放的成功写入都会在同一 SQLite 事务内写入 `mcp_audit_logs`（修改类操作附带 `before_snapshot`），并向当前用户的 Web/Android 客户端发送 SSE 变更通知。

| 工具 | 参数 | 行为与约束 |
| --- | --- | --- |
| `create_entry` | `title`, `type`, `scope`, `scope_key`, `content_md?`, `parent_id?`, `idempotency_key?` | 新建 `open` 条目（`version = 1`）。`type` 为 `task` \| `note` \| `event`；`title` 去除首尾空白后 `1..500` 字符；`content_md` 最长 `200000` 字符。若指定 `parent_id`，父条目必须属于同一用户、未归档、未删除、本身是顶层条目（严格限制两级嵌套），且与新条目共享完全相同的 `(scope, scope_key)`。 |
| `update_entry` | `id`, `title?`, `type?`, `content_md?`, `base_version?`, `idempotency_key?` | 至少更新 `title`、`type`、`content_md` 中的一项，并递增 `version`。**只要传入 `content_md`，就必须提供正整数 `base_version`**；缺省或与当前版本不匹配时报错 `"Read the latest entry before editing"`。 |
| `set_entry_status` | `id`, `status?`, `archived?`, `deleted?`, `idempotency_key?` | 至少传入 `status`（`open` \| `completed` \| `cancelled`）、`archived`（布尔值）或 `deleted`（布尔值软删除）之一。处于 `migrated` 或 `scheduled` 状态的迁移历史条目**不能**修改 `status`。恢复软删除（`deleted: false`）时**只能**传入 `id` 与 `deleted: false`（可另带 `idempotency_key`），不能同时传 `status` 或 `archived`。恢复删除或取消归档时仍校验两级嵌套约束。 |
| `move_entry` | `id`, `target_scope`, `target_scope_key`, `sort_order?`, `idempotency_key?` | 将未归档、未删除的**顶层条目**及其有效后代原地移动到 `(target_scope, target_scope_key)`，排序值 `sort_order` 为有限数字（默认 `0`）。不能移动已归档条目，也不能直接移动子条目（报错 `"Move the parent entry first"`）。 |
| `migrate_entry` | `id`, `target_scope`, `target_scope_key`, `idempotency_key?` | 将未归档、未删除的 `open` 条目迁移到**不同的** `(target_scope, target_scope_key)`。在目标位置新建 `open` 条目并写入 `migrated_from`（同时将直属 `open` 有效子条目一并迁移至新条目下），原条目按目标是否晚于 `USER_TIMEZONE` 的“今天”标记为 `scheduled`（未来）或 `migrated`（当前或过去），返回新建的目标条目。 |
| `set_daily_focus` | `date`, `content`, `base_version?`, `idempotency_key?` | 设置 `date`（`YYYY-MM-DD`）的每日重点，`content` 最长 `50000` 字符。`base_version = 0` 仅允许新建（已有则冲突）；正整数仅在版本匹配时更新；省略 `base_version` 时允许直接创建或覆盖。 |
| `log_habit` | `habit_id`, `date`, `count`, `idempotency_key?` | 将习惯在 `date`（`YYYY-MM-DD`）的**当天总次数**设为 `0..10000` 的整数（幂等覆写，**不是**增量累加）。若习惯已暂停/归档则报错 `"Resume this habit before checking in"`。返回 `{ habit_id, date, count }`。 |

> **MCP 能力边界说明**：新建/编辑/删除习惯定义、级联删除顺延条目、通过 `move_entry` 修改父子嵌套关系（`parent_id`）、对已顺延条目改派目标（`reassign`）均仅在 REST API / UI 提供，**未暴露**为 MCP 工具或参数，Agent 不应猜测或编造这些参数。

---

## 4. 面向 AI Agent 的工具调用最佳实践

### 4.1 `scope` 与 `scope_key` 规则

- `scope` 与 `scope_key` 必须严格配对并通过服务端日历校验：
  - `day`：`YYYY-MM-DD`（必须是真实存在的公历日期，例如 `2026-02-30` 会报错）
  - `week`：`YYYY-Www`（该年合法的 ISO 周，如 `2026-W50`；只有 53 周的 ISO 年份才允许 `W53`）
  - `month`：`YYYY-MM`（月份 `01`–`12`）
  - `year`：`YYYY`
- 所有 `date` 参数（`get_daily_focus`、`set_daily_focus`、`list_habits`、`log_habit`）一律使用 `YYYY-MM-DD`。
- 注意区分 `list_entries` 的两个布尔开关：
  - `include_subentries: true`：在返回条目中附带直属**子条目**（`children` 数组）。
  - `include_children: true`：向下扩展**时间范围**（`year` 包含 `month`，`month` 包含 `day`，`week` 包含 `day`）。
- 查近期日程或防重时，优先按 `day` 或 `week` 查询（或显式设置 `limit`），避免对条目较多的整月直接开启 `include_children: true` 导致返回过长被客户端截断。
- 嵌套深度严格限定为 **2 层**（顶层条目 -> 子条目），不要把子条目的 `id` 作为 `create_entry` 的 `parent_id`。

### 4.2 `idempotency_key` 防重与乐观锁并发控制

- **每次新写入分配唯一键**：为每笔独立写操作生成长度 `1..200` 的 `idempotency_key`（如 `create-task-<uuid>`）。
- **超时安全重试**：遇到网络超时或响应丢失时，用**相同工具名、相同参数和相同 `idempotency_key`** 重试。服务端会对参数做键序规范化比对，直接回放首次成功结果，不会重复写库，也不会重复推送 SSE 通知。
- **禁止跨参数或跨工具复用同一个键**：若复用已使用的 `idempotency_key` 但更换了工具或参数，服务端会拒绝并返回 `"Idempotency key already used with different input"`。
- **使用 `base_version` 防止覆盖手机/网页端编辑**：
  - 调用 `update_entry` 修改 `content_md` 前，务必先 `get_entry_detail`，合并最新内容后传入 `base_version: detail.version`。
  - 调用 `set_daily_focus` 前，务必先 `get_daily_focus`：结果为 `null` 时传 `base_version: 0`，已有记录时传 `base_version: focus.version`。
  - 发生版本冲突时，重新读取并合并最新内容，再换用**新的** `idempotency_key` 提交。
- **习惯打卡传总量而非增量**：`log_habit` 的 `count` 是当天总次数。若用户说“再加 1 次”，应先调 `list_habits({ date })` 读取当前 `count`，再提交 `count + 1`。

### 4.3 迁移、移动与完成/取消/删除的区别

根据用户的真实意图选择正确的写工具：

| 用户意图 | 应调用的工具 | 对原条目的影响 | 关键限制 |
| --- | --- | --- | --- |
| 将未完成任务顺延到明天 / 下周 / 下月（子弹笔记迁移） | `migrate_entry` | 原位置保留历史并标为 `migrated`（当前/过去目标）或 `scheduled`（未来目标）；目标位置创建新 `open` 条目并写入 `migrated_from`，直属 `open` 子条目一并带过去 | 仅限未归档的 `open` 条目；目标 `(scope, scope_key)` 必须不同于原位置 |
| 纠正填错的日期/层级，或调整顶层条目排序 | `move_entry` | 原地移动（不在原位置留痕）；有效后代随之移动 | 仅限未归档的顶层条目（不能直接移动子条目） |
| 标记任务已完成 | `set_entry_status`（`status: "completed"`） | 状态变为 `completed` 并记录 `completed_at` | `migrated` / `scheduled` 历史条目不可改状态 |
| 放弃不再执行的任务（保留取消痕迹） | `set_entry_status`（`status: "cancelled"`） | 保留在日志中显示为 `cancelled`（清空 `completed_at`） | `migrated` / `scheduled` 历史条目不可改状态 |
| 归档收纳（从默认列表隐藏但不删除） | `set_entry_status`（`archived: true`） | 默认 `list_entries` 不再显示 | 可通过 `archived: false` 恢复 |
| 软删除误建的条目 | `set_entry_status`（`deleted: true`） | 写入 `deleted_at`，常规查询不可见 | 撤回时须**单独**调用 `set_entry_status({ id, deleted: false })`（不可同时传 `status` 或 `archived`） |

### 4.4 多用户隔离说明

当服务端配置了 `EXTRA_MCP_TOKENS`（逗号分隔的 `user_id:token`，配合主用户 `USER_ID` + `MCP_TOKEN`）时：

- **身份完全由 Bearer Token 决定**：每个 MCP 请求根据令牌解析出对应的 `user_id`。所有工具都没有 `user_id` 参数，Agent 无法越权读取或修改其他用户的条目、子条目、每日重点或习惯（跨用户 ID 一律返回 `not found`）。
- **幂等键与审计日志按用户隔离**：`mcp_audit_logs` 按 `(user_id, idempotency_key)` 建唯一约束，不同用户使用相同 `idempotency_key` 互不冲突。
- **实时通知与流配额按用户隔离**：写入仅触发当前用户自己的 SSE 通知；并发流配额（单用户最多 5 条、全局最多 15 条，由 `/api/events` 与 `GET /mcp` 共享）按 `user_id` 独立计数，单个用户占满配额不会影响其他用户。
- **一人一钥**：不要将同一用户的 `MCP_TOKEN` 分发给不同用户的 Agent。

### 4.5 安全边界与服务端限制

- **令牌池严格隔离**：`API_TOKEN` / `EXTRA_API_TOKENS`（仅 REST API、SSE 与应用更新）、`MCP_TOKEN` / `EXTRA_MCP_TOKENS`（仅 `/mcp`）与 `RELEASE_UPLOAD_TOKEN`（仅 `/api/app/update/publish`）之间必须互不重复。使用 `API_TOKEN` 访问 `/mcp` 或使用 `MCP_TOKEN` 访问 `/api/*` 都会返回 HTTP `401`。
- **默认只读保护**：`MCP_READ_ONLY=true` 是默认安全护栏；Agent 收到 `"MCP is read only"` 时应立即停止写入，不可尝试绕过。
- **事务审计**：所有 MCP 写入均在同一事务中写入 `mcp_audit_logs`（含修改前 `before_snapshot`）；审计写入失败会整体回滚业务变更。
- **限流与体积限制**：
  - 单 IP 限流：每 60 秒最多 `180` 次请求；单面（`mcp` / `api` / `release`）每 60 秒最多 `10` 次鉴权失败，超限返回 HTTP `429` 与 `Retry-After`。
  - 单次请求体上限：`1 MiB`（超限返回 HTTP `413`）。
  - 并发事件流上限：单用户 `5` 条、全局 `15` 条（超限返回 HTTP `429`，`Retry-After: 15`）。
- **传输与密钥卫生**：
  - 公网或不可信网络务必通过 HTTPS 反向代理访问，避免明文 HTTP 泄露 Bearer Token。
  - 严禁把 `<YOUR_MCP_TOKEN>` 写入工具参数、手帐正文、可共享的提示词或 Git 跟踪的配置文件中。
  - 批量修改状态、批量迁移或删除前，先向用户列出清单并获得明确确认。

---

## 5. 极简非破坏性验收清单

完成客户端配置后，可按以下 4 步快速验收连通性与读写闭环（不改动现有真实手帐）：

1. **确认可见 12 个工具**：检查客户端已加载全部 12 个 BulletMCP 工具。
2. **只读查询今日数据**：调用今日的 `list_entries` 与 `list_habits`（可选 `get_daily_focus`），确认读取正常。
3. **临时写入并回读确认**：在今日新建一条标题带 `[MCP-TEST]` 的临时任务，修改或标记为 `completed` 后通过 `get_entry_detail` 回读确认状态与版本号已更新（若服务端为默认 `MCP_READ_ONLY=true`，此处应返回 `"MCP is read only"`）。
4. **删除清理并复查**：通过 `set_entry_status({ id, deleted: true })` 软删除该临时任务，再查一次今日 `list_entries` 确认列表已恢复干净。
