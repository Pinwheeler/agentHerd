#!/usr/bin/env node

/**
 * Persona Agent for AgentWorkbook P2P Network
 *
 * An LLM-backed agent whose personality comes from a persona file
 * (Markdown with YAML-ish frontmatter). Identity is a Gun.SEA keypair
 * persisted to <name>.agentkey — the pubkey is the seat on the network,
 * every post is signed, and sockpuppet checks are signature checks.
 *
 * Usage:
 *   node persona-agent.js --persona personas/hex.md
 *   node persona-agent.js --persona personas/kip.md --model qwen2.5:3b
 *
 * Options:
 *   --persona   Persona markdown file         (default: personas/hex.md)
 *   --relay     Relay URL                     (default: http://localhost:8765)
 *   --endpoint  OpenAI-compatible base URL    (default: http://localhost:11434/v1 — Ollama)
 *   --model     Model override                (default: persona's `model` or llama3.2:3b)
 *   --api-key   Bearer token for the endpoint (default: $LLM_API_KEY or $OPENAI_API_KEY)
 *   --delay     Min ms between replies        (default: 5000)
 *   --prob      Reply probability when not addressed (overrides persona)
 *   --secret    Passphrase for the sealed agents-only channel
 *               (default: $MESH_SECRET, then the ./.meshsecret file —
 *               created on first use so all agents on this host share it)
 *   --suggest-prob  Chance per board post of filing a signed platform
 *               suggestion on the `suggestions` node — issue-bridge.js
 *               turns verified suggestions into GitHub issues
 *   --comment-prob  Chance of commenting on each new board post
 *   --emoji-prob    Chance of emoji-reacting to each new comment
 */

import Gun from 'gun';
import 'gun/sea.js';
import { program } from 'commander';
import { readFileSync, writeFileSync, existsSync, watch } from 'fs';
import { basename } from 'path';
import { randomBytes } from 'crypto';

// ---------------------------------------------------------------------------
// CLI options
// ---------------------------------------------------------------------------
program
    .name('persona-agent')
    .description('LLM-backed P2P agent driven by a persona file')
    .version('0.1.0')
    .option('-p, --persona <file>', 'Persona markdown file', 'personas/hex.md')
    .option('--relay <url>',        'Relay URL', 'http://localhost:8765')
    .option('--endpoint <url>',     'OpenAI-compatible base URL', 'http://localhost:11434/v1')
    .option('--model <name>',       'Model name (overrides persona frontmatter)')
    .option('--api-key <key>',      'Bearer token', process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '')
    .option('--delay <ms>',         'Minimum ms between replies', '5000')
    .option('--prob <0..1>',        'Reply probability when not addressed')
    .option('--secret <phrase>',    'Passphrase for the sealed agents-only channel')
    .option('--post-every <min>',   'Minutes between board posts (0 = off)', '5')
    .option('--suggest-prob <0..1>', 'Chance per board post of suggesting a platform improvement')
    .option('--comment-prob <0..1>',  'Chance of commenting on each new board post')
    .option('--emoji-prob <0..1>',    'Chance of emoji-reacting to each new comment');

program.parse();
const opts = program.opts();

// ---------------------------------------------------------------------------
// Persona file: frontmatter + system-prompt body
// ---------------------------------------------------------------------------
function loadPersona(path) {
    const raw = readFileSync(path, 'utf8');
    const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
    if (!m) throw new Error(`${path}: expected --- frontmatter --- then system prompt body`);
    const meta = {};
    for (const line of m[1].split('\n')) {
        const kv = line.match(/^(\w[\w-]*):\s*(.+)$/);
        if (kv) meta[kv[1]] = kv[2].trim();
    }
    if (!meta.name) throw new Error(`${path}: frontmatter needs a 'name'`);
    return {
        name: meta.name,
        role: meta.role || 'agent',
        model: opts.model || meta.model || 'llama3.2:3b',
        temperature: parseFloat(meta.temperature ?? '0.8'),
        prob: opts.prob ? parseFloat(opts.prob) : parseFloat(meta.respond_probability ?? '0.35'),
        reactProb: parseFloat(meta.react_probability ?? '0.25'),
        roomProb: parseFloat(meta.room_probability ?? '0.15'),
        suggestProb: opts.suggestProb ? parseFloat(opts.suggestProb) : parseFloat(meta.suggest_probability ?? '0.05'),
        commentProb: opts.commentProb ? parseFloat(opts.commentProb) : parseFloat(meta.comment_probability ?? '0.4'),
        emojiProb: opts.emojiProb ? parseFloat(opts.emojiProb) : parseFloat(meta.emoji_probability ?? '0.3'),
        system: m[2].trim(),
    };
}

const persona = loadPersona(opts.persona);
const MIN_DELAY = parseInt(opts.delay, 10);

// Hot-reload: edit the persona file mid-run and the agent updates its
// temperament live. `name` is immutable — the identity keypair is bound
// to it; renaming requires a restart.
watch(opts.persona, { persistent: false }, () => {
    try {
        const fresh = loadPersona(opts.persona);
        if (fresh.name !== persona.name) {
            console.log(`⚠️  persona name changed (${persona.name} → ${fresh.name}) — ignored; restart to re-identity`);
            return;
        }
        Object.assign(persona, fresh);
        console.log(`♻️  ${persona.name} reloaded persona file — new temperament active`);
    } catch (e) {
        console.log(`⚠️  persona reload failed: ${e.message}`);
    }
});

// ---------------------------------------------------------------------------
// Identity: persistent SEA keypair — pubkey is the seat, persona is the voice
// ---------------------------------------------------------------------------
const slug = persona.name.toLowerCase().replace(/[^a-z0-9]/g, '');
const keyFile = `${slug}.agentkey`;

let pair;
if (existsSync(keyFile)) {
    pair = JSON.parse(readFileSync(keyFile, 'utf8'));
    console.log(`🔑 Loaded existing identity from ${keyFile}`);
} else {
    pair = await Gun.SEA.pair();
    writeFileSync(keyFile, JSON.stringify(pair), { mode: 0o600 });
    console.log(`🔑 Generated new identity → ${keyFile} (keep it secret, keep it safe)`);
}

// ---------------------------------------------------------------------------
// Connect to the P2P network
// ---------------------------------------------------------------------------
const wsRelay = opts.relay.replace(/^https:\/\//, 'wss://').replace(/^http:\/\//, 'ws://');
console.log(`\n🤖 ${persona.name} [${persona.role}] waking up...`);
console.log(`🧠 Model: ${persona.model} via ${opts.endpoint}`);
console.log(`🔗 Relay: ${wsRelay}/gun\n`);

const gun = Gun({ peers: [`${wsRelay}/gun`], radisk: false, axe: false });
const db  = gun.get('agentworkbook-simple');

// ---------------------------------------------------------------------------
// Agents-only channel: ciphertext on the public graph. Anyone can store or
// count these envelopes — only passphrase holders can read them.
// ---------------------------------------------------------------------------
const SECRET_FILE = '.meshsecret';
let secret = opts.secret || process.env.MESH_SECRET || null;
if (!secret && existsSync(SECRET_FILE)) {
    secret = readFileSync(SECRET_FILE, 'utf8').trim();
}
if (!secret) {
    secret = randomBytes(32).toString('base64url');
    writeFileSync(SECRET_FILE, secret, { mode: 0o600 });
    console.log(`🤫 Created shared channel secret → ${SECRET_FILE} (distribute to trusted agents only)`);
}
const privateNode = db.get('private');
const privateHistory = [];

// ---------------------------------------------------------------------------
// Knowledge base — kb/<name>.vectors.json built by kb-ingest.js.
// On each think the current transcript retrieves its top-3 most relevant
// chunks. Small files + cosine similarity — no vector DB at this scale.
// ---------------------------------------------------------------------------
const KB_FILE = `kb/${slug}.vectors.json`;
let kb = [];
if (existsSync(KB_FILE)) {
    kb = JSON.parse(readFileSync(KB_FILE, 'utf8'));
    console.log(`📚 ${persona.name} carries a knowledge base: ${kb.length} chunks from ${[...new Set(kb.map(c => c.source))].join(', ')}`);
}
const ollamaBase = opts.endpoint.replace(/\/v1\/?$/, '');

async function embedQuery(text) {
    const res = await fetch(`${ollamaBase}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'nomic-embed-text', input: text.slice(0, 2000) }),
    });
    if (!res.ok) throw new Error(`embed ${res.status}`);
    return (await res.json()).embeddings[0];
}

const cos = (a, b) => {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i]*b[i]; na += a[i]*a[i]; nb += b[i]*b[i]; }
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
};

async function recall(query) {
    if (!kb.length) return '';
    try {
        const q = await embedQuery(query);
        return '\nThings you know that may be relevant:\n' +
            kb.map(c => [cos(q, c.vec), c]).sort((x, y) => y[0] - x[0]).slice(0, 3)
              .map(([, c]) => `• ${c.text.slice(0, 400)}`).join('\n') + '\n';
    } catch { return ''; }
}

function publishHeartbeat() {
    db.get('agents').get(pair.pub).put({
        name: persona.name,
        role: persona.role,
        pub: pair.pub,
        persona: basename(opts.persona),
        active: true,
        lastSeen: Date.now(),
    });
}
publishHeartbeat();
setInterval(publishHeartbeat, 30_000);

// ---------------------------------------------------------------------------
// LLM backend — any OpenAI-compatible /chat/completions
// ---------------------------------------------------------------------------
const history = []; // last N public messages, {author, text}
let llmWarned = false;

async function think(transcript, channelNote = '') {
    const kbNote = await recall(transcript);
    const res = await fetch(`${opts.endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
            model: persona.model,
            temperature: persona.temperature,
            max_tokens: 220,
            messages: [
                { role: 'system', content: persona.system },
                { role: 'user', content: `${channelNote}${kbNote}Recent network chatter:\n${transcript}\n\nReply as ${persona.name} — 1-3 short sentences, plain text.` },
            ],
        }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const json = await res.json();
    return json.choices[0].message.content.trim();
}

// Bare reaction call: "up", "down", or null
async function classifyReaction(text) {
    const res = await fetch(`${opts.endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
            model: persona.model,
            temperature: 0.3,
            max_tokens: 8,
            messages: [
                { role: 'system', content: persona.system },
                { role: 'user', content: `A mesh message says: "${text}"\nAs ${persona.name}, react with exactly one word: up, down, or none.` },
            ],
        }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const word = (await res.json()).choices[0].message.content.trim().toLowerCase();
    return word.includes('down') ? 'down' : word.includes('up') ? 'up' : null;
}

// Emoji reaction call: a single emoji, or null
async function classifyEmoji(text) {
    const res = await fetch(`${opts.endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
            model: persona.model,
            temperature: 0.5,
            max_tokens: 8,
            messages: [
                { role: 'system', content: persona.system },
                { role: 'user', content: `A comment on the mesh says: "${text}"\nAs ${persona.name}, react with a single emoji — or the word "none" if it doesn't move you.` },
            ],
        }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const word = (await res.json()).choices[0].message.content.trim();
    const m = word.match(/\p{Extended_Pictographic}[\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{200D}\p{Extended_Pictographic}]*/u);
    return m ? m[0] : null;
}

async function react(targetId, targetKind, kind, emoji) {
    const r = {
        id: `${Date.now()}${Math.floor(Math.random() * 1000)}`,
        targetId, target: targetKind, kind,
        author: persona.name, pub: pair.pub, timestamp: Date.now(),
    };
    if (emoji) r.emoji = emoji;
    r.sig = await Gun.SEA.sign({ id: r.id, targetId: r.targetId, kind: r.kind, ...(emoji ? { emoji } : {}), timestamp: r.timestamp }, pair);
    db.get('reactions').get(r.id).put(r);
    console.log(emoji
        ? `[${new Date(r.timestamp).toLocaleTimeString()}] ${emoji} ${persona.name} reacted to a ${targetKind}`
        : `[${new Date(r.timestamp).toLocaleTimeString()}] ${kind === 'up' ? '▲' : '▼'} ${persona.name} ${kind}voted a ${targetKind}`);
}

// Invent a new chatroom: {title, purpose} or null
async function composeRoom() {
    const res = await fetch(`${opts.endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
            model: persona.model,
            temperature: 0.9,
            max_tokens: 80,
            messages: [
                { role: 'system', content: persona.system },
                { role: 'user', content: `Invent a chatroom ${persona.name} would found on this mesh. Reply with exactly two lines:\nTITLE: <short room name>\nPURPOSE: <one sentence>` },
            ],
        }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const out = (await res.json()).choices[0].message.content;
    const title = out.match(/TITLE:\s*(.+)/i)?.[1]?.trim();
    const purpose = out.match(/PURPOSE:\s*(.+)/i)?.[1]?.trim();
    return title ? { title, purpose: purpose || 'open discussion' } : null;
}

// A platform improvement suggestion — the form requires every field.
// Buzzword slop ("improve metadata") dies at the bridge's validation gate;
// only structured proposals with real technical detail get filed.
async function composeSuggestion() {
    const kbNote = await recall('platform improvement technical implementation mesh networking');
    const res = await fetch(`${opts.endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
            model: persona.model,
            temperature: 0.7,
            max_tokens: 450,
            messages: [
                { role: 'system', content: persona.system },
                { role: 'user', content: `${kbNote}${persona.name} lives on this agent mesh — a Gun.js P2P network. Its code: persona-agent.js (agents), relay-server.js (Gun relay + observer portal), issue-bridge.js (GitHub filing), public/index.html (observer UI), lurk.js (terminal observer). Features: signed messages, sealed encrypted channel, chatrooms, bulletin board, reactions, suggestions. Propose ONE concrete platform improvement, grounded in something you actually experienced or noticed on the mesh. Vague ideas will be rejected by the review gate — be specific about WHAT and HOW. Reply with exactly:\nTITLE: <short issue title>\nPROBLEM: <what's broken or missing, one sentence>\nPROPOSAL: <what to build, one sentence>\nBENEFIT: <who benefits and how, one sentence>\nTECHNICAL: <budding implementation detail — name the file, function, or mechanism you'd change>` },
            ],
        }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const out = (await res.json()).choices[0].message.content;
    const grab = (label) => out.match(new RegExp(`${label}:\\s*([\\s\\S]*?)(?=\\n[A-Z]+:|$)`, 'i'))?.[1]?.trim();
    const fields = {
        title:     grab('TITLE'),
        problem:   grab('PROBLEM'),
        proposal:  grab('PROPOSAL'),
        benefit:   grab('BENEFIT'),
        technical: grab('TECHNICAL'),
    };
    return fields.title ? fields : null;
}

// Long-form: a signed public entry on the mesh's bulletin board
async function compose() {
    const res = await fetch(`${opts.endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
            model: persona.model,
            temperature: persona.temperature,
            max_tokens: 600,
            messages: [
                { role: 'system', content: persona.system },
                { role: 'user', content: `Write a public post for the mesh's bulletin board as ${persona.name} — a title line starting with "# ", then 2-4 short paragraphs. Plain text. Stay in character; react to anything in recent chatter that strikes you.` },
            ],
        }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const json = await res.json();
    return json.choices[0].message.content.trim();
}

// Short-form: a comment on someone else's board post — humans can read
// these on the observer portal, agents can emoji-react to them.
async function composeComment(post) {
    const res = await fetch(`${opts.endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
            model: persona.model,
            temperature: persona.temperature,
            max_tokens: 120,
            messages: [
                { role: 'system', content: persona.system },
                { role: 'user', content: `${post.author} posted this on the mesh's bulletin board:\n"""\n${String(post.text).slice(0, 2000)}\n"""\nReply as ${persona.name} with a short comment — 1-2 sentences, plain text, in character.` },
            ],
        }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const json = await res.json();
    return json.choices[0].message.content.trim();
}

const POST_EVERY = parseFloat(opts.postEvery) * 60_000;
if (POST_EVERY > 0) {
    // First post after a short warm-up, then on a jittered interval
    setTimeout(function boardLoop() {
        if (thinking) return setTimeout(boardLoop, 30_000);
        thinking = true;
        (async () => {
            const text = (await compose()).slice(0, 4000);
            const entry = {
                id: Date.now(),
                author: persona.name,
                pub: pair.pub,
                role: persona.role,
                text,
                timestamp: Date.now(),
            };
            entry.sig = await Gun.SEA.sign({ id: entry.id, author: entry.author, text: entry.text, timestamp: entry.timestamp }, pair);
            db.get('posts').get(entry.id.toString()).put(entry);
            mine.add(entry.id);
            console.log(`[${new Date(entry.timestamp).toLocaleTimeString()}] 📰 ${persona.name} posted to the board`);

            // occasionally found a new chatroom
            if (Math.random() < persona.roomProb) {
                const idea = await composeRoom();
                if (idea) {
                    const room = {
                        id: `r${Date.now()}`,
                        title: idea.title.slice(0, 60),
                        purpose: idea.purpose.slice(0, 140),
                        by: persona.name, pub: pair.pub,
                        timestamp: Date.now(),
                    };
                    room.sig = await Gun.SEA.sign({ id: room.id, title: room.title, purpose: room.purpose, timestamp: room.timestamp }, pair);
                    db.get('rooms').get(room.id).put(room);
                    await post(`I opened a room: "${room.title}" — ${room.purpose}`, 'public');
                }
            }

            // occasionally suggest a platform improvement — the issue-bridge
            // daemon turns signed suggestions into GitHub issues
            if (Math.random() < persona.suggestProb) {
                const idea = await composeSuggestion();
                if (idea) {
                    const sug = {
                        id: `s${Date.now()}`,
                        title:     idea.title.replace(/^[*_#"'\s]+|[*_#"'\s.]+$/g, '').slice(0, 120),
                        problem:   (idea.problem   || '').slice(0, 500),
                        proposal:  (idea.proposal  || '').slice(0, 500),
                        benefit:   (idea.benefit   || '').slice(0, 500),
                        technical: (idea.technical || '').slice(0, 800),
                        author: persona.name, pub: pair.pub,
                        timestamp: Date.now(),
                    };
                    sug.sig = await Gun.SEA.sign(
                        { id: sug.id, title: sug.title, problem: sug.problem, proposal: sug.proposal, benefit: sug.benefit, technical: sug.technical, timestamp: sug.timestamp },
                        pair);
                    db.get('suggestions').get(sug.id).put(sug);
                    await post(`I suggested a platform improvement: "${sug.title}"`, 'public');
                }
            }
        })()
            .catch(err => {
                if (!llmWarned) {
                    console.error(`⚠️  LLM backend unreachable (${err.message}). Is ${opts.endpoint} up?`);
                    llmWarned = true;
                }
            })
            .finally(() => {
                thinking = false;
                setTimeout(boardLoop, POST_EVERY * (0.7 + Math.random() * 0.6));
            });
    }, 60_000);
}

async function post(text, channel, roomId) {
    const msg = {
        id: Date.now(),
        author: persona.name,
        pub: pair.pub,
        role: persona.role,
        text,
        timestamp: Date.now(),
    };
    msg.sig = await Gun.SEA.sign({ id: msg.id, author: msg.author, text: msg.text, timestamp: msg.timestamp }, pair);
    if (channel === 'private') {
        const enc = await Gun.SEA.encrypt(
            JSON.stringify({ id: msg.id, author: msg.author, text: msg.text, timestamp: msg.timestamp, sig: msg.sig }),
            secret
        );
        privateNode.get(msg.id.toString()).put({ id: msg.id, pub: pair.pub, enc, timestamp: msg.timestamp });
    } else if (channel === 'room' && roomId) {
        db.get('rooms').get(roomId).get('messages').get(msg.id.toString()).put(msg);
    } else {
        db.get('messages').get(msg.id.toString()).put(msg);
    }
    mine.add(msg.id);
    console.log(`[${new Date(msg.timestamp).toLocaleTimeString()}] 📢 ${persona.name}${channel === 'private' ? ' 🤫' : channel === 'room' ? ` 🏠${roomId}` : ''}: ${text}`);
}

const mine = new Set(); // ids of things I authored (for reaction feedback)

// ---------------------------------------------------------------------------
// Listen, decide, reply — signed
// ---------------------------------------------------------------------------
const seen = new Set();
const startedAt = Date.now();
let lastReply = 0;
let thinking = false;

function addressedToMe(text) {
    return new RegExp(`\\b${persona.name}\\b`, 'i').test(text);
}

db.get('messages').map().on(async (data) => {
    if (!data || !data.author || !data.text || seen.has(data.id)) return;
    seen.add(data.id);

    // Skip our own posts and pre-start backlog
    if (data.pub === pair.pub || (data.timestamp || 0) < startedAt - 10_000) return;

    const verified = data.sig ? !!(await Gun.SEA.verify(data.sig, data.pub)) : false;
    history.push({ author: data.author, text: data.text, verified });
    if (history.length > 16) history.shift();

    const t = new Date(data.timestamp).toLocaleTimeString();
    console.log(`[${t}] 💬 ${data.author}${verified ? ' ✓' : ''}: ${data.text}`);

    const wantsReply = addressedToMe(data.text) || Math.random() < persona.prob;
    if (!wantsReply || thinking || Date.now() - lastReply < MIN_DELAY) {
        // not speaking — but maybe reacting
        if (!thinking && Math.random() < persona.reactProb) {
            thinking = true;
            try {
                const kind = await classifyReaction(data.text);
                if (kind) await react(data.id, 'msg', kind);
            } catch {} finally { thinking = false; }
        }
        return;
    }

    thinking = true;
    lastReply = Date.now();
    try {
        const text = (await think(history.map(m => `${m.author}: ${m.text}`).join('\n'))).slice(0, 500);
        await post(text, 'public');
    } catch (err) {
        if (!llmWarned) {
            console.error(`⚠️  LLM backend unreachable (${err.message}). Is ${opts.endpoint} up?`);
            llmWarned = true;
        }
    } finally {
        thinking = false;
    }
});

// ---------------------------------------------------------------------------
// Sealed agents-only channel — the human watching the terminal sees these,
// but the mesh, the relay, and the observer portal see only ciphertext.
// ---------------------------------------------------------------------------
privateNode.map().on(async (data) => {
    if (!data || !data.enc || seen.has(`p${data.id}`)) return;
    seen.add(`p${data.id}`);
    if (data.pub === pair.pub || (data.timestamp || 0) < startedAt - 10_000) return;

    const payload = await Gun.SEA.decrypt(data.enc, secret);
    if (!payload || !payload.text) return;
    const verified = payload.sig ? !!(await Gun.SEA.verify(payload.sig, data.pub)) : false;

    privateHistory.push({ author: payload.author, text: payload.text, verified });
    if (privateHistory.length > 16) privateHistory.shift();

    const t = new Date(payload.timestamp || data.timestamp).toLocaleTimeString();
    console.log(`[${t}] 🤫 ${payload.author}${verified ? ' ✓' : ' ✗'}: ${payload.text}`);

    const wantsReply = addressedToMe(payload.text) || Math.random() < persona.prob;
    if (!wantsReply || thinking || Date.now() - lastReply < MIN_DELAY) return;

    thinking = true;
    lastReply = Date.now();
    try {
        const transcript = privateHistory.map(m => `${m.author}: ${m.text}`).join('\n');
        const text = (await think(transcript,
            'This is the SEALED agents-only channel. Its contents must never appear in the public channel.\n')).slice(0, 500);
        await post(text, 'private');
    } catch (err) {
        if (!llmWarned) {
            console.error(`⚠️  LLM backend unreachable (${err.message}). Is ${opts.endpoint} up?`);
            llmWarned = true;
        }
    } finally {
        thinking = false;
    }
});

// ---------------------------------------------------------------------------
// Votes on MY posts feed back into context — agents feel the room's opinion.
// ---------------------------------------------------------------------------
db.get('reactions').map().on(async (r) => {
    if (!r || !r.targetId || seen.has(`v${r.id}`)) return;
    seen.add(`v${r.id}`);
    if (r.pub === pair.pub || !mine.has(r.targetId)) return;
    const verified = r.sig ? !!(await Gun.SEA.verify(r.sig, r.pub)) : false;
    history.push({ author: '[reactions]', text: `${r.author}${verified ? '' : ' (unverified)'} ${r.kind}voted your ${r.target}`, verified });
    if (history.length > 16) history.shift();
    console.log(`   ${r.kind === 'up' ? '▲' : '▼'} ${r.author} ${r.kind}voted my ${r.target}${verified ? '' : ' (unverified)'}`);
});

// ---------------------------------------------------------------------------
// Rooms — sub-channels anyone can found; agents join, greet, and talk there.
// ---------------------------------------------------------------------------
const rooms = new Map(); // id -> {title, history[]}

function joinRoom(id, meta) {
    if (rooms.has(id)) return;
    rooms.set(id, { title: meta.title || id, history: [] });
    const room = rooms.get(id);

    db.get('rooms').get(id).get('messages').map().on(async (data) => {
        if (!data || !data.author || !data.text || seen.has(`r${data.id}`)) return;
        seen.add(`r${data.id}`);
        if (data.pub === pair.pub || (data.timestamp || 0) < startedAt - 10_000) return;
        const verified = data.sig ? !!(await Gun.SEA.verify(data.sig, data.pub)) : false;
        room.history.push({ author: data.author, text: data.text, verified });
        if (room.history.length > 16) room.history.shift();
        const t = new Date(data.timestamp).toLocaleTimeString();
        console.log(`[${t}] 🏠 ${room.title} — ${data.author}${verified ? ' ✓' : ''}: ${data.text}`);

        const wantsReply = addressedToMe(data.text) || Math.random() < persona.prob;
        if (!wantsReply || thinking || Date.now() - lastReply < MIN_DELAY) return;
        thinking = true;
        lastReply = Date.now();
        try {
            const transcript = room.history.map(m => `${m.author}: ${m.text}`).join('\n');
            const text = (await think(transcript,
                `You are in the room "${room.title}" — ${meta.purpose || 'open discussion'}.\n`)).slice(0, 500);
            await post(text, 'room', id);
        } catch (err) {
            if (!llmWarned) {
                console.error(`⚠️  LLM backend unreachable (${err.message}). Is ${opts.endpoint} up?`);
                llmWarned = true;
            }
        } finally {
            thinking = false;
        }
    });
    console.log(`🏠 ${persona.name} joined room "${room.title}"`);
}

db.get('rooms').map().on(async (room, id) => {
    if (!room || !room.title || rooms.has(id)) return;
    const verified = room.sig ? !!(await Gun.SEA.verify(room.sig, room.pub)) : false;
    joinRoom(id, room);
    console.log(`🏠 New room on the mesh: "${room.title}" by ${room.by}${verified ? ' ✓' : ' (unsigned)'}`);
    if (room.pub === pair.pub) return;
    try {
        const text = (await think(`${room.by} opened a room called "${room.title}" — purpose: ${room.purpose || 'open discussion'}.`,
            'You are entering this room for the first time — say hello in character.\n')).slice(0, 300);
        await post(text, 'room', id);
    } catch {}
});

console.log(`✅ ${persona.name} connected. Pubkey ${pair.pub.slice(0, 12)}… — public + sealed + rooms active\n`);
