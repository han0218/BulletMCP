# BulletMCP 接入指南

服务与 [Web 应用](../README.md) 共用数据库。使用 Streamable HTTP 连接 `http://<SERVER_IP>:18080/mcp`，每次请求携带 `Authorization: Bearer <MCP_TOKEN>`。直连 HTTP 仅适合可信网络或 VPN，公网请换成 HTTPS 反代地址并保留 /mcp 路径。

应用的 API_TOKEN 不能替代 MCP_TOKEN。未授权返回 401。默认 `MCP_READ_ONLY=true` 时仍能发现全部 12 个工具，但写入返回 `isError: true` 和 `MCP is read only`。确需授权写入才在服务端 .env 设置 `MCP_READ_ONLY=false` 并运行 `docker compose up -d`。

## Codex

将下段合并到用户级 `~/.codex/config.toml`，替换地址占位符。若设置过 CODEX_HOME，使用该目录下的 config.toml。

```toml
[mcp_servers.bulletmcp]
url = "http://<SERVER_IP>:18080/mcp"
bearer_token_env_var = "BULLETMCP_TOKEN"
```

将用户环境变量 BULLETMCP_TOKEN 设为密钥原值，不含 Bearer 前缀。在 Windows 可通过「编辑账户的环境变量」设置。完全退出并重启客户端，使其继承新变量。配置文件只保存变量名。参见 [Codex MCP 配置](https://developers.openai.com/codex/mcp/)。

## Antigravity 与通用 JSON 客户端

将以下服务合并到本机私有配置的 mcpServers 中。仅在本地替换占位符，限制配置文件读取权限，不要提交或分享。示例采用 [Antigravity 的远程服务字段](https://antigravity.google/docs/mcp)。其他客户端若要求 url 或显式指定传输类型，按其格式改用 url 和 Streamable HTTP，保留请求头。

```json
{
  "mcpServers": {
    "bulletmcp": {
      "serverUrl": "http://<SERVER_IP>:18080/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_TOKEN>"
      }
    }
  }
}
```

通用 JSON 客户端若使用 `url` 字段，可按以下示例配置。

```json
{
  "mcpServers": {
    "bulletmcp": {
      "url": "https://bulletmcp.example.com/mcp",
      "headers": { "Authorization": "Bearer <MCP_TOKEN>" }
    }
  }
}
```

## 工具速查

按 [工具注册代码](../server/src/mcp/tools.ts) 列出。参数后缀 ? 表示可选。工具成功时解析 `content[0].text` 中的 JSON，失败先检查 isError。手动调试按 initialize、notifications/initialized、tools/list、tools/call 顺序请求，Accept 同时声明 application/json 和 text/event-stream。

- scope 与 scope_key 成对使用。day 对应 YYYY-MM-DD，week 对应 ISO 周 YYYY-Www（如 2026-W50），month 对应 YYYY-MM，year 对应 YYYY。目标时间使用相同格式。date 一律 YYYY-MM-DD。
- type 可取 task、note、event。title 去除首尾空白后为 1–500 字符，content_md 最长 200000 字符。分页参数为整数 limit?（1–200，默认 50）和 cursor?（从 0 开始的偏移量）。读取 items，用 next_cursor 继续，直到为 null。

### 只读（5 个）

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `list_entries` | scope, scope_key, status?, include_subentries?, include_children?, 分页 | 默认只列未删除、未归档的顶层条目。status 按字符串精确筛选。两个开关默认 false，前者附带直属子条目 children，后者扩展时间范围（年含月，月或周含日） |
| `get_entry_detail` | id | 读取正文、version、children 和 history |
| `get_daily_focus` | date | 读取当日重点及版本，尚未创建时为 null |
| `list_habits` | date?, 分页 | 指定日期时只列当天计划的习惯并附 count |
| `get_habit_heatmap` | habit_id, days? | days 为 1–3660 的整数，默认 365，返回 logs 和 streak |

### 写入（7 个）

每个写工具都另接受可选的 `idempotency_key`（1–200 字符）。同一用户用同一键、同一工具和相同参数重试会回放首次成功结果，不重复写入或发送通知。换工具或改参数复用同一键会报错。省略键不保证去重。

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `create_entry` | title, type, scope, scope_key, content_md?, parent_id? | 新建 open 条目，父条目需未归档且处于相同时间范围 |
| `update_entry` | id, title?, type?, content_md?, base_version? | 至少修改一项，传 content_md 时必须提供当前正整数版本 |
| `set_entry_status` | id, status?, archived?, deleted? | status 可取 open、completed、cancelled。后两项为布尔值。恢复删除时仅传 id 和 deleted=false，另可带幂等键 |
| `move_entry` | id, target_scope, target_scope_key, sort_order? | 移动未归档的顶层条目及其有效后代，排序默认 0 |
| `migrate_entry` | id, target_scope, target_scope_key | 将未归档的 open 条目迁移到不同时间范围，创建新条目并保留来源。未来目标将来源标为 scheduled，其余标为 migrated |
| `set_daily_focus` | date, content, base_version? | content 最长 50000 字符。版本 0 仅创建，正整数仅匹配更新，省略时可覆盖已有内容 |
| `log_habit` | habit_id, date, count | 用 0–10000 的整数设置当天总次数，重复设置不会累加 |

## Agent 操作约定

1. 先确认日期、目标和用户授权。查询示例为 `list_entries({"scope":"day","scope_key":"2026-12-12"})`。同名条目用 id 区分。
2. 修改正文前调用 get_entry_detail，保留原文并将 version 传给 update_entry 的 base_version。修改 Focus 前调用 get_daily_focus，结果为 null 时传 0。仅这两个工具支持版本检查。
3. 每次新写入分配独立幂等键。网络超时按原参数和原键重试。版本冲突时重新读取、合并并使用新键，避免覆盖手机端编辑。
4. 写后回读确认。遇到只读错误停止写入，报告权限限制。不要将密钥放进工具参数或对话。
