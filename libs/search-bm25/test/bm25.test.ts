import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildWeightedTermFrequencies, computeBm25Score, tokenizeSearchIndexText } from '../src/index.js';

describe('@neusym/lib-search-bm25', () => {
  it('tokenizes lower-cased Unicode letters and digits, and nothing else', () => {
    assert.deepEqual(tokenizeSearchIndexText('Refund-policy: Çağrı über 42 days!'), ['refund', 'policy', 'çağrı', 'über', '42', 'days']);
    assert.deepEqual(tokenizeSearchIndexText(''), []);
    assert.deepEqual(tokenizeSearchIndexText('  -- ... '), []);
    assert.deepEqual(tokenizeSearchIndexText(undefined as unknown as string), []);
  });

  it('counts a title word twice, in the term frequencies and in the document length', () => {
    const { termFreqs, docLength } = buildWeightedTermFrequencies('Refund policy', 'Refund within 30 days');
    assert.deepEqual(Object.fromEntries(termFreqs), { refund: 3, policy: 2, within: 1, '30': 1, days: 1 });
    assert.equal(docLength, 2 * 2 + 4);
    assert.equal(buildWeightedTermFrequencies(undefined, '').docLength, 0);
  });

  it('scores a matching document above zero, a rarer or more frequent term higher, and no match or no documents at zero', () => {
    const doc = (title: string | undefined, text: string) => buildWeightedTermFrequencies(title, text);
    const corpus = { docCount: 10, avgDocLength: 6 };
    const score = (d: ReturnType<typeof doc>, queryTerms: string[], termDocFreqs: Record<string, number>) =>
      computeBm25Score({
        queryTerms,
        docTermFreqs: d.termFreqs,
        docLength: d.docLength,
        ...corpus,
        termDocFreqs: new Map(Object.entries(termDocFreqs)),
      });

    const body = doc(undefined, 'refund within thirty days of purchase');
    const titled = doc('Refund', 'refund within thirty days of purchase');
    const common = score(body, ['refund'], { refund: 8 });
    const rare = score(body, ['refund'], { refund: 1 });
    assert.ok(common > 0);
    assert.ok(rare > common, 'a term in fewer documents weighs more');
    assert.ok(score(titled, ['refund'], { refund: 8 }) > common, 'a title match weighs more');
    assert.equal(score(body, ['invoice'], { invoice: 3 }), 0);
    assert.equal(score(body, [], { refund: 8 }), 0);
    assert.equal(
      computeBm25Score({ queryTerms: ['refund'], docTermFreqs: body.termFreqs, docLength: body.docLength, docCount: 0, avgDocLength: 0, termDocFreqs: new Map() }),
      0
    );
  });
});
