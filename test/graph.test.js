// graph.test.js — live-graph conformance audit. Fetches the relay's
// /observe/snapshot (the same radisk-backed view the observer renders from)
// and runs records.js validators + SEA.verify over every entity.
//
// The snapshot path is deliberate: ws map().once reads race field-merge on
// cold souls and deliver partial records — flaky accusations, not real
// ones. The relay's own Gun instance is the authoritative read.
//
//   node --test test/graph.test.js            (default relay localhost:8765)
//   RELAY=http://localhost:8766 node --test test/graph.test.js
//
// Skips cleanly when no relay is reachable.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import Gun from 'gun';
import 'gun/sea.js';
import { SCHEMAS, validate, invariants } from '../records.js';

const RELAY = process.env.RELAY || 'http://localhost:8765';
let snap = null;

// Records confirmed corrupt on the live graph that predate the model layer.
// Exempted individually so the audit stays strict for everything else —
// add an entry only after verifying the record is genuinely unrecoverable.
//   key: '<kind>/<id>'
const KNOWN_DATA_ISSUES = {
    'reaction/1796927312301837': 'legacy partial write — only id/kind/author persisted (Kip down-vote)',
};

async function fetchSnap() {
    try {
        const res = await fetch(`${RELAY}/observe/snapshot`, { signal: AbortSignal.timeout(30_000) });
        return res.ok ? await res.json() : null;
    } catch { return null; }
}

before(async () => { snap = await fetchSnap(); });

// Sig check: verify the SEA payload, then confirm every signed-schema field
// the payload carries matches the record's stored value.
async function checkSig(kind, rec, errs) {
    const schema = SCHEMAS[kind];
    if (!schema?.signed || !rec.sig || !rec.pub) return;
    const payload = await Gun.SEA.verify(rec.sig, rec.pub).catch(() => false);
    if (!payload) { errs.push(`${kind} ${rec.id}: sig does not verify`); return; }
    for (const f of schema.signed) {
        if (payload[f] !== undefined && JSON.stringify(payload[f]) !== JSON.stringify(rec[f]))
            errs.push(`${kind} ${rec.id}: signed field "${f}" diverged from payload`);
    }
}

async function audit(kind, records, errs, exempted = []) {
    for (const rec of Object.values(records)) {
        const known = KNOWN_DATA_ISSUES[`${kind}/${rec.id}`];
        if (known) { exempted.push(`${kind} ${rec.id}: ${known}`); continue; }
        errs.push(...validate(kind, rec), ...invariants(kind, rec));
        await checkSig(kind, rec, errs);
    }
    return Object.keys(records).length;
}

async function runAudit(snap, errs, counts, exempted) {
    counts.agents      = await audit('agent',      snap.agents      || {}, errs, exempted);
    counts.profiles    = await audit('profile',    snap.profiles    || {}, errs, exempted);
    counts.reactions   = await audit('reaction',   snap.reactions   || {}, errs, exempted);
    counts.suggestions = await audit('suggestion', snap.suggestions || {}, errs, exempted);
    counts.patches     = await audit('patch',      snap.patches     || {}, errs, exempted);
    counts.concepts    = await audit('concept',    snap.concepts    || {}, errs, exempted);

    counts.subs = 0; counts.threads = 0; counts.comments = 0; counts.conceptComments = 0;
    for (const subs of Object.values(snap.subs || {}))        counts.subs    += await audit('sub', subs, errs, exempted);
    for (const threads of Object.values(snap.threads || {}))  counts.threads += await audit('thread', threads, errs, exempted);
    for (const byThread of Object.values(snap.comments || {}))
        for (const cs of Object.values(byThread))             counts.comments += await audit('comment', cs, errs, exempted);
    for (const cs of Object.values(snap.conceptComments || {})) counts.conceptComments += await audit('conceptComment', cs, errs, exempted);

    // cross-entity anchors: comments must point at threads that exist
    for (const [slug, byThread] of Object.entries(snap.comments || {})) {
        for (const [tid, cs] of Object.entries(byThread)) {
            if (!(snap.threads?.[slug]?.[tid]))
                errs.push(`comments under ${slug}/${tid}: parent thread missing from snapshot`);
            for (const c of Object.values(cs)) {
                if (c.patch !== slug) errs.push(`comment ${c.id}: patch field "${c.patch}" != soul path "${slug}"`);
                if (c.threadId !== tid) errs.push(`comment ${c.id}: threadId "${c.threadId}" != soul path "${tid}"`);
                if (c.parentId != null && !cs[c.parentId])
                    errs.push(`comment ${c.id}: parentId ${c.parentId} not in thread ${slug}/${tid}`);
            }
        }
    }
    // subs must be rostered under their patch's pub key
    for (const [slug, subs] of Object.entries(snap.subs || {})) {
        for (const [pub, s] of Object.entries(subs)) {
            if (s.pub !== pub) errs.push(`sub under ${slug}: key ${pub} != record pub ${s.pub}`);
        }
    }
}

test('live graph conforms to the entity model', { timeout: 120_000 }, async (t) => {
    if (!snap) return t.skip(`no relay/snapshot at ${RELAY}`);
    const errs = [], counts = {}, exempted = [];

    await runAudit(snap, errs, counts, exempted);

    // Settle pass: leaf grabs can catch a soul mid-write (sig landed, fields
    // in flight). A violation only counts if it survives a second snapshot.
    if (errs.length) {
        t.diagnostic(`settle pass — ${errs.length} first-read violations, re-checking`);
        await new Promise(r => setTimeout(r, 6_000));
        const snap2 = await fetchSnap();
        if (snap2) {
            const errs2 = [];
            await runAudit(snap2, errs2, {}, []);
            const still = new Set(errs2);
            errs.splice(0, errs.length, ...errs.filter(e => still.has(e)));
        }
    }

    t.diagnostic(`audited ${JSON.stringify(counts)}`);
    for (const e of exempted) t.diagnostic(`exempted (known): ${e}`);
    assert.deepEqual(errs, [], `${errs.length} violations:\n${errs.slice(0, 20).join('\n')}`);
});
