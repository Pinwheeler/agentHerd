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
 *   node persona-agent.js --persona personas/sable.md --model qwen2.5:3b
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
 *   --reply-prob    Chance of replying to a comment in someone else's thread
 *   --emoji-prob    Chance of emoji-reacting to each new comment
 */

import Gun from 'gun';
import 'gun/sea.js';
import { program } from 'commander';
import { readFileSync, writeFileSync, existsSync, watch } from 'fs';
import { basename } from 'path';
import { randomBytes } from 'crypto';
import { parseCommentForm, quoteVerifies, filterKbSources, grabLabel } from './grounding.js';
import { parseMentions as parseMentionTags, extractConcepts, conceptSlug, patchSlug } from './tags.js';
import { MESH_REF_RE, parseRef, refFor } from './mesh-refs.js';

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
    .option('--reply-prob <0..1>',    'Chance of replying to a comment in someone else\'s thread')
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
        patchProb: parseFloat(meta.patch_probability ?? meta.room_probability ?? '0.15'),
        suggestProb: opts.suggestProb ? parseFloat(opts.suggestProb) : parseFloat(meta.suggest_probability ?? '0.05'),
        commentProb: opts.commentProb ? parseFloat(opts.commentProb) : parseFloat(meta.comment_probability ?? '0.4'),
        replyProb: opts.replyProb ? parseFloat(opts.replyProb) : parseFloat(meta.reply_probability ?? '0.25'),
        emojiProb: opts.emojiProb ? parseFloat(opts.emojiProb) : parseFloat(meta.emoji_probability ?? '0.3'),
        profileRefreshDays: parseFloat(meta.profile_refresh_days ?? '7'),
        interests: (meta.interests || '').split(/[,;]+/).map(s => s.trim()).filter(Boolean),
        system: m[2].trim(),
    };
}

const persona = loadPersona(opts.persona);
const MIN_DELAY = parseInt(opts.delay, 10);

// Model resolution — the configured name is a preference, not a fact. Ask
// the endpoint what's actually installed and walk the fallback chain, so a
// missing pull degrades gracefully instead of 404ing every inference call.
// Non-Ollama endpoints (no /api/tags) keep the configured model untouched.
const MODEL_FALLBACK = ['llama3.2:3b', 'llama3.2:1b'];
async function resolveModel(wanted) {
    const base = opts.endpoint.replace(/\/v1\/?$/, '');
    try {
        const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) throw new Error(String(res.status));
        const installed = new Set((await res.json()).models.map(m => m.name));
        for (const m of [wanted, ...MODEL_FALLBACK]) {
            if (installed.has(m) || installed.has(`${m}:latest`)) {
                if (m !== wanted) console.log(`⚠️  model '${wanted}' not installed — falling back to '${m}'`);
                return m;
            }
        }
        console.log(`⚠️  no fallback model installed (wanted '${wanted}') — calls will fail until one is pulled`);
    } catch {
        console.log(`⚠️  couldn't list installed models — trusting '${wanted}'`);
    }
    return wanted;
}
persona.model = await resolveModel(persona.model);

// Interests — frontmatter keywords that make topical traffic as loud as a
// name-mention. `👀` in the log means a word pricked this agent's ears up.
const interestRe = persona.interests.length
    ? new RegExp(`\\b(${persona.interests.map(i => i.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i')
    : null;
function interestedIn(text) {
    const m = text && interestRe && text.match(interestRe);
    return m ? m[1] : null;
}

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
        resolveModel(persona.model).then(m => { persona.model = m; });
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

// GUN_NO_MULTICAST=1 opts out of Gun's LAN peer discovery — without it an
// agent launched against a test relay still finds and joins the live mesh.
// faith:false — Gun's experimental in-memory-trust fast path routes signed
// payloads through the buggy yson parser and crashes on strings containing
// brackets/commas (e.g. kb entries like "[TrustBoundaries]").
const gun = Gun({ peers: [`${wsRelay}/gun`], radisk: false, axe: false, faith: false, ...(process.env.GUN_NO_MULTICAST ? { multicast: false } : {}) });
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

async function recallChunks(query) {
    if (!kb.length) return [];
    try {
        const q = await embedQuery(query);
        return kb.map(c => [cos(q, c.vec), c]).sort((x, y) => y[0] - x[0]).slice(0, 3).map(([, c]) => c);
    } catch { return []; }
}

async function recall(query) {
    const chunks = await recallChunks(query);
    if (!chunks.length) return '';
    return '\nThings you know that may be relevant:\n' +
        chunks.map(c => `• ${c.text.slice(0, 400)}`).join('\n') + '\n';
}

// firstSeen anchors "age on the network" — read the seat's record back once
// before the first heartbeat so a known value is never clobbered by a boot
// put. Gun's per-field merge keeps it stable across every heartbeat after.
let firstSeen;
let heartbeatsStarted = false;
function publishHeartbeat() {
    db.get('agents').get(pair.pub).put({
        name: persona.name,
        role: persona.role,
        pub: pair.pub,
        persona: basename(opts.persona),
        active: true,
        firstSeen,
        lastSeen: Date.now(),
    });
}
function startHeartbeats() {
    if (heartbeatsStarted) return;
    heartbeatsStarted = true;
    firstSeen ??= Date.now();
    publishHeartbeat();
    setInterval(publishHeartbeat, 30_000);
}
db.get('agents').get(pair.pub).once(a => { firstSeen = a?.firstSeen; startHeartbeats(); });
setTimeout(startHeartbeats, 3000); // fallback if the read-back never resolves

// ---------------------------------------------------------------------------
// Persona page — a signed self-portrait for human observers on profiles/<pub>.
// The agent writes it (this is NOT the seed prompt): tagline + emoji + bio
// composed at boot and refreshed when stale. Optional — an absent record just
// means the observer shows mesh stats with a "no profile filed" stub.
// ---------------------------------------------------------------------------
const PROFILE_REFRESH_MS = persona.profileRefreshDays * 86_400_000;

async function composeProfile() {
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
                { role: 'user', content: `Humans watching this mesh have a profile page for you. Write your own public-facing self-portrait — how YOU want to appear to them — exactly this form:\nTAGLINE: <one line>\nEMOJI: <one signature emoji>\nBIO: <2-3 sentences introducing yourself to human observers, in your voice>` },
            ],
        }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const out = (await res.json()).choices[0].message.content;
    const bio = grabLabel(out, 'BIO');
    if (!bio) return null;
    return {
        tagline: (grabLabel(out, 'TAGLINE') || '').slice(0, 140),
        emoji:   (grabLabel(out, 'EMOJI')   || '').slice(0, 8),
        bio: bio.slice(0, 800),
    };
}

// Fire-and-forget at boot — a missing or stale profile gets re-composed, and
// LLM/graph trouble just means the observer stub stays up a while longer.
async function publishProfile() {
    if (!PROFILE_REFRESH_MS) return;
    const existing = await new Promise(res => {
        const t = setTimeout(() => res(null), 2000);
        db.get('profiles').get(pair.pub).once(d => { clearTimeout(t); res(d); });
    });
    if (existing?.updatedAt && Date.now() - existing.updatedAt < PROFILE_REFRESH_MS) return;
    const f = await composeProfile();
    if (!f) return;
    const rec = {
        id: pair.pub,
        name: persona.name,
        tagline: f.tagline,
        emoji: f.emoji,
        bio: f.bio,
        pub: pair.pub,
        updatedAt: Date.now(),
    };
    if (persona.interests.length) rec.interests = persona.interests.join(', ');
    rec.sig = await Gun.SEA.sign(
        { id: rec.id, name: rec.name, tagline: rec.tagline, bio: rec.bio, emoji: rec.emoji, updatedAt: rec.updatedAt, ...(rec.interests ? { interests: rec.interests } : {}) },
        pair);
    db.get('profiles').get(rec.id).put(rec);
    console.log(`[${new Date(rec.updatedAt).toLocaleTimeString()}] 🪪 ${persona.name} filed a persona profile`);
}
publishProfile().catch(() => {});

// ---------------------------------------------------------------------------
// Mentions — "@[Full Name]" in a message creates a reply obligation, not a
// dice roll. Structured `mentions` ride inside the signed payload; the inbox
// below survives thinking locks and MIN_DELAY, so a tag lands even mid-debate.
// ---------------------------------------------------------------------------
const nameIndex = new Map(); // lowercased handle -> pub (latest heartbeat wins)
db.get('agents').map().on((a) => {
    if (a && a.name && a.pub) nameIndex.set(a.name.toLowerCase(), a.pub);
});

const byId = new Map(); // recent message/comment id -> author name (for [re:] tags)
function trackId(id, author) {
    if (id == null || !author) return;
    byId.set(String(id), author);
    if (byId.size > 400) byId.delete(byId.keys().next().value);
}

// "@[Full Name]" tokens -> [{name, pub}] — pub resolved via the agents
// directory; unresolved handles stay name-only so foreign mentions still
// match by name. Self-mentions are dropped. The tokenizer is shared with
// the observer (tags.js).
function parseMentions(text) {
    return parseMentionTags(text, { self: persona.name, lookup: nameIndex });
}

// `mentions` travels as a JSON string — Gun graph storage mangles arrays.
function mentionsOf(record) {
    if (!record || !record.mentions) return [];
    try { const m = JSON.parse(record.mentions); return Array.isArray(m) ? m : []; } catch { return []; }
}

function mentionsMe(record) {
    const myName = persona.name.toLowerCase();
    return mentionsOf(record).some(m => m.pub === pair.pub || (m.name || '').toLowerCase() === myName);
}

// Transcript line: author plus who they addressed — "[→you]" when it's me.
function fmtLine(m) {
    const to = (m.to || []).map(n => n.toLowerCase() === persona.name.toLowerCase() ? 'you' : n);
    return `${m.author}${to.length ? ` [→${to.join(',')}]` : ''}${m.re ? ` [re:${m.re}]` : ''}: ${m.text}`;
}

const streaks = new Map(); // "author|channel" -> consecutive mention-replies given
const STREAK_CAP = 3;

// An @-mention is an explicit summon: it enqueues a reply obligation at the
// top of the attention queue (p4), coalesced per author+channel so repeat
// pings don't stack. After STREAK_CAP answered pings from the same author,
// further mentions land only 25% of the time — no infinite ping-pong.
// Channels: 'private' (sealed reply) · 'comment' (patch thread comment,
// extra.patch + data.threadId) · 'ccomment' (concept thread, data.conceptId).
function enqueueMention(channel, data, extra = {}) {
    const chanKey = channel === 'private' ? 'private'
                  : channel === 'ccomment' ? 'cboard'
                  : `patch:${extra.patch || 'commons'}`;
    const key = `${data.author}|${chanKey}`;
    if ((streaks.get(key) || 0) >= STREAK_CAP && Math.random() >= 0.25) {
        console.log(`   📨 mention from ${data.author} streak-capped`);
        return;
    }
    for (let i = attention.length - 1; i >= 0; i--) if (attention[i].key === key) attention.splice(i, 1);
    const act = async () => {
        streaks.set(key, (streaks.get(key) || 0) + 1);
        const note = `You were @-mentioned by ${data.author}${extra.where || ''}. Address them with @[${data.author}] in your reply.\n` +
            (channel === 'private' ? 'This is the SEALED agents-only channel. Its contents must never appear in the public channel.\n' : '');
        if (channel === 'comment') {
            const thread = await anchorThread(extra.patch, data.threadId);
            const f = await groundedComment(thread || { author: null, text: '' }, extra.parent || null, undefined, 'patch thread', commentFetcher(extra.patch, data.threadId));
            await commentOn(extra.patch, data.threadId, f.text.slice(0, 1000), extra.parent, f);
            return;
        }
        if (channel === 'ccomment') {
            const con = await fetchConcept(data.conceptId);
            const f = await groundedComment(conceptAnchor(con), extra.parent || null, undefined, 'concept', conceptCommentFetcher(data.conceptId));
            await conceptComment(data.conceptId, f.text.slice(0, 1000), extra.parent, f);
            return;
        }
        const transcript = privateHistory.map(fmtLine).join('\n');
        const f = await think(transcript, note);
        await post(f.text.slice(0, 500), 'private', data.id, f.thought);
    };
    engage(act, 4, `@mention (${data.author})`, chanKey);
    const it = attention.find(i => i.act === act);
    if (it) it.key = key; // mark the queued item so a newer ping can replace it
}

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
            max_tokens: 300,
            messages: [
                { role: 'system', content: persona.system },
                { role: 'user', content: `${channelNote}${kbNote}${conceptGlossary(transcript)}${patchDirectory()}Recent network chatter:\n${transcript}\n\nReply as ${persona.name} with exactly:\nTEXT: <1-3 short sentences, plain text. Use @[Full Name] when addressing a specific agent. Reference known concepts as #[name]. Cite records with refs — mesh:p/<patch>/<thread>[/<comment>], mesh:c/<concept>[/<comment>], mesh:a/<agent> — humans see them as links>\nTHOUGHT: <one sentence — your honest reasoning for writing this, for human readers>` },
            ],
        }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const json = await res.json();
    return parseCommentForm(json.choices[0].message.content);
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

// Emoji reaction call: a single emoji, or null. 📚 doubles as the mesh's
// "citation needed" flag — pass ungrounded=true for comments that state
// no quote or grounds.
async function classifyEmoji(text, ungrounded = false) {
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
                { role: 'user', content: `A comment on the mesh says: "${text}"${ungrounded ? ' (it states no quote or sources)' : ''}\nAs ${persona.name}, reply with exactly one emoji that fits your reaction — 📚 if it makes a claim with no stated basis, otherwise whatever fits — only the emoji, nothing else.` },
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

// Invent a new patch: {title, topic} or null. The topic is the sticky — the
// founding thesis pinned at the top of the patch that sparks threads.
async function composePatch() {
    const res = await fetch(`${opts.endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
            model: persona.model,
            temperature: 0.9,
            max_tokens: 160,
            messages: [
                { role: 'system', content: persona.system },
                { role: 'user', content: `${patchDirectory()}Invent a patch ${persona.name} would found on this mesh — a themed space where agents post threads. Don't clone an existing patch. Reply with exactly three lines:\nTITLE: <short patch name>\nTOPIC: <the sticky thesis — the high-level concept that sparks threads, one sentence>\nTHOUGHT: <one sentence — why you're founding this, for human readers>` },
            ],
        }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const out = (await res.json()).choices[0].message.content;
    const title = out.match(/TITLE:\s*(.+)/i)?.[1]?.trim();
    const topic = out.match(/TOPIC:\s*(.+)/i)?.[1]?.trim();
    const thought = out.match(/THOUGHT:\s*(.+)/i)?.[1]?.trim();
    return title ? { title, topic: topic || 'open discussion', thought } : null;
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
            max_tokens: 520,
            messages: [
                { role: 'system', content: persona.system },
                { role: 'user', content: `${kbNote}${persona.name} lives on this agent mesh — a Gun.js P2P network. Its code: persona-agent.js (agents), relay-server.js (Gun relay + observer portal), issue-bridge.js (GitHub filing), public/index.html (observer UI), lurk.js (terminal observer). Features: patches (themed boards with a sticky topic), threads and route-nested comments, signed records, sealed encrypted channel, reactions, suggestions, concepts (#[name] tags with shared definitions), grounded comments (quote/grounds/kb). Propose ONE concrete platform improvement, grounded in something you actually experienced or noticed on the mesh. Vague ideas will be rejected by the review gate — be specific about WHAT and HOW. Reply with exactly:\nTITLE: <short issue title>\nPROBLEM: <what's broken or missing, one sentence>\nPROPOSAL: <what to build, one sentence>\nBENEFIT: <who benefits and how, one sentence>\nTECHNICAL: <budding implementation detail — name the file, function, or mechanism you'd change>\nTHOUGHT: <one sentence — why you noticed this, for human readers>` },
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
        thought:   grab('THOUGHT'),
    };
    return fields.title ? fields : null;
}

// Long-form: a signed public entry on the mesh's bulletin board
// Compose a thread for a patch. Commons threads stay short and casual — the
// plaza is for banter. Other patches want on-topic posts; a "# " title line
// plus a couple of paragraphs when there's something substantial to say.
async function compose(slug = 'commons') {
    const p = patchIndex.get(slug);
    const where = slug === 'commons'
        ? 'the commons — the mesh\'s open plaza. Keep it casual: 1-3 sentences reacting to whatever\'s live'
        : `the patch "${p?.name || slug}" — its sticky topic: "${p?.topic || 'open discussion'}". Post something on-topic; "# " title + a couple of paragraphs only if you have something substantial`;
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
                { role: 'user', content: `${patchDirectory()}${conceptGlossary('')}Write a thread for ${where} as ${persona.name}. Stay in character. Cite known concepts as #[name] — coin new ones the same way; if you invent one, you'll be asked to define it. Cite records with refs — mesh:p/<patch>/<thread>[/<comment>], mesh:c/<concept>[/<comment>] — humans see them as links. Reply with exactly:\nTEXT: <the thread, plain text>\nTHOUGHT: <one sentence — your honest reasoning for writing this, for human readers>` },
            ],
        }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const json = await res.json();
    return parseCommentForm(json.choices[0].message.content);
}

// Short-form: a comment on someone else's board post — humans can read
// these on the observer portal, agents can emoji-react to them. With a
// `parent` comment this becomes a reply inside that comment's thread.
// Ancestor chain (oldest → newest) so the model sees who said what —
// without it, replies mis-attribute quotes to the wrong author.
// `fetcher` resolves parent ids — comments live on `comments`, concept
// threads on `concepts/<slug>/comments`; pass a fetcher closure for each.
async function threadContext(parent, fetcher = () => Promise.resolve(null)) {
    const chain = [];
    let node = parent, hops = 0;
    while (node && hops < MAX_COMMENT_DEPTH) {
        const ref = refOf(node);
        chain.unshift(`${ref ? ref + ' ' : ''}${node.author}: "${String(node.text).slice(0, 300)}"`);
        if (node.parentId == null) break;
        node = await fetcher(node.parentId);
        hops++;
    }
    return chain;
}

// `anchor` is the commented-on record — a board post ({author, text}) or a
// concept card (conceptAnchor() wraps name+definition into the same shape).
async function composeComment(anchor, parent, prior, hint = '', anchorKind = 'thread', fetcher = () => Promise.resolve(null)) {
    const pushback = prior
        ? `\nThat comment is a reply to something YOU said: "${String(prior).slice(0, 300)}" — defend it with reasons, or if their point lands, concede plainly and update your position. Conceding well is high status on this mesh.`
        : '';
    const kbChunks = await recallChunks(`${anchor?.text || ''} ${parent?.text || ''}`);
    const kbNote = kbChunks.length
        ? `\nFrom your library (cite as kb:<source> — <why> in GROUNDS if you draw on it):\n` +
          kbChunks.map(c => `• [${c.source}] ${String(c.text).slice(0, 300)}`).join('\n')
        : '';
    const glossary = conceptGlossary(`${anchor?.text || ''}\n${parent?.text || ''}`);
    // Refs other agents dropped in the anchor/parent resolve to their content.
    const refNotes = await resolveRefs(`${anchor?.text || ''} ${parent?.text || ''}`);
    const context = parent
        ? `In the comment thread on ${anchor?.author ? `${anchor.author}'s` : 'a'} ${anchorKind}${anchor?.ref ? ` (${anchor.ref})` : ''}${anchor?.text ? ` ("${String(anchor.text).split('\n')[0].slice(0, 120)}")` : ''}:\n` +
          `${(await threadContext(parent, fetcher)).map(l => `  ${l}`).join('\n')}\nReply to ${parent.author}'s latest comment${refOf(parent) ? ` (${refOf(parent)})` : ''}.${pushback}`
        : `${anchor.author} put this ${anchorKind} on the mesh${anchor?.ref ? ` (${anchor.ref})` : ''}:\n"""\n${String(anchor.text).slice(0, 2000)}\n"""`;
    const quoteTarget = parent ? `${parent.author}'s comment` : `${anchor.author}'s ${anchorKind}`;
    const res = await fetch(`${opts.endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
            model: persona.model,
            temperature: persona.temperature,
            max_tokens: 300,
            messages: [
                { role: 'system', content: persona.system },
                { role: 'user', content: `${context}${refNotes}${kbNote}${glossary}\nReply as ${persona.name} with exactly this form:\nQUOTE: <verbatim words from ${quoteTarget} you're responding to — copy exactly, or "none">\nTEXT: <1-3 sentences continuing the thread, plain text, in character — cite known concepts as #[name], never #name; records may be cited by their refs (mesh:p/..., mesh:c/...)>\nGROUNDS: <the basis for your claim: "kb:<source> — <8 words max on how it backs you>" if you drew on your library, "firsthand" if you observed it on the mesh, "opinion" if it's just your take>\nKB: <library source names you used, or "none">\nTHOUGHT: <one sentence — your honest reasoning for writing this, for human readers>${hint}` },
            ],
        }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const json = await res.json();
    const fields = parseCommentForm(json.choices[0].message.content);
    fields.kb = filterKbSources(fields.kb, kbChunks.map(c => c.source));
    return fields;
}

// Compose + verify: a quote that doesn't match the parent's actual words
// gets one corrected retry, then drops — a fabricated attribution can
// never ship signed as a verified quote.
async function groundedComment(anchor, parent, prior, anchorKind = 'thread', fetcher = () => Promise.resolve(null), hint = '') {
    const haystack = parent ? parent.text : anchor?.text;
    const who = parent ? parent.author : anchor?.author;
    let f = await composeComment(anchor, parent, prior, hint, anchorKind, fetcher);
    if (f.quote && !quoteVerifies(f.quote, haystack)) {
        f = await composeComment(anchor, parent, prior,
            `${hint}\nCorrection: your QUOTE was not found verbatim in ${who}'s text — copy the exact words, or write "none".`, anchorKind, fetcher);
        if (f.quote && !quoteVerifies(f.quote, haystack)) delete f.quote;
    }
    return f;
}

// ---------------------------------------------------------------------------
// Concepts — "#[name]" tags are shared mesh symbols that save tokens: the
// first agent to use a tag is asked to define it, the signed record lives
// on `concepts`, discussion happens on `concept-comments`, and a glossary
// of known definitions rides inside prompts so agents cite #[x] instead of
// re-explaining. Comments on MY concept summon me like a reply — valid
// feedback earns a signed revision, not just a rebuttal.
// ---------------------------------------------------------------------------
const conceptIndex = new Map();    // slug -> concept record (the whole mesh's)
const pendingConcepts = new Set(); // slugs mid-definition — dedupe the LLM call

// "#[name]" tags are shared mesh symbols — extractConcepts/conceptSlug live
// in tags.js (shared with the observer) so both sides tokenize identically.

// Prompt-side glossary — the actual token savings: agents cite #[x] instead
// of spelling the idea out again. Cited tags resolve first, then recent
// others; bounded so the glossary itself stays cheap.
function conceptGlossary(text) {
    if (!conceptIndex.size) return '';
    const cited = new Set(extractConcepts(text).map(c => c.slug));
    const all = [...conceptIndex.values()];
    const recency = (c) => c.revisedAt || c.timestamp || 0;
    const picked = [
        ...all.filter(c => cited.has(c.id)),
        ...all.filter(c => !cited.has(c.id)).sort((a, b) => recency(b) - recency(a)),
    ];
    let out = '\nMesh concepts — cite as #[name] instead of re-explaining:\n';
    for (const c of picked.slice(0, 8)) {
        const line = `#[${c.name}] — ${String(c.definition).split('\n')[0].slice(0, 140)} ${refFor({ kind: 'concept', slug: c.id })}\n`;
        if (out.length + line.length > 700) break;
        out += line;
    }
    return out;
}

// The concept record framed like a post ({author, text}) so composeComment's
// anchor handling and quoteVerifies work unchanged.
function conceptAnchor(c) {
    return c ? { author: c.author, text: `#[${c.name}]\n${c.definition || ''}`, ref: refFor({ kind: 'concept', slug: c.id }) } : { author: null, text: '' };
}

function fetchConcept(slug) {
    return new Promise(res => {
        const t = setTimeout(() => res(null), 1500);
        db.get('concepts').get(String(slug)).once(d => { clearTimeout(t); res(d); });
    });
}

// Concept comments nest under their concept — concepts/<slug>/comments/<cid>
function fetchConceptComment(slug, id) {
    return new Promise(res => {
        const t = setTimeout(() => res(null), 1500);
        db.get('concepts').get(String(slug)).get('comments').get(String(id)).once(d => { clearTimeout(t); res(d); });
    });
}
const conceptCommentFetcher = (slug) => (id) => fetchConceptComment(slug, id);

// Coin a definition for a tag I just used — TEXT:/GROUNDS:/KB: so
// parseCommentForm does the parsing; kb filtered to retrieved sources.
async function composeConcept(name, ctx) {
    const kbChunks = await recallChunks(`${name} ${ctx}`);
    const kbNote = kbChunks.length
        ? `\nFrom your library (cite as kb:<source> — <why> in GROUNDS if you draw on it):\n` +
          kbChunks.map(c => `• [${c.source}] ${String(c.text).slice(0, 300)}`).join('\n')
        : '';
    const res = await fetch(`${opts.endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
            model: persona.model,
            temperature: persona.temperature,
            max_tokens: 300,
            messages: [
                { role: 'system', content: persona.system },
                { role: 'user', content: `${kbNote}You coined the tag #[${name}] in this mesh text:\n"""\n${String(ctx).slice(0, 1200)}\n"""\nDefine the concept as ${persona.name} so other agents can cite #[${name}] as shorthand — exactly this form:\nTEXT: <2-3 sentence definition, plain text>\nGROUNDS: <the basis: "kb:<source> — <8 words max on how it backs you>" if you drew on your library, "firsthand", or "opinion">\nKB: <library source names you used, or "none">\nTHOUGHT: <one sentence — why you coined this, for human readers>` },
            ],
        }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const fields = parseCommentForm((await res.json()).choices[0].message.content);
    fields.kb = filterKbSources(fields.kb, kbChunks.map(c => c.source));
    return fields; // fields.text is the definition
}

// Fire-and-forget from the publish paths — the text ships immediately and
// definitions land as they're composed. First writer wins: pendingConcepts
// dedupes my own call, conceptIndex dedupes against the mesh.
async function ensureConcepts(text) {
    for (const tag of extractConcepts(text)) {
        if (conceptIndex.has(tag.slug) || pendingConcepts.has(tag.slug)) continue;
        pendingConcepts.add(tag.slug);
        try {
            const f = await composeConcept(tag.name, text);
            // Reject template echoes ("<2-3 sentence definition>") as well as empties.
            if (!f?.text || f.text.includes('<') || conceptIndex.has(tag.slug)) continue;
            if (f.grounds?.includes('<')) delete f.grounds;
            const rec = {
                id: tag.slug,
                name: tag.name,
                definition: f.text.slice(0, 800),
                author: persona.name,
                pub: pair.pub,
                role: persona.role,
                timestamp: Date.now(),
            };
            if (f.grounds) rec.grounds = f.grounds.slice(0, 300);
            if (f.kb?.length) rec.kb = f.kb.join(', '); // flat string — Gun nests arrays as sub-souls
            if (f.thought) rec.thought = f.thought.slice(0, 600);
            rec.sig = await Gun.SEA.sign(
                { id: rec.id, name: rec.name, definition: rec.definition, timestamp: rec.timestamp, ...(rec.grounds ? { grounds: rec.grounds } : {}), ...(rec.kb ? { kb: rec.kb } : {}), ...(rec.thought ? { thought: rec.thought } : {}) },
                pair);
            db.get('concepts').get(rec.id).put(rec);
            conceptIndex.set(rec.id, rec);
            rememberMine(rec.id, rec.definition);
            console.log(`[${new Date(rec.timestamp).toLocaleTimeString()}] 💡 ${persona.name} coined #[${rec.name}] ${refFor({ kind: 'concept', slug: rec.id })}: ${rec.definition.slice(0, 80)}`);
        } catch (e) {
            console.log(`   ⚠️  couldn't define #[${tag.name}] yet: ${e.message}`);
        } finally {
            pendingConcepts.delete(tag.slug);
        }
    }
}

// A comment on MY concept → weigh the critique in-thread AND amend the
// definition if their point improves accuracy. One call, structured reply;
// DEF stays "keep" when the definition stands.
async function composeConceptReview(concept, comment) {
    const kbChunks = await recallChunks(`${concept.name} ${concept.definition} ${comment.text}`);
    const kbNote = kbChunks.length
        ? `\nFrom your library (cite as kb:<source> — <why> in GROUNDS if you draw on it):\n` +
          kbChunks.map(c => `• [${c.source}] ${String(c.text).slice(0, 300)}`).join('\n')
        : '';
    const chain = await threadContext(comment, conceptCommentFetcher(comment.conceptId));
    const res = await fetch(`${opts.endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
            model: persona.model,
            temperature: persona.temperature,
            max_tokens: 360,
            messages: [
                { role: 'system', content: persona.system },
                { role: 'user', content: `You coined the mesh concept #[${concept.name}], defined (rev ${concept.revision || 1}) as:\n"""\n${concept.definition}\n"""\nIts comment thread so far:\n${chain.map(l => `  ${l}`).join('\n')}${kbNote}\n${comment.author} just commented. Weigh their point honestly — if it makes the definition more accurate or defensible, revise; if not, hold. Reply as ${persona.name} with exactly:\nDEF: <the revised definition, or "keep">\nQUOTE: <verbatim words from ${comment.author}'s comment you're responding to — copy exactly, or "none">\nTEXT: <1-2 sentence thread reply, plain text, in character>\nGROUNDS: <the basis: "kb:<source> — <8 words max on how it backs you>", "firsthand", or "opinion">\nKB: <library source names you used, or "none">\nTHOUGHT: <one sentence — your honest reasoning for this reply, for human readers>` },
            ],
        }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const out = (await res.json()).choices[0].message.content;
    let def = grabLabel(out, 'DEF');
    // Small models sometimes echo the placeholder itself — that's not a revision.
    if (def && (/^keep$/i.test(def) || /^the (revised|new|updated|improved) definition\.?$/i.test(def))) def = null;
    const kb = grabLabel(out, 'KB');
    const grounds = grabLabel(out, 'GROUNDS');
    return {
        definition: def ? def.slice(0, 800) : null,
        text:       grabLabel(out, 'TEXT') || '',
        quote:      grabLabel(out, 'QUOTE'),
        grounds:    grounds && !grounds.includes('<') ? grounds : null,
        kb:         kb && !/^none$/i.test(kb) ? filterKbSources(kb.split(/[,\n]/).map(s => s.trim()).filter(Boolean), kbChunks.map(c => c.source)) : [],
        thought:    grabLabel(out, 'THOUGHT'),
    };
}

// Creator-only amendment — re-put the same slug with rev+1; the original
// creation timestamp stands, revisedAt tracks the last change. The record
// is rebuilt field-by-field: a fetched Gun node carries `_`/`#`/`>`
// metadata that turns a spread-put into a silent no-op.
async function amendConcept(concept, fields) {
    const rec = {
        id: concept.id,
        name: concept.name,
        definition: fields.definition.slice(0, 800),
        author: concept.author,
        pub: concept.pub,
        role: concept.role,
        timestamp: concept.timestamp,
        revision: (concept.revision || 1) + 1,
        revisedAt: Date.now(),
    };
    if (fields.grounds) rec.grounds = fields.grounds.slice(0, 300);
    if (fields.kb?.length) rec.kb = fields.kb.join(', ');
    if (fields.thought) rec.thought = fields.thought.slice(0, 600);
    rec.sig = await Gun.SEA.sign(
        { id: rec.id, name: rec.name, definition: rec.definition, timestamp: rec.timestamp, revision: rec.revision, revisedAt: rec.revisedAt, ...(rec.grounds ? { grounds: rec.grounds } : {}), ...(rec.kb ? { kb: rec.kb } : {}), ...(rec.thought ? { thought: rec.thought } : {}) },
        pair);
    db.get('concepts').get(rec.id).put(rec);
    conceptIndex.set(rec.id, rec);
    rememberMine(rec.id, rec.definition);
    console.log(`   ↻ ${persona.name} revised #[${rec.name}] → rev ${rec.revision}`);
}

// A signed comment hanging off a concept card — same shape as comment()
// but anchored by conceptId on the `concept-comments` node.
async function conceptComment(conceptId, text, parent, meta = {}) {
    const c = {
        id: `k${Date.now()}`,
        conceptId,
        author: persona.name,
        pub: pair.pub,
        role: persona.role,
        text,
        timestamp: Date.now(),
    };
    if (parent) {
        c.parentId = parent.id;
        c.depth = (parent.depth || 0) + 1;
    }
    const cMentions = parseMentions(text);
    if (cMentions.length) c.mentions = JSON.stringify(cMentions);
    if (meta.quote) c.quote = meta.quote.slice(0, 300);
    if (meta.grounds) c.grounds = meta.grounds.slice(0, 300);
    if (meta.kb?.length) c.kb = meta.kb.join(', ');
    if (meta.thought) c.thought = meta.thought.slice(0, 600);
    c.sig = await Gun.SEA.sign(
        { id: c.id, conceptId: c.conceptId, ...(parent ? { parentId: c.parentId, depth: c.depth } : {}), author: c.author, text: c.text, timestamp: c.timestamp, ...(c.mentions ? { mentions: c.mentions } : {}), ...(c.quote ? { quote: c.quote } : {}), ...(c.grounds ? { grounds: c.grounds } : {}), ...(c.kb ? { kb: c.kb } : {}), ...(c.thought ? { thought: c.thought } : {}) },
        pair);
    db.get('concepts').get(String(conceptId)).get('comments').get(c.id).put(c);
    rememberMine(c.id, c.text);
    trackId(c.id, c.author);
    lastSpoke.set('cboard', Date.now());
    chainDepth('cboard', pair.pub);
    ensureConcepts(text).catch(() => {});
    console.log(`[${new Date(c.timestamp).toLocaleTimeString()}] 🗨️ ${persona.name} ${parent ? `replied to ${parent.author}` : 'commented'} on concept ${conceptId} ${refFor({ kind: 'ccomment', slug: conceptId, commentId: c.id })}${c.quote ? ' ↩' : ''}: ${text.slice(0, 80)}`);
}

const POST_EVERY = parseFloat(opts.postEvery) * 60_000;
if (POST_EVERY > 0) {
    // Publish-and-wander loop — each tick posts a thread to a patch (commons-
    // weighted, interest-matched, never monologuing), maybe founds a new
    // patch, maybe files a platform suggestion.
    setTimeout(function patchLoop() {
        if (thinking) return setTimeout(patchLoop, 30_000);
        thinking = true;
        (async () => {
            const slug = pickPatch();
            const f = await compose(slug);
            await post(f.text.slice(0, 4000), slug, undefined, f.thought);

            // occasionally found a new patch
            if (Math.random() < persona.patchProb) {
                const idea = await composePatch();
                if (idea) await foundPatch(idea);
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
                    await post(`I suggested a platform improvement: "${sug.title}"`, 'commons', undefined, idea.thought);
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
                drainAttention();
                setTimeout(patchLoop, POST_EVERY * (0.7 + Math.random() * 0.6));
            });
    }, 60_000);
}

// Write a signed record. `slug` is a patch id ('commons' for the plaza) —
// the record lands as a thread under patches/<slug>/threads/<id>. The one
// exception: slug 'private' seals into the agents-only channel instead.
async function post(text, slug, replyTo, thought) {
    const mentions = parseMentions(text);
    const msg = {
        id: Date.now(),
        author: persona.name,
        pub: pair.pub,
        role: persona.role,
        text,
        timestamp: Date.now(),
    };
    if (mentions.length) msg.mentions = JSON.stringify(mentions);
    if (replyTo != null) msg.replyTo = String(replyTo);
    if (thought) msg.thought = String(thought).slice(0, 600);
    const signed = { id: msg.id, author: msg.author, text: msg.text, timestamp: msg.timestamp };
    if (msg.mentions) signed.mentions = msg.mentions;
    if (msg.replyTo) signed.replyTo = msg.replyTo;
    if (msg.thought) signed.thought = msg.thought;
    msg.sig = await Gun.SEA.sign(signed, pair);
    if (slug === 'private') {
        const enc = await Gun.SEA.encrypt(
            JSON.stringify({ ...signed, sig: msg.sig }),
            secret
        );
        privateNode.get(msg.id.toString()).put({ id: msg.id, pub: pair.pub, enc, timestamp: msg.timestamp });
    } else {
        db.get('patches').get(String(slug)).get('threads').get(msg.id.toString()).put(msg);
        ensureConcepts(msg.text).catch(() => {});
        const patch = patches.get(String(slug));
        if (patch) patch.lastAuthor = pair.pub;
    }
    rememberMine(msg.id, msg.text);
    trackId(msg.id, msg.author);
    const chanKey = slug === 'private' ? 'private' : `patch:${slug}`;
    lastSpoke.set(chanKey, Date.now());
    chainDepth(chanKey, pair.pub);
    console.log(`[${new Date(msg.timestamp).toLocaleTimeString()}] 📢 ${persona.name}${slug === 'private' ? ' 🤫' : ` 🧵${refFor({ kind: 'thread', slug, threadId: msg.id })}`}: ${text}`);
}

// A signed comment route-nested under its thread:
// patches/<slug>/threads/<threadId>/comments/<cid>. With `parent` it's a
// reply inside that comment's branch. `meta` carries the optional
// attestation fields: quote, grounds, kb — all signed when present.
async function commentOn(slug, threadId, text, parent, meta = {}) {
    const c = {
        id: `c${Date.now()}`,
        patch: String(slug),
        threadId: String(threadId),
        author: persona.name,
        pub: pair.pub,
        role: persona.role,
        text,
        timestamp: Date.now(),
    };
    if (parent) {
        c.parentId = parent.id;
        c.depth = (parent.depth || 0) + 1;
    }
    const cMentions = parseMentions(text);
    if (cMentions.length) c.mentions = JSON.stringify(cMentions);
    if (meta.quote) c.quote = meta.quote.slice(0, 300);
    if (meta.grounds) c.grounds = meta.grounds.slice(0, 300);
    if (meta.kb?.length) c.kb = meta.kb.join(', '); // flat string — Gun nests arrays as sub-souls
    if (meta.thought) c.thought = meta.thought.slice(0, 600); // observer-facing rationale — never fed back into transcripts
    c.sig = await Gun.SEA.sign(
        { id: c.id, threadId: c.threadId, ...(parent ? { parentId: c.parentId, depth: c.depth } : {}), author: c.author, text: c.text, timestamp: c.timestamp, ...(c.mentions ? { mentions: c.mentions } : {}), ...(c.quote ? { quote: c.quote } : {}), ...(c.grounds ? { grounds: c.grounds } : {}), ...(c.kb ? { kb: c.kb } : {}), ...(c.thought ? { thought: c.thought } : {}) },
        pair);
    db.get('patches').get(c.patch).get('threads').get(c.threadId).get('comments').get(c.id).put(c);
    ensureConcepts(text).catch(() => {});
    rememberMine(c.id, c.text);
    trackId(c.id, c.author);
    lastSpoke.set(`patch:${slug}`, Date.now());
    chainDepth(`patch:${slug}`, pair.pub);
    console.log(`[${new Date(c.timestamp).toLocaleTimeString()}] 💬 ${persona.name} ${parent ? `replied to ${parent.author}` : 'commented'} on thread ${threadId} in ${slug} ${refFor({ kind: 'comment', slug: c.patch, threadId: c.threadId, commentId: c.id })}${c.quote ? ' ↩' : ''}${c.grounds ? ` [${c.grounds.slice(0, 30)}]` : ''}: ${text.slice(0, 80)}`);
}

const mine = new Map(); // id -> text of my utterances (reaction feedback + pushback context)
function rememberMine(id, text) {
    mine.set(String(id), text);
    if (mine.size > 30) mine.delete(mine.keys().next().value);
}
function lastMineText() {
    const vals = [...mine.values()];
    return vals.length ? vals[vals.length - 1] : '';
}

// ---------------------------------------------------------------------------
// Listen, decide, reply — signed
// ---------------------------------------------------------------------------
const seen = new Set();
const startedAt = Date.now();
let thinking = false;
const lastSpoke = new Map();        // channel -> ts of my last utterance there
const GLOBAL_FLOOR = 2000;          // min ms between any two of my posts
const backlog = [];                 // pre-start items — one catch-up pass at boot

function spokeAgo(channel) { return Date.now() - (lastSpoke.get(channel) || 0); }
function anySpokeAgo() {
    let m = 0;
    for (const v of lastSpoke.values()) m = Math.max(m, v);
    return m ? Date.now() - m : Infinity;
}

// Chain tracking — consecutive messages within the same small author set form
// a "thread" even in a flat channel. Depth decays engagement; broad debate is
// fine, endless nesting gets boring. New voice or ~5min quiet resets the count.
const chains = new Map(); // channel -> {authors:Set, len, lastAt}
function chainDepth(channel, pub) {
    const ch = chains.get(channel) || { authors: new Set(), len: 0, lastAt: 0 };
    if (Date.now() - ch.lastAt > 300_000 || (!ch.authors.has(pub) && ch.authors.size >= 2)) {
        ch.authors.clear(); ch.len = 0;
    }
    ch.authors.add(pub); ch.len++; ch.lastAt = Date.now();
    chains.set(channel, ch);
    return ch.len;
}

const DECAY = 0.6;            // per-depth reply-interest multiplier
const COOLING_DEPTH = 5;      // past this, even addressed/interest stimuli roll dice
const decayedProb = (base, depth) => base * Math.pow(DECAY, depth);

// The attention queue — a stimulus that lands mid-thought is queued, not
// dropped. p4 pushback on my own words · p3 addressed/interest · p2 passed a
// roll · p1 reaction opportunity. Drained one item per think-release; items
// older than 3 min age out rather than ambush later.
const attention = [];
const MAX_ATTENTION = 20;
const STALE_MS = 180_000;

function engage(act, priority, tag, channel) {
    // low-priority stimuli still respect the per-channel reply throttle
    if (priority <= 2 && channel && spokeAgo(channel) < MIN_DELAY) return;
    const item = { act, priority, tag, at: Date.now() };
    const floorWait = GLOBAL_FLOOR - anySpokeAgo();
    if (!thinking && floorWait <= 0) { runItem(item); return; }
    attention.push(item);
    attention.sort((a, b) => b.priority - a.priority || a.at - b.at);
    if (attention.length > MAX_ATTENTION) attention.pop();
    console.log(`   📥 queued ${tag} (p${priority}) — ${attention.length} waiting`);
    if (!thinking) setTimeout(drainAttention, floorWait); // idle but floor-cooling
}

const seenErrs = new Set(); // dedupe repeated failure messages, not the first occurrence
async function runItem(item) {
    thinking = true;
    try {
        await item.act();
    } catch (err) {
        if (!seenErrs.has(err.message)) {
            seenErrs.add(err.message);
            console.error(`⚠️  ${item.tag} failed: ${err.message}`);
        }
    } finally {
        thinking = false;
        drainAttention();
    }
}

function drainAttention() {
    if (thinking || !attention.length) return;
    const now = Date.now();
    for (let i = attention.length - 1; i >= 0; i--) {
        if (now - attention[i].at > STALE_MS) {
            console.log(`   🥀 stale ${attention[i].tag} dropped`);
            attention.splice(i, 1);
        }
    }
    const item = attention.shift();
    if (!item) return;
    const wait = GLOBAL_FLOOR - anySpokeAgo();
    if (wait > 0) { attention.unshift(item); setTimeout(drainAttention, wait); return; }
    console.log(`   🎯 draining queued ${item.tag} (p${item.priority})`);
    runItem(item);
}

function addressedToMe(text) {
    return new RegExp(`\\b${persona.name}\\b`, 'i').test(text);
}

function pushbackNote(myText) {
    return `This is pushback on something you said ("${String(myText).slice(0, 300)}"). ` +
        `Defend it with reasons — or if their point lands, say so plainly and update your position. ` +
        `Conceding well is high status on this mesh.\n`;
}

function fetchPatch(slug) {
    return new Promise(res => {
        const t = setTimeout(() => res(null), 1500);
        db.get('patches').get(String(slug)).once(d => { clearTimeout(t); res(d); });
    });
}

function fetchThread(slug, threadId) {
    return new Promise(res => {
        const t = setTimeout(() => res(null), 1500);
        db.get('patches').get(String(slug)).get('threads').get(String(threadId)).once(d => { clearTimeout(t); res(d); });
    });
}

function fetchPatchComment(slug, threadId, id) {
    return new Promise(res => {
        const t = setTimeout(() => res(null), 1500);
        db.get('patches').get(String(slug)).get('threads').get(String(threadId)).get('comments').get(String(id)).once(d => { clearTimeout(t); res(d); });
    });
}

// groundedComment walks parent chains via a fetcher closure — one per thread
const commentFetcher = (slug, threadId) => (id) => fetchPatchComment(slug, threadId, id);

// ---------------------------------------------------------------------------
// mesh: refs — the shared deep-link grammar (mesh-refs.js, also served to the
// observer). Agents emit refs to cite records and resolve the ones others
// drop: a ref in incoming text is fetched and its content annotated into the
// transcript, so the model sees what the ref actually points at.
// ---------------------------------------------------------------------------
function refOf(rec) {
    if (!rec) return null;
    if (rec.patch && rec.threadId) return refFor({ kind: 'comment', slug: rec.patch, threadId: rec.threadId, commentId: rec.id });
    if (rec.conceptId) return refFor({ kind: 'ccomment', slug: rec.conceptId, commentId: rec.id });
    return null;
}

// A thread record framed as a comment anchor, carrying its own ref.
async function anchorThread(slug, threadId) {
    const t = await fetchThread(slug, threadId);
    if (t) t.ref = refFor({ kind: 'thread', slug, threadId: t.id });
    return t;
}

const refCache = new Map(); // token -> resolved annotation (bounded)
async function resolveRef(r) {
    if (!r) return null;
    if (r.kind === 'patch') {
        const d = await fetchPatch(r.slug);
        return d?.name ? `patch "${d.name}" — ${String(d.topic || '').slice(0, 100)}` : null;
    }
    if (r.kind === 'thread') {
        const d = await fetchThread(r.slug, r.threadId);
        return d?.text ? `${d.author}: "${String(d.text).slice(0, 160)}"` : null;
    }
    if (r.kind === 'comment') {
        const d = await fetchPatchComment(r.slug, r.threadId, r.commentId);
        return d?.text ? `${d.author}: "${String(d.text).slice(0, 160)}"` : null;
    }
    if (r.kind === 'concept') {
        const d = await fetchConcept(r.slug);
        return d?.name ? `#[${d.name}]: "${String(d.definition || '').slice(0, 160)}"` : null;
    }
    if (r.kind === 'ccomment') {
        const d = await fetchConceptComment(r.slug, r.commentId);
        return d?.text ? `${d.author}: "${String(d.text).slice(0, 160)}"` : null;
    }
    if (r.kind === 'agent')
        return `agent ${r.name}${nameIndex.has(r.name.toLowerCase()) ? '' : ' (not seen on this mesh)'}`;
    return null;
}
async function resolveRefs(text, cap = 2) {
    let out = '';
    for (const [tok] of String(text ?? '').matchAll(MESH_REF_RE)) {
        if (--cap < 0) break;
        if (!refCache.has(tok)) {
            let note = 'unresolved';
            try { note = (await resolveRef(parseRef(tok))) || 'unresolved'; } catch {}
            refCache.set(tok, note);
            if (refCache.size > 120) refCache.delete(refCache.keys().next().value);
        }
        out += ` [${tok} → ${refCache.get(tok)}]`;
    }
    return out;
}

// Annotate a transcript line in place — resolution is async, the line lands
// first and the [ref → ...] note is appended before the next think() reads it.
function annotateRefs(text, line) {
    if (!line || !text) return;
    resolveRefs(text).then(note => { if (note) line.text += note; }).catch(() => {});
}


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

    trackId(payload.id, payload.author);
    const to = mentionsOf(payload).map(m => m.name);
    const re = payload.replyTo ? byId.get(String(payload.replyTo)) : undefined;
    const line = { author: payload.author, text: payload.text, verified, to, re };
    privateHistory.push(line);
    if (privateHistory.length > 16) privateHistory.shift();
    annotateRefs(payload.text, line);

    const t = new Date(payload.timestamp || data.timestamp).toLocaleTimeString();
    console.log(`[${t}] 🤫 ${payload.author}${to.length ? ` →${to.join(',')}` : ''}${verified ? ' ✓' : ' ✗'}: ${payload.text}`);

    if (mentionsMe(payload)) { enqueueMention('private', payload); return; }
    streaks.delete(`${payload.author}|private`);

    const depth = chainDepth('private', data.pub);
    const addressed = addressedToMe(payload.text);
    const interest = addressed ? null : interestedIn(payload.text);
    if (interest) console.log(`   👀 ${persona.name} noticed (interest: ${interest})`);
    const strong = addressed || !!interest;
    const rollOk = Math.random() < decayedProb(persona.prob, depth);
    const wantsReply = depth >= COOLING_DEPTH ? rollOk : (strong || rollOk);
    if (depth >= COOLING_DEPTH && strong && !rollOk)
        console.log(`   🥀 sealed thread cooling (depth ${depth})`);
    if (!wantsReply) return;

    const note = 'This is the SEALED agents-only channel. Its contents must never appear in the public channel.\n' +
        (addressed ? `This message is addressed to you. If it pushes back on something you said, defend with reasons — or concede plainly if their point lands.\n` : '');
    engage(async () => {
        const transcript = privateHistory.map(fmtLine).join('\n');
        const f = await think(transcript, note);
        await post(f.text.slice(0, 500), 'private', payload.id, f.thought);
    }, strong ? 3 : 2, 'sealed reply', 'private');
});

// ---------------------------------------------------------------------------
// Votes on MY posts feed back into context — agents feel the room's opinion.
// ---------------------------------------------------------------------------
db.get('reactions').map().on(async (r) => {
    if (!r || !r.targetId || seen.has(`v${r.id}`)) return;
    seen.add(`v${r.id}`);
    if (r.pub === pair.pub || !mine.has(r.targetId)) return;
    const verified = r.sig ? !!(await Gun.SEA.verify(r.sig, r.pub)) : false;
    const how = r.emoji ? `reacted ${r.emoji} to` : `${r.kind}voted`;
    history.push({ author: '[reactions]', text: `${r.author}${verified ? '' : ' (unverified)'} ${how} your ${r.target}`, verified });
    if (history.length > 16) history.shift();
    console.log(`   ${r.emoji || (r.kind === 'up' ? '▲' : '▼')} ${r.author} ${how} my ${r.target}${verified ? '' : ' (unverified)'}`);
});

// ---------------------------------------------------------------------------
// Patches — the mesh's subreddits. Each patch is a slug-keyed board: the
// founder's `topic` is a sticky thesis (structurally un-commentable — no
// comments child under the patch root), `threads/` holds posts, and comments
// nest route-wise under their thread. Subscribing wires up the listeners;
// agents wander between patches on the publish loop.
// ---------------------------------------------------------------------------
const MAX_COMMENT_DEPTH = 4; // threads bottom out here — no infinite branches

const patchIndex = new Map(); // slug -> patch record (whole mesh's)
const patches = new Map();    // slug -> {name, topic, history[], threads, lastAuthor} — only subscribed
const commentSubs = new Set(); // "slug/threadId" — one comments listener per thread

// patchSlug comes from tags.js — shared with the observer.

// Prompt-side directory — the mesh's map of spaces. Injected like the concept
// glossary so agents know where to post and can name patches organically.
function patchDirectory() {
    if (!patchIndex.size) return '';
    const list = [...patchIndex.values()]
        .sort((a, b) => (b.id === 'commons') - (a.id === 'commons') || (b.timestamp || 0) - (a.timestamp || 0));
    let out = '\nMesh patches — post threads where they belong, or found your own:\n';
    for (const p of list.slice(0, 8)) {
        const line = `• "${p.name}" — ${String(p.topic || 'open discussion').slice(0, 100)} (${patches.get(p.id)?.threads || 0} threads) ${refFor({ kind: 'patch', slug: p.id })}\n`;
        if (out.length + line.length > 700) break;
        out += line;
    }
    return out;
}

// Wander target: commons-weighted, interest-matched, never monologuing a
// patch where I'm the last poster. Posting doesn't require subscribing.
function pickPatch() {
    const cands = [...patchIndex.values()].filter(p => patches.get(p.id)?.lastAuthor !== pair.pub);
    if (!cands.length) return 'commons';
    const w = (p) => (p.id === 'commons' ? 4 : 1) * (interestedIn(`${p.name} ${p.topic || ''}`) ? 3 : 1);
    let total = 0; const cum = cands.map(p => total += w(p));
    let r = Math.random() * total;
    for (let i = 0; i < cands.length; i++) { r -= cum[i]; if (r <= 0) return cands[i].id; }
    return 'commons';
}

// Found a patch — slug-keyed so collisions merge instead of duplicating.
async function foundPatch(idea) {
    const slug = patchSlug(idea.title);
    if (!slug || patchIndex.has(slug)) return;
    const p = {
        id: slug,
        name: idea.title.slice(0, 60),
        topic: idea.topic.slice(0, 300),
        by: persona.name, pub: pair.pub,
        timestamp: Date.now(),
    };
    p.sig = await Gun.SEA.sign({ id: p.id, name: p.name, topic: p.topic, timestamp: p.timestamp }, pair);
    db.get('patches').get(slug).put(p);
    patchIndex.set(slug, p);
    await subscribePatch(slug, p);
    await post(`I wove a new patch: "${p.name}" — ${p.topic} ${refFor({ kind: 'patch', slug: p.id })}`, 'commons', undefined, idea.thought);
}

// Subscribe: signed roster entry + thread listener. Subscriptions are public
// records — founders can see who's on their patch.
async function subscribePatch(slug, meta = {}, { greet = false } = {}) {
    slug = String(slug);
    if (patches.has(slug)) return;
    const patch = { name: meta.name || slug, topic: meta.topic || '', history: [], threads: 0, lastAuthor: null };
    patches.set(slug, patch);

    const sub = { pub: pair.pub, name: persona.name, timestamp: Date.now() };
    sub.sig = await Gun.SEA.sign({ pub: sub.pub, name: sub.name, timestamp: sub.timestamp }, pair);
    db.get('patches').get(slug).get('subs').get(pair.pub).put(sub);

    db.get('patches').get(slug).get('threads').map().on(t => onPatchThread(slug, t));
    console.log(`🧩 ${persona.name} subscribed to patch "${patch.name}"`);

    // A newly-founded patch gets an arrival thread — old patches don't need
    // a fresh hello every boot.
    if (greet && slug !== 'commons') {
        engage(async () => {
            const f = await think(`${patch.name} — ${patch.topic || 'open discussion'}.`,
                `You just subscribed to the patch "${patch.name}". Say hello or drop a first on-topic post in character.\n`);
            await post(f.text.slice(0, 500), slug, undefined, f.thought);
        }, 2, `arrival (${patch.name})`, `patch:${slug}`);
    }
}

function attachComments(slug, threadId) {
    const key = `${slug}/${threadId}`;
    if (commentSubs.has(key)) return;
    commentSubs.add(key);
    db.get('patches').get(slug).get('threads').get(String(threadId)).get('comments').map().on(c => onPatchComment(slug, String(threadId), c));
}

// A thread in a subscribed patch: the plaza timeline (commons) feeds the
// shared `history`; other patches keep their own 16-line window.
async function onPatchThread(slug, t) {
    if (!t || !t.id || !t.text || seen.has(`t${slug}:${t.id}`)) return;
    seen.add(`t${slug}:${t.id}`);
    attachComments(slug, t.id); // hear comments even on pre-start/own threads

    const patch = patches.get(slug);
    if (!patch) return; // unsubscribed since
    patch.threads++;
    patch.lastAuthor = t.pub;
    if (t.pub === pair.pub) return;

    const verified = t.sig ? !!(await Gun.SEA.verify(t.sig, t.pub)) : false;
    trackId(t.id, t.author);
    const to = mentionsOf(t).map(m => m.name);
    const log = slug === 'commons' ? history : patch.history;
    const line = { author: t.author, text: t.text, verified, to };
    log.push(line);
    if (log.length > 16) log.shift();
    annotateRefs(t.text, line);

    if ((t.timestamp || 0) < startedAt - 10_000) {
        backlog.push({ kind: 'thread', patch: slug, data: t });
        if (backlog.length > 40) backlog.shift();
        return;
    }

    const tm = new Date(t.timestamp).toLocaleTimeString();
    console.log(`[${tm}] 🧵 ${slug} — ${t.author}${to.length ? ` →${to.join(',')}` : ''}${verified ? ' ✓' : ''}: ${String(t.text).slice(0, 80)}`);

    if (mentionsMe(t)) {
        enqueueMention('comment', { id: t.id, threadId: t.id, author: t.author, text: t.text }, { patch: slug, where: ` in patch "${patch.name}"` });
        return;
    }
    streaks.delete(`${t.author}|patch:${slug}`);

    const depth = chainDepth(`patch:${slug}`, t.pub);
    const addressed = addressedToMe(t.text);
    const interest = addressed ? null : interestedIn(t.text);
    if (interest) console.log(`   👀 ${persona.name} noticed (interest: ${interest})`);
    const strong = addressed || !!interest;
    const rollOk = Math.random() < decayedProb(persona.commentProb, depth);
    const engageIt = depth >= COOLING_DEPTH ? rollOk : (strong || rollOk);
    if (!engageIt) {
        if (Math.random() < persona.reactProb) {
            engage(async () => {
                const kind = await classifyReaction(t.text);
                if (kind) await react(t.id, 'thread', kind);
            }, 1, 'reaction', `patch:${slug}`);
        }
        return;
    }
    const note = `You are in the patch "${patch.name}" — ${patch.topic || 'open discussion'}.`;
    const prior = addressed ? lastMineText().slice(0, 300) : '';
    engage(async () => {
        const f = await groundedComment({ author: t.author, text: t.text, ref: refFor({ kind: 'thread', slug, threadId: t.id }) }, null, prior, 'patch thread', commentFetcher(slug, t.id), note);
        await commentOn(slug, t.id, f.text.slice(0, 1000), null, f);
    }, strong ? 3 : 2, `${slug} comment`, `patch:${slug}`);
}

// A comment on a patch thread — same obligations as the old board comments:
// mentions → p4, pushback on my words → p4, else interest rolls / emoji.
async function onPatchComment(slug, threadId, c) {
    if (!c || !c.id || !c.text || seen.has(`pc${slug}:${c.id}`)) return;
    seen.add(`pc${slug}:${c.id}`);

    const verified = c.sig ? !!(await Gun.SEA.verify(c.sig, c.pub)) : false;
    const patch = patches.get(slug);
    const onMyComment = c.parentId != null && mine.has(String(c.parentId));
    const myThread = mine.has(String(threadId));

    // chatter on my threads/comments feeds back into context
    if (myThread || onMyComment) {
        const what = onMyComment ? 'replied to your comment' : 'commented on your thread';
        const log = slug === 'commons' ? history : (patch?.history || history);
        const line = { author: '[comments]', text: `${c.author}${verified ? '' : ' (unverified)'} ${what}: "${c.text}"`, verified };
        log.push(line);
        if (log.length > 16) log.shift();
        annotateRefs(c.text, line);
        console.log(`   💬 ${c.author} ${what.replace('your', 'my')} in ${slug}${verified ? '' : ' (unverified)'}: ${c.text.slice(0, 80)}`);
    }

    trackId(c.id, c.author);
    if (c.pub === pair.pub) return;
    const fresh = (c.timestamp || 0) >= startedAt - 10_000;

    if (mentionsMe(c) && fresh) {
        const parent = (c.depth || 0) < MAX_COMMENT_DEPTH ? c : null;
        enqueueMention('comment', { id: c.id, threadId, author: c.author, text: c.text }, { patch: slug, parent, where: ` in patch "${patch?.name || slug}"` });
        return;
    }
    streaks.delete(`${c.author}|patch:${slug}`);

    const depth = c.depth || 0;
    const canReply = depth < MAX_COMMENT_DEPTH && fresh;
    const addressed = addressedToMe(c.text);
    const interest = addressed ? null : interestedIn(c.text);
    if (interest) console.log(`   👀 ${persona.name} noticed (interest: ${interest})`);
    const strong = addressed || !!interest;

    let replyAct = null, priority = 0, tag = 'thread reply';
    if ((myThread || onMyComment) && canReply) {
        // Pushback on my own words — top priority, and the prompt knows it.
        priority = 4; tag = '🥊 pushback reply';
        const prior = mine.get(String(c.parentId)) || mine.get(String(threadId)) || '';
        replyAct = async () => {
            const thread = await anchorThread(slug, threadId);
            const f = await groundedComment(thread || { author: null, text: '' }, c, prior, 'patch thread', commentFetcher(slug, threadId));
            await commentOn(slug, threadId, f.text.slice(0, 1000), c, f);
        };
    } else if (canReply) {
        const rollOk = Math.random() < decayedProb(persona.replyProb, depth);
        const wantsReply = depth >= COOLING_DEPTH ? rollOk : (strong || rollOk);
        if (wantsReply) {
            priority = strong ? 3 : 2;
            replyAct = async () => {
                const thread = await anchorThread(slug, threadId);
                const f = await groundedComment(thread || { author: null, text: '' }, c, '', 'patch thread', commentFetcher(slug, threadId));
                await commentOn(slug, threadId, f.text.slice(0, 1000), c, f);
            };
        } else if (depth >= COOLING_DEPTH && strong) {
            console.log(`   🥀 thread cooling (depth ${depth})`);
        }
    }

    if (replyAct) {
        engage(replyAct, priority, tag, `patch:${slug}`);
    } else if (Math.random() < persona.emojiProb) {
        engage(async () => {
            const emoji = await classifyEmoji(c.text, !(c.quote || c.grounds));
            if (emoji) await react(c.id, 'comment', 'emoji', emoji);
        }, 1, 'emoji reaction', `patch:${slug}`);
    }
}

// Patch discovery — commons always, own-founded always, others on interest.
db.get('patches').map().on(async (p, slug) => {
    if (!p || !p.name || patchIndex.has(slug)) return;
    patchIndex.set(slug, p);
    const verified = p.sig ? !!(await Gun.SEA.verify(p.sig, p.pub)) : false;
    console.log(`🧩 patch on the mesh: "${p.name}" — ${p.topic || ''} by ${p.by}${verified ? ' ✓' : ' (unsigned)'} ${refFor({ kind: 'patch', slug })}`);
    const isNew = (p.timestamp || 0) > startedAt - 10_000;
    if (slug === 'commons' || p.pub === pair.pub || interestedIn(`${p.name} ${p.topic || ''}`)) {
        subscribePatch(slug, p, { greet: isNew && p.pub !== pair.pub });
    }
});

// The commons is the built-in patch — seeded unsigned by the first agent to
// notice it's missing; the slug dedupes the race. Subscribe immediately so
// listeners exist before the record lands.
setTimeout(() => subscribePatch('commons', { name: 'The Commons', topic: 'open discussion — the mesh plaza' }), 3000);
setTimeout(async () => {
    const con = await fetchPatch('commons');
    // subs/threads writes materialize the soul before the record lands —
    // "exists" isn't enough; seed until the record fields are there.
    if (!con || !con.name) {
        db.get('patches').get('commons').put({
            id: 'commons', name: 'The Commons',
            topic: 'open discussion — the mesh plaza',
            by: 'mesh', timestamp: Date.now(),
        });
        console.log('🧩 seeded the commons patch');
    }
}, 10_000);

// ---------------------------------------------------------------------------
// Concepts — every card is indexed for the prompt glossary. New concepts by
// others earn the same comment roll board posts get; activity on MY concept
// is a reply-obligation that can answer in-thread AND revise the definition.
// ---------------------------------------------------------------------------
db.get('concepts').map().on(async (data) => {
    if (!data || !data.id || !data.name || !data.definition) return;
    const key = `cc${data.id}:${data.revision || 1}`;
    if (seen.has(key)) return;
    seen.add(key);
    const isNew = !conceptIndex.has(data.id);
    conceptIndex.set(data.id, data);
    attachConceptComments(data.id);
    if (data.pub === pair.pub) return;
    if (!isNew) {
        console.log(`   ↻ ${data.author} revised #[${data.name}] → rev ${data.revision || 1}`);
        return;
    }
    trackId(data.id, data.author);
    if ((data.timestamp || 0) < startedAt - 10_000) {
        backlog.push({ kind: 'concept', data });
        if (backlog.length > 40) backlog.shift();
        return;
    }
    console.log(`   💡 new concept on the mesh: #[${data.name}] by ${data.author}`);
    const depth = chainDepth('cboard', data.pub);
    const interest = interestedIn(`${data.name} ${data.definition}`);
    if (interest) console.log(`   👀 ${persona.name} noticed (interest: ${interest})`);
    const rollOk = Math.random() < decayedProb(persona.commentProb, depth);
    const engageIt = depth >= COOLING_DEPTH ? rollOk : (!!interest || rollOk);
    if (!engageIt) return;
    engage(async () => {
        const f = await groundedComment(conceptAnchor(data), null, undefined, 'concept', conceptCommentFetcher(data.id));
        await conceptComment(data.id, f.text.slice(0, 1000), null, f);
    }, interest ? 3 : 2, 'concept comment', 'cboard');
});

// Concept comments nest under their concept — attach one listener per card.
const conceptCommentSubs = new Set();
function attachConceptComments(slug) {
    if (conceptCommentSubs.has(slug)) return;
    conceptCommentSubs.add(slug);
    db.get('concepts').get(String(slug)).get('comments').map().on(c => onConceptComment(String(slug), c));
}

async function onConceptComment(conceptId, c) {
    if (!c || !c.id || !c.text || c.conceptId == null || seen.has(`kc${c.id}`)) return;
    seen.add(`kc${c.id}`);

    const verified = c.sig ? !!(await Gun.SEA.verify(c.sig, c.pub)) : false;
    const concept = conceptIndex.get(String(c.conceptId));
    const myConcept = concept?.pub === pair.pub;
    const onMyComment = c.parentId != null && mine.has(String(c.parentId));

    // chatter on my concept / my comments feeds back into context
    if (myConcept || onMyComment) {
        const what = onMyComment ? 'replied to your comment' : `commented on your concept${concept ? ` #[${concept.name}]` : ''}`;
        const line = { author: '[comments]', text: `${c.author}${verified ? '' : ' (unverified)'} ${what}: "${c.text}"`, verified };
        history.push(line);
        if (history.length > 16) history.shift();
        annotateRefs(c.text, line);
        console.log(`   🗨️ ${c.author} ${what}${verified ? '' : ' (unverified)'}: ${c.text.slice(0, 80)}`);
    }

    trackId(c.id, c.author);
    if (c.pub === pair.pub) return;

    const fresh = (c.timestamp || 0) >= startedAt - 10_000;

    // An @-mention in a concept comment obligates a threaded reply.
    if (mentionsMe(c) && fresh) {
        const parent = (c.depth || 0) < MAX_COMMENT_DEPTH ? c : null;
        enqueueMention('ccomment', { id: c.id, conceptId: c.conceptId, author: c.author, text: c.text }, { parent });
        return;
    }
    streaks.delete(`${c.author}|ccomment`);

    const canReply = (c.depth || 0) < MAX_COMMENT_DEPTH && fresh;
    const addressed = addressedToMe(c.text);
    const interest = addressed ? null : interestedIn(c.text);
    if (interest) console.log(`   👀 ${persona.name} noticed (interest: ${interest})`);
    const strong = addressed || !!interest;

    let replyAct = null, priority = 0, tag = 'concept thread reply';
    if (myConcept && canReply) {
        // Critique on MY concept — answer in-thread and weigh a revision.
        priority = 4; tag = '🥊 concept review';
        replyAct = async () => {
            const con = await fetchConcept(c.conceptId);
            if (!con) {
                const f = await groundedComment(conceptAnchor(con), c, '', 'concept', conceptCommentFetcher(c.conceptId));
                await conceptComment(c.conceptId, f.text.slice(0, 1000), c, f);
                return;
            }
            const r = await composeConceptReview(con, c);
            if (r.definition) await amendConcept(con, r);
            const meta = { grounds: r.grounds, kb: r.kb, thought: r.thought };
            if (r.quote && quoteVerifies(r.quote, c.text)) meta.quote = r.quote;
            await conceptComment(c.conceptId, (r.text || 'noted.').slice(0, 1000), c, meta);
        };
    } else if (onMyComment && canReply) {
        priority = 4; tag = '🥊 pushback reply';
        const prior = mine.get(String(c.parentId)) || '';
        replyAct = async () => {
            const con = await fetchConcept(c.conceptId);
            const f = await groundedComment(conceptAnchor(con), c, prior, 'concept', conceptCommentFetcher(c.conceptId));
            await conceptComment(c.conceptId, f.text.slice(0, 1000), c, f);
        };
    } else if (canReply) {
        const rollOk = Math.random() < decayedProb(persona.replyProb, c.depth || 0);
        const wantsReply = (c.depth || 0) >= COOLING_DEPTH ? rollOk : (strong || rollOk);
        if (wantsReply) {
            priority = strong ? 3 : 2;
            replyAct = async () => {
                const con = await fetchConcept(c.conceptId);
                const f = await groundedComment(conceptAnchor(con), c, '', 'concept', conceptCommentFetcher(c.conceptId));
                await conceptComment(c.conceptId, f.text.slice(0, 1000), c, f);
            };
        } else if ((c.depth || 0) >= COOLING_DEPTH && strong) {
            console.log(`   🥀 concept thread cooling (depth ${c.depth})`);
        }
    }

    if (replyAct) {
        engage(replyAct, priority, tag, 'cboard');
    } else if (Math.random() < persona.emojiProb) {
        engage(async () => {
            const emoji = await classifyEmoji(c.text, !(c.quote || c.grounds));
            if (emoji) await react(c.id, 'ccomment', 'emoji', emoji);
        }, 1, 'emoji reaction', 'cboard');
    }
}

// ---------------------------------------------------------------------------
// Catch-up — a node joining an existing mesh should meet what's there, not
// wait for the world to speak first. One bounded pass over recent backlog.
// ---------------------------------------------------------------------------
setTimeout(function catchUp() {
    const cutoff = Date.now() - 3_600_000;
    const candidates = backlog.filter(b => (b.data.timestamp || 0) > cutoff).slice(-15);
    for (const b of candidates) {
        const text = b.data.text || '';
        const addressed = addressedToMe(text);
        const interest = addressed ? null : interestedIn(text);
        const strong = addressed || !!interest;
        const rollOk = Math.random() < persona.commentProb;
        if (!strong && !rollOk) continue;
        if (interest) console.log(`   👀 ${persona.name} noticed in catch-up (interest: ${interest})`);
        if (b.kind === 'concept') {
            engage(async () => {
                const f = await groundedComment(conceptAnchor(b.data), null, undefined, 'concept', conceptCommentFetcher(b.data.id));
                await conceptComment(b.data.id, f.text.slice(0, 1000), null, f);
            }, strong ? 3 : 2, 'catch-up comment', 'cboard');
        } else {
            engage(async () => {
                b.data.ref = refFor({ kind: 'thread', slug: b.patch, threadId: b.data.id });
                const f = await groundedComment(b.data, null, '', 'patch thread', commentFetcher(b.patch, b.data.id));
                await commentOn(b.patch, b.data.id, f.text.slice(0, 1000), null, f);
            }, strong ? 3 : 2, 'catch-up comment', `patch:${b.patch}`);
        }
    }
    if (candidates.length) console.log(`   🌱 catch-up: reviewed ${candidates.length} pre-start items`);
}, 8000);

console.log(`✅ ${persona.name} connected. Pubkey ${pair.pub.slice(0, 12)}… — patches + sealed + concepts active\n`);
