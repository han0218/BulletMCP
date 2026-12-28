[English](README.md) | [简体中文](README.zh-CN.md)

# BulletMCP

A self-hosted journal for the web and Android. Plan your week, capture a thought on your phone, and let an agent review open tasks in the same journal.

[Latest Release (APK)](https://github.com/han0218/BulletMCP/releases/latest) · [Android APK builds on GitHub Actions](https://github.com/han0218/BulletMCP/actions/workflows/build-android-apk.yml)

## Screenshots

<table>
  <tr>
    <td align="center" width="33%">
      <a href="docs/screenshots/day.jpg"><img src="docs/screenshots/day.jpg" width="240" alt="Day view with habit shortcuts, daily log and daily focus"></a><br>
      <sub><b>Day</b> · Daily log, habit shortcuts & Daily Focus</sub>
    </td>
    <td align="center" width="33%">
      <a href="docs/screenshots/week.jpg"><img src="docs/screenshots/week.jpg" width="240" alt="Week view with Monday to Sunday week log"></a><br>
      <sub><b>Week</b> · Monday–Sunday week log</sub>
    </td>
    <td align="center" width="33%">
      <a href="docs/screenshots/month.jpg"><img src="docs/screenshots/month.jpg" width="240" alt="Month view with full month log"></a><br>
      <sub><b>Month</b> · Full month log</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <a href="docs/screenshots/year.jpg"><img src="docs/screenshots/year.jpg" width="240" alt="Year view with annual index across 12 months"></a><br>
      <sub><b>Year</b> · Annual index</sub>
    </td>
    <td align="center" width="33%">
      <a href="docs/screenshots/habits.jpg"><img src="docs/screenshots/habits.jpg" width="240" alt="Habits view with overview ring, streak and weekly dot-matrix ledger"></a><br>
      <sub><b>Habits</b> · Overview & weekly dot-matrix ledger</sub>
    </td>
    <td align="center" width="33%">
      <a href="docs/screenshots/habit-detail.jpg"><img src="docs/screenshots/habit-detail.jpg" width="240" alt="Habit Detail view with check-in dial, stats and monthly calendar"></a><br>
      <sub><b>Habit Detail</b> · Check-in dial, stats & calendar</sub>
    </td>
  </tr>
</table>

## Agents built in

Connect to `/mcp` over Streamable HTTP with a separate `MCP_TOKEN`. All 12 tools are discoverable. The default `MCP_READ_ONLY=true` blocks writes.

- **5 reads** list entries, inspect an entry and its history, read daily focus, list habits and fetch a habit heatmap.
- **7 writes** create and update entries, change status, move or migrate entries, set daily focus and log habit counts.

Set `MCP_READ_ONLY=false` and recreate the service to allow writes. Retry the same operation with the same optional `idempotency_key` to replay its successful result. Tool calls leave an audit trail in `mcp_audit_logs`. See the [AI Agent Onboarding & Usage Guide](docs/mcp-agent-guide.md) (also available in [简体中文](docs/mcp-agent-guide.zh-CN.md)) or the legacy [Codex, Antigravity and JSON client quick setup](docs/MCP_SETUP.md).

For multi-user deployments, configure optional `EXTRA_API_TOKENS` (REST API, SSE, and app updates) and `EXTRA_MCP_TOKENS` (`/mcp` only) using `user_id:token` pairs separated by commas. Each user’s journal data, event stream quota, and MCP tool calls are isolated by `user_id`; all tokens across primary, extra, and release-upload pools must be distinct.

## Using the journal · v1.6.0

- Swipe through **Day / Week / Month / Year**. Each page follows your finger and responds to a quick flick. Switch between three dark themes (**Obsidian**, **Forest**, and **Graphite**) with a paper-like texture, concentric rounded surfaces, and ink-like text. Desktop adds a mini calendar in a three-column layout.
- Capture tasks, notes and events—including sub-entries right at creation time—through a unified bottom sheet with automatic saving on edit, blur or close. Collapse children under a parent, and swipe both top-level entries and sub-entries either way for single-tap shortcuts to complete, cancel, restore, delete or move forward.
- Move entries forward through a **Week / Month / Year** picker with origin and destination tracking. Review completed, moved, and cancelled entries from the inline **Completed · Moved · Cancelled** bar in a unified bottom sheet; forwarded items show badges on sub-entries, reflect downstream completion or deletion, and support reassigning targets or optional cascade delete.
- Long-press an entry to reorder it within a list, drop it onto another entry’s middle zone to nest it as a two-level sub-entry, or drag sub-entries to reorder them and pull them back out to the top level. Hover over a time tab while dragging to switch views before dropping, or press Back on Android to cancel.
- Check in from the two-column habit shortcuts on Day view. The **Habits** view features a daily **Overview** (completion ring and streak) above a weekly dot-matrix ledger. Open any habit’s detail view for a check-in dial, streak and 30-day/yearly stats, and a **Month / Year** calendar; create, edit, pick colors, pause, resume, or delete habits from the unified bottom sheet.

## Run with Docker Compose

```sh
git clone https://github.com/han0218/BulletMCP.git
cd BulletMCP
cp .env.example .env
```

In `.env`, choose a stable `USER_ID`, set `USER_TIMEZONE` and generate separate random values for `API_TOKEN` and `MCP_TOKEN` (run `openssl rand -hex 32` twice). Choose a connection mode before starting.

- **Local or reverse proxy** — Keep `127.0.0.1:3000`. For public access, adapt [Caddy](deploy/Caddyfile.example) or [Nginx](deploy/nginx.conf.example) for your HTTPS domain.
- **Direct access** — Set `BIND_HOST=0.0.0.0` and `PORT=18080`. Restrict the port to a trusted network or VPN. HTTP sends tokens in clear text.

Run `docker compose up -d --build`. Open `http://localhost:3000`, your HTTPS domain or `http://<SERVER_IP>:18080` and connect with `API_TOKEN`.

Node 24 serves the UI and API with SQLite in WAL mode via `node:sqlite`. Server-sent events keep clients in sync. Version-checked entry and focus edits return HTTP 409 on conflict. Reload and merge before retrying.

Run `docker compose exec -T server node scripts/backup.mjs` for an online `VACUUM INTO` snapshot. The script checks integrity and stores snapshots in the `journal-backups` volume (14 days by default).

## Android

[GitHub Actions](https://github.com/han0218/BulletMCP/actions/workflows/build-android-apk.yml) builds `bulletmcp-android-debug.apk` on pushes to `main` that change `app/` or on manual dispatch (and builds a signed `bulletmcp-android-release.apk` when `ANDROID_KEYSTORE_*` secrets are configured). Pushing a `v*` tag matching `versionName` builds, signs, and publishes the APK along with its `.sha256` checksum to GitHub Releases. For Android, set `CORS_ORIGINS=http://localhost,https://localhost,capacitor://localhost` and recreate the service. Enter a server URL reachable from your phone.

Self-hosted in-app Android updates are also built in: configure `RELEASE_UPLOAD_TOKEN` on your server, download the signed APK from GitHub Releases, and publish it to your server’s `stable` channel manually or via a script calling `POST /api/app/update/publish`. The Android app checks `/api/app/update?channel=stable`, verifies SHA-256 and signing certificates before installation, and prompts to update directly in the app.

[MIT](LICENSE) · [Upstream](UPSTREAM.md) · [Credits](app/CREDITS.md)

*Inspired by the bullet journaling method. BulletMCP is an independent open-source project and is not affiliated with or endorsed by Bullet Journal® or any commercial app.*
