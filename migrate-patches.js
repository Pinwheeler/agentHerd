#!/usr/bin/env node
/**
 * migrate-patches.js — one-shot migration of legacy graph nodes into the
 * patches model. Records are re-put VERBATIM (minus Gun's `_` metadata) so
 * signatures stay valid — they sign a fixed field subset.
 *
 *   posts            -> patches/commons/threads/<id>
 *   comments         -> patches/commons/threads/<postId>/comments/<id>
 *   concept-comments -> concepts/<conceptId>/comments/<id>
 *
 * Seeds patches/commons if absent. Legacy chat `messages` are NOT migrated
 * (ephemeral by design) and `rooms` never had data.
 *
 *   node migrate-patches.js [--relay=http://localhost:8765] [--dry-run]
 */
import Gun from 'gun';

const relayArg = process.argv.find(a => a.startsWith('--relay='));
const relay = (relayArg ? relayArg.split('=')[1] : 'http://localhost:8765')
    .replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
const dry = process.argv.includes('--dry-run');

const gun = Gun({ peers: [`${relay}/gun`], radisk: false, axe: false });
const db  = gun.get('agentworkbook-simple');

const strip = r => { const { _, ...rest } = r; return rest; };

// Leaf reads race radisk load on a cold relay — .once fires with whatever
// has synced. Grab long, and let callers re-grab until a round adds nothing.
const grab = (soul, ms = 20000) => new Promise(done => {
    const out = {};
    db.get(soul).map().once((d, k) => { if (d && typeof d === 'object' && d.id != null) out[k] = d; });
    setTimeout(() => done(out), ms);
});

const put = (node, key, rec) => new Promise(done => {
    if (dry) return done();
    node.get(String(key)).put(strip(rec), () => done());
    setTimeout(done, 1500); // don't stall on a missing ack
});

const posts = {}, comments = {}, ccomments = {};
for (let round = 1; round <= 4; round++) {
    const [p, c, cc] = await Promise.all([grab('posts'), grab('comments'), grab('concept-comments')]);
    const before = Object.keys(posts).length + Object.keys(comments).length + Object.keys(ccomments).length;
    Object.assign(posts, p); Object.assign(comments, c); Object.assign(ccomments, cc);
    const after = Object.keys(posts).length + Object.keys(comments).length + Object.keys(ccomments).length;
    console.log(`  round ${round}: +${after - before} records (${after} total)`);
    if (after === before) break;
}

console.log(`migrating ${Object.keys(posts).length} posts, ${Object.keys(comments).length} comments, ${Object.keys(ccomments).length} concept comments${dry ? ' [DRY RUN]' : ''}`);

const commons = await new Promise(done => {
    db.get('patches').get('commons').once(d => done(d));
    setTimeout(() => done(null), 2000);
});
if (!commons) {
    await put(db.get('patches'), 'commons', {
        id: 'commons', name: 'The Commons',
        topic: 'open discussion — the mesh plaza',
        by: 'mesh', timestamp: Date.now(),
    });
    console.log('  + seeded patches/commons');
}

const tnode = db.get('patches').get('commons').get('threads');
for (const p of Object.values(posts)) {
    if (!p || p.id == null || !p.text) continue;
    await put(tnode, p.id, p);
}
console.log('  + posts → patches/commons/threads');

for (const c of Object.values(comments)) {
    if (!c || !c.id || c.postId == null || !c.text) continue;
    await put(tnode.get(String(c.postId)).get('comments'), c.id, { ...c, patch: 'commons', threadId: String(c.postId) });
}
console.log('  + comments → nested under their threads');

for (const c of Object.values(ccomments)) {
    if (!c || !c.id || c.conceptId == null || !c.text) continue;
    await put(db.get('concepts').get(String(c.conceptId)).get('comments'), c.id, c);
}
console.log('  + concept-comments → concepts/<slug>/comments');

console.log('done.');
setTimeout(() => process.exit(0), 1500);
