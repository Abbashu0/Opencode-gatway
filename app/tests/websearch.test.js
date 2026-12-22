'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { search, parseExa, filterDomains, formatResults } = require('../lib/websearch');

const sample = 'Title: Node.js 24\nURL: https://nodejs.org/en/blog/release/v24.0.0\nPublished: 2025-05-06T00:00:00.000Z\nAuthor: N/A\nHighlights:\nWe are excited to announce Node.js 24.\n\n---\n\nTitle: Releases\nURL: https://nodejs.org/en/about/previous-releases\nPublished: N/A\nHighlights:\nRelease schedule.\n\n---\n\nTitle: Other\nURL: https://example.com/a\nHighlights:\nx';

test('Exa text is parsed into title, url, date and snippet', () => {
  const r = parseExa(sample);
  assert.equal(r.length, 3);
  assert.deepEqual(r[0], { title: 'Node.js 24', url: 'https://nodejs.org/en/blog/release/v24.0.0', published: '2025-05-06', snippet: 'We are excited to announce Node.js 24.' });
  assert.equal(r[1].published, null);
});

test('allowed and blocked domains filter results, subdomains included', () => {
  const r = parseExa(sample);
  assert.equal(filterDomains(r, ['nodejs.org']).length, 2);
  assert.equal(filterDomains(r, null, ['nodejs.org']).length, 1);
  assert.equal(filterDomains([{ url: 'https://www.nodejs.org/x' }], ['nodejs.org']).length, 1);
});

test('search reads the SSE answer and formats markdown links', async () => {
  const fetchImpl = async () => new Response('event: message\ndata: ' + JSON.stringify({ result: { content: [{ type: 'text', text: sample }] } }) + '\n\n', { status: 200 });
  const r = await search('node 24', { fetchImpl, limit: 2 });
  assert.equal(r.length, 2);
  const text = formatResults('node 24', r);
  assert.match(text, /\[Node\.js 24\]\(https:\/\/nodejs\.org\/en\/blog\/release\/v24\.0\.0\) \(2025-05-06\)/);
  assert.match(formatResults('q', []), /No web results/);
});

test('search reports service errors instead of returning empty results', async () => {
  await assert.rejects(search('x y', { fetchImpl: async () => new Response('no', { status: 503 }) }), /HTTP 503/);
  await assert.rejects(search('x y', { fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 200 }) }), /rate limited/);
});
