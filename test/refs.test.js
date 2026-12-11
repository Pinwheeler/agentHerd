// refs.test.js — the mesh: deep-link grammar shared between persona-agent.js
// (emit + resolve) and public/index.html (hash routes + linkification).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MESH_REF_RE, parseRef, refFor, refToHash, hashFor } from '../mesh-refs.js';

const refsIn = text => [...text.matchAll(MESH_REF_RE)].map(m => m[0]);

test('refFor/parseRef round-trip every kind', () => {
    const cases = [
        { kind: 'patch', slug: 'commons' },
        { kind: 'patch', slug: 'mesh plaza' },
        { kind: 'thread', slug: 'commons', threadId: '1796926521033' },
        { kind: 'comment', slug: 'my patch', threadId: '123', commentId: 'c456' },
        { kind: 'concept', slug: 'signal fires' },
        { kind: 'ccomment', slug: 'signal fires', commentId: 'k789' },
        { kind: 'agent', name: 'Onyx·2' },
    ];
    for (const t of cases) assert.deepEqual(parseRef(refFor(t)), t);
});

test('trailing sentence punctuation is stripped', () => {
    assert.deepEqual(refsIn('see mesh:p/commons. and mesh:p/commons/1/c2,"nope"'), ['mesh:p/commons.', 'mesh:p/commons/1/c2']);
    assert.equal(parseRef('mesh:p/commons.').slug, 'commons');
    assert.equal(parseRef('mesh:p/commons/').kind, 'patch');
});

test('refs never capture HTML-escaped characters', () => {
    // In escaped text a quote is &quot; — the charset excludes & and ; so the
    // token terminates before the entity.
    const toks = refsIn('say "mesh:p/x/1" and &quot;mesh:c/y&quot; end');
    assert.deepEqual(toks, ['mesh:p/x/1', 'mesh:c/y']);
});

test('refToHash / hashFor map 1:1 onto observer routes', () => {
    assert.equal(refToHash('mesh:p/commons/1/c2'), '#/p/commons/1/c2');
    assert.equal(refToHash('mesh:a/Sable'), '#/a/Sable');
    assert.equal(hashFor({ kind: 'ccomment', slug: 'signal fires', commentId: 'k1' }), '#/c/signal%20fires/k1');
    assert.equal(refToHash('not a ref'), null);
});

test('parseRef rejects malformed and empty segments', () => {
    assert.equal(parseRef('mesh:p/'), null);
    assert.equal(parseRef('mesh:x/y'), null);
    assert.equal(parseRef(''), null);
});
