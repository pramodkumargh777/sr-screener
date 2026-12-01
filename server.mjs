// Local server: serves the app and generates /js/config.js from .env on every request,
// so editing .env only needs a browser refresh. Zero dependencies.  Usage: npm start  (PORT=8080 by default)
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, configModule } from './scripts/env.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon',
};
const BLOCKED = /(^|[\\/])(\.env|\.git|node_modules|scripts|server\.mjs)([\\/]|$)/;

createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (path === '/js/config.js') {
      res.writeHead(200, { 'Content-Type': TYPES['.js'], 'Cache-Control': 'no-store' });
      return res.end(configModule(loadConfig(join(ROOT, '.env'))));
    }
    let file = normalize(join(ROOT, path));
    if (!file.startsWith(ROOT) || BLOCKED.test(path)) { res.writeHead(403); return res.end('Forbidden'); }
    if ((await stat(file).catch(() => null))?.isDirectory()) file = join(file, 'index.html');
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch {
    res.writeHead(404); res.end('Not found');
  }
}).listen(PORT, '127.0.0.1', () => {
  const cfg = loadConfig(join(ROOT, '.env'));
  console.log(`SR Screener running at http://localhost:${PORT}`);
  console.log(cfg.OPENROUTER_API_KEY ? `Model: ${cfg.OPENROUTER_MODEL || 'baidu/ernie-5.5-flash-preview:free'}` : 'WARNING: OPENROUTER_API_KEY is not set in .env');
});
