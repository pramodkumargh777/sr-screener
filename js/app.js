// SR Screener — UI controller.
import { parseFile, detectColumns, normalizeRecords } from './parsers.js';
import {
  parseCriteria, prefilter, buildMessages, parseModelOutput, chunk, summarize, effective, finalDecision,
  reasonLabel, DECISIONS,
} from './screening.js';
import { chat, RateLimiter, FatalLLMError, DEFAULT_BASE_URL, DEFAULT_MODEL } from './llm.js';
import { fetchPubmed } from './pubmed.js';
import { exportXLSX, exportDOCX, exportCSVs } from './exporters.js';
import { kv, prefs } from './storage.js';

// Runtime config generated from .env (js/config.js, written by `npm start` or the deploy build).
const CFG = await import('./config.js').then((m) => m.default || {}).catch(() => ({}));
const API_KEY = String(CFG.OPENROUTER_API_KEY || '').trim();

const VERSION = 1;
const PAGE_SIZE = 50;
const FIELDS = [
  ['id', 'Record ID'], ['title', 'Title *'], ['abstract', 'Abstract'], ['year', 'Year'],
  ['doi', 'DOI'], ['type', 'Publication type'], ['keywords', 'Keywords / MeSH'], ['journal', 'Journal'],
];
const NON_RESEARCH_TITLES = ['in reply', 'reply', 'response', 'authors reply', 'author reply', 'reply to letter', 'erratum', 'errata', 'correction', 'corrigendum', 'retraction', 'retraction notice', 'expression of concern', 'editorial', 'comment'];
const NON_RESEARCH_TYPES = ['Published Erratum', 'Retraction of Publication', 'Expression of Concern'];
const EXAMPLE = {
  name: 'Induction of labour in women with obesity',
  question: 'In pregnant women with obesity, what are the maternal and perinatal outcomes of induction of labour?',
  inclusion: [
    'Pregnant women with obesity (BMI ≥30 kg/m² or obesity as defined by the authors)',
    'Induction of labour (any method) as the intervention or exposure',
    'Reports maternal or perinatal outcomes (e.g. caesarean delivery, induction success, haemorrhage, neonatal outcomes)',
    'Original research in humans: randomised trial, cohort, case-control or cross-sectional study',
  ].join('\n'),
  exclusion: [
    'Animal, in-vitro, cellular or molecular/genetic studies',
    'Reviews, systematic reviews, meta-analyses, guidelines, editorials, letters, comments or replies',
    'Case reports or case series',
    'Population is not pregnant women (e.g. children, non-pregnant adults)',
    'Does not study induction of labour (e.g. obesity and cancer, bariatric surgery, spontaneous labour only)',
  ].join('\n'),
  notes: 'Studies of a general induced population that report results separately by BMI/obesity category are eligible.',
};

// ---------------------------------------------------------------- state
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n || 0).toLocaleString();

const ui = { step: 'import', running: false, ctrl: null, filter: 'all', search: '', page: 1, saveTimer: null };
let P = null; // the project

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

/** Model settings are fixed by .env; only the "uncertain" handling is a user choice. */
function defaultSettings() {
  const p = prefs.load();
  return {
    baseUrl: CFG.OPENROUTER_BASE_URL || DEFAULT_BASE_URL,
    model: CFG.OPENROUTER_MODEL || DEFAULT_MODEL,
    batchSize: num(CFG.BATCH_SIZE, 10),
    rpm: num(CFG.REQUESTS_PER_MINUTE, 15),
    concurrency: num(CFG.CONCURRENCY, 2),
    maxAbs: num(CFG.MAX_ABSTRACT_CHARS, 3000),
    uncertainAs: p.uncertainAs || 'include',
  };
}

function newProject() {
  return {
    version: VERSION, createdAt: new Date().toISOString(), updatedAt: null, name: '', fileName: '',
    headers: [], items: [], map: {}, enrich: {}, records: [],
    criteria: { question: '', inclusionText: '', exclusionText: '', notes: '', inclusion: [], exclusion: [] },
    rules: { removeDuplicates: true, yearFrom: '', yearTo: '', nonResearch: true, keywords: '' },
    settings: defaultSettings(), results: {}, log: [],
  };
}

function critHash() {
  const c = P.criteria;
  const s = JSON.stringify([c.question, c.inclusion, c.exclusion, c.notes]);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

function saveSoon() {
  clearTimeout(ui.saveTimer);
  $('#saveState').textContent = 'Saving…';
  ui.saveTimer = setTimeout(async () => {
    P.updatedAt = new Date().toISOString();
    try { await kv.set('project', P); $('#saveState').textContent = 'Saved locally'; } catch (e) {
      $('#saveState').textContent = 'Not saved';
      toast(`Could not save progress in this browser: ${e.message}`, true);
    }
  }, 500);
}

function toast(msg, isError = false, ms = 4500) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast${isError ? ' error' : ''}`;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, ms);
}

function log(msg, level = 'info') {
  const entry = { t: new Date().toLocaleTimeString(), msg, level };
  P.log.push(entry);
  if (P.log.length > 300) P.log.splice(0, P.log.length - 300);
  renderLog();
}

// ---------------------------------------------------------------- records
function rebuildRecords() {
  P.records = normalizeRecords(P.items, P.map);
  for (const r of P.records) {
    const e = r.pmid && P.enrich[r.pmid];
    if (!e) continue;
    if (!r.abstract && e.abstract) r.abstract = e.abstract;
    if (!r.type && e.type) r.type = e.type;
    if (!r.keywords && e.keywords) r.keywords = e.keywords;
  }
}

function ruleOptions() {
  const r = P.rules;
  return {
    removeDuplicates: r.removeDuplicates,
    yearFrom: r.yearFrom, yearTo: r.yearTo,
    excludeExactTitles: r.nonResearch ? NON_RESEARCH_TITLES : [],
    excludeTypes: r.nonResearch ? NON_RESEARCH_TYPES : [],
    excludeTitleKeywords: String(r.keywords || '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

/** Re-apply deterministic rules; never overwrites AI or reviewer decisions. */
function applyRules() {
  for (const [k, v] of Object.entries(P.results)) if (v.source === 'rule' && !v.override) delete P.results[k];
  const decided = prefilter(P.records, ruleOptions());
  let n = 0;
  for (const [key, res] of decided) {
    if (P.results[key]) continue;
    P.results[key] = { ...res, at: Date.now() };
    n++;
  }
  return n;
}

const stats = () => summarize(P.records, P.results, P.criteria, P.settings.uncertainAs);

// ---------------------------------------------------------------- navigation
function go(step) {
  ui.step = step;
  for (const b of $$('.steps button')) b.setAttribute('aria-selected', String(b.dataset.step === step));
  for (const s of $$('main > .panel')) s.hidden = s.id !== `step-${step}`;
  if (step === 'screen') renderPreflight();
  if (step === 'results') renderResults();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderStepState() {
  const s = P.records.length ? stats() : null;
  const done = {
    import: P.records.length > 0,
    criteria: P.criteria.inclusion.length + P.criteria.exclusion.length > 0,
    screen: !!s && s.pending === 0,
    results: false,
  };
  for (const b of $$('.steps button')) b.classList.toggle('done', !!done[b.dataset.step]);
}

// ---------------------------------------------------------------- step 1: import
async function handleFile(file) {
  if (!file) return;
  if (file.size > 100 * 1024 * 1024) return toast('File is larger than 100 MB.', true);
  if (Object.keys(P.results).length && !confirm('Importing a new file replaces the current records and all decisions. Continue?')) return;
  try {
    const buf = await file.arrayBuffer();
    const { headers, items } = await parseFile(file.name, buf);
    if (!items.length) throw new Error('No records found in this file.');
    const keepSettings = P.settings;
    const keepCriteria = P.criteria;
    const keepRules = P.rules;
    const keepName = P.name;
    P = newProject();
    Object.assign(P, { settings: keepSettings, criteria: keepCriteria, rules: keepRules, name: keepName });
    P.fileName = file.name;
    P.headers = headers;
    P.items = items;
    P.map = detectColumns(headers);
    rebuildRecords();
    log(`Imported ${fmt(items.length)} records from ${file.name}`);
    if (!P.map.title) toast('Could not find a Title column — please choose it in the column mapping.', true);
    renderImport();
    renderStepState();
    saveSoon();
  } catch (e) {
    console.error(e);
    toast(`Could not read file: ${e.message}`, true, 7000);
  }
}

function renderImport() {
  const has = P.records.length > 0;
  $('#importDetails').hidden = !has;
  if (!has) return;
  const withAbs = P.records.filter((r) => r.abstract).length;
  const withPmid = P.records.filter((r) => r.pmid).length;
  const missingWithPmid = P.records.filter((r) => !r.abstract && r.pmid).length;
  $('#importStats').innerHTML = [
    stat(fmt(P.records.length), `records · ${esc(P.fileName)}`),
    stat(fmt(P.records.filter((r) => r.title).length), 'with title'),
    stat(fmt(withAbs), 'with abstract', withAbs ? '' : 'unc'),
    stat(fmt(withPmid), 'with PMID'),
  ].join('');
  $('#mapping').innerHTML = FIELDS.map(([f, label]) => `<label>${esc(label)}<select data-map="${f}"><option value="">— none —</option>${
    P.headers.map((h) => `<option value="${esc(h)}"${P.map[f] === h ? ' selected' : ''}>${esc(h)}</option>`).join('')}</select></label>`).join('');
  $('#pubmedBox').hidden = missingWithPmid === 0;
  $('#missingAbs').textContent = fmt(P.records.length - withAbs);
  const rows = P.records.slice(0, 8);
  $('#previewTable').innerHTML = `<thead><tr><th>ID</th><th>Title</th><th>Year</th><th>Abstract</th><th>Type</th></tr></thead><tbody>${
    rows.map((r) => `<tr><td class="num">${esc(r.id)}</td><td class="title">${esc(r.title)}</td><td class="num">${esc(r.year)}</td><td><span class="clip">${esc(r.abstract || '—')}</span></td><td><span class="clip">${esc(r.type || '—')}</span></td></tr>`).join('')}</tbody>`;
}

const stat = (value, label, cls = '') => `<div class="stat ${cls}"><b>${value}</b><span>${label}</span></div>`;

async function doFetchPubmed() {
  const btn = $('#btnFetchPubmed');
  const pmids = P.records.filter((r) => !r.abstract && r.pmid).map((r) => r.pmid);
  if (!pmids.length) return;
  btn.disabled = true;
  const prog = $('#pubmedProgress');
  try {
    const data = await fetchPubmed(pmids, {
      apiKey: $('#ncbiKey').value.trim(), email: $('#ncbiEmail').value.trim(),
      onProgress: (d, t) => { prog.textContent = `${fmt(d)} / ${fmt(t)}`; },
    });
    for (const [pmid, v] of data) P.enrich[pmid] = v;
    rebuildRecords();
    const got = [...data.values()].filter((v) => v.abstract).length;
    log(`PubMed: retrieved ${fmt(got)} abstracts for ${fmt(pmids.length)} records (others have no abstract in PubMed)`);
    toast(`Fetched ${fmt(got)} abstracts from PubMed.`);
    prog.textContent = '';
    renderImport();
    saveSoon();
  } catch (e) {
    toast(`PubMed fetch failed: ${e.message}`, true);
    prog.textContent = 'Failed — try again';
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------- step 2: criteria
function readCriteria() {
  const c = P.criteria;
  P.name = $('#projectName').value.trim();
  c.question = $('#question').value;
  c.inclusionText = $('#inclusion').value;
  c.exclusionText = $('#exclusion').value;
  c.notes = $('#notes').value;
  c.inclusion = parseCriteria(c.inclusionText, 'I');
  c.exclusion = parseCriteria(c.exclusionText, 'E');
  P.rules = {
    removeDuplicates: $('#ruleDup').checked, yearFrom: $('#ruleYearFrom').value, yearTo: $('#ruleYearTo').value,
    nonResearch: $('#ruleNonResearch').checked, keywords: $('#ruleKeywords').value,
  };
  renderCriteriaPreview();
  renderStepState();
  saveSoon();
}

function renderCriteria() {
  const c = P.criteria;
  $('#projectName').value = P.name || '';
  $('#question').value = c.question || '';
  $('#inclusion').value = c.inclusionText || '';
  $('#exclusion').value = c.exclusionText || '';
  $('#notes').value = c.notes || '';
  $('#ruleDup').checked = P.rules.removeDuplicates !== false;
  $('#ruleYearFrom').value = P.rules.yearFrom || '';
  $('#ruleYearTo').value = P.rules.yearTo || '';
  $('#ruleNonResearch').checked = P.rules.nonResearch !== false;
  $('#ruleKeywords').value = P.rules.keywords || '';
  renderCriteriaPreview();
}

function renderCriteriaPreview() {
  const c = P.criteria;
  $('#criteriaPreview').innerHTML = [
    ...c.inclusion.map((x) => `<span class="chip" title="${esc(x.text)}"><b>${x.id}</b>${esc(x.text)}</span>`),
    ...c.exclusion.map((x) => `<span class="chip e" title="${esc(x.text)}"><b>${x.id}</b>${esc(x.text)}</span>`),
  ].join('');
}

function download(data, name, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const slug = () => `${(P.name || 'screening').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'screening'}_${new Date().toISOString().slice(0, 10)}`;

// ---------------------------------------------------------------- settings
function readSettings() {
  const uncertainAs = $('#uncertainAs').value;
  P.settings = { ...defaultSettings(), uncertainAs };
  prefs.save({ uncertainAs });
  saveSoon();
}

function renderSettings() {
  P.settings = { ...defaultSettings(), uncertainAs: P.settings.uncertainAs || 'include' };
  $('#uncertainAs').value = P.settings.uncertainAs;
  $('#modelTag').textContent = `Model: ${P.settings.model}${API_KEY ? '' : ' · no API key'}`;
  $('#modelTag').style.color = API_KEY ? '' : 'var(--exc)';
}

// ---------------------------------------------------------------- step 3: screen
function validateRun() {
  const problems = [];
  if (!P.records.length) problems.push('Import a file first (step 1).');
  if (!P.map.title) problems.push('Choose the Title column (step 1).');
  if (!P.criteria.inclusion.length && !P.criteria.exclusion.length) problems.push('Add eligibility criteria (step 2).');
  if (!API_KEY) problems.push('No API key found. Put OPENROUTER_API_KEY=… in the .env file and restart with `npm start`.');
  return problems;
}

function renderPreflight() {
  const problems = validateRun();
  const el = $('#preflight');
  if (!P.records.length) { el.innerHTML = '<span class="muted">Import records to begin.</span>'; renderLiveStats(); return; }
  const preview = prefilter(P.records, ruleOptions());
  let byRule = 0;
  for (const k of preview.keys()) if (!P.results[k] || P.results[k].source === 'rule') byRule++;
  const aiDone = P.records.filter((r) => P.results[r.key] && P.results[r.key].source !== 'rule').length;
  const remaining = P.records.filter((r) => !preview.has(r.key) && !P.results[r.key]).length;
  const failed = Object.values(P.results).filter((r) => r.source === 'error').length;
  const reqs = Math.ceil(remaining / P.settings.batchSize);
  const mins = Math.max(1, Math.ceil(reqs / Math.min(P.settings.rpm, P.settings.concurrency * 6)));
  const noAbs = P.records.filter((r) => !r.abstract).length;
  el.innerHTML = `<strong>${fmt(P.records.length)} records</strong>: ${fmt(byRule)} handled by automatic rules, ${fmt(aiDone)} already screened, <strong>${fmt(remaining)} to screen</strong> (≈${fmt(reqs)} requests, roughly ${fmt(mins)} min)${failed ? `, ${fmt(failed)} failed` : ''}.
    <ul>${problems.map((p) => `<li class="warn">${esc(p)}</li>`).join('')}
    ${noAbs / P.records.length > 0.3 ? `<li>${fmt(noAbs)} records have no abstract — the AI will screen on title only and mark unclear ones “uncertain”. Fetch abstracts in step 1 if you can.</li>` : ''}
    ${/:free$/.test(P.settings.model) && reqs > 45 ? '<li>This needs more than 50 requests; free accounts without credit are capped at 50/day. Increase BATCH_SIZE in .env, or resume tomorrow — progress is saved.</li>' : ''}</ul>`;
  $('#btnRun').disabled = ui.running || problems.length > 0;
  $('#btnPilot').disabled = ui.running || problems.length > 0;
  $('#btnRetry').disabled = ui.running || !failed;
  renderLiveStats();
}

function renderLiveStats() {
  if (!P.records.length) { $('#liveStats').innerHTML = ''; return; }
  const s = stats();
  const errors = Object.values(P.results).filter((r) => r.source === 'error').length;
  $('#liveStats').innerHTML = [
    stat(fmt(s.include), 'Included', 'inc'), stat(fmt(s.exclude), 'Excluded', 'exc'),
    P.settings.uncertainAs === 'separate' ? stat(fmt(s.uncertain), 'Uncertain', 'unc') : '',
    stat(fmt(s.pending), 'Not screened'), errors ? stat(fmt(errors), 'Failed', 'err') : '',
  ].join('');
}

function renderLog() {
  const el = $('#log');
  el.innerHTML = P.log.slice(-120).reverse().map((l) => `<li class="${l.level}">[${esc(l.t)}] ${esc(l.msg)}</li>`).join('');
}

async function runScreening({ limit = Infinity, retryFailed = false } = {}) {
  readSettings();
  const problems = validateRun();
  if (problems.length) return toast(problems[0], true);
  if (ui.running) return;

  const ruled = applyRules();
  if (ruled) log(`Automatic rules excluded ${fmt(ruled)} records`);
  if (retryFailed) for (const [k, v] of Object.entries(P.results)) if (v.source === 'error') delete P.results[k];
  let queue = P.records.filter((r) => !P.results[r.key]);
  if (Number.isFinite(limit)) queue = queue.slice(0, limit);
  if (!queue.length) { toast('Nothing left to screen.'); renderPreflight(); saveSoon(); return; }

  const s = { ...P.settings };
  const apiKey = API_KEY;
  const criteria = P.criteria;
  const ids = [...criteria.inclusion, ...criteria.exclusion].map((c) => c.id);
  const hash = critHash();
  const limiter = new RateLimiter(s.rpm);
  ui.running = true;
  ui.ctrl = new AbortController();
  const { signal } = ui.ctrl;
  setRunningUi(true);
  const total = queue.length;
  let done = 0;
  const t0 = Date.now();
  log(`Screening ${fmt(total)} records with ${s.model} (${s.batchSize}/request)`);

  const progress = () => {
    const pct = Math.round((done / total) * 100);
    $('#progressBar').style.width = `${pct}%`;
    $('#progressText').textContent = `${fmt(done)} / ${fmt(total)} records (${pct}%)`;
    const per = (Date.now() - t0) / Math.max(done, 1);
    $('#etaText').textContent = done && done < total ? `≈ ${Math.ceil((per * (total - done)) / 60000)} min left` : '';
    renderLiveStats();
    renderStepState();
  };
  progress();

  const record = (r, res) => { P.results[r.key] = { ...res, h: hash, model: s.model, at: Date.now() }; };

  async function screenBatch(batch, depth = 0) {
    const messages = buildMessages(criteria, batch, { maxAbstractChars: s.maxAbs });
    let content = '';
    try {
      const res = await chat({
        baseUrl: s.baseUrl, apiKey, model: s.model, messages, signal, limiter,
        maxTokens: Math.max(5000, batch.length * 500), timeoutMs: 60000 + batch.length * 8000, temperature: 0,
        onRetry: ({ attempt, error, waitMs }) => log(`Retry ${attempt} in ${Math.round(waitMs / 1000)}s: ${error}`, 'warn'),
      });
      content = res.content;
    } catch (e) {
      if (e.name === 'AbortError' || e instanceof FatalLLMError) throw e;
      log(`Request failed for ${batch.length} record(s): ${e.message}`, 'error');
      for (const r of batch) record(r, { decision: DECISIONS.UNCERTAIN, criterion: '', reason: `AI screening failed: ${e.message}`, source: 'error' });
      done += batch.length;
      return;
    }
    const parsed = parseModelOutput(content, batch, ids);
    const missing = [];
    for (const r of batch) {
      if (parsed.has(r.key)) { record(r, parsed.get(r.key)); done++; } else missing.push(r);
    }
    if (missing.length) {
      if (depth === 0 && batch.length > 1) {
        log(`Model skipped ${missing.length} record(s) in a batch — re-screening them individually`, 'warn');
        for (const r of missing) await screenBatch([r], 1);
      } else {
        for (const r of missing) record(r, { decision: DECISIONS.UNCERTAIN, criterion: '', reason: 'AI returned no valid decision', source: 'error' });
        done += missing.length;
      }
    }
  }

  const batches = chunk(queue, s.batchSize);
  let next = 0;
  let fatal = null;
  const worker = async () => {
    while (next < batches.length && !signal.aborted && !fatal) {
      const b = batches[next++];
      try {
        await screenBatch(b);
      } catch (e) {
        if (e.name !== 'AbortError') { fatal = e; ui.ctrl.abort(); }
        return;
      }
      progress();
      saveSoon();
    }
  };
  await Promise.all(Array.from({ length: Math.min(s.concurrency, batches.length) }, worker));

  ui.running = false;
  setRunningUi(false);
  progress();
  if (fatal) { log(fatal.message, 'error'); toast(fatal.message, true, 9000); }
  else if (signal.aborted) log(`Paused after ${fmt(done)} records`, 'warn');
  else { log(`Finished: ${fmt(done)} records screened in ${Math.round((Date.now() - t0) / 1000)}s`); toast('Screening complete. Review the results in step 4.'); }
  renderPreflight();
  saveSoon();
}

function setRunningUi(on) {
  $('#progressWrap').hidden = false;
  $('#btnPause').disabled = !on;
  for (const id of ['#btnRun', '#btnPilot', '#btnRetry', '#btnReset', '#btnNewProject', '#btnOpenProject']) $(id).disabled = on;
  for (const el of $$('#fileInput, #inclusion, #exclusion, #question, #notes')) el.disabled = on;
}

function clearAI() {
  if (!confirm('Remove all AI decisions? Decisions you changed manually are kept.')) return;
  for (const [k, v] of Object.entries(P.results)) {
    if (v.override) P.results[k] = { decision: v.override, criterion: v.overrideCriterion || '', reason: 'Manual reviewer decision', source: 'reviewer', at: Date.now() };
    else if (v.source !== 'reviewer') delete P.results[k];
  }
  log('Cleared AI decisions', 'warn');
  renderPreflight();
  saveSoon();
}

// ---------------------------------------------------------------- step 4: results
function rowStatus(r) {
  const res = P.results[r.key];
  if (!res) return 'pending';
  if (res.source === 'error' && !res.override) return 'error';
  return finalDecision(res, P.settings.uncertainAs);
}

function filtered() {
  const q = ui.search.trim().toLowerCase();
  return P.records.filter((r) => {
    const res = P.results[r.key];
    const st = rowStatus(r);
    switch (ui.filter) {
      case 'all': break;
      case 'pending': if (res) return false; break;
      case 'error': if (st !== 'error') return false; break;
      case 'reviewer': if (!res || !(res.override || res.source === 'reviewer')) return false; break;
      case 'uncertain': if (!res || effective(res).decision !== DECISIONS.UNCERTAIN || st === 'error') return false; break;
      default: if (st !== ui.filter) return false;
    }
    return !q || r.title.toLowerCase().includes(q) || String(r.id).toLowerCase().includes(q);
  });
}

function renderResults() {
  if (!P.records.length) {
    $('#resultStats').innerHTML = '';
    $('#reasonBars').innerHTML = '';
    $('#resultsTable').innerHTML = '<tbody><tr><td class="muted">No records yet.</td></tr></tbody>';
    $('#pager').innerHTML = '';
    return;
  }
  const s = stats();
  const errors = Object.values(P.results).filter((r) => r.source === 'error' && !r.override).length;
  $('#resultStats').innerHTML = [
    stat(fmt(s.total), 'Records'), stat(fmt(s.include), 'Included', 'inc'), stat(fmt(s.exclude), 'Excluded', 'exc'),
    P.settings.uncertainAs === 'separate' ? stat(fmt(s.uncertain), 'Uncertain', 'unc') : '',
    s.pending ? stat(fmt(s.pending), 'Not screened') : '', errors ? stat(fmt(errors), `Failed — counted as uncertain${P.settings.uncertainAs === 'separate' ? '' : ` (${P.settings.uncertainAs}d)`}`, 'err') : '',
  ].join('');
  const reasons = Object.entries(s.byReason).sort((a, b) => b[1] - a[1]);
  const max = reasons[0]?.[1] || 1;
  $('#reasonBars').innerHTML = reasons.length ? `<h3>Exclusion reasons</h3>${reasons.map(([k, v]) => `<div class="reason-row"><span class="lab" title="${esc(k)}">${esc(k)}</span><span class="track"><span class="fill" data-w="${((v / max) * 100).toFixed(1)}"></span></span><span class="n">${fmt(v)}</span></div>`).join('')}` : '';

  for (const el of $$('#reasonBars .fill')) el.style.width = `${el.dataset.w}%`; // CSP-safe (no inline style attrs)
  const hash = critHash();
  const stale = Object.values(P.results).filter((r) => r.source === 'ai' && r.h && r.h !== hash && !r.override).length;
  $('#staleBanner').hidden = !stale;
  if (stale) $('#staleBanner').innerHTML = `<span>${fmt(stale)} decisions were made with different eligibility criteria than the current ones.</span><button class="btn small" id="btnRescreenStale">Re-screen those</button>`;

  for (const b of $$('#filterSeg button')) b.classList.toggle('on', b.dataset.filter === ui.filter);
  const list = filtered();
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  ui.page = Math.min(ui.page, pages);
  const slice = list.slice((ui.page - 1) * PAGE_SIZE, ui.page * PAGE_SIZE);
  const crit = [...P.criteria.exclusion, ...P.criteria.inclusion];
  const optsFor = (res) => {
    const cur = res?.override ? (res.override === 'exclude' ? `exclude:${res.overrideCriterion || ''}` : res.override) : '';
    const o = (v, label) => `<option value="${esc(v)}"${cur === v ? ' selected' : ''}>${esc(label)}</option>`;
    return `<option value="">${res?.override ? 'Revert to AI decision' : '— change —'}</option>${o('include', 'Include')}${o('uncertain', 'Uncertain')}${
      crit.map((c) => o(`exclude:${c.id}`, `Exclude · ${c.id}${c.id.startsWith('I') ? ' not met' : ''}: ${c.text.slice(0, 50)}`)).join('')}${o('exclude:', 'Exclude · other')}`;
  };
  const label = { include: 'Included', exclude: 'Excluded', uncertain: 'Uncertain', error: 'Failed', pending: 'Not screened' };
  const srcLabel = (res) => (!res ? '' : res.override || res.source === 'reviewer' ? 'Reviewer' : res.source === 'rule' ? 'Rule' : res.source === 'error' ? 'Error' : 'AI');
  $('#resultsTable').innerHTML = `<thead><tr><th>#</th><th>ID</th><th>Title</th><th>Year</th><th>Decision</th><th>Reason</th><th>Your decision</th></tr></thead><tbody>${
    slice.map((r) => {
      const res = P.results[r.key];
      const e = effective(res);
      const st = rowStatus(r);
      let reason = '';
      if (e) {
        const lab = e.decision === DECISIONS.EXCLUDE ? reasonLabel(e, P.criteria) : '';
        reason = `${lab ? `<strong>${esc(lab)}</strong>` : ''}${e.reason && e.reason !== lab ? `<span class="clip">${esc(e.reason)}</span>` : ''}`;
      }
      const sub = e && e.decision === DECISIONS.UNCERTAIN && st !== 'uncertain' && st !== 'error' ? ' · uncertain' : '';
      return `<tr><td class="num">${r.row}</td><td class="num">${esc(r.id)}</td><td class="title"><button data-detail="${r.key}">${esc(r.title || '(no title)')}</button></td><td class="num">${esc(r.year)}</td>
        <td><span class="badge ${st}">${label[st]}</span><span class="src">${srcLabel(res)}${sub}</span></td><td class="reason">${reason}</td>
        <td>${res?.source === 'rule' && res.criterion === 'DUP' && !res.override ? '<span class="small muted">Duplicate</span>' : `<select data-override="${r.key}" aria-label="Change decision">${optsFor(res)}</select>`}</td></tr>`;
    }).join('') || '<tr><td colspan="7" class="muted">No matching records.</td></tr>'}</tbody>`;
  $('#pager').innerHTML = pages > 1 ? `<button class="btn small" data-page="${ui.page - 1}" ${ui.page === 1 ? 'disabled' : ''}>← Prev</button><span>Page ${ui.page} of ${pages} · ${fmt(list.length)} records</span><button class="btn small" data-page="${ui.page + 1}" ${ui.page === pages ? 'disabled' : ''}>Next →</button>` : `<span class="muted">${fmt(list.length)} records</span>`;
}

function setOverride(key, value) {
  const res = P.results[key];
  if (!value) {
    if (!res) return;
    if (res.source === 'reviewer') delete P.results[key];
    else { delete res.override; delete res.overrideCriterion; }
  } else {
    const [decision, criterion = ''] = value.split(':');
    if (!res) P.results[key] = { decision, criterion, reason: 'Manual reviewer decision', source: 'reviewer', at: Date.now() };
    else if (res.source === 'reviewer') Object.assign(res, { decision, criterion, at: Date.now() });
    else Object.assign(res, { override: decision, overrideCriterion: criterion });
  }
  saveSoon();
  renderResults();
  renderStepState();
}

function showDetail(key) {
  const r = P.records.find((x) => x.key === key);
  if (!r) return;
  const e = effective(P.results[key]);
  $('#dlgTitle').textContent = r.title || '(no title)';
  $('#dlgBody').innerHTML = `<p><strong>ID:</strong> ${esc(r.id)} · <strong>Year:</strong> ${esc(r.year || '—')}${r.doi ? ` · <a href="https://doi.org/${encodeURI(r.doi)}" target="_blank" rel="noopener">DOI</a>` : ''}${r.pmid ? ` · <a href="https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(r.pmid)}/" target="_blank" rel="noopener">PubMed</a>` : ''}</p>
    ${r.type ? `<p><strong>Type:</strong> ${esc(r.type)}</p>` : ''}
    <p><strong>Abstract:</strong> ${esc(r.abstract || 'Not available')}</p>
    ${e ? `<p><strong>Decision:</strong> ${esc(e.decision)}${e.criterion ? ` — ${esc(reasonLabel(e, P.criteria))}` : ''}<br><strong>Note:</strong> ${esc(e.reason || '—')}</p>` : ''}`;
  $('#detailDialog').showModal();
}

function doExport(kind) {
  if (!P.records.length) return toast('Nothing to export yet.', true);
  const s = stats();
  if (s.pending) toast(`${fmt(s.pending)} records are not screened yet and will be listed as “Not screened”.`);
  try {
    if (kind === 'xlsx') download(exportXLSX(P), `${slug()}.xlsx`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    else if (kind === 'docx') download(exportDOCX(P), `${slug()}.docx`, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    else {
      const csv = exportCSVs(P)[kind];
      download(csv, `${slug()}_${kind}.csv`, 'text/csv;charset=utf-8');
    }
  } catch (e) {
    console.error(e);
    toast(`Export failed: ${e.message}`, true);
  }
}

// ---------------------------------------------------------------- project files
function saveProjectFile() {
  download(JSON.stringify({ ...P, app: 'sr-screener' }), `${slug()}.srproject.json`, 'application/json');
}

async function openProjectFile(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'sr-screener' || !Array.isArray(data.records)) throw new Error('Not an SR Screener project file.');
    if (Object.keys(P.results).length && !confirm('Replace the current project with this file?')) return;
    delete data.app;
    P = { ...newProject(), ...data, settings: { ...defaultSettings(), uncertainAs: data.settings?.uncertainAs || 'include' } };
    renderAll();
    saveSoon();
    toast(`Opened project “${P.name || file.name}”.`);
  } catch (e) {
    toast(`Could not open project: ${e.message}`, true);
  }
}

function renderAll() {
  renderImport();
  renderCriteria();
  renderSettings();
  renderLog();
  renderStepState();
  if (ui.step === 'screen') renderPreflight();
  if (ui.step === 'results') renderResults();
}

// ---------------------------------------------------------------- events
function bind() {
  for (const b of $$('.steps button')) b.addEventListener('click', () => go(b.dataset.step));
  for (const b of $$('[data-goto]')) b.addEventListener('click', () => go(b.dataset.goto));

  const dz = $('#dropzone');
  $('#fileInput').addEventListener('change', (e) => { handleFile(e.target.files[0]); e.target.value = ''; });
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#fileInput').click(); } });
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('over'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('over'));
  dz.addEventListener('drop', (e) => { e.preventDefault(); dz.classList.remove('over'); if (!ui.running) handleFile(e.dataTransfer.files[0]); });
  $('#mapping').addEventListener('change', (e) => {
    const f = e.target.dataset.map;
    if (!f) return;
    P.map[f] = e.target.value;
    rebuildRecords();
    renderImport();
    saveSoon();
  });
  $('#btnFetchPubmed').addEventListener('click', doFetchPubmed);

  for (const id of ['projectName', 'question', 'inclusion', 'exclusion', 'notes', 'ruleYearFrom', 'ruleYearTo', 'ruleKeywords']) $(`#${id}`).addEventListener('input', readCriteria);
  for (const id of ['ruleDup', 'ruleNonResearch']) $(`#${id}`).addEventListener('change', readCriteria);
  $('#btnExample').addEventListener('click', () => {
    if ((P.criteria.inclusionText || P.criteria.exclusionText) && !confirm('Replace your criteria with the example?')) return;
    P.name = EXAMPLE.name;
    Object.assign(P.criteria, { question: EXAMPLE.question, inclusionText: EXAMPLE.inclusion, exclusionText: EXAMPLE.exclusion, notes: EXAMPLE.notes });
    renderCriteria();
    readCriteria();
  });
  $('#btnExportProtocol').addEventListener('click', () => download(JSON.stringify({ app: 'sr-screener-criteria', name: P.name, criteria: P.criteria, rules: P.rules }, null, 2), `${slug()}_criteria.json`, 'application/json'));
  $('#btnImportProtocol').addEventListener('click', () => $('#protocolFile').click());
  $('#protocolFile').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const d = JSON.parse(await f.text());
      if (d.app !== 'sr-screener-criteria' || !d.criteria) throw new Error('Not a criteria file.');
      P.name = d.name || P.name;
      P.criteria = { ...P.criteria, ...d.criteria };
      P.rules = { ...P.rules, ...d.rules };
      renderCriteria();
      readCriteria();
      toast('Criteria imported.');
    } catch (err) { toast(`Could not import: ${err.message}`, true); }
  });

  $('#uncertainAs').addEventListener('change', () => { readSettings(); renderPreflight(); });

  $('#btnPilot').addEventListener('click', () => runScreening({ limit: 20 }));
  $('#btnRun').addEventListener('click', () => runScreening());
  $('#btnRetry').addEventListener('click', () => runScreening({ retryFailed: true }));
  $('#btnPause').addEventListener('click', () => ui.ctrl?.abort());
  $('#btnReset').addEventListener('click', clearAI);

  $('#filterSeg').addEventListener('click', (e) => { const f = e.target.dataset.filter; if (f) { ui.filter = f; ui.page = 1; renderResults(); } });
  let st;
  $('#search').addEventListener('input', (e) => { clearTimeout(st); st = setTimeout(() => { ui.search = e.target.value; ui.page = 1; renderResults(); }, 200); });
  $('#pager').addEventListener('click', (e) => { const p = e.target.dataset.page; if (p) { ui.page = Number(p); renderResults(); } });
  $('#resultsTable').addEventListener('change', (e) => { const k = e.target.dataset.override; if (k) setOverride(k, e.target.value); });
  $('#resultsTable').addEventListener('click', (e) => { const k = e.target.closest('[data-detail]')?.dataset.detail; if (k) showDetail(k); });
  $('#staleBanner').addEventListener('click', (e) => {
    if (e.target.id !== 'btnRescreenStale') return;
    const h = critHash();
    for (const [k, v] of Object.entries(P.results)) if (v.source === 'ai' && v.h !== h && !v.override) delete P.results[k];
    saveSoon();
    go('screen');
    runScreening();
  });
  $('#btnXlsx').addEventListener('click', () => doExport('xlsx'));
  $('#btnDocx').addEventListener('click', () => doExport('docx'));
  const menu = $('#csvMenu');
  $('#btnCsvMenu').addEventListener('click', (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; $('#btnCsvMenu').setAttribute('aria-expanded', String(!menu.hidden)); });
  menu.addEventListener('click', (e) => { const k = e.target.dataset.csv; if (k) { menu.hidden = true; doExport(k); } });
  document.addEventListener('click', () => { menu.hidden = true; });

  $('#btnSaveProject').addEventListener('click', saveProjectFile);
  $('#btnOpenProject').addEventListener('click', () => $('#projectFile').click());
  $('#projectFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) openProjectFile(f); });
  $('#btnNewProject').addEventListener('click', async () => {
    if (!confirm('Start a new project? The current records and decisions will be removed from this browser (save the project first if you need it).')) return;
    P = newProject();
    await kv.del('project').catch(() => {});
    ui.filter = 'all';
    ui.page = 1;
    renderAll();
    go('import');
  });
  window.addEventListener('beforeunload', (e) => { if (ui.running) { e.preventDefault(); e.returnValue = ''; } });
}

// ---------------------------------------------------------------- boot
async function boot() {
  P = newProject();
  try {
    const saved = await kv.get('project');
    if (saved?.version === VERSION && Array.isArray(saved.records)) {
      P = { ...newProject(), ...saved, settings: { ...defaultSettings(), uncertainAs: saved.settings?.uncertainAs || 'include' } };
      $('#saveState').textContent = P.records.length ? 'Restored previous session' : '';
    }
  } catch (e) {
    console.warn('Could not restore project', e);
  }
  bind();
  renderAll();
  if (P.records.length) go(Object.keys(P.results).length ? 'screen' : 'criteria');
}

boot();
