// Core screening logic: criteria handling, rule-based pre-filters, prompt building, response parsing.

export const DECISIONS = { INCLUDE: 'include', EXCLUDE: 'exclude', UNCERTAIN: 'uncertain' };

/** Split a free-text criteria box into numbered criteria. */
export function parseCriteria(text, prefix) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•]|\(?[0-9]{1,2}[.)]|\(?[a-z][.)]|[IE]\d+[:.)-])\s*/i, '').trim())
    .filter(Boolean)
    .map((t, i) => ({ id: `${prefix}${i + 1}`, text: t }));
}

export function normalizeTitle(t) {
  return String(t || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Deterministic pre-screening. Returns Map<key, {decision, criterion, reason, source}> for records
 * decided without the LLM.
 */
export function prefilter(records, rules = {}) {
  const out = new Map();
  const seenDoi = new Map();
  const seenId = new Map();
  const seenTitle = new Map();
  const titleKw = (rules.excludeTitleKeywords || []).map((k) => k.trim().toLowerCase()).filter(Boolean);
  const exactTitles = (rules.excludeExactTitles || []).map((k) => normalizeTitle(k)).filter(Boolean);
  for (const r of records) {
    const set = (criterion, reason) => out.set(r.key, { decision: DECISIONS.EXCLUDE, criterion, reason, source: 'rule' });
    if (rules.removeDuplicates !== false) {
      const doi = r.doi.toLowerCase();
      const nt = normalizeTitle(r.title);
      // Title match also needs same year + first-author surname: letters often reuse the original article's title
      const fa = normalizeTitle(String(r.authors || '').split(/[,;]/)[0]).split(' ')[0] || '';
      const tkey = `${nt}|${r.year}|${fa}`;
      const dupOf = (doi && seenDoi.get(doi)) || (r.pmid && seenId.get(r.pmid)) || (nt.length > 20 && seenTitle.get(tkey));
      if (dupOf) { set('DUP', `Duplicate of record ${dupOf}`); continue; }
      if (doi) seenDoi.set(doi, r.id);
      if (r.pmid) seenId.set(r.pmid, r.id);
      if (nt.length > 20) seenTitle.set(tkey, r.id);
    }
    if (!r.title && !r.abstract) { set('NODATA', 'No title or abstract available'); continue; }
    const y = Number(r.year);
    if (rules.yearFrom && y && y < Number(rules.yearFrom)) { set('YEAR', `Published ${y}, before ${rules.yearFrom}`); continue; }
    if (rules.yearTo && y && y > Number(rules.yearTo)) { set('YEAR', `Published ${y}, after ${rules.yearTo}`); continue; }
    const nt = normalizeTitle(r.title);
    if (exactTitles.includes(nt)) { set('PUBTYPE', `Non-research item ("${r.title}")`); continue; }
    const badType = (rules.excludeTypes || []).find((t) => r.type.toLowerCase().split(/;\s*/).includes(t.toLowerCase()));
    if (badType && !/journal article|clinical trial|randomized|observational|comparative study/i.test(r.type.replace(new RegExp(badType, 'i'), ''))) {
      set('PUBTYPE', `Publication type: ${badType}`); continue;
    }
    const tl = `${r.title} ${r.type}`.toLowerCase();
    const kw = titleKw.find((k) => tl.includes(k));
    if (kw) { set('KEYWORD', `Title/type contains excluded term "${kw}"`); continue; }
  }
  return out;
}

export const RULE_LABELS = {
  DUP: 'Duplicate record',
  NODATA: 'No title/abstract',
  YEAR: 'Outside publication date range',
  PUBTYPE: 'Non-research publication (letter/reply/erratum)',
  KEYWORD: 'Excluded keyword in title',
  ERROR: 'Screening failed (needs manual review)',
};

const SYSTEM_PROMPT = `You are an experienced systematic reviewer performing TITLE AND ABSTRACT SCREENING for a systematic review and meta-analysis.
You apply the reviewers' eligibility criteria strictly and consistently, exactly as written. You never summarise studies.

Decision rules:
1. "exclude" ONLY when the title/abstract gives clear evidence that at least one exclusion criterion applies, or that at least one inclusion criterion is clearly NOT met.
2. "include" when the record appears to meet all inclusion criteria and no exclusion criterion applies.
3. "uncertain" when the available text is insufficient to decide (e.g. title only, vague abstract) but the record could plausibly be eligible. At this stage it is worse to wrongly exclude an eligible study than to wrongly include one.
4. For "exclude", set "criterion" to the single most decisive criterion id: an exclusion id (E1, E2, ...) or the unmet inclusion id (I1, I2, ...). For include/uncertain set "criterion" to "".
5. "reason": max 15 words, stating why, tied to the criterion. Do not describe the study beyond that.
6. Judge every record independently. Do not invent information not in the text.

Respond with ONLY valid JSON, no markdown, in exactly this shape:
{"results":[{"id":"<record id>","decision":"include|exclude|uncertain","criterion":"<id or empty>","reason":"<short reason>"}]}`;

export function buildMessages({ question, inclusion, exclusion, notes }, batch, { maxAbstractChars = 3000 } = {}) {
  const crit = [
    question ? `REVIEW QUESTION / TOPIC:\n${question.trim()}` : '',
    `INCLUSION CRITERIA (all must be met):\n${inclusion.map((c) => `${c.id}: ${c.text}`).join('\n') || '(none given)'}`,
    `EXCLUSION CRITERIA (any one excludes):\n${exclusion.map((c) => `${c.id}: ${c.text}`).join('\n') || '(none given)'}`,
    notes ? `ADDITIONAL SCREENING GUIDANCE:\n${notes.trim()}` : '',
  ].filter(Boolean).join('\n\n');
  const recs = batch.map((r) => {
    const parts = [`[id: ${r.key}]`, `Title: ${r.title || '(no title)'}`];
    if (r.year) parts.push(`Year: ${r.year}`);
    if (r.type) parts.push(`Publication type: ${r.type}`);
    if (r.journal) parts.push(`Journal: ${r.journal}`);
    if (r.keywords) parts.push(`Keywords: ${r.keywords.slice(0, 400)}`);
    const ab = (r.abstract || '').replace(/\s+/g, ' ').trim();
    parts.push(`Abstract: ${ab ? (ab.length > maxAbstractChars ? `${ab.slice(0, maxAbstractChars)}…` : ab) : '(not available — decide from title; use "uncertain" if it could plausibly be eligible)'}`);
    return parts.join('\n');
  }).join('\n\n---\n\n');
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: `${crit}\n\nSCREEN THE FOLLOWING ${batch.length} RECORD(S). Return one result per id, using the ids exactly as given.\n\n${recs}` },
  ];
}

/** Extract and validate the model's JSON. Returns Map<key, result>; missing ids are omitted. */
export function parseModelOutput(text, batch, criteriaIds) {
  const out = new Map();
  if (!text) return out;
  let s = String(text).replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(?:json)?/gi, '').trim();
  let data = null;
  const tryParse = (str) => { try { return JSON.parse(str); } catch { return null; } };
  data = tryParse(s);
  if (!data) {
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a >= 0 && b > a) data = tryParse(s.slice(a, b + 1));
  }
  if (!data) {
    const a = s.indexOf('[');
    const b = s.lastIndexOf(']');
    if (a >= 0 && b > a) data = tryParse(s.slice(a, b + 1));
  }
  if (!data) {
    // Salvage individual objects from a truncated response
    const objs = [...s.matchAll(/\{[^{}]*"id"\s*:\s*"[^"]+"[^{}]*\}/g)].map((m) => tryParse(m[0])).filter(Boolean);
    if (objs.length) data = objs;
  }
  if (!data) return out;
  const list = Array.isArray(data) ? data : Array.isArray(data.results) ? data.results : Array.isArray(data.decisions) ? data.decisions : [data];
  const keys = new Set(batch.map((r) => r.key));
  const valid = new Set(criteriaIds);
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    let id = String(item.id ?? item.key ?? '').trim().replace(/^\[?id:\s*/i, '').replace(/\]$/, '');
    if (!keys.has(id) && batch.length === 1) id = batch[0].key;
    if (!keys.has(id)) continue;
    let decision = String(item.decision || '').toLowerCase().trim();
    if (/^incl/.test(decision)) decision = DECISIONS.INCLUDE;
    else if (/^excl/.test(decision)) decision = DECISIONS.EXCLUDE;
    else if (/^(uncert|maybe|unclear|unsure)/.test(decision)) decision = DECISIONS.UNCERTAIN;
    else continue;
    let criterion = String(item.criterion || item.criteria || '').toUpperCase().match(/[IE]\d+/)?.[0] || '';
    if (criterion && !valid.has(criterion)) criterion = '';
    if (decision === DECISIONS.EXCLUDE && !criterion) {
      // An exclusion with no valid criterion is not traceable: route to manual review
      decision = DECISIONS.UNCERTAIN;
    }
    if (decision !== DECISIONS.EXCLUDE) criterion = '';
    const reason = String(item.reason || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    out.set(id, { decision, criterion, reason, source: 'ai' });
  }
  return out;
}

export function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** Human-readable exclusion reason for exports. */
export function reasonLabel(result, criteria) {
  if (!result) return '';
  const c = result.criterion;
  if (!c) return result.reason || '';
  if (RULE_LABELS[c]) return RULE_LABELS[c];
  const all = [...criteria.inclusion, ...criteria.exclusion];
  const found = all.find((x) => x.id === c);
  if (!found) return c;
  return c.startsWith('I') ? `${c} not met: ${found.text}` : `${c}: ${found.text}`;
}

/** Result after applying any manual reviewer override. */
export function effective(result) {
  if (!result) return null;
  if (!result.override) return result;
  return {
    ...result,
    decision: result.override,
    criterion: result.override === DECISIONS.EXCLUDE ? result.overrideCriterion || result.criterion || '' : '',
    reason: result.overrideNote || (result.override === result.decision && (result.override !== DECISIONS.EXCLUDE || (result.overrideCriterion || '') === result.criterion) ? result.reason : 'Manual reviewer decision'),
  };
}

export function finalDecision(result, uncertainAs) {
  const e = effective(result);
  if (!e) return null;
  if (e.decision === DECISIONS.UNCERTAIN && uncertainAs !== 'separate') return uncertainAs;
  return e.decision;
}

export function summarize(records, results, criteria, uncertainAs) {
  const s = { total: records.length, screened: 0, include: 0, exclude: 0, uncertain: 0, pending: 0, byReason: {} };
  for (const r of records) {
    const res = results[r.key];
    if (!res) { s.pending++; continue; }
    s.screened++;
    const d = finalDecision(res, uncertainAs);
    s[d]++;
    if (d === DECISIONS.EXCLUDE) {
      const e = effective(res);
      const lab = (e.decision === DECISIONS.EXCLUDE ? reasonLabel(e, criteria) : 'Uncertain (no full-text decision)') || 'Other';
      s.byReason[lab] = (s.byReason[lab] || 0) + 1;
    }
  }
  return s;
}
