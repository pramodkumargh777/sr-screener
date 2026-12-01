// OpenAI-compatible chat client (OpenRouter by default) with timeouts, retries, backoff and a rate limiter.

export const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_MODEL = 'baidu/ernie-5.5-flash-preview:free';

export class FatalLLMError extends Error {}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
});

/** Spaces requests so no more than `rpm` start per minute. */
export class RateLimiter {
  constructor(rpm) { this.setRpm(rpm); this.next = 0; }
  setRpm(rpm) { this.interval = rpm > 0 ? 60000 / rpm : 0; }
  async wait(signal) {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.interval;
    if (at > now) await sleep(at - now, signal);
  }
  pushBack(ms) { this.next = Math.max(this.next, Date.now() + ms); }
}

function headers(apiKey, baseUrl) {
  const h = { 'Content-Type': 'application/json' };
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  if (/openrouter\.ai/.test(baseUrl)) {
    h['HTTP-Referer'] = typeof location !== 'undefined' ? location.origin : 'https://github.com';
    h['X-Title'] = 'SR Screener';
  }
  return h;
}

/** OpenRouter wraps upstream failures as "Provider returned error"; the real cause is in error.metadata. */
function providerDetail(err) {
  const meta = err && typeof err === 'object' ? err.metadata : null;
  if (!meta) return '';
  let raw = typeof meta.raw === 'string' ? meta.raw : meta.raw ? JSON.stringify(meta.raw) : '';
  try { const j = JSON.parse(raw); raw = j?.error?.message || j?.message || raw; } catch { /* plain text */ }
  raw = String(raw).replace(/\s+/g, ' ').trim().slice(0, 200);
  return [meta.provider_name, raw].filter(Boolean).join(': ');
}

const MAX_OUTPUT_TOKENS = 32000;

/**
 * @returns {Promise<{content: string, usage?: object, model?: string}>}
 */
export async function chat({ baseUrl = DEFAULT_BASE_URL, apiKey, model, messages, temperature = 0, maxTokens = 4000,
  jsonMode = true, timeoutMs = 120000, maxRetries = 5, signal, limiter, onRetry = () => {} }) {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  let attempt = 0;
  let useJsonMode = jsonMode;
  let budget = maxTokens;
  for (;;) {
    if (limiter) await limiter.wait(signal);
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    let errMsg = '';
    let rateWait = 0;
    try {
      const body = { model, messages, temperature, max_tokens: budget };
      if (useJsonMode) body.response_format = { type: 'json_object' };
      res = await fetch(url, { method: 'POST', headers: headers(apiKey, baseUrl), body: JSON.stringify(body), signal: ctrl.signal });
    } catch (e) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      errMsg = e.name === 'AbortError' ? 'Request timed out' : `Network error: ${e.message}`;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }

    if (res) {
      let data = null;
      const text = await res.text();
      try { data = JSON.parse(text); } catch { /* non-JSON */ }
      // Gemini's OpenAI-compatible endpoint wraps errors in an array.
      const errObj = (Array.isArray(data) ? data[0] : data)?.error;
      const apiErr = errObj?.message || errObj || '';
      if (res.ok && data?.choices?.length) {
        const msg = data.choices[0].message || {};
        const content = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((p) => p.text || '').join('') : '';
        if (content.trim()) return { content, usage: data.usage, model: data.model, finish: data.choices[0].finish_reason };
        errMsg = 'Empty response from model';
        // Reasoning models can spend the whole budget thinking and return no answer; give the retry more room.
        if (data.choices[0].finish_reason === 'length' && budget < MAX_OUTPUT_TOKENS) {
          budget = Math.min(budget * 2, MAX_OUTPUT_TOKENS);
          errMsg = `Model used its whole output budget on reasoning; retrying with ${budget} tokens`;
        }
      } else if (res.ok && apiErr) {
        errMsg = String(apiErr);
      } else if (res.status === 400 && useJsonMode && /response_format|json/i.test(String(apiErr))) {
        useJsonMode = false; // provider doesn't support JSON mode; retry without it
        continue;
      } else if ([401, 403].includes(res.status)) {
        throw new FatalLLMError(`Authentication failed (${res.status}): ${apiErr || 'check your API key'}`);
      } else if (res.status === 402) {
        throw new FatalLLMError(`Payment required (402): ${apiErr || 'insufficient credits for this model'}`);
      } else if (res.status === 404 || (res.status === 400 && /model/i.test(String(apiErr)))) {
        throw new FatalLLMError(`Model unavailable: ${apiErr || model}`);
      } else {
        const detail = providerDetail(errObj);
        errMsg = `HTTP ${res.status}${apiErr ? `: ${apiErr}` : ''}${detail ? ` (${detail})` : ''}`;
        if (res.status === 429) {
          const ra = Number(res.headers.get('retry-after'));
          const reset = Number(res.headers.get('x-ratelimit-reset'));
          let wait = ra > 0 ? ra * 1000 : reset > 1e12 ? reset - Date.now() : 0;
          // Wording differs by provider: "free-models-per-day" (OpenRouter), "tokens per day" (Groq), "PerDay" quota ids (Gemini).
          if (/per[- ]?day|daily/i.test(text)) {
            const at = reset > 1e12 ? ` It resets at ${new Date(reset).toLocaleString([], { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' })}.` : '';
            if (/openrouter\.ai/.test(baseUrl)) {
              throw new FatalLLMError(`Daily free-model limit reached (shared by all free models, so switching model will not help).${at || ' It resets at 00:00 UTC.'} Progress is saved — click "Screen all remaining" after the reset, or add $10 of OpenRouter credit to raise the limit to 1,000/day.`);
            }
            throw new FatalLLMError(`Daily limit reached for ${model}: ${String(apiErr).slice(0, 200)}.${at} Progress is saved — click "Screen all remaining" after the limit resets.`);
          }
          rateWait = Math.min(Math.max(wait, 15000 * (attempt + 1)), 120000);
          limiter?.pushBack(rateWait);
        }
      }
    }

    attempt++;
    if (attempt > maxRetries) throw new Error(`${errMsg} (after ${maxRetries} retries)`);
    const backoff = Math.max(Math.min(2000 * 2 ** (attempt - 1), 60000) + Math.random() * 1000, rateWait);
    onRetry({ attempt, error: errMsg, waitMs: backoff });
    await sleep(backoff, signal);
  }
}

/** List models from an OpenAI-compatible endpoint. For OpenRouter, flags free ones. */
export async function listModels(baseUrl = DEFAULT_BASE_URL, apiKey) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, { headers: headers(apiKey, baseUrl) });
  if (!res.ok) throw new Error(`Could not list models (HTTP ${res.status})`);
  const data = await res.json();
  return (data.data || []).map((m) => ({
    id: m.id,
    name: m.name || m.id,
    context: m.context_length || 0,
    free: m.pricing ? Number(m.pricing.prompt) === 0 && Number(m.pricing.completion) === 0 : /:free$/.test(m.id),
  }));
}
