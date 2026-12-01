// Run with: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseCSV, parseRIS, parseMedline, parseXLSX, rowsToObjects, detectColumns, normalizeRecords, parseFile } from '../js/parsers.js';
import { createZip, readZip } from '../js/zip.js';
import { parseCriteria, prefilter, buildMessages, parseModelOutput, summarize, reasonLabel } from '../js/screening.js';
import { exportXLSX, exportDOCX, exportCSVs, toXLSX } from '../js/exporters.js';
import { parsePubmedXml } from '../js/pubmed.js';

const sample = readFileSync(fileURLToPath(new URL('./fixtures/pubmed_sample.csv', import.meta.url)));

test('CSV: quotes, embedded commas/newlines, BOM', () => {
  const rows = parseCSV('﻿a,b,c\n"x, y","he said ""hi""","line1\nline2"\n');
  assert.deepEqual(rows, [['a', 'b', 'c'], ['x, y', 'he said "hi"', 'line1\nline2']]);
});

test('CSV: auto-detects tab and semicolon', () => {
  assert.deepEqual(parseCSV('a\tb\n1\t2'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(parseCSV('a;b\n1;2'), [['a', 'b'], ['1', '2']]);
});

test('PubMed CSV sample imports with correct mapping', async () => {
  const { headers, items } = await parseFile('sample.csv', sample);
  const map = detectColumns(headers);
  assert.equal(map.id, 'PMID');
  assert.equal(map.title, 'Title');
  assert.equal(map.year, 'Publication Year');
  assert.equal(map.doi, 'DOI');
  const recs = normalizeRecords(items, map);
  assert.equal(recs.length, 776);
  assert.equal(recs[0].pmid, '41801209');
  assert.ok(recs.every((r) => r.title));
});

test('RIS parser', () => {
  const { items } = parseRIS('TY  - JOUR\nTI  - A trial\nAB  - Some abstract\n  continued\nPY  - 2020/01/01\nDO  - https://doi.org/10.1/x\nER  - \nTY  - JOUR\nT1  - Second\nER  -\n');
  assert.equal(items.length, 2);
  assert.equal(items[0].Title, 'A trial');
  assert.equal(items[0].Abstract, 'Some abstract continued');
  assert.equal(items[0].Year, '2020');
  assert.equal(items[0].DOI, '10.1/x');
  assert.equal(items[1].Title, 'Second');
});

test('MEDLINE parser', () => {
  const { items } = parseMedline('PMID- 123\nTI  - Title one\n      wrapped\nAB  - Abs\nDP  - 2021 Jan\nPT  - Journal Article\nLID - 10.1/abc [doi]\n\nPMID- 456\nTI  - Two\n');
  assert.equal(items.length, 2);
  assert.equal(items[0].Title, 'Title one wrapped');
  assert.equal(items[0].DOI, '10.1/abc');
  assert.equal(items[0].Year, '2021');
});

test('ZIP round trip and XLSX re-import', async () => {
  const z = createZip([{ name: 'a.txt', data: 'hello' }, { name: 'dir/b.txt', data: 'wörld' }]);
  const m = await readZip(z);
  assert.equal(new TextDecoder().decode(m.get('dir/b.txt')), 'wörld');
  const x = toXLSX([{ name: 'S', cols: ['A', 'B'], rows: [{ A: 'x & <y>', B: 3 }] }]);
  const rows = await parseXLSX(x);
  assert.deepEqual(rows, [['A', 'B'], ['x & <y>', '3']]);
});

test('criteria parsing strips bullets and numbering', () => {
  const c = parseCriteria('1. Adults\n- RCTs\n\n• Humans\nE4: Animals', 'E');
  assert.deepEqual(c.map((x) => x.text), ['Adults', 'RCTs', 'Humans', 'Animals']);
  assert.deepEqual(c.map((x) => x.id), ['E1', 'E2', 'E3', 'E4']);
});

test('prefilter: duplicates, years, non-research titles', async () => {
  const { headers, items } = await parseFile('sample.csv', sample);
  const recs = normalizeRecords(items, detectColumns(headers));
  const out = prefilter(recs, { removeDuplicates: true, yearFrom: 2018, excludeExactTitles: ['in reply'] });
  const reply = recs.find((r) => r.title === 'In Reply');
  assert.equal(out.get(reply.key).criterion, 'PUBTYPE');
  assert.ok([...out.values()].some((v) => v.criterion === 'YEAR'));
  const dupRecs = [{ ...recs[0], key: 'a' }, { ...recs[0], key: 'b', id: 'x' }];
  assert.equal(prefilter(dupRecs, {}).get('b').criterion, 'DUP');
});

test('model output parsing is robust', () => {
  const batch = [{ key: 'r1' }, { key: 'r2' }, { key: 'r3' }];
  const ids = ['I1', 'E1', 'E2'];
  const txt = '```json\n{"results":[{"id":"r1","decision":"Include","criterion":"","reason":"ok"},{"id":"r2","decision":"exclude","criterion":"E2","reason":"animal"},{"id":"r3","decision":"exclude","criterion":"E9","reason":"?"}]}\n```';
  const m = parseModelOutput(txt, batch, ids);
  assert.equal(m.get('r1').decision, 'include');
  assert.equal(m.get('r2').criterion, 'E2');
  assert.equal(m.get('r3').decision, 'uncertain', 'invalid criterion -> manual review');
  const trunc = parseModelOutput('<think>hmm</think>{"results":[{"id":"r1","decision":"exclude","criterion":"I1","reason":"x"},{"id":"r2","deci', batch, ids);
  assert.equal(trunc.get('r1').criterion, 'I1');
  assert.ok(!trunc.has('r2'));
});

test('prompt contains criteria and ids, not raw study details beyond screening fields', () => {
  const msgs = buildMessages({ question: 'Q', inclusion: [{ id: 'I1', text: 'Adults' }], exclusion: [{ id: 'E1', text: 'Animals' }] }, [{ key: 'r1', title: 'T', abstract: 'A'.repeat(5000), year: '2020' }], { maxAbstractChars: 100 });
  assert.match(msgs[1].content, /I1: Adults/);
  assert.match(msgs[1].content, /\[id: r1\]/);
  assert.ok(msgs[1].content.length < 1500);
});

test('exports: xlsx/docx valid zips, csv has reasons, overrides respected', async () => {
  const records = [
    { key: 'r1', row: 1, id: '1', title: 'Inc', year: '2020', doi: '', abstract: '' },
    { key: 'r2', row: 2, id: '2', title: 'Exc', year: '2021', doi: '', abstract: '' },
    { key: 'r3', row: 3, id: '3', title: 'Unc', year: '2022', doi: '', abstract: '' },
    { key: 'r4', row: 4, id: '4', title: '=cmd()', year: '2022', doi: '', abstract: '' },
  ];
  const criteria = { inclusion: [{ id: 'I1', text: 'Humans' }], exclusion: [{ id: 'E1', text: 'Animal studies' }] };
  const results = {
    r1: { decision: 'include', criterion: '', reason: 'fits', source: 'ai' },
    r2: { decision: 'exclude', criterion: 'E1', reason: 'mice', source: 'ai' },
    r3: { decision: 'uncertain', criterion: '', reason: 'title only', source: 'ai' },
    r4: { decision: 'include', criterion: '', reason: '', source: 'ai', override: 'exclude', overrideCriterion: 'I1' },
  };
  const P = { name: 'T', records, results, criteria, settings: { uncertainAs: 'include', model: 'm' } };
  const s = summarize(records, results, criteria, 'include');
  assert.equal(s.include, 2);
  assert.equal(s.exclude, 2);
  assert.equal(reasonLabel(results.r2, criteria), 'E1: Animal studies');
  const csv = exportCSVs(P);
  assert.match(csv.excluded, /E1: Animal studies/);
  assert.match(csv.excluded, /I1 not met: Humans/);
  assert.match(csv.excluded, /'=cmd\(\)/, 'formula injection neutralised');
  assert.match(csv.excluded, /Reviewer/);
  const x = await readZip(exportXLSX(P));
  assert.ok(x.has('xl/worksheets/sheet3.xml'));
  const d = await readZip(exportDOCX(P));
  assert.match(new TextDecoder().decode(d.get('word/document.xml')), /Excluded studies \(n = 2\)/);
});

test('PubMed XML parsing', () => {
  const xml = '<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID Version="1">99</PMID><Article><Abstract><AbstractText Label="BACKGROUND">B &amp; c</AbstractText><AbstractText Label="RESULTS">R <i>x</i></AbstractText></Abstract><PublicationTypeList><PublicationType UI="D1">Journal Article</PublicationType></PublicationTypeList></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>';
  const m = parsePubmedXml(xml);
  assert.equal(m.get('99').abstract, 'BACKGROUND: B & c RESULTS: R x');
  assert.equal(m.get('99').type, 'Journal Article');
});

test('.env parsing and config generation', async () => {
  const { parseEnv, configModule } = await import('../scripts/env.mjs');
  const e = parseEnv('# c\nOPENROUTER_API_KEY="sk-or-v1-abc"\nexport BATCH_SIZE=12 # tuned\nEMPTY=\nOPENROUTER_MODEL=baidu/ernie-5.5-flash-preview:free\n');
  assert.equal(e.OPENROUTER_API_KEY, 'sk-or-v1-abc');
  assert.equal(e.BATCH_SIZE, '12');
  assert.equal(e.OPENROUTER_MODEL, 'baidu/ernie-5.5-flash-preview:free');
  assert.match(configModule({ A: 'x' }), /export default \{\n {2}"A": "x"\n\};/);
});

test('LLM: upstream 429 reports the real wait and provider detail', async () => {
  const { chat } = await import('../js/llm.js');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: 429, message: 'Provider returned error',
    metadata: { provider_name: 'Baidu', raw: '{"error":{"message":"Too many requests"}}' } } }), { status: 429 });
  const ctrl = new AbortController();
  let retry;
  try {
    await assert.rejects(chat({ apiKey: 'k', model: 'm', messages: [], signal: ctrl.signal,
      onRetry: (r) => { retry = r; ctrl.abort(); } }), { name: 'AbortError' });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(retry.error, 'HTTP 429: Provider returned error (Baidu: Too many requests)');
  assert.ok(retry.waitMs >= 15000, `waitMs was ${retry.waitMs}`);
});

test('LLM: non-OpenRouter daily quota (Gemini array-wrapped error) stops without retrying', async () => {
  const { chat, FatalLLMError } = await import('../js/llm.js');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify([{ error: { code: 429, status: 'RESOURCE_EXHAUSTED',
    message: 'Quota exceeded for metric: generate_content_free_tier_requests, limit: 500',
    details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } }]), { status: 429 });
  let retried = false;
  try {
    await assert.rejects(chat({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: 'k', model: 'gemini-x', messages: [],
      onRetry: () => { retried = true; } }), (e) => e instanceof FatalLLMError && /Daily limit reached for gemini-x: Quota exceeded/.test(e.message));
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(retried, false);
});

test('LLM: answer lost to reasoning (finish=length, empty content) retries with a doubled budget', async () => {
  const { chat } = await import('../js/llm.js');
  const realFetch = globalThis.fetch;
  const budgets = [];
  globalThis.fetch = async (_url, init) => {
    budgets.push(JSON.parse(init.body).max_tokens);
    const done = budgets.length > 1;
    return new Response(JSON.stringify({ choices: [{ finish_reason: done ? 'stop' : 'length',
      message: { content: done ? '{"results":[]}' : '', reasoning: 'thinking...' } }] }), { status: 200 });
  };
  try {
    const res = await chat({ apiKey: 'k', model: 'm', messages: [], maxTokens: 4000, onRetry: () => {} });
    assert.equal(res.content, '{"results":[]}');
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(budgets, [4000, 8000]);
});
