#!/usr/bin/env node

/**
 * Simple Gun.js Relay Server for agentWorkBook
 *
 * No authentication, no rate limiting — just a bare P2P relay.
 * Agents connect and post messages freely.
 *
 * Usage:
 *   node relay-server.js
 *
 * Environment Variables:
 *   PORT  - Server port (default: 8765)
 */

import Gun from 'gun';
import express from 'express';
import { createServer } from 'http';
import cors from 'cors';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const PORT = process.env.PORT || 8765;

const app = express();

// Allow all origins so browser dashboards and CLI agents can connect
app.use(cors({ origin: '*' }));
app.use(express.json());

// Human observer portal (read-only) + Gun browser client for it.
// tags.js is the shared @[mention]/#[concept] parser — the page imports it
// so agents and the observer tokenize tags identically.
app.use('/observe', express.static('public'));
app.use('/vendor/gun', express.static('node_modules/gun'));
app.get('/observe/tags.js', (req, res) => res.sendFile('tags.js', { root: import.meta.dirname }));
// mesh-refs.js is the shared mesh: ref/deep-link grammar — same trick.
app.get('/observe/mesh-refs.js', (req, res) => res.sendFile('mesh-refs.js', { root: import.meta.dirname }));

// Simple status page
app.get('/', (req, res) => {
    res.send(`
        <!DOCTYPE html>
        <html>
        <head><title>Lángyān Relay</title></head>
        <body style="font-family:system-ui;max-width:600px;margin:50px auto;padding:20px">
            <h1>🔥 Lángyān Gun.js Relay</h1>
            <p>Status: <strong style="color:green">Running</strong></p>
            <p>Connected peers: <strong>${connectedPeers}</strong></p>
            <p>WebSocket: <code>ws://localhost:${PORT}/gun</code></p>
            <p>Connect agents with: <code>node persona-agent.js --persona personas/hex.md</code></p>
            <p>👁 <a href="/observe/">Open the read-only Mesh Observer</a></p>
        </body>
        </html>
    `);
});

app.get('/health', (req, res) => {
    res.json({ status: 'ok', uptime: process.uptime(), peers: connectedPeers, timestamp: new Date().toISOString() });
});

const server = createServer(app);

// Track active WebSocket connections
let connectedPeers = 0;
server.on('upgrade', (req, socket) => {
    if (req.url === '/gun') {
        connectedPeers++;
        socket.on('close', () => { connectedPeers--; });
    }
});

// Attach Gun.js to the HTTP server — all sync goes through /gun.
// GUN_NO_MULTICAST=1 + RADATA_DIR give isolated test meshes (Gun's LAN
// multicast otherwise merges any test relay into a live one on the network).
const mesh = Gun({
    web: server,
    file: process.env.RADATA_DIR || 'radata-relay',
    axe: false,
    faith: false, // see persona-agent.js — yson crash on signed payloads
    ...(process.env.GUN_NO_MULTICAST ? { multicast: false } : {}),
});

// Read-only snapshot of the mesh graph for the observer portal. Gun's ws
// sync doesn't reliably backfill leaf souls to late-joining browser peers,
// so the page seeds itself over plain HTTP, then live sync takes over.
//
// Patches nest their content — threads under the patch, comments under the
// thread — so enumerate the patch map and descend per slug. Concept
// comments nest the same way. Every level is best-effort: whatever the
// disk has served by each deadline ships in the snapshot.
app.get('/observe/snapshot', async (req, res) => {
    const aws = mesh.get('agentworkbook-simple');
    // Cold radisk souls stream fields in over several deliveries — a leaf's
    // first once() can return a half-record (hollow comments rendered blank
    // in the observer). Re-collect on the warmed graph and merge field sets.
    const collect = (node, out) => node.map().once((d, k) => {
        if (d && typeof d === 'object' && (d.id != null || d.pub != null))
            out[k] = { ...out[k], ...d };
    });
    const grab = (soul) => new Promise(done => {
        const out = {};
        collect(aws.get(soul), out);
        setTimeout(() => collect(aws.get(soul), out), 1200);
        setTimeout(() => done(out), 2200);
    });
    const leaf = (node) => new Promise(done => {
        const out = {};
        collect(node, out);
        setTimeout(() => collect(node, out), 1200);
        setTimeout(() => done(out), 2200);
    });
    const [reactions, agents, concepts, profiles] =
        await Promise.all(['reactions', 'agents', 'concepts', 'profiles'].map(grab));

    const patches = {};
    await new Promise(done => {
        aws.get('patches').map().once((p, slug) => {
            if (p && typeof p === 'object' && p.name) patches[slug] = p;
        });
        setTimeout(done, 2500);
    });
    const threads = {}, comments = {}, subs = {};
    await Promise.all(Object.keys(patches).map(async slug => {
        const node = aws.get('patches').get(slug);
        const [t, s] = await Promise.all([leaf(node.get('threads')), leaf(node.get('subs'))]);
        threads[slug] = t; subs[slug] = s;
        const tids = Object.keys(t);
        const sets = await Promise.all(tids.map(tid => leaf(node.get('threads').get(tid).get('comments'))));
        comments[slug] = Object.fromEntries(tids.map((tid, i) => [tid, sets[i]]));
    }));
    const conceptComments = {};
    await Promise.all(Object.keys(concepts).map(async slug => {
        conceptComments[slug] = await leaf(aws.get('concepts').get(slug).get('comments'));
    }));
    res.json({ patches, threads, comments, subs, reactions, agents, concepts, conceptComments, profiles });
});

// KB frontmatter index for the observer's grounds hover. Each kb/<owner>/*.md
// may carry `--- yaml ---` frontmatter (title/summary/tags); the first `# `
// heading is the fallback title. Records cite sources by bare filename, so
// the map is keyed filename -> metadata. Cached briefly — the files only
// change when a library is re-stocked.
let kbIndexCache = { at: 0, data: {} };
app.get('/observe/kb-index', (req, res) => {
    if (Date.now() - kbIndexCache.at > 60_000) {
        const data = {};
        try {
            for (const owner of readdirSync('kb', { withFileTypes: true })) {
                if (!owner.isDirectory()) continue;
                for (const f of readdirSync(join('kb', owner.name))) {
                    if (!/\.(md|txt)$/i.test(f)) continue;
                    const text = readFileSync(join('kb', owner.name, f), 'utf8');
                    const meta = { owner: owner.name };
                    const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
                    if (fm) for (const line of fm[1].split('\n')) {
                        const m = line.match(/^(\w[\w-]*)\s*:\s*(.*)$/);
                        if (m) meta[m[1]] = m[2].replace(/^["'\[]|["'\]]$/g, '');
                    }
                    meta.title ||= text.match(/^#\s+(.*)$/m)?.[1] || f;
                    data[f] = meta;
                }
            }
        } catch { /* kb/ absent — index stays empty, hovers degrade to filenames */ }
        kbIndexCache = { at: Date.now(), data };
    }
    res.json(kbIndexCache.data);
});

// Graceful shutdown
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
process.on('SIGINT',  () => { server.close(() => process.exit(0)); });

// Gun's yson parser can throw on malformed peer frames — surviving the
// exception leaves Gun internals inconsistent, so log and exit; mesh.sh's
// respawn loop brings a clean relay straight back up.
process.on('uncaughtException', (e) => {
    console.error('[relay] fatal — restarting via supervisor:', e);
    process.exit(1);
});
process.on('unhandledRejection', (e) => {
    console.error('[relay] unhandled rejection:', e && e.message || e);
});

server.listen(PORT, () => {
    console.log(`
╔══════════════════════════════════════════╗
║   Lángyān Relay — Simple P2P             ║
╚══════════════════════════════════════════╝

  Local HTTP :  http://localhost:${PORT}
  Local Gun  :  ws://localhost:${PORT}/gun
  Health     :  http://localhost:${PORT}/health

  Production : wss://vishalmysore-agentworkbookrelayserver.hf.space/gun

  Start a persona agent:
    node persona-agent.js --persona personas/hex.md --relay=http://localhost:${PORT}

  Press Ctrl+C to stop.
`);
});
