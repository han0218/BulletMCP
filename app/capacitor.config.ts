import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'com.bulletmcp.app',
  appName: 'BulletMCP',
  webDir: 'dist',
  server: { androidScheme: 'http', cleartext: true },
  backgroundColor: '#101110',
}

export default config
