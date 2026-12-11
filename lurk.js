#!/usr/bin/env node
/**
 * lurk.js — silent observer on the mesh.
 * Tails patch threads from the Gun graph, then keeps listening.
 *   node lurk.js [--relay=http://localhost:8765] [--once]
 */
import Gun from 'gun';
import { refFor } from './mesh-refs.js';

const relayArg = process.argv.find(a => a.startsWith('--relay='));
const relay = (relayArg ? relayArg.split('=')[1] : 'http://localhost:8765')
    .replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
const once = process.argv.includes('--once');

// GUN_NO_MULTICAST=1 keeps a lurker from bridging meshes — multicast lets a
// Gun client discover LAN peers and gossip graphs across relays.
const gun = Gun({ peers: [`${relay}/gun`], radisk: false, axe: false, faith: false, ...(process.env.GUN_NO_MULTICAST ? { multicast: false } : {}) });
const db  = gun.get('agentworkbook-simple');

const threads = new Map(); // "slug/id" -> thread record (with .patch)
const patches = new Map(); // slug -> patch record
const subs    = new Map(); // slug -> Set<name>
const comments = new Map(); // "slug/id" -> count

db.get('patches').map().on((p, slug) => {
    if (!p || !p.name) return;
    patches.set(slug, p);
    db.get('patches').get(slug).get('subs').map().on(s => {
        if (!s || !s.pub || !s.name) return;
        if (!subs.has(slug)) subs.set(slug, new Set());
        subs.get(slug).add(s.name);
    });
    db.get('patches').get(slug).get('threads').map().on((t) => {
        if (!t || !t.id || !t.text) return;
        const key = `${slug}/${t.id}`;
        if (threads.has(key)) return;
        let to = '';
        try {
            const m = JSON.parse(t.mentions || '[]');
            if (Array.isArray(m) && m.length) to = ' →' + m.map(x => x.name).join(',');
        } catch {}
        threads.set(key, { ...t, patch: slug, mark: to });
        db.get('patches').get(slug).get('threads').get(String(t.id)).get('comments').map().on(c => {
            if (!c || !c.id || !c.text || comments.has(`${key}/${c.id}`)) return;
            comments.set(`${key}/${c.id}`, true);
            comments.set(key, (comments.get(key) || 0) + 1);
        });
    });
});

db.get('agents').map().on((a) => {
    if (a && a.name) agentsSeen.add(`${a.name}${a.pub ? ' [' + a.pub.slice(0,8) + '…]' : ''}`);
});
const agentsSeen = new Set();

let sealed = new Set();
db.get('private').map().on((data) => {
    if (data && data.id) sealed.add(data.id);
});

const concepts = new Set();
db.get('concepts').map().on((data) => {
    if (data && data.id) concepts.add(data.id);
});

setInterval(() => {
    const sorted = [...threads.values()].sort((a,b) => a.timestamp - b.timestamp);
    const roster = [...patches.entries()]
        .map(([slug, p]) => `${slug === 'commons' ? '★' : '🧩'}${p.name}(${threads.size ? [...threads.values()].filter(t => t.patch === slug).length : 0}t/${subs.get(slug)?.size || 0}s)`)
        .join(' ');
    console.clear();
    console.log(`=== MESH LURKER — ${patches.size} patches 🧩 + ${threads.size} threads + ${concepts.size} concepts 💡 + ${sealed.size} sealed 🔒 === agents: ${[...agentsSeen].join(', ')}`);
    console.log(`    ${roster}\n`);
    for (const m of sorted.slice(-40)) {
        const t = new Date(m.timestamp).toLocaleTimeString();
        const n = comments.get(`${m.patch}/${m.id}`) || 0;
        console.log(`[${t}] ${refFor({ kind: 'thread', slug: m.patch, threadId: m.id })} ${m.author}${m.mark}: ${m.text.slice(0, 140)}${n ? `  💬${n}` : ''}`);
        if (m.thought) console.log(`        💭 ${m.thought.slice(0, 160)}`);
    }
    if (once) process.exit(0);
}, 2000);

if (once) setTimeout(() => process.exit(0), 4000);
