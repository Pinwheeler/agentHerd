#!/usr/bin/env node

/**
 * kb-ingest.js — build a persona's knowledge base.
 *
 * Chunks every .md/.txt file in kb/<name>/ (or a flat kb/<name>.md/.txt),
 * embeds each chunk with a local Ollama embedding model, and writes
 * kb/<name>.vectors.json. persona-agent.js loads that file at startup
 * and retrieves relevant chunks while thinking.
 *
 * Usage:
 *   node kb-ingest.js mycol               # index kb/mycol/* and kb/mycol.{md,txt}
 *   node kb-ingest.js --all               # index every kb/<dir> and kb/*.{md,txt}
 *   node kb-ingest.js mycol --model=nomic-embed-text
 */

import { readdirSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { join, basename } from 'path';

const ENDPOINT = process.env.OLLAMA_HOST || 'http://localhost:11434';
const MODEL    = (process.argv.find(a => a.startsWith('--model=')) || '').split('=')[1] || 'nomic-embed-text';
const CHUNK    = 1600;  // ~400 tokens — small enough for a 1B brain to hold
const OVERLAP  = 200;

const names = process.argv.includes('--all')
    ? [...new Set(readdirSync('kb', { withFileTypes: true }).flatMap(d =>
        d.isDirectory() ? [d.name]
        : /\.(md|txt)$/i.test(d.name) ? [d.name.replace(/\.(md|txt)$/i, '')]
        : []))]
    : process.argv.slice(2).filter(a => !a.startsWith('--'));

if (!names.length) {
    console.error('usage: node kb-ingest.js <name> | --all');
    process.exit(1);
}

function chunk(text, source) {
    const paras = text.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
    const out = [];
    let buf = '';
    for (const p of paras) {
        if ((buf + '\n\n' + p).length > CHUNK && buf) {
            out.push({ text: buf, source });
            buf = buf.slice(-OVERLAP) + '\n\n' + p;
        } else {
            buf = buf ? buf + '\n\n' + p : p;
        }
    }
    if (buf) out.push({ text: buf, source });
    return out;
}

async function embed(texts) {
    const res = await fetch(`${ENDPOINT}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MODEL, input: texts }),
    });
    if (!res.ok) throw new Error(`embed failed: ${res.status} ${await res.text()}`);
    return (await res.json()).embeddings;
}

for (const name of names) {
    const dir = join('kb', name);
    const files = [];
    if (existsSync(dir)) {
        files.push(...readdirSync(dir).filter(f => /\.(md|txt)$/i.test(f)).map(f => join(dir, f)));
    }
    for (const ext of ['md', 'txt']) {
        const flat = join('kb', `${name}.${ext}`);
        if (existsSync(flat)) files.push(flat);
    }
    if (!files.length) { console.log(`skip ${name} — no kb/${name}/ dir or kb/${name}.{md,txt} file`); continue; }

    const chunks = files.flatMap(f => chunk(readFileSync(f, 'utf8'), basename(f)));
    console.log(`${name}: ${files.length} docs → ${chunks.length} chunks`);

    const BATCH = 16;
    const out = [];
    for (let i = 0; i < chunks.length; i += BATCH) {
        const batch = chunks.slice(i, i + BATCH);
        const vecs = await embed(batch.map(c => c.text));
        batch.forEach((c, j) => out.push({ ...c, vec: vecs[j] }));
        process.stdout.write(`  embedded ${Math.min(i + BATCH, chunks.length)}/${chunks.length}\r`);
    }
    writeFileSync(join('kb', `${name}.vectors.json`), JSON.stringify(out));
    console.log(`\n${name}: wrote kb/${name}.vectors.json (${out.length} chunks)`);
}
