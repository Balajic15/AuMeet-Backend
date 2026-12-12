// Runs before any app module is imported.
//
// Tests must be hermetic: never read the developer's real server/.env (it holds live keys –
// e.g. SMTP would send real emails, Gemini would spend quota). `dotenv/config` honours
// DOTENV_CONFIG_PATH, so point it at a file that doesn't exist.
process.env.DOTENV_CONFIG_PATH = 'tests/.env.does-not-exist';

// Clear anything inherited from the shell that would reach a real service.
for (const key of [
  'SMTP_URL', 'GOOGLE_API_KEY', 'REDIS_URL', 'RECORDING_S3_BUCKET', 'RECORDING_S3_ACCESS_KEY', 'RECORDING_S3_SECRET',
  'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'MEMORY_VECTOR_INDEX', 'REQUIRE_EMAIL_VERIFICATION',
  'ALERT_EMAILS', 'ALERT_WEBHOOK_URL', 'BACKUP_S3_BUCKET', 'HEALTH_URL', 'AUMEET_OTLP_ENDPOINT', 'AUMEET_OTLP_AUTH',
]) {
  delete process.env[key];
}

// Extra Gemini keys too (GEMINI_API_KEY_2 …, GEMINI_API_KEYS).
for (const key of Object.keys(process.env)) if (/^GEMINI_API_KEY/.test(key)) delete process.env[key];
// Extra MongoDB clusters: tests run on one in-memory database unless a test configures stores itself.
for (const key of Object.keys(process.env)) if (/^MONGODB_(URL_\d+|STORES|STORE_DB_NAME)$/.test(key)) delete process.env[key];

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://placeholder'; // real URI comes from mongodb-memory-server
process.env.JWT_SECRET = 'test-secret-at-least-16-chars';
process.env.LIVEKIT_URL = 'wss://test.livekit.cloud';
process.env.LIVEKIT_API_KEY = 'devkey';
process.env.LIVEKIT_API_SECRET = 'devsecret-devsecret-devsecret-devsecret';
process.env.AGENT_NAME = 'aumeet';
process.env.WEB_URL = 'http://localhost:4200';
process.env.PUBLIC_API_URL = 'http://localhost:4200';
process.env.CORS_ORIGINS = 'http://localhost:4200';
process.env.TRUST_PROXY = '1';
process.env.DATA_RETENTION_DAYS = '0';
process.env.GOOGLE_CLIENT_ID = 'g-id';
process.env.GOOGLE_CLIENT_SECRET = 'g-secret';
// A test Zoom app (never the real one in server/.env, which tests do not read).
process.env.ZOOM_CLIENT_ID = 'zoom-test-id';
process.env.ZOOM_CLIENT_SECRET = 'zoom-test-secret';

// The invitation gate and the per-IP limits are tested in tests/gate.test.ts; elsewhere every test comes from
// 127.0.0.1 and signs up freely (the per-account protections stay on).
process.env.INVITE_GATE = 'off';
for (const k of ['LIMIT_GATE_PER_IP', 'LIMIT_LOGIN_PER_IP', 'LIMIT_REGISTER_PER_IP', 'LIMIT_RESET_PER_IP', 'LIMIT_API_PER_IP', 'LIMIT_LOGIN_PER_DEVICE']) {
  process.env[k] = '1000000';
}
process.env.RISK_BAN_SCORE = '1000000';
process.env.RISK_CHALLENGE_SCORE = '1000000';
