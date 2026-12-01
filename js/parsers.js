// Import parsers: CSV/TSV, RIS, PubMed MEDLINE (.nbib/.txt), XLSX. No external dependencies.
import { readZip } from './zip.js';

/** RFC 4180 CSV parser with quoted fields, embedded newlines and auto delimiter detection. */
export function parseCSV(text, delimiter) {
  text = text.replace(/^﻿/, '');
  if (!delimiter) delimiter = detectDelimiter(text);
  const rows = [];
  let row = [];
  let field = '';
  let i = 0;
  let inQuotes = false;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"' && field === '') { inQuotes = true; i++; continue; }
    if (ch === delimiter) { row.push(field); field = ''; i++; continue; }
    if (ch === '\r') { i++; continue; }
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; continue; }
    field += ch; i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

function detectDelimiter(text) {
  const firstLine = text.slice(0, 5000).split('\n')[0] || '';
  const counts = { ',': 0, '\t': 0, ';': 0 };
  let q = false;
  for (const ch of firstLine) {
    if (ch === '"') q = !q;
    else if (!q && ch in counts) counts[ch]++;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0][1] > 0
    ? Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0]
    : ',';
}

export function rowsToObjects(rows) {
  if (!rows.length) return { headers: [], items: [] };
  const headers = dedupeHeaders(rows[0].map((h) => String(h ?? '').trim()));
  const items = rows.slice(1).map((r) => {
    const o = {};
    headers.forEach((h, idx) => { o[h] = r[idx] == null ? '' : String(r[idx]); });
    return o;
  });
  return { headers, items };
}

function dedupeHeaders(headers) {
  const seen = {};
  return headers.map((h, i) => {
    let name = h || `Column ${i + 1}`;
    if (seen[name]) name = `${name} (${++seen[name]})`;
    else seen[name] = 1;
    return name;
  });
}

/** RIS parser (EndNote, Zotero, Mendeley, Scopus, Web of Science exports). */
export function parseRIS(text) {
  const items = [];
  let cur = null;
  let lastTag = null;
  for (const rawLine of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const m = rawLine.match(/^([A-Z][A-Z0-9])\s{1,2}-\s?(.*)$/);
    if (m) {
      const [, tag, val] = m;
      if (tag === 'TY') { cur = { TY: val.trim() }; lastTag = tag; continue; }
      if (tag === 'ER') { if (cur) items.push(cur); cur = null; lastTag = null; continue; }
      if (!cur) cur = {};
      cur[tag] = cur[tag] ? `${cur[tag]}; ${val.trim()}` : val.trim();
      lastTag = tag;
    } else if (cur && lastTag && rawLine.trim()) {
      cur[lastTag] += ` ${rawLine.trim()}`;
    }
  }
  if (cur && Object.keys(cur).length > 1) items.push(cur);
  const headers = ['ID', 'Title', 'Abstract', 'Authors', 'Year', 'Journal', 'DOI', 'Keywords', 'Type'];
  const objs = items.map((r, i) => ({
    ID: r.AN || r.ID || r.U1 || String(i + 1),
    Title: r.TI || r.T1 || r.CT || r.BT || '',
    Abstract: r.AB || r.N2 || '',
    Authors: r.AU || r.A1 || '',
    Year: ((r.PY || r.Y1 || r.DA || '').match(/\d{4}/) || [''])[0],
    Journal: r.JO || r.T2 || r.JF || r.JA || '',
    DOI: (r.DO || '').replace(/^https?:\/\/(dx\.)?doi\.org\//i, ''),
    Keywords: r.KW || '',
    Type: r.TY || '',
  }));
  return { headers, items: objs };
}

/** PubMed MEDLINE/.nbib parser. */
export function parseMedline(text) {
  const recs = [];
  let cur = null;
  let lastTag = null;
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const m = line.match(/^([A-Z]{2,4})\s*- (.*)$/);
    if (m) {
      const [, tag, val] = m;
      if (tag === 'PMID') { if (cur) recs.push(cur); cur = {}; }
      if (!cur) cur = {};
      (cur[tag] ||= []).push(val);
      lastTag = tag;
    } else if (cur && lastTag && /^\s{6}/.test(line)) {
      const arr = cur[lastTag];
      arr[arr.length - 1] += ` ${line.trim()}`;
    }
  }
  if (cur) recs.push(cur);
  const headers = ['PMID', 'Title', 'Abstract', 'Authors', 'Year', 'Journal', 'DOI', 'Keywords', 'Type'];
  const items = recs.map((r) => ({
    PMID: (r.PMID || [''])[0],
    Title: (r.TI || [''])[0],
    Abstract: (r.AB || []).join(' '),
    Authors: (r.AU || []).join(', '),
    Year: (((r.DP || [''])[0]).match(/\d{4}/) || [''])[0],
    Journal: (r.JT || r.TA || [''])[0],
    DOI: ((r.LID || []).concat(r.AID || []).find((x) => /\[doi\]/.test(x)) || '').replace(/\s*\[doi\]/, ''),
    Keywords: (r.MH || []).concat(r.OT || []).join('; '),
    Type: (r.PT || []).join('; '),
  }));
  return { headers, items };
}

const XML_ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function decodeXml(s) {
  return s.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (_, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return XML_ENT[e];
  });
}

function colIndex(ref) {
  const letters = ref.match(/^[A-Z]+/)[0];
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Read first worksheet of an .xlsx file into rows. */
export async function parseXLSX(buffer) {
  const files = await readZip(buffer);
  const dec = new TextDecoder();
  const get = (name) => (files.has(name) ? dec.decode(files.get(name)) : null);

  const shared = [];
  const ss = get('xl/sharedStrings.xml');
  if (ss) {
    for (const si of ss.match(/<si>[\s\S]*?<\/si>/g) || []) {
      const clean = si.replace(/<rPh[\s\S]*?<\/rPh>/g, ''); // drop phonetic runs
      const parts = [...clean.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => m[1]);
      shared.push(decodeXml(parts.join('')));
    }
  }

  let sheetPath = 'xl/worksheets/sheet1.xml';
  const wb = get('xl/workbook.xml');
  const rels = get('xl/_rels/workbook.xml.rels');
  if (wb && rels) {
    const first = wb.match(/<sheet\b[^>]*r:id="([^"]+)"/);
    if (first) {
      const rel = [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => m[0]).find((r) => r.includes(`Id="${first[1]}"`));
      const target = rel && rel.match(/Target="([^"]+)"/);
      if (target) sheetPath = target[1].startsWith('/') ? target[1].slice(1) : `xl/${target[1].replace(/^\.\//, '')}`;
    }
  }
  const sheet = get(sheetPath);
  if (!sheet) throw new Error('Could not find a worksheet in this .xlsx file.');

  const rows = [];
  for (const rowM of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const c of rowM[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1];
      const body = c[2] || '';
      const ref = (attrs.match(/\br="([A-Z]+\d+)"/) || [])[1];
      const type = (attrs.match(/\bt="([^"]+)"/) || [])[1];
      let val = '';
      if (type === 'inlineStr') {
        val = decodeXml([...body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(''));
      } else {
        const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        if (v != null) val = type === 's' ? shared[Number(v)] ?? '' : decodeXml(v);
      }
      const idx = ref ? colIndex(ref) : row.length;
      row[idx] = val;
    }
    for (let i = 0; i < row.length; i++) if (row[i] == null) row[i] = '';
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

/** Parse any supported file into {headers, items}. */
export async function parseFile(name, buffer) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.xlsx')) return rowsToObjects(await parseXLSX(buffer));
  if (lower.endsWith('.xls')) throw new Error('Legacy .xls is not supported. Please save as .xlsx or .csv.');
  const text = new TextDecoder('utf-8').decode(buffer);
  if (lower.endsWith('.ris') || /^\s*TY\s{1,2}-/m.test(text.slice(0, 2000))) return parseRIS(text);
  if (lower.endsWith('.nbib') || /^PMID-\s*\d+/m.test(text.slice(0, 2000))) return parseMedline(text);
  if (lower.endsWith('.tsv') || lower.endsWith('.tab')) return rowsToObjects(parseCSV(text, '\t'));
  return rowsToObjects(parseCSV(text));
}

const FIELD_PATTERNS = {
  id: [/^pmid$/i, /^(record|study|ref(erence)?|covidence|rayyan)[ _]?(id|#|no\.?|number)$/i, /^key$/i, /^id$/i, /^accession/i, /^eid$/i, /^ut\b/i],
  title: [/^(article |document |study )?title$/i, /^ti$/i, /^primary title$/i],
  abstract: [/^abstract$/i, /^ab$/i, /^abstract note$/i, /^summary$/i],
  year: [/^(publication |pub\.? )?year$/i, /^py$/i, /^date$/i, /^publication date$/i],
  doi: [/^doi$/i, /^do$/i],
  authors: [/^authors?$/i, /^au$/i, /^author full names$/i],
  journal: [/^journal(\/book)?$/i, /^source( title)?$/i, /^publication title$/i, /^so$/i],
  keywords: [/keywords?/i, /^mesh/i, /^mh$/i],
  type: [/^(publication|document|item) type$/i, /^pt$/i, /^type$/i],
};

/** Guess which column holds which field. Returns { field: headerName|'' }. */
export function detectColumns(headers) {
  const map = {};
  const used = new Set();
  for (const [field, pats] of Object.entries(FIELD_PATTERNS)) {
    map[field] = '';
    for (const p of pats) {
      const h = headers.find((x) => !used.has(x) && p.test(x.trim()));
      if (h) { map[field] = h; used.add(h); break; }
    }
  }
  if (!map.title) {
    const h = headers.find((x) => /title/i.test(x) && !used.has(x));
    if (h) map.title = h;
  }
  return map;
}

/** Convert raw items to normalized study records using a column map. */
export function normalizeRecords(items, map) {
  return items.map((it, i) => {
    const g = (f) => (map[f] ? String(it[map[f]] ?? '').trim() : '');
    const id = g('id') || String(i + 1);
    return {
      key: `r${i + 1}`,
      row: i + 1,
      id,
      title: g('title'),
      abstract: g('abstract'),
      year: (g('year').match(/\d{4}/) || [''])[0],
      doi: g('doi').replace(/^https?:\/\/(dx\.)?doi\.org\//i, ''),
      authors: g('authors'),
      journal: g('journal'),
      keywords: g('keywords'),
      type: g('type'),
      pmid: /^\d{1,9}$/.test(id) && /pmid/i.test(map.id || '') ? id : (String(it.PMID || '').match(/^\d+$/) ? it.PMID : ''),
    };
  });
}
