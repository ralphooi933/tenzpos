import type { CapacitorConfig } from '@capacitor/cli';

// CAP_ALLOW_CLEARTEXT=1 is for a debug build that talks to a local http:// Supabase. Production leaves it
// unset, so the WebView blocks plain-http calls.
const cleartext = process.env.CAP_ALLOW_CLEARTEXT === '1';

const config: CapacitorConfig = {
  appId: 'com.tenzpos.counter',
  appName: 'TenzPOS',
  webDir: 'dist',
  // https scheme gives the WebView a secure context, so crypto.randomUUID works.
  server: cleartext ? { androidScheme: 'https', cleartext: true } : { androidScheme: 'https' },
  plugins: {
    // Updates are driven by our own UpdateManager (checked after sync, applied only when locked and synced).
    // statsUrl '' stops the plugin sending device statistics to Capgo's servers (its default), which the privacy
    // policy does not list.
    CapacitorUpdater: { autoUpdate: false, statsUrl: '', appReadyTimeout: 15000, resetWhenUpdate: true },
  },
  ...(cleartext ? { android: { allowMixedContent: true } } : {}),
};

export default config;
