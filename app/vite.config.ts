/// <reference types="vitest/config" />
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig(({ mode }) => ({
  // Android loads bundled assets and uses the WebView's fetch for live SSE.
  plugins: [react(), mode !== 'android' && VitePWA({
    registerType: 'autoUpdate',
    includeAssets: ['apple-touch-icon.png', 'icon.svg'],
    workbox: {
      navigateFallbackDenylist: [/^\/api(?:\/|\?|$)/, /^\/mcp(?:\/|\?|$)/],
      runtimeCaching: (['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).map(method => ({
        urlPattern: ({url}: {url: URL}) => /^\/(?:api|mcp)(?:\/|$)/.test(url.pathname),
        handler: 'NetworkOnly' as const,
        method,
      })),
    },
    manifest: {
      name: 'BulletMCP', short_name: 'BulletMCP',
      theme_color: '#101110', background_color: '#101110', display: 'standalone',
      icons: [
        { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/pwa-maskable-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    },
  })],
  test: { environment: 'jsdom', globals: true, include: ['src/**/*.test.{ts,tsx}'] },
}))
