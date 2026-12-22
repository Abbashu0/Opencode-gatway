'use strict';
/*
 * Web search for the Anthropic `web_search_*` server tool (lib/anthropic.js).
 *
 * Uses Exa's public MCP endpoint (https://mcp.exa.ai/mcp, no key), the same
 * search service OpenCode's own websearch tool calls. Results are parsed from
 * Exa's text answer into { title, url, published, snippet } and formatted as
 * markdown links, which is what ZCode's WebSearch tool reads back.
 */
const ENDPOINT = 'https://mcp.exa.ai/mcp';

function parseExa(text) {
  return String(text || '').split(/\n-{3,}\n/).map(chunk => {
    const field = name => (new RegExp('^' + name + ':[ \\t]*(.*)$', 'm').exec(chunk)?.[1] || '').trim();
    const url = field('URL');
    if (!/^https?:\/\//i.test(url)) return null;
    const published = field('Published');
    const body = chunk.split(/^(?:Highlights|Text|Summary):[ \t]*$/m).slice(1).join('\n');
    return {
      title: field('Title') || url,
      url,
      published: published && published !== 'N/A' ? published.slice(0, 10) : null,
      snippet: body.replace(/\s+/g, ' ').trim(),
    };
  }).filter(Boolean);
}

const hostOf = url => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } };
const matches = (host, domain) => { const d = String(domain).toLowerCase().replace(/^\*?\./, ''); return host === d || host.endsWith('.' + d); };

function filterDomains(results, allowed, blocked) {
  const allow = Array.isArray(allowed) ? allowed.filter(d => typeof d === 'string' && d) : [];
  const block = Array.isArray(blocked) ? blocked.filter(d => typeof d === 'string' && d) : [];
  return results.filter(r => {
    const host = hostOf(r.url);
    if (allow.length && !allow.some(d => matches(host, d))) return false;
    return !block.some(d => matches(host, d));
  });
}

async function search(query, { allowedDomains, blockedDomains, limit = 8, signal, timeoutMs = 25000, endpoint = ENDPOINT, fetchImpl = fetch } = {}) {
  const filtered = (allowedDomains?.length || blockedDomains?.length);
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'web_search_exa', arguments: { query, numResults: filtered ? 20 : limit } } }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const raw = await response.text();
  if (!response.ok) throw new Error('the search service answered HTTP ' + response.status);
  let message = null;
  for (const line of raw.split(/\r?\n/)) if (line.startsWith('data:')) { try { message = JSON.parse(line.slice(5)); } catch {} }
  if (!message) { try { message = JSON.parse(raw); } catch {} }
  if (!message) throw new Error('the search service sent an unreadable answer');
  if (message.error) throw new Error(String(message.error.message || 'search failed').slice(0, 200));
  const text = (message.result?.content || []).filter(c => c?.type === 'text').map(c => c.text).join('\n');
  if (message.result?.isError) throw new Error(text.slice(0, 200) || 'search failed');
  return filterDomains(parseExa(text), allowedDomains, blockedDomains).slice(0, limit);
}

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '\u2026' : s);

function formatResults(query, results) {
  if (!results.length) return `No web results were found for "${query}".`;
  const lines = [`Web results for "${query}":`, ''];
  results.forEach((r, i) => {
    const title = String(r.title).replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim() || r.url;
    const url = r.url.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\s/g, '%20');
    lines.push(`${i + 1}. [${title}](${url})${r.published ? ' (' + r.published + ')' : ''}`);
    if (r.snippet) lines.push('   ' + clip(r.snippet, 700));
    lines.push('');
  });
  return lines.join('\n').trim();
}

module.exports = { search, parseExa, filterDomains, formatResults };
