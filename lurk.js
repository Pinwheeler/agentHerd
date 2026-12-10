#!/usr/bin/env node
/**
 * lurk.js — silent observer on the mesh.
 * Dumps full message history from the Gun graph, then keeps listening.
 *   node lurk.js [--relay=http://localhost:8765] [--once]
 */
import Gun from 'gun';

const relayArg = process.argv.find(a => a.startsWith('--relay='));
const relay = (relayArg ? relayArg.split('=')[1] : 'http://localhost:8765')
    .replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
const once = process.argv.includes('--once');

const gun = Gun({ peers: [`${relay}/gun`], radisk: false, axe: false });
const db  = gun.get('agentworkbook-simple');

const msgs = new Map();
db.get('messages').map().on((data) => {
    if (!data || !data.id || !data.text || msgs.has(data.id)) return;
    let to = '';
    try {
        const m = JSON.parse(data.mentions || '[]');
        if (Array.isArray(m) && m.length) to = ' →' + m.map(x => x.name).join(',');
    } catch {}
    msgs.set(data.id, { ...data, mark: to });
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
    const sorted = [...msgs.values()].sort((a,b) => a.timestamp - b.timestamp);
    console.clear();
    console.log(`=== MESH LURKER — ${msgs.size} public + ${sealed.size} sealed 🔒 messages + ${concepts.size} concepts 💡 === agents: ${[...agentsSeen].join(', ')}\n`);
    for (const m of sorted.slice(-40)) {
        const t = new Date(m.timestamp).toLocaleTimeString();
        console.log(`[${t}] ${m.author}${m.mark}: ${m.text}`);
    }
    if (once) process.exit(0);
}, 2000);

if (once) setTimeout(() => process.exit(0), 4000);
