[English](README.md) | [简体中文](README.zh-CN.md)

# BulletMCP

一款支持 Web 和 Android 的自托管手帐。你可以在桌面规划一周，用手机随手记录，再让智能体从同一本手帐里整理未完成的任务。

[最新版本（APK 下载）](https://github.com/han0218/BulletMCP/releases/latest) · [在 GitHub Actions 查看 Android APK 构建记录](https://github.com/han0218/BulletMCP/actions/workflows/build-android-apk.yml)

## 界面预览

<table>
  <tr>
    <td align="center" width="33%">
      <a href="docs/screenshots/day.jpg"><img src="docs/screenshots/day.jpg" width="240" alt="日视图，包含习惯快捷打卡、每日日志和每日重点"></a><br>
      <sub><b>Day</b> · 每日日志、习惯快捷区与每日重点</sub>
    </td>
    <td align="center" width="33%">
      <a href="docs/screenshots/week.jpg"><img src="docs/screenshots/week.jpg" width="240" alt="周视图，展示周一至周日的周日志"></a><br>
      <sub><b>Week</b> · 周日志（周一至周日）</sub>
    </td>
    <td align="center" width="33%">
      <a href="docs/screenshots/month.jpg"><img src="docs/screenshots/month.jpg" width="240" alt="月视图，展示整月日志列表"></a><br>
      <sub><b>Month</b> · 整月日志列表</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <a href="docs/screenshots/year.jpg"><img src="docs/screenshots/year.jpg" width="240" alt="年视图，展示 12 个月的年度索引"></a><br>
      <sub><b>Year</b> · 年度索引</sub>
    </td>
    <td align="center" width="33%">
      <a href="docs/screenshots/habits.jpg"><img src="docs/screenshots/habits.jpg" width="240" alt="习惯视图，包含今日总览、连击统计与周点阵账本"></a><br>
      <sub><b>Habits</b> · 总览与周点阵账本</sub>
    </td>
    <td align="center" width="33%">
      <a href="docs/screenshots/habit-detail.jpg"><img src="docs/screenshots/habit-detail.jpg" width="240" alt="习惯详情视图，包含打卡表盘、统计数据与月历"></a><br>
      <sub><b>Habit Detail</b> · 打卡表盘、统计与月历</sub>
    </td>
  </tr>
</table>

## 内置 MCP 服务

使用独立的 `MCP_TOKEN`，通过 Streamable HTTP 连接 `/mcp`。客户端可发现全部 12 个工具。默认配置 `MCP_READ_ONLY=true` 禁止写入。

- **5 个读取工具**可列出条目、查看条目详情与历史、读取每日重点、列出习惯、获取习惯热力图。
- **7 个写入工具**可新建条目、更新条目、更改状态、移动条目、迁移条目、设置每日重点、记录习惯次数。

需要写入时，将 `MCP_READ_ONLY` 设为 `false` 并重建服务。写入时可传入 `idempotency_key`，用相同参数和键重试即可复用首次成功的结果。工具调用的审计记录保存在 `mcp_audit_logs`。详见 [AI Agent 接入与使用指南](docs/mcp-agent-guide.zh-CN.md)（[English](docs/mcp-agent-guide.md)），亦可参考原版 [Codex、Antigravity 与通用 JSON 客户端速查](docs/MCP_SETUP.md)。

多用户部署时，可选配置 `EXTRA_API_TOKENS`（仅限 REST API、SSE 与应用更新）和 `EXTRA_MCP_TOKENS`（仅限 `/mcp`），格式为逗号分隔的 `user_id:token`。各用户的手帐数据、事件流配额与 MCP 工具调用按 `user_id` 严格隔离，主令牌、扩展令牌及发布令牌之间必须互不重复。

## 手帐体验 · v1.6.0

- **Day / Week / Month / Year** 四级视图都支持跟手横滑和快速轻扫翻页。内置三套深色主题（**Obsidian** / **Forest** / **Graphite**），延续纸墨质感与同心圆角界面；桌面采用三栏布局，带迷你日历。
- 记录任务、笔记和事件，并在统一底部抽屉中支持创建时直接添加子条目，编辑、失焦或关闭时自动保存。可在父条目下折叠子条目；顶级条目与子条目均支持左右滑动触发单击快捷操作，包括完成、取消、恢复、删除和顺延迁移。
- 顺延迁移支持按 **Week / Month / Year** 选定目标日期并保留来源/去向追踪；已完成、已顺延与已取消条目通过 **Completed · Moved · Cancelled** 入口在统一底部抽屉中查看，子条目同步展示顺延标记，实时反映下游完成或删除状态，支持改派目标与可选级联删除。
- 长按条目可在当前列表内上下拖拽重排；拖入另一条目的中间热区即可嵌套为两级子条目，子条目也支持内部排序或拖出恢复为顶级条目。拖动时悬停在其他时间胶囊上可切换视图再放置，在 Android 上按返回键可随时取消拖拽。
- 在 Day 页可直接通过两列习惯快捷区打卡。**Habits** 页提供每日 **Overview**（完成环与连击）与周点阵账本；进入习惯详情页可使用打卡表盘、查看连击与近 30 天/年度统计，并切换 **Month / Year** 日历视图；新建、编辑、取色、暂停、恢复与删除均在统一底部抽屉内完成。

## 使用 Docker Compose 部署

```sh
git clone https://github.com/han0218/BulletMCP.git
cd BulletMCP
cp .env.example .env
```

在 `.env` 中设置固定的 `USER_ID` 和时区 `USER_TIMEZONE`。分别运行两次 `openssl rand -hex 32`，为 `API_TOKEN` 和 `MCP_TOKEN` 生成不同的随机值。启动前选择连接方式。

- **本机或反向代理** — 保留默认的 `127.0.0.1:3000`。公网访问请按域名修改 [Caddy](deploy/Caddyfile.example) 或 [Nginx](deploy/nginx.conf.example) 示例，启用 HTTPS。
- **直连** — 设置 `BIND_HOST=0.0.0.0` 和 `PORT=18080`。HTTP 会明文传输令牌，请将端口访问限制在可信网络或 VPN 内。

运行 `docker compose up -d --build`。打开 `http://localhost:3000`、你的 HTTPS 域名或 `http://<SERVER_IP>:18080`，使用 `API_TOKEN` 连接。

Node 24 提供前端和 API 服务，通过内置的 `node:sqlite` 使用 SQLite WAL 模式。SSE 实时同步多端变更。条目与每日重点在带版本号的更新发生冲突时返回 HTTP 409，请重新读取并合并后再试。

运行 `docker compose exec -T server node scripts/backup.mjs`，通过 `VACUUM INTO` 在线热备。脚本校验快照完整性后将其保存在 `journal-backups` 卷，默认保留 14 天。

## Android

推送到 `main` 且涉及 `app/` 变更或手动触发时，[GitHub Actions](https://github.com/han0218/BulletMCP/actions/workflows/build-android-apk.yml) 会默认打包 `bulletmcp-android-debug.apk`（若配置了 `ANDROID_KEYSTORE_*` 签名密钥 Secrets 则构建签名的 `bulletmcp-android-release.apk`），可从运行记录的产物区下载；推送与 `versionName` 匹配的 `v*` 标签后，工作流会自动构建、签名并将 APK 与 `.sha256` 校验文件发布到 GitHub Releases。使用 Android 客户端时，设置 `CORS_ORIGINS=http://localhost,https://localhost,capacitor://localhost` 并重建服务，连接时填写手机可访问的服务器地址。

应用内置自托管 Android 应用内更新流程：若希望在自托管部署中启用应用内更新，管理员可在服务端配置 `RELEASE_UPLOAD_TOKEN` 后，从 GitHub Releases 下载已签名的 APK，手动或通过脚本调用 `POST /api/app/update/publish` 发布到自己的 `stable` 更新频道；客户端会在检查 `/api/app/update?channel=stable` 并校验 SHA-256 与签名证书一致后直接引导更新。

[MIT](LICENSE) · [上游来源](UPSTREAM.md) · [致谢](app/CREDITS.md)

*本项目的灵感来自子弹笔记法。BulletMCP 是独立开源项目，与 Bullet Journal® 或任何商业应用均无隶属关系，也未获得其背书。*
