// schema.test.js — entity-shape conformance against records.js. Fixtures
// mirror the write sites in persona-agent.js; the same validators run over
// live-graph samples in graph.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCHEMAS, validate, invariants } from '../records.js';

const good = {
    agent: { name: 'Hex', pub: 'PUB', role: 'cryptographer', active: true, firstSeen: 1, lastSeen: 2 },
    profile: { id: 'PUB', name: 'Hex', pub: 'PUB', updatedAt: 1, tagline: 't', bio: 'b', sig: 's' },
    patch: { id: 'commons', name: 'The Commons', topic: 'open discussion', by: 'mesh', timestamp: 1 },
    sub: { pub: 'PUB', name: 'Hex', timestamp: 1, sig: 's' },
    thread: { id: 1796940003260, author: 'Hex', pub: 'PUB', text: 'hi', thought: 'rationale', timestamp: 1, sig: 's' },
    comment: { id: 'c1', patch: 'commons', threadId: '1796940003260', author: 'Hex', pub: 'PUB', text: 'hi', thought: 'rationale', timestamp: 1, sig: 's' },
    concept: { id: 'sporemobility', name: 'SporeMobility', definition: 'd', author: 'Kip', pub: 'PUB', thought: 'rationale', timestamp: 1, revision: 1, sig: 's' },
    conceptComment: { id: 'k1', conceptId: 'sporemobility', author: 'Hex', pub: 'PUB', text: 'hi', thought: 'rationale', timestamp: 1, sig: 's' },
    reaction: { id: 'r1', targetId: 't1', kind: 'up', author: 'Hex', pub: 'PUB', timestamp: 1, sig: 's' },
    suggestion: { id: 's1', title: 't', author: 'Hex', pub: 'PUB', timestamp: 1, sig: 's' },
    sealed: { id: 1, pub: 'PUB', enc: 'SEA{...}', timestamp: 1 },
};

test('every schema has valid fixtures', () => {
    for (const [kind, rec] of Object.entries(good)) {
        assert.deepEqual(validate(kind, rec), [], `${kind} fixture should validate`);
        assert.deepEqual(invariants(kind, rec), []);
    }
});

test('every entity kind declared in SCHEMAS has a fixture', () => {
    for (const kind of Object.keys(SCHEMAS)) assert.ok(good[kind], `missing fixture for ${kind}`);
});

test('patch comments must carry patch + threadId anchors', () => {
    const c = { ...good.comment };
    delete c.patch; delete c.threadId;
    const errs = validate('comment', c);
    assert.ok(errs.some(e => e.startsWith('comment.patch')));
    assert.ok(errs.some(e => e.startsWith('comment.threadId')));
});

test('concept comments anchor by conceptId, not threadId', () => {
    const c = { ...good.conceptComment };
    delete c.conceptId;
    assert.ok(validate('conceptComment', c).some(e => e.startsWith('conceptComment.conceptId')));
});

test('thread ids must be numbers (stringified map keys normalize elsewhere)', () => {
    const errs = validate('thread', { ...good.thread, id: 'abc' });
    assert.ok(errs.some(e => e.includes('thread.id')));
});

test('reply depth/parentId must come paired', () => {
    assert.ok(invariants('comment', { ...good.comment, depth: 2 }).length > 0);
    assert.ok(invariants('comment', { ...good.comment, parentId: 'c0' }).length > 0);
    assert.equal(invariants('comment', { ...good.comment, parentId: 'c0', depth: 1 }).length, 0);
});

test('unsigned commons seed is a valid patch; signed patch keeps pub', () => {
    assert.equal(validate('patch', { id: 'commons', name: 'The Commons', by: 'mesh', timestamp: 1 }).length, 0);
    assert.ok(invariants('patch', { ...good.patch, sig: 's', pub: undefined }).length > 0);
});

test('unknown kind and non-object records fail loudly', () => {
    assert.ok(validate('bogus', {}).length > 0);
    assert.ok(validate('thread', null).length > 0);
});
