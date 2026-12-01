# SR Screener

AI-assisted **title and abstract screening** for systematic reviews and meta-analyses. Free, open source, and runs entirely in your browser. You can host it on GitHub Pages without a server.

Upload your search results, enter your eligibility criteria, and SR Screener sorts every record into **Included** or **Excluded**, giving the exact criterion behind each exclusion. You can export the results to **Excel, Word or CSV**.

## Features

- **Import** CSV/TSV (PubMed, Scopus, Web of Science, Rayyan, Covidence), Excel `.xlsx`, RIS (EndNote, Zotero, Mendeley) and PubMed `.nbib`/MEDLINE files. Columns are detected automatically and you can remap them.
- **Fetch missing abstracts from PubMed.** PubMed's CSV export has no abstracts, so the app retrieves abstracts, publication types and MeSH terms by PMID through NCBI's free E-utilities.
- **Criteria-based decisions.** Each criterion gets an ID (I1…, E1…). Every exclusion is tied to one criterion, for example `E2: Reviews, editorials, letters…` or `I2 not met: Induction of labour…`. The model is told not to summarise studies.
- **Automatic pre-screening rules** that use no API calls: duplicates (DOI / PMID / title + year + first author), publication-year range, replies/errata/retraction notices, and custom title keywords.
- **Conservative by default.** When the information is insufficient, the model returns *uncertain*, and by default those records go forward to full-text review. You can also keep them in a separate list or exclude them.
- **Reviewer control.** You can override any decision. Overrides are labelled "Reviewer" in the exports.
- **Built to keep running:** batching, rate limiting, retries with backoff (including HTTP 429), records the model skips are re-screened one by one, and stopping at the daily free limit leaves your progress intact. Pause and resume are supported, progress is saved automatically in the browser, and projects can be saved and opened as files to share with a second reviewer.
- **Exports**
  - Excel: Summary, Included, Excluded (with reasons), Uncertain and Eligibility-criteria sheets
  - Word: a report with summary counts, exclusion-reason counts, criteria, and Included/Excluded tables
  - CSV: all records, included only, excluded with reasons, or uncertain only
- **Configured by `.env`.** Uses OpenRouter's free `baidu/ernie-5.5-flash-preview:free` model. The API key and model come from `.env`, so there is no key box in the UI.
- **No dependencies:** no build step, no CDN and no tracking. The xlsx/docx writers and the xlsx reader are built in, and a strict Content-Security-Policy is applied.

## Run locally

Requires Node.js 20+ (no `npm install` needed: there are no dependencies).

```bash
cd ~/Desktop/sr-screener
cp .env.example .env          # only if .env doesn't exist yet
open -e .env                  # paste your key after OPENROUTER_API_KEY=
npm start
```

Open http://localhost:8080. Get a free key at https://openrouter.ai/keys.

`.env` is read on every page load, so after editing it you only need to refresh the browser. The local server never serves `.env` itself; it only passes the values to the app.

| Variable | Default | Purpose |
|---|---|---|
| `OPENROUTER_API_KEY` | (required) | Your OpenRouter key |
| `OPENROUTER_MODEL` | `baidu/ernie-5.5-flash-preview:free` | Model ID |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | Any OpenAI-compatible API (see *Other providers*) |
| `BATCH_SIZE` | 10 | Records sent per request |
| `REQUESTS_PER_MINUTE` | 15 | Rate limit (free models allow ~20) |
| `CONCURRENCY` | 2 | Parallel requests |
| `MAX_ABSTRACT_CHARS` | 3000 | Abstracts longer than this are trimmed |

Run the tests with `npm test`.

## Deploy to GitHub Pages

> **Important:** GitHub Pages is a public static site, so **any key built into it can be read by anyone who opens the page** (browser → View source). Only deploy with a key if the site URL stays private to your team. Also set a **credit limit of $0** on that key at openrouter.ai/keys, so that a leaked key can only use free models. `.env` itself is git-ignored and is never pushed.

1. Push the folder to a new GitHub repository. `.env` is excluded automatically.
   ```bash
   git init -b main && git add . && git commit -m "SR Screener"
   git remote add origin https://github.com/<your-user>/sr-screener.git
   git push -u origin main
   ```
2. In the repo, go to **Settings → Secrets and variables → Actions**. Add a repository **secret** named `OPENROUTER_API_KEY` with your key. Optionally add repository **variables** with the same names as in `.env` (`OPENROUTER_MODEL`, `OPENROUTER_BASE_URL`, `BATCH_SIZE`, `REQUESTS_PER_MINUTE`, `CONCURRENCY`, `MAX_ABSTRACT_CHARS`); unset ones use the defaults.
3. Go to **Settings → Pages → Source: GitHub Actions**, then re-run the workflow (or push again). Each push runs the tests, generates `js/config.js` from the secret and variables, and deploys to `https://<your-user>.github.io/sr-screener/`.

## Using it

1. **Import.** Drop your export file in and check the column mapping. If abstracts are missing and the records have PMIDs, click **Fetch abstracts**.
2. **Eligibility.** Enter the review question and your inclusion and exclusion criteria, one per line. Use **Export criteria** to save them as a reusable protocol file.
3. **Screen.** Run **Pilot: screen 20** first and check the decisions in step 4. Adjust your criteria wording if needed, then click **Screen all remaining**.
4. **Results.** Review the decisions, override any you disagree with, and export.

### Free-model limits (OpenRouter)

Free models allow about 20 requests/minute. They are capped at 50 requests/day, or 1,000/day once you have bought at least $10 of credit; see OpenRouter's docs for current limits. With the default of 10 records per request, 50 requests is about 500 records. If you hit the daily limit, the app stops cleanly; click **Screen all remaining** after it resets at 00:00 UTC. The limit is shared by all free models, so switching model does not help. For large reviews, raise `BATCH_SIZE` in `.env`; 20–30 works well with this model's 1M-token context.

`HTTP 429: Provider returned error (…)` in the log means the upstream provider is throttling the shared free endpoint for all OpenRouter users; it is not your key's limit. The app waits and retries automatically (15 s, then longer). If it keeps happening, set `CONCURRENCY=1`, try again later, or pick another free model. Batches that still fail are marked as errors; click **Retry failed** to re-run them.

### Other providers

Any OpenAI-compatible API that allows browser (CORS) requests works: set `OPENROUTER_BASE_URL`, `OPENROUTER_API_KEY` and `OPENROUTER_MODEL`. Free tiers change often, so check each provider's limits page.

| Provider | `OPENROUTER_BASE_URL` | Notes |
|---|---|---|
| Ollama (local) | `http://localhost:11434/v1` | Unlimited and private; set the key to any text, e.g. `ollama`. Raise Ollama's context length to 16k+ (default 4k truncates batches). |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | Free key from aistudio.google.com; Flash-Lite models have the largest free daily quota. Free-tier prompts may be used by Google. |
| Groq | `https://api.groq.com/openai/v1` | Free plan limits tokens per minute; use `BATCH_SIZE=4` or lower. |
| Cerebras | `https://api.cerebras.ai/v1` | Trial credit only. |

NVIDIA NIM, SambaNova and Cloudflare Workers AI do not allow browser requests, so they cannot be used directly.

## Methodological note

AI screening is meant to **assist** human reviewers, not replace them. Cochrane and PRISMA 2020 expect screening to be reproducible and transparent. We recommend that you:

- run the pilot, then calibrate the criteria wording against your own judgement on a sample of about 50 records;
- have a human verify all exclusions, or at least a random sample, and compute agreement (kappa);
- keep *uncertain → include* (the default) so that ambiguous records reach full-text review;
- report the tool, model ID, date and settings in your methods. The Excel and Word exports record the model and date.

## Privacy

Files are parsed in the browser. Only each record's title, abstract, year, journal, publication type and keywords, together with your criteria, are sent to OpenRouter. The API key lives in `.env` on your machine (or in a GitHub secret for deployment).

## Project structure

```
index.html            UI shell (strict CSP)
css/styles.css        styles (light/dark)
js/app.js             UI controller and screening run loop
js/screening.js       criteria, pre-filter rules, prompt, response parsing, summaries
js/llm.js             OpenAI-compatible client: retries, backoff, rate limiter
js/parsers.js         CSV / RIS / MEDLINE / XLSX import, column detection
js/pubmed.js          PubMed abstract fetch (NCBI E-utilities)
js/exporters.js       CSV / XLSX / DOCX export
js/zip.js             dependency-free ZIP reader/writer
js/storage.js         IndexedDB autosave, preferences
js/config.js          generated from .env (git-ignored)
server.mjs            local server (npm start), injects .env config
scripts/              .env reader, config builder for deploy
.github/workflows/pages.yml  GitHub Actions test + deploy workflow
tests/                node:test unit tests (npm test)
```

## Licence

MIT
