// Tiny .env reader + config.js generator (no dependencies).
import { readFileSync, existsSync } from 'node:fs';

export const CONFIG_KEYS = ['OPENROUTER_API_KEY', 'OPENROUTER_MODEL', 'OPENROUTER_BASE_URL', 'BATCH_SIZE', 'REQUESTS_PER_MINUTE', 'CONCURRENCY', 'MAX_ABSTRACT_CHARS'];

export function parseEnv(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

/** Values from .env, overridden by real environment variables (used in CI). */
export function loadConfig(envPath = '.env') {
  const file = existsSync(envPath) ? parseEnv(readFileSync(envPath, 'utf8')) : {};
  const cfg = {};
  for (const k of CONFIG_KEYS) {
    const v = process.env[k] ?? file[k];
    if (v != null && v !== '') cfg[k] = v;
  }
  return cfg;
}

export function configModule(cfg) {
  return `// Generated from .env — do not edit or commit.\nexport default ${JSON.stringify(cfg, null, 2)};\n`;
}
