// Writes js/config.js from .env / environment variables. Used for static hosting (GitHub Pages).
import { writeFileSync } from 'node:fs';
import { loadConfig, configModule } from './env.mjs';

const cfg = loadConfig();
writeFileSync(new URL('../js/config.js', import.meta.url), configModule(cfg));
console.log(`js/config.js written (API key ${cfg.OPENROUTER_API_KEY ? 'set' : 'MISSING'}, model ${cfg.OPENROUTER_MODEL || 'default'})`);
