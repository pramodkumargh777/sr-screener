// Export screening results to CSV, XLSX and DOCX. Pure functions that return bytes/strings.
import { createZip } from './zip.js';
import { DECISIONS, effective, finalDecision, reasonLabel, summarize } from './screening.js';

const SOURCE_LABEL = { ai: 'AI', rule: 'Rule', reviewer: 'Reviewer' };
const DECISION_LABEL = { include: 'Included', exclude: 'Excluded', uncertain: 'Uncertain' };

/** Build flat export rows. */
export function buildRows(project) {
  const { records, results, criteria, settings } = project;
  const uncertainAs = settings.uncertainAs || 'include';
  return records.map((r, i) => {
    const res = results[r.key];
    const e = effective(res);
    const final = finalDecision(res, uncertainAs);
    let reason = '';
    let criterion = '';
    if (final === DECISIONS.EXCLUDE) {
      if (e.decision === DECISIONS.UNCERTAIN) { criterion = '—'; reason = 'Insufficient information (uncertain, excluded by setting)'; }
      else { criterion = e.criterion; reason = reasonLabel(e, criteria); }
    }
    return {
      'No.': i + 1,
      'Record ID': r.id,
      Title: r.title,
      Year: r.year,
      DOI: r.doi,
      Decision: final ? DECISION_LABEL[final] : 'Not screened',
      'AI/Rule raw decision': e ? DECISION_LABEL[e.decision] : '',
      'Exclusion criterion': criterion,
      'Exclusion reason': reason,
      'Screening note': e?.reason && e.reason !== reason ? e.reason : '',
      'Decided by': res ? (res.override ? 'Reviewer' : SOURCE_LABEL[res.source] || '') : '',
    };
  });
}

const COLS_INCLUDED = ['No.', 'Record ID', 'Title', 'Year', 'DOI', 'Screening note', 'Decided by'];
const COLS_EXCLUDED = ['No.', 'Record ID', 'Title', 'Year', 'DOI', 'Exclusion criterion', 'Exclusion reason', 'Screening note', 'Decided by'];
const COLS_ALL = ['No.', 'Record ID', 'Title', 'Year', 'DOI', 'Decision', 'Exclusion criterion', 'Exclusion reason', 'Screening note', 'Decided by'];

function csvEscape(v) {
  const s = v == null ? '' : String(v);
  let safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; // neutralise spreadsheet formula injection
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toCSV(rows, cols = COLS_ALL) {
  return `﻿${[cols.map(csvEscape).join(','), ...rows.map((r) => cols.map((c) => csvEscape(r[c])).join(','))].join('\r\n')}\r\n`;
}

const xmlEsc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  // strip characters illegal in XML 1.0
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, ''); // eslint-disable-line no-control-regex

function colLetter(n) {
  let s = '';
  n += 1;
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

const WIDTH = { 'No.': 6, 'Record ID': 14, Title: 80, Year: 7, DOI: 28, Decision: 12, 'Exclusion criterion': 11, 'Exclusion reason': 50, 'Screening note': 50, 'Decided by': 11, Metric: 40, Value: 14, Count: 10, ID: 8, Criterion: 90, Type: 12 };

function sheetXml(cols, rows) {
  const cell = (ref, v, style) => {
    if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${style ? ` s="${style}"` : ''}><v>${v}</v></c>`;
    return `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ''}><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
  };
  const head = `<row r="1">${cols.map((c, i) => cell(`${colLetter(i)}1`, c, 1)).join('')}</row>`;
  const body = rows.map((r, ri) => `<row r="${ri + 2}">${cols.map((c, ci) => cell(`${colLetter(ci)}${ri + 2}`, r[c] ?? '', 2)).join('')}</row>`).join('');
  const last = `${colLetter(cols.length - 1)}${rows.length + 1}`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<cols>${cols.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${WIDTH[c] || 18}" customWidth="1"/>`).join('')}</cols>
<sheetData>${head}${body}</sheetData>
${rows.length ? `<autoFilter ref="A1:${last}"/>` : ''}
</worksheet>`;
}

export function toXLSX(sheets) {
  const names = sheets.map((s) => s.name.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31));
  const files = [
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('\n')}
</Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${xmlEsc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>${sheets.some((s) => s.rows.length) ? `<definedNames>${sheets.map((s, i) => (s.rows.length ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${xmlEsc(names[i])}'!$A$1:$${colLetter(s.cols.length - 1)}$${s.rows.length + 1}</definedName>` : '')).join('')}</definedNames>` : ''}</workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/styles.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F4E79"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border/><border><left style="thin"><color rgb="FFD0D7E2"/></left><right style="thin"><color rgb="FFD0D7E2"/></right><top style="thin"><color rgb="FFD0D7E2"/></top><bottom style="thin"><color rgb="FFD0D7E2"/></bottom></border></borders>
<cellStyleXfs count="1"><xf/></cellStyleXfs>
<cellXfs count="3"><xf/><xf fontId="1" fillId="2" borderId="1" applyFont="1" applyFill="1" applyBorder="1"><alignment vertical="center" wrapText="1"/></xf><xf borderId="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>` },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s.cols, s.rows) })),
  ];
  return createZip(files);
}

function summaryRows(project) {
  const { records, results, criteria, settings } = project;
  const s = summarize(records, results, criteria, settings.uncertainAs || 'include');
  const rows = [
    { Metric: 'Records imported', Value: s.total },
    { Metric: 'Records screened', Value: s.screened },
    { Metric: 'Not yet screened', Value: s.pending },
    { Metric: 'Included (for full-text review)', Value: s.include },
    { Metric: 'Excluded', Value: s.exclude },
  ];
  if ((settings.uncertainAs || 'include') === 'separate') rows.push({ Metric: 'Uncertain (needs reviewer decision)', Value: s.uncertain });
  rows.push({ Metric: '', Value: '' }, { Metric: 'Exclusion reasons', Value: 'Count' });
  for (const [k, v] of Object.entries(s.byReason).sort((a, b) => b[1] - a[1])) rows.push({ Metric: k, Value: v });
  rows.push({ Metric: '', Value: '' },
    { Metric: 'Model', Value: settings.model || '' },
    { Metric: 'Uncertain records treated as', Value: settings.uncertainAs || 'include' },
    { Metric: 'Export date', Value: new Date().toISOString().slice(0, 10) });
  return { rows, stats: s };
}

function split(rows) {
  return {
    included: rows.filter((r) => r.Decision === 'Included'),
    excluded: rows.filter((r) => r.Decision === 'Excluded'),
    uncertain: rows.filter((r) => r.Decision === 'Uncertain'),
  };
}

export function exportXLSX(project) {
  const rows = buildRows(project);
  const { included, excluded, uncertain } = split(rows);
  const criteriaRows = [
    ...project.criteria.inclusion.map((c) => ({ ID: c.id, Type: 'Inclusion', Criterion: c.text })),
    ...project.criteria.exclusion.map((c) => ({ ID: c.id, Type: 'Exclusion', Criterion: c.text })),
  ];
  const sheets = [
    { name: 'Summary', cols: ['Metric', 'Value'], rows: summaryRows(project).rows },
    { name: `Included (${included.length})`, cols: COLS_INCLUDED, rows: included },
    { name: `Excluded (${excluded.length})`, cols: COLS_EXCLUDED, rows: excluded },
  ];
  if (uncertain.length) sheets.push({ name: `Uncertain (${uncertain.length})`, cols: COLS_INCLUDED, rows: uncertain });
  sheets.push({ name: 'Eligibility criteria', cols: ['ID', 'Type', 'Criterion'], rows: criteriaRows });
  return toXLSX(sheets);
}

export function exportCSVs(project) {
  const rows = buildRows(project);
  const { included, excluded, uncertain } = split(rows);
  return {
    all: toCSV(rows, COLS_ALL),
    included: toCSV(included, COLS_INCLUDED),
    excluded: toCSV(excluded, COLS_EXCLUDED),
    uncertain: toCSV(uncertain, COLS_INCLUDED),
  };
}

// ---------- DOCX ----------
const run = (text, { bold, size, color } = {}) => `<w:r><w:rPr>${bold ? '<w:b/>' : ''}${color ? `<w:color w:val="${color}"/>` : ''}${size ? `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>` : ''}</w:rPr><w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r>`;
const para = (content, { style, align, spacingAfter } = {}) => `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${align ? `<w:jc w:val="${align}"/>` : ''}${spacingAfter != null ? `<w:spacing w:after="${spacingAfter}"/>` : ''}</w:pPr>${content}</w:p>`;

function table(cols, rows, widths) {
  const total = widths.reduce((a, b) => a + b, 0);
  const cell = (text, w, head) => `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${head ? '<w:shd w:val="clear" w:color="auto" w:fill="1F4E79"/>' : ''}</w:tcPr>${para(run(String(text ?? ''), { bold: head, size: 18, color: head ? 'FFFFFF' : undefined }), { spacingAfter: 0 })}</w:tc>`;
  const b = '<w:top w:val="single" w:sz="4" w:color="BFC8D6"/><w:left w:val="single" w:sz="4" w:color="BFC8D6"/><w:bottom w:val="single" w:sz="4" w:color="BFC8D6"/><w:right w:val="single" w:sz="4" w:color="BFC8D6"/><w:insideH w:val="single" w:sz="4" w:color="BFC8D6"/><w:insideV w:val="single" w:sz="4" w:color="BFC8D6"/>';
  return `<w:tbl><w:tblPr><w:tblW w:w="${total}" w:type="dxa"/><w:tblBorders>${b}</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="80" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr>
<w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>
<w:tr><w:trPr><w:tblHeader/></w:trPr>${cols.map((c, i) => cell(c, widths[i], true)).join('')}</w:tr>
${rows.map((r) => `<w:tr><w:trPr><w:cantSplit/></w:trPr>${cols.map((c, i) => cell(r[c], widths[i], false)).join('')}</w:tr>`).join('')}</w:tbl>${para('')}`;
}

export function exportDOCX(project) {
  const rows = buildRows(project);
  const { included, excluded, uncertain } = split(rows);
  const { rows: sum, stats } = summaryRows(project);
  const title = project.name || 'Title and abstract screening';
  const reasons = Object.entries(stats.byReason).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ 'Exclusion reason': k, n: v }));
  const W = 9638; // A4 text width at 2 cm margins (twips)
  const body = [
    para(run(title), { style: 'Title' }),
    para(run(`Title and abstract screening report · ${new Date().toISOString().slice(0, 10)} · Model: ${project.settings.model || ''}`, { size: 18, color: '595959' })),
    para(run('Summary'), { style: 'Heading1' }),
    table(['Metric', 'Value'], sum.filter((r) => r.Metric && r.Metric !== 'Exclusion reasons' && !Object.hasOwn(stats.byReason, r.Metric)), [W - 3800, 3800]),
    reasons.length ? para(run('Reasons for exclusion'), { style: 'Heading1' }) : '',
    reasons.length ? table(['Exclusion reason', 'n'], reasons, [W - 1200, 1200]) : '',
    para(run('Eligibility criteria'), { style: 'Heading1' }),
    ...project.criteria.inclusion.map((c) => para(run(`${c.id}  `, { bold: true }) + run(c.text))),
    ...project.criteria.exclusion.map((c) => para(run(`${c.id}  `, { bold: true }) + run(c.text))),
    para(run(`Included studies (n = ${included.length})`), { style: 'Heading1' }),
    table(['No.', 'Record ID', 'Title', 'Year'], included, [700, 1500, W - 700 - 1500 - 800, 800]),
    para(run(`Excluded studies (n = ${excluded.length})`), { style: 'Heading1' }),
    table(['No.', 'Record ID', 'Title', 'Year', 'Exclusion reason'], excluded, [700, 1300, 4038, 700, 2900]),
  ];
  if (uncertain.length) {
    body.push(para(run(`Uncertain — reviewer decision needed (n = ${uncertain.length})`), { style: 'Heading1' }),
      table(['No.', 'Record ID', 'Title', 'Year', 'Screening note'], uncertain, [700, 1300, 4038, 700, 2900]));
  }
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body.join('')}
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-GB"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="80"/></w:pPr><w:rPr><w:b/><w:color w:val="1F4E79"/><w:sz w:val="40"/><w:szCs w:val="40"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:color w:val="1F4E79"/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style>
</w:styles>`;
  return createZip([
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>` },
    { name: 'word/_rels/document.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'word/document.xml', data: document },
    { name: 'word/styles.xml', data: styles },
  ]);
}
