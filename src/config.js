// Run-time settings, all from the environment (.env.local + .secrets.env on the server, written by tbown).
// Nothing is built into the image.

const int = (v, d) => (Number.isFinite(Number.parseInt(v, 10)) ? Number.parseInt(v, 10) : d);

export function loadConfig(env = process.env) {
  return {
    port: int(env.PORT, 3020),
    host: env.HOST || '0.0.0.0',
    db: {
      host: env.ACTIVITY_DB_HOST || 'tbpgdb',
      port: int(env.ACTIVITY_DB_PORT, 5432),
      database: env.ACTIVITY_DB_NAME || 'tbactivity',
      user: env.ACTIVITY_DB_USER || 'tbactivity',
      password: env.ACTIVITY_DB_PASSWORD || '',
    },
    // Strapi (tbbe) is only READ: /users/me with the user's own token, /users with a read-only API token.
    strapiUrl: String(env.STRAPI_URL || 'http://tbbe:1337/api').replace(/\/+$/, ''),
    strapiReadToken: env.STRAPI_READ_TOKEN || '',
    // Shared key for server-to-server calls (tbwww, helpapp): POST /ingest and every GET /read/*.
    ingestKey: env.ACTIVITY_INGEST_KEY || '',
    ipSalt: env.ACTIVITY_IP_SALT || '',
    // months kept, the current one included: 3 = this month and the two before (Jim, 3 Dec 2026)
    retentionMonths: Math.max(1, int(env.ACTIVITY_RETENTION_MONTHS, 3)),
    // how often the list of organisations with the Activity Logging add-on is read again (Strapi Order: find)
    addonRefreshMinutes: Math.max(1, int(env.ADDON_REFRESH_MINUTES, 5)),
    userSyncMinutes: Math.max(0, int(env.USER_SYNC_MINUTES, 60)),   // 0 = off
    rateLimitPerMinute: Math.max(1, int(env.RATE_LIMIT_PER_MINUTE, 240)),
  };
}
