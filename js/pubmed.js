// Fetch missing abstracts, publication types and MeSH terms from PubMed (NCBI E-utilities, free, CORS-enabled).
import { decodeXml } from './parsers.js';

const EFETCH = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi';
const strip = (s) => decodeXml(String(s || '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

export function parsePubmedXml(xml) {
  const out = new Map();
  for (const art of xml.split(/<PubmedArticle>/).slice(1)) {
    const pmid = (art.match(/<PMID[^>]*>(\d+)<\/PMID>/) || [])[1];
    if (!pmid) continue;
    const abstractBlock = (art.match(/<Abstract>([\s\S]*?)<\/Abstract>/) || [])[1] || '';
    const abstract = [...abstractBlock.matchAll(/<AbstractText([^>]*)>([\s\S]*?)<\/AbstractText>/g)]
      .map((m) => {
        const label = (m[1].match(/Label="([^"]+)"/) || [])[1];
        const t = strip(m[2]);
        return label ? `${decodeXml(label)}: ${t}` : t;
      }).join(' ');
    const types = [...art.matchAll(/<PublicationType[^>]*>([\s\S]*?)<\/PublicationType>/g)].map((m) => strip(m[1]));
    const mesh = [...art.matchAll(/<DescriptorName[^>]*>([\s\S]*?)<\/DescriptorName>/g)].map((m) => strip(m[1]));
    const kws = [...art.matchAll(/<Keyword[^>]*>([\s\S]*?)<\/Keyword>/g)].map((m) => strip(m[1]));
    const lang = (art.match(/<Language>([\s\S]*?)<\/Language>/) || [])[1] || '';
    out.set(pmid, { abstract, type: types.join('; '), keywords: [...mesh, ...kws].join('; '), language: lang });
  }
  return out;
}

/**
 * @param {string[]} pmids
 * @param {{apiKey?: string, email?: string, onProgress?: (done:number,total:number)=>void, signal?: AbortSignal}} opts
 */
export async function fetchPubmed(pmids, { apiKey, email, onProgress = () => {}, signal } = {}) {
  const ids = [...new Set(pmids.filter((p) => /^\d+$/.test(p)))];
  const result = new Map();
  const size = 200;
  const delay = apiKey ? 120 : 400; // NCBI: 3 req/s without key, 10 with
  for (let i = 0; i < ids.length; i += size) {
    const batch = ids.slice(i, i + size);
    const body = new URLSearchParams({ db: 'pubmed', id: batch.join(','), retmode: 'xml', tool: 'sr-screener' });
    if (apiKey) body.set('api_key', apiKey);
    if (email) body.set('email', email);
    let xml = null;
    for (let attempt = 0; attempt < 4 && xml == null; attempt++) {
      try {
        const res = await fetch(EFETCH, { method: 'POST', body, signal });
        if (res.ok) xml = await res.text();
        else if (res.status !== 429 && res.status < 500) throw Object.assign(new Error(`PubMed HTTP ${res.status}`), { fatal: true });
      } catch (e) {
        if (signal?.aborted || e.fatal || attempt === 3) throw e;
      }
      if (xml == null) await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
    if (xml == null) throw new Error('PubMed did not respond. Try again later.');
    for (const [k, v] of parsePubmedXml(xml)) result.set(k, v);
    onProgress(Math.min(i + size, ids.length), ids.length);
    await new Promise((r) => setTimeout(r, delay));
  }
  return result;
}
