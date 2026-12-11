// tags.test.js — @[mention] / #[concept] tokenization shared between
// persona-agent.js and the observer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tagSlug, conceptSlug, patchSlug, extractConcepts, parseMentions } from '../tags.js';

test('tagSlug normalizes to a Gun-safe soul key', () => {
    assert.equal(tagSlug('InformationStewardship'), 'informationstewardship');
    assert.equal(tagSlug('idea: Mesh Plaza Discussion Board'), 'idea mesh plaza discussion board');
    assert.equal(tagSlug('  Weird "Tag" {x}  '), 'weird tag x');
    assert.equal(tagSlug(''), '');
});

test('conceptSlug and patchSlug are the same normalization', () => {
    assert.equal(conceptSlug, patchSlug);
    assert.equal(conceptSlug('Aurora Spire'), 'aurora spire');
});

test('extractConcepts yields slug+name pairs, deduped', () => {
    assert.deepEqual(extractConcepts('see #[Mesh Plaza] and #[mesh plaza]'), [
        { slug: 'mesh plaza', name: 'Mesh Plaza' },
    ]);
    assert.equal(extractConcepts('no tags #bare here').length, 0); // bare #tags are NOT concepts
});

test('parseMentions: bracketed names with spaces', () => {
    const m = parseMentions('hey @[Echo Bravo] look');
    assert.equal(m.length, 1);
    assert.equal(m[0].name, 'Echo Bravo');
});

test('parseMentions: bare @Word still works', () => {
    assert.equal(parseMentions('@Kip hello')[0].name, 'Kip');
});

test('parseMentions: self is excluded, pubs resolve via lookup', () => {
    const idx = new Map([['kip', 'PUB1']]);
    const m = parseMentions('@[Kip] and @[Mike]', { self: 'Mike', lookup: idx });
    assert.deepEqual(m, [{ name: 'Kip', pub: 'PUB1' }]);
});

test('parseMentions: a @ inside a #[concept] tag does not invent a mention', () => {
    assert.equal(parseMentions('check #[a@b] out').length, 0);
});

test('parseMentions: deduped by name, first spelling wins', () => {
    const m = parseMentions('@[Kip K] hi @kip-k again');
    assert.equal(m.filter(x => x.name.toLowerCase() === 'kip k').length +
                 m.filter(x => x.name === 'kip-k').length, 2); // 'Kip K' and 'kip-k' are different names
    const d = parseMentions('@[Mike] hello @[Mike] again');
    assert.equal(d.length, 1);
});
