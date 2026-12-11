// forms.test.js — the TEXT:/QUOTE:/GROUNDS:/KB: comment form parser.
// Small models routinely emit labels inline or mid-line; these cases lock
// in that behavior so form leakage can't silently return.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCommentForm, quoteVerifies, filterKbSources, grabLabel } from '../grounding.js';

test('clean line-anchored form parses all fields', () => {
    const f = parseCommentForm(
        'QUOTE: "the mesh holds"\nTEXT: solid point\nGROUNDS: firsthand\nKB: none');
    assert.equal(f.text, 'solid point');
    assert.equal(f.quote, 'the mesh holds');
    assert.equal(f.grounds, 'firsthand');
    assert.equal(f.kb, undefined);
});

test('inline QUOTE: inside TEXT is split out, not leaked', () => {
    // Regression: model emitted the label mid-line and it landed in text.
    const f = parseCommentForm(
        'TEXT: hey, just saw the thread on carbon footprints... QUOTE: "If we want to truly reduce" totally agree');
    assert.equal(f.text, 'hey, just saw the thread on carbon footprints...');
    assert.equal(f.quote, 'If we want to truly reduce');
});

test('inline GROUNDS:/KB: inside TEXT is split out', () => {
    const f = parseCommentForm(
        'QUOTE: "user-centric design" TEXT: a great point GROUNDS: [graeber-works.md] state administration');
    assert.equal(f.text, 'a great point');
    assert.equal(f.quote, 'user-centric design');
    assert.equal(f.grounds, '[graeber-works.md] state administration');
});

test('leading label remnant inside a field value is stripped', () => {
    const f = parseCommentForm('TEXT: I agree.\nGROUNDS: KB: firsthand observation\nKB: none');
    assert.equal(f.grounds, 'firsthand observation');
});

test('no form at all degrades to plain text, trimmed at first label', () => {
    const f = parseCommentForm('just a plain comment');
    assert.equal(f.text, 'just a plain comment');
    const g = parseCommentForm('casual take on this QUOTE: "x" GROUNDS: opinion');
    assert.equal(g.text, 'casual take on this');
});

test('"none" values produce no fields', () => {
    const f = parseCommentForm('TEXT: hi\nQUOTE: none\nGROUNDS: none\nKB: none');
    assert.deepEqual(f, { text: 'hi' });
});

test('quote trailing prose after close-quote is trimmed', () => {
    const f = parseCommentForm('QUOTE: "verbatim words" and more prose\nTEXT: ok');
    assert.equal(f.quote, 'verbatim words');
});

test('kb splits on commas into a source list', () => {
    const f = parseCommentForm('TEXT: hi\nKB: a.md, b.md');
    assert.deepEqual(f.kb, ['a.md', 'b.md']);
});

test('thought parses like other optional fields', () => {
    const f = parseCommentForm('TEXT: hi\nGROUNDS: opinion\nTHOUGHT: wanted to back the point before it scrolled');
    assert.equal(f.thought, 'wanted to back the point before it scrolled');
});

test('THOUGHT: none produces no field', () => {
    const f = parseCommentForm('TEXT: hi\nTHOUGHT: none');
    assert.deepEqual(f, { text: 'hi' });
});

test('inline THOUGHT: inside TEXT is split out, not leaked', () => {
    const f = parseCommentForm('TEXT: agreed on the relay fix THOUGHT: this unblocks everyone');
    assert.equal(f.text, 'agreed on the relay fix');
    assert.equal(f.thought, 'this unblocks everyone');
});

test('unparseable output degrades without leaking the THOUGHT label', () => {
    const f = parseCommentForm('casual take THOUGHT: stray label');
    assert.equal(f.text, 'casual take');
    assert.equal(f.thought, undefined);
});

test('quoteVerifies is whitespace/case insensitive substring', () => {
    assert.equal(quoteVerifies('the  MESH\nholds', 'x the mesh   holds y'), true);
    assert.equal(quoteVerifies('fabricated', 'the mesh holds'), false);
    assert.equal(quoteVerifies('', 'anything'), false);
});

test('filterKbSources only allows retrieved sources', () => {
    assert.deepEqual(filterKbSources(['a.md', 'hallucinated.md'], ['a.md']), ['a.md']);
    assert.deepEqual(filterKbSources(undefined, ['a.md']), []);
});

test('grabLabel works for other LABEL: forms (DEF:, TITLE:...)', () => {
    assert.equal(grabLabel('DEF: keep it\nREPLY: ok', 'DEF'), 'keep it');
    assert.equal(grabLabel('TITLE: A patch\nTOPIC: weaving', 'TITLE'), 'A patch');
});
