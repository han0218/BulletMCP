# Credits

BulletMCP builds on [Cadence Journal by Sathish Kumar](../UPSTREAM.md). Its [MIT license](LICENSE) is included here. BulletMCP reworked the client for synchronized editing, gesture navigation and habit tracking.

| Component | Role |
| --- | --- |
| React and React DOM | Client UI |
| Lucide React and Instrument Sans via Fontsource | Icons and typography |
| Capacitor Core, App and Android | Android shell and lifecycle |
| Vite, React plugin and vite-plugin-pwa | Web builds and service worker |
| Hono, @hono/node-server, MCP TypeScript SDK and Zod | HTTP server, agent tools and input validation |
| TypeScript, Vitest and jsdom | Type checking and client tests |

Third-party packages retain their own licenses. The [client](package-lock.json) and [server](../server/package-lock.json) lockfiles record resolved versions and license metadata.
