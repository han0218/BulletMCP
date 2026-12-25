[English](mcp-agent-guide.md) | [简体中文](mcp-agent-guide.zh-CN.md)

# BulletMCP AI Agent Onboarding & Usage Guide

This guide helps users connect AI agents (Codex, Claude Code, Cursor, or any Streamable HTTP MCP client) to a self-hosted BulletMCP server and gives AI agents an exact, implementation-grounded reference for calling all 12 MCP tools safely.

> **Endpoint & Auth Summary**
> - **URL**: `<YOUR_SERVER_URL>/mcp` (`<YOUR_SERVER_URL>` is your base server URL without a trailing slash)
> - **Transport**: Stateless MCP Streamable HTTP (`Content-Type: application/json`, `Accept: application/json, text/event-stream`)
> - **Auth Header**: `Authorization: Bearer <YOUR_MCP_TOKEN>`
> - **Default Write Protection**: `MCP_READ_ONLY=true` (all 12 tools are discoverable, while all 7 write tools return `isError: true` with `MCP is read only` until the server operator sets `MCP_READ_ONLY=false` and recreates the service)

---

## 1. Copy-Paste Prompt for Your AI

Copy the block below and send it to your AI assistant (replace `<YOUR_SERVER_URL>` first; keep `<YOUR_MCP_TOKEN>` out of shared chats and store it in your local environment variable or private user-level MCP config):

```text
Please connect to my self-hosted BulletMCP server over MCP Streamable HTTP and use it as my journal workspace:

- MCP Endpoint: <YOUR_SERVER_URL>/mcp
- Auth: Bearer token from my local MCP client config / environment variable (do not print or echo the token in chat)
- Optional Reference: attach this guide or paste the GitHub documentation URL if you need the full 12-tool schema

Onboarding steps:
1. If BulletMCP is not configured in my MCP client yet, help me add the minimal Streamable HTTP configuration using a user-level config or environment variable (never commit tokens into project files).
2. Verify the connection by listing tools (`tools/list` should expose 12 tools) and running one read-only check (for example `get_daily_focus` or `list_entries` for today).
3. Follow these rules when working with my journal:
   - Always confirm the target date/scope and `scope_key` format (`YYYY-MM-DD`, `YYYY-Www`, `YYYY-MM`, `YYYY`) before reading or writing.
   - Before editing an entry's `content_md`, call `get_entry_detail` first and pass its `version` as `base_version`. Before editing Daily Focus, call `get_daily_focus` first and pass `base_version: 0` if `null` or its current `version` if it exists.
   - Generate a unique `idempotency_key` for every new write call; reuse the exact same key and arguments only when retrying an uncertain/timed-out request.
   - Distinguish `migrate_entry` (carry an open item to another time scope while keeping origin history), `move_entry` (relocate a top-level item in place without history), and `set_entry_status` (`completed` / `cancelled` / `archived` / `deleted`).
   - If a write returns `MCP is read only`, stop attempting writes and let me know the server is currently in read-only mode.
   - Never fabricate tools or parameters, and read back after important writes to confirm state.
```

---

## 2. Minimal MCP Client Configurations

Replace `<YOUR_SERVER_URL>` with your server base URL (prefer an HTTPS reverse proxy over public networks; use plain HTTP only inside a trusted LAN or VPN) and replace `<YOUR_MCP_TOKEN>` with your user's MCP token (never `API_TOKEN`). If your administrator shared a multi-user credential in `EXTRA_MCP_TOKENS` format (`user_id:token`), enter **only the raw token after the colon `:`** — do not include the `user_id:` prefix.

### Codex

Merge into `~/.codex/config.toml` (or `$CODEX_HOME/config.toml` if `CODEX_HOME` is set):

```toml
[mcp_servers.bulletmcp]
url = "<YOUR_SERVER_URL>/mcp"
bearer_token_env_var = "BULLETMCP_TOKEN"
```

Set the user environment variable `BULLETMCP_TOKEN` to `<YOUR_MCP_TOKEN>` (raw token value, **without** the `Bearer ` prefix), then fully restart Codex. Only the environment variable name is stored in `config.toml`.

### Claude Code

Add via CLI (recommended, user scope):

```sh
claude mcp add --transport http --scope user bulletmcp "<YOUR_SERVER_URL>/mcp" \
  --header "Authorization: Bearer <YOUR_MCP_TOKEN>"
```

Or merge into your private MCP JSON config (for example `~/.claude.json`; avoid committing tokens to a repo's `.mcp.json`):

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

Merge into your user-level `~/.cursor/mcp.json` (prefer user-level over project `.cursor/mcp.json` so secrets are never committed):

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

Merge into the global config file `~/.gemini/config/mcp_config.json` (on Windows, `%USERPROFILE%\.gemini\config\mcp_config.json` — **not** `~/.gemini/antigravity/`). Both `serverUrl` and `url` are supported, and no `type` field is needed:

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

After saving, open `Plugins` (or `Customizations` in older versions) > `Installed` > `MCP Servers` in the Antigravity App left sidebar and click `Refresh`, or fully quit from the system tray and restart the client. If you run both test and production environments, avoid mounting two backends under the same name in the same client at once to prevent writing to the wrong environment.

### Generic Streamable HTTP Client

Most JSON-based MCP clients accept `url` and `headers` (some clients use `type: "streamable-http"` or `type: "http"`, and some such as Antigravity use `serverUrl` instead of `url` — adjust field names to match your client schema while keeping `/mcp` and the `Authorization` header):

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

Quick connectivity check (optional, verify `tools/list` returns 12 tools):

```sh
curl -sS -X POST "<YOUR_SERVER_URL>/mcp" \
  -H "Authorization: Bearer <YOUR_MCP_TOKEN>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

> **Global Rules Tip**: For Antigravity, Claude Code, and Cursor, consider placing the core rules from Section 1 into your client's global rules file (such as `~/.gemini/config/GEMINI.md`, `CLAUDE.md`, or Cursor Rules) so new conversations follow them automatically without re-pasting this guide.

---

## 3. Complete Tool Reference (12 Tools)

All tools below match [`server/src/mcp/tools.ts`](../server/src/mcp/tools.ts) and the domain rules in `server/src/entries.ts`, `server/src/focus.ts`, and `server/src/habits.ts`.

- **Response envelope**:
  - Success: `content[0].text` contains a JSON-encoded payload (`null` is serialized as `"null"`).
  - Error: `isError: true` and `content[0].text` contains the error message string.
- **Common parameter conventions**:
  - `?` denotes an optional parameter.
  - Pagination parameters: `limit?` (integer `1..200`, default `50`), `cursor?` (integer `>= 0`, default `0`). Responses return `{ items, next_cursor }`; stop when `next_cursor` is `null`.
  - Write idempotency: every write tool accepts optional `idempotency_key?` (string, `1..200` chars).

### Read Tools (5)

| Tool | Parameters | Behavior & Constraints |
| --- | --- | --- |
| `list_entries` | `scope`, `scope_key`, `status?`, `include_subentries?`, `include_children?`, `limit?`, `cursor?` | Lists unarchived (`archived = 0`), undeleted (`deleted_at IS NULL`) **top-level** entries for the authenticated user, ordered by `sort_order, created_at, id`. `status` filters by exact string match (`open`, `completed`, `cancelled`, `migrated`, `scheduled`). `include_subentries` (default `false`) attaches each entry's direct active sub-entries in `children`. `include_children` (default `false`) expands time scopes: `year` includes `month`, `month` includes `day`, `week` includes `day`. Entries in `migrated`/`scheduled` state include `forwarded_to`. |
| `get_entry_detail` | `id` | Returns full entry fields (including `content_md`, `version`, and `forwarded_to` if forwarded), direct active `children`, and migration ancestry `history` (walking `migrated_from`; soft-deleted ancestors appear as `{ id, scope, scope_key, deleted: true }`). Fails if missing, soft-deleted, or owned by another user. |
| `get_daily_focus` | `date` | Returns the daily focus record (`user_id`, `date`, `content`, `version`, `updated_at`) for `date` (`YYYY-MM-DD`), or `null` if not yet created. |
| `list_habits` | `date?`, `limit?`, `cursor?` | Lists active (unarchived) habits ordered by `sort_order`. When `date` (`YYYY-MM-DD`) is provided, filters to habits scheduled on that ISO weekday (`1=Mon..7=Sun`) and attaches `count` (`0` if not yet logged). Paused habits are not returned by this tool. |
| `get_habit_heatmap` | `habit_id`, `days?` | Returns `{ logs: [{ date, count }], streak }` ending on "today" in the server's `USER_TIMEZONE`. `days` is an integer `1..3660` (default `365`). Streak counts consecutive scheduled days where `count >= daily_goal` without breaking if today is still in progress. |

### Write Tools (7)

> Blocked when `MCP_READ_ONLY=true` (`isError: true`, `"MCP is read only"`). Every successful non-replayed write is recorded atomically in `mcp_audit_logs` (with `before_snapshot` where applicable) and emits a per-user SSE update event.

| Tool | Parameters | Behavior & Constraints |
| --- | --- | --- |
| `create_entry` | `title`, `type`, `scope`, `scope_key`, `content_md?`, `parent_id?`, `idempotency_key?` | Creates a new `open` entry (`version = 1`). `type` is `task` \| `note` \| `event`. `title` is trimmed to `1..500` chars; `content_md` up to `200000` chars. If `parent_id` is provided, the parent must be unarchived, undeleted, top-level (`parent_id IS NULL` — max 2 levels), owned by the same user, and in the exact same `(scope, scope_key)`. |
| `update_entry` | `id`, `title?`, `type?`, `content_md?`, `base_version?`, `idempotency_key?` | Updates at least one of `title`, `type`, or `content_md` on an undeleted entry and increments `version`. **When `content_md` is provided, `base_version` (positive integer) is mandatory**; if `base_version` is omitted or mismatched, fails with `"Read the latest entry before editing"`. |
| `set_entry_status` | `id`, `status?`, `archived?`, `deleted?`, `idempotency_key?` | Updates at least one of `status` (`open` \| `completed` \| `cancelled`), `archived` (boolean), or `deleted` (boolean soft-delete). Entries with status `migrated` or `scheduled` **cannot** change `status`. Restoring a soft-deleted entry (`deleted: false`) must be called with **only** `id` and `deleted: false` (plus optional `idempotency_key`), without `status` or `archived`. Restoring or unarchiving enforces the 2-level nesting invariant. |
| `move_entry` | `id`, `target_scope`, `target_scope_key`, `sort_order?`, `idempotency_key?` | Relocates an unarchived, undeleted **top-level** entry and its active descendants in place to `(target_scope, target_scope_key)` with `sort_order` (finite number, default `0`). Cannot move archived entries or sub-entries directly (`"Move the parent entry first"`). |
| `migrate_entry` | `id`, `target_scope`, `target_scope_key`, `idempotency_key?` | Migrates an unarchived, undeleted `open` entry to a **different** `(target_scope, target_scope_key)`. Creates a new `open` destination entry linked via `migrated_from` (and migrates open active sub-entries under it), marks the source as `scheduled` if the target is in the future relative to `USER_TIMEZONE` today or `migrated` otherwise, and returns the new destination entry. |
| `set_daily_focus` | `date`, `content`, `base_version?`, `idempotency_key?` | Sets daily focus for `date` (`YYYY-MM-DD`). `content` up to `50000` chars. `base_version = 0` is create-only; positive integer requires exact version match; omitting `base_version` allows unconditional upsert/overwrite. |
| `log_habit` | `habit_id`, `date`, `count`, `idempotency_key?` | Sets the habit's **total** count for `date` (`YYYY-MM-DD`) to integer `0..10000` (idempotent replacement, **not** an increment). Fails if the habit is paused/archived (`"Resume this habit before checking in"`). Returns `{ habit_id, date, count }`. |

> **Intentional MCP Scope Limits**: Creating/editing/deleting habit definitions, cascade-deleting forwarded entries, re-parenting entries via `move_entry`, and reassigning already-migrated entries are REST API / UI operations and are **not** exposed as MCP tool parameters. Do not invent parameters for them.

---

## 4. AI Agent Best Practices

### 4.1 `scope` & `scope_key` Rules

- `scope` and `scope_key` always travel in pairs and are strictly validated:
  - `day`: `YYYY-MM-DD` (must be a real calendar date; e.g. `2026-02-30` is rejected)
  - `week`: `YYYY-Www` (valid ISO week for that year, e.g. `2026-W50`; week `53` is only valid in 53-week ISO years)
  - `month`: `YYYY-MM` (`01`–`12`)
  - `year`: `YYYY`
- `date` parameters (`get_daily_focus`, `set_daily_focus`, `list_habits`, `log_habit`) always use `YYYY-MM-DD`.
- Do not confuse the two boolean flags on `list_entries`:
  - `include_subentries: true` nests direct **sub-entries** (`parent_id = entry.id`) inside each item's `children` array.
  - `include_children: true` expands **child time scopes** (`year` -> `month`, `month` -> `day`, `week` -> `day`).
- When checking recent schedules or verifying duplicates, prefer querying by `day` or `week` (or setting an explicit `limit`) rather than querying a busy `month` with `include_children: true`, which can produce oversized responses truncated by the client.
- Nesting is strictly **2 levels** (top-level entry -> sub-entry). Never pass a sub-entry's `id` as `parent_id` in `create_entry`.

### 4.2 `idempotency_key` Deduplication & Optimistic Concurrency

- **Generate a fresh key per distinct write** (e.g., `create-task-<uuid>` or `<session>-<step>`), 1–200 characters.
- **Retry safely**: if a write times out or the connection drops, retry with the **exact same tool name, exact same parameters, and exact same `idempotency_key`**. BulletMCP canonicalizes parameter JSON key order, replays the recorded first result without duplicating data, and does not emit duplicate SSE notifications.
- **Never reuse a key across different inputs or tools**: reusing an `idempotency_key` with a different tool or different arguments returns `"Idempotency key already used with different input"`.
- **Use `base_version` to avoid clobbering user edits on Web/Android**:
  - For `update_entry`: always call `get_entry_detail` first, merge your changes with the latest `content_md`, and pass `base_version: detail.version`.
  - For `set_daily_focus`: always call `get_daily_focus` first; pass `base_version: 0` when it returns `null`, or `base_version: focus.version` when updating.
  - On a version conflict, re-read, merge, and retry with a **new** `idempotency_key`.
- **Habit logging is absolute, not additive**: `log_habit` sets the total count for that day. If the user says "add 1 more", call `list_habits({ date })` first, compute `currentCount + 1`, and pass that total.

### 4.3 `migrate_entry` vs `move_entry` vs `set_entry_status`

Choose the operation that matches the user's actual intent:

| User Intent | Recommended Tool | What Happens to Origin | Key Constraints |
| --- | --- | --- | --- |
| Carry an unfinished task forward to tomorrow / next week / next month (bullet journal migration) | `migrate_entry` | Kept at origin as `migrated` (past/current target) or `scheduled` (future target); new `open` copy created at target with `migrated_from` and open sub-entries carried over | Source must be `open` and unarchived; target `(scope, scope_key)` must differ from source |
| Fix a misplaced entry's date/scope or reorder a top-level item | `move_entry` | Moved in place (no historical stub left at origin); active descendants move with it | Top-level, unarchived entries only (`parent_id` must be `null`) |
| Mark a task done | `set_entry_status` (`status: "completed"`) | Status becomes `completed` and `completed_at` is recorded | Cannot change status of `migrated` or `scheduled` entries |
| Drop a task that is no longer relevant | `set_entry_status` (`status: "cancelled"`) | Kept visible as `cancelled` (`completed_at` cleared) so the decision remains in the log | Cannot change status of `migrated` or `scheduled` entries |
| Hide an entry from active lists without deleting | `set_entry_status` (`archived: true`) | Excluded from default `list_entries` | Can be reversed with `archived: false` |
| Soft-delete an accidental entry | `set_entry_status` (`deleted: true`) | Soft-deleted (`deleted_at` set); hidden from reads | Undo by calling `set_entry_status({ id, deleted: false })` **without** `status` or `archived` |

### 4.4 Multi-User Isolation

When the server configures `EXTRA_MCP_TOKENS` (`user_id:token` pairs alongside the primary `USER_ID` + `MCP_TOKEN`):

- **Identity is bound strictly to the Bearer token**: every MCP request resolves its `user_id` from the token. There is no `user_id` tool parameter, and an agent cannot read or mutate another user's entries, sub-entries, daily focus, or habits (cross-user IDs return `not found`).
- **Idempotency & audit logs are per-user**: `mcp_audit_logs` enforces uniqueness on `(user_id, idempotency_key)`, so different users never collide even if they use the same `idempotency_key`.
- **Notifications & stream quotas are per-user**: writes only emit SSE updates to that user's own connected Web/Android clients; stream quotas (5 concurrent streams per user, 15 globally across `/api/events` and `GET /mcp`) are isolated per user.
- **One token per user**: never share one user's `MCP_TOKEN` across different users' agents.

### 4.5 Security Boundaries & Operational Limits

- **Separate token pools**: `API_TOKEN` / `EXTRA_API_TOKENS` (REST API, SSE, app updates), `MCP_TOKEN` / `EXTRA_MCP_TOKENS` (`/mcp` only), and `RELEASE_UPLOAD_TOKEN` (`/api/app/update/publish` only) must all be distinct. An `API_TOKEN` cannot call `/mcp`, and an `MCP_TOKEN` cannot call `/api/*` (returns HTTP `401`).
- **Read-only by default**: `MCP_READ_ONLY=true` protects journals until the operator explicitly sets `MCP_READ_ONLY=false`. Agents should treat `"MCP is read only"` as an authorization boundary and stop attempting writes.
- **Audit trail**: every MCP write (including a `before_snapshot` for updates/moves/migrations/focus/habit logs) is persisted in `mcp_audit_logs` inside the same transaction; if auditing fails, the write rolls back.
- **Rate & payload limits**:
  - Per-IP limit: `180` requests / 60 s across surfaces; `10` auth failures / 60 s per surface (`mcp` / `api` / `release`) triggers HTTP `429` with `Retry-After`.
  - Max request body: `1 MiB` (HTTP `413`).
  - Max concurrent SSE / `GET /mcp` streams: `5` per user, `15` globally (HTTP `429` with `Retry-After: 15`).
- **Transport & secret hygiene**:
  - Use HTTPS via a reverse proxy for any public or untrusted network; plain HTTP transmits Bearer tokens in cleartext.
  - Never place `<YOUR_MCP_TOKEN>` inside tool arguments, entry content, prompt history shared with others, or Git-tracked config files.
  - Always ask the user for confirmation before bulk status changes, migrations, or deletions.

---

## 5. Quick Non-Destructive Verification Checklist

After configuring your client, run these 4 steps to verify connectivity and end-to-end behavior without touching real journal data:

1. **Confirm 12 tools are visible**: Verify your client discovers all 12 BulletMCP tools.
2. **Run read-only checks for today**: Call `list_entries` and `list_habits` (and optionally `get_daily_focus`) for today.
3. **Create, update, and read back a temp task**: Create a temporary task prefixed with `[MCP-TEST]` for today, edit it or mark it `completed`, and read it back via `get_entry_detail` to confirm the updated status and version (if the server has `MCP_READ_ONLY=true`, expect `"MCP is read only"` here).
4. **Delete and re-verify**: Soft-delete the `[MCP-TEST]` task with `set_entry_status({ id, deleted: true })` and re-query today's `list_entries` to confirm today's list is clean again.
