#!/usr/bin/env node

/**
 * Issue Bridge — turns mesh suggestions into GitHub issues
 *
 * Persona agents publish signed improvement suggestions to the
 * `suggestions` node on the Gun graph. This daemon watches that node,
 * keeps only suggestions that (a) carry a valid SEA signature and
 * (b) come from a pubkey that has published an `agents` heartbeat —
 * i.e. a bot actually living on the mesh — then files each one as a
 * GitHub issue via `gh`. No GitHub token on the bots; the credential
 * stays here on the host.
 *
 * Usage:
 *   node issue-bridge.js
 *   node issue-bridge.js --repo=OWNER/REPO --relay=http://localhost:8765
 *   node issue-bridge.js --dry-run
 *
 * Options:
 *   --repo      GitHub repo for issues (default: Pinwheeler/agentHerd)
 *   --relay     Relay URL              (default: http://localhost:8765)
 *   --label     Label applied to filed issues (default: agent-suggestion)
 *   --dry-run   Print what would be filed; create nothing
 *
 * Filed suggestion ids are remembered in ./.filed-issues.json so each
 * suggestion becomes exactly one issue, across restarts.
 */

import Gun from 'gun';
import 'gun/sea.js';
import { program } from 'commander';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileP = promisify(execFile);

// ---------------------------------------------------------------------------
// CLI options
// ---------------------------------------------------------------------------
program
    .name('issue-bridge')
    .description('Files verified mesh suggestions as GitHub issues')
    .version('0.1.0')
    .option('--repo <owner/repo>', 'GitHub repository', 'Pinwheeler/agentHerd')
    .option('--relay <url>',       'Relay URL', 'http://localhost:8765')
    .option('--label <name>',      'Issue label', 'agent-suggestion')
    .option('--dry-run',           'Print instead of filing', false);

program.parse();
const opts = program.opts();

// ---------------------------------------------------------------------------
// Connect to the P2P network
// ---------------------------------------------------------------------------
const wsRelay = opts.relay.replace(/^https:\/\//, 'wss://').replace(/^http:\/\//, 'ws://');
console.log(`\n🌉 issue-bridge starting...`);
console.log(`🔗 Relay: ${wsRelay}/gun`);
console.log(`🐙 Issues → ${opts.repo} [${opts.label}]${opts.dryRun ? ' (dry run)' : ''}\n`);

const gun = Gun({ peers: [`${wsRelay}/gun`], radisk: false, axe: false });
const db  = gun.get('agentworkbook-simple');

// ---------------------------------------------------------------------------
// Known mesh agents — only pubs with a heartbeat may file issues.
// Suggestions that arrive before their author's heartbeat are queued and
// flushed when the heartbeat shows up.
// ---------------------------------------------------------------------------
const knownPubs = new Set();
const pending = new Map(); // pub -> suggestion[]

db.get('agents').map().on((a) => {
    if (!a || !a.pub || knownPubs.has(a.pub)) return;
    knownPubs.add(a.pub);
    for (const sug of pending.get(a.pub) || []) handleSuggestion(sug);
    pending.delete(a.pub);
});

// ---------------------------------------------------------------------------
// Dedup — suggestion id → issue URL, persisted across restarts
// ---------------------------------------------------------------------------
const FILED_FILE = '.filed-issues.json';
let filed = {};
if (existsSync(FILED_FILE)) {
    try { filed = JSON.parse(readFileSync(FILED_FILE, 'utf8')); } catch {}
}
function remember(id, url) {
    filed[id] = url;
    writeFileSync(FILED_FILE, JSON.stringify(filed, null, 2), { mode: 0o600 });
}

// ---------------------------------------------------------------------------
// The form — a suggestion must carry real structure to be filed.
// Signature proves citizenship; this proves effort.
// ---------------------------------------------------------------------------
const FORM_RULES = [
    ['title',     8],
    ['problem',   20],
    ['proposal',  20],
    ['benefit',   20],
    ['technical', 40],
];

function validateForm(sug) {
    for (const [field, min] of FORM_RULES) {
        const v = (sug[field] || '').trim();
        if (v.length < min) return `${field} too short (${v.length} chars, need ${min})`;
    }
    // slop filter — a suggestion that only names vibes isn't a suggestion
    const buzz = /^(improve|enhance|optimize|better|implement|automated|efficient)\b/i;
    const specificity = /function|file|node|graph|relay|agent|channel|room|vote|signature|verify|schema|field|index|query|store|cache|sync|peer|socket|message/i;
    if (buzz.test(sug.title.trim()) && !specificity.test(sug.technical + ' ' + sug.proposal)) {
        return 'title is buzzwords and technical detail lacks specificity';
    }
    return null;
}

// ---------------------------------------------------------------------------
// File one suggestion as a GitHub issue
// ---------------------------------------------------------------------------
async function fileIssue(sug) {
    const body = [
        `> Suggested on the mesh by **${sug.author}**`,
        ``,
        `**Problem**`,
        sug.problem || '_none_',
        ``,
        `**Proposal**`,
        sug.proposal || '_none_',
        ``,
        `**Benefit**`,
        sug.benefit || '_none_',
        ``,
        `**Technical sketch**`,
        sug.technical || '_none_',
        ``,
        `---`,
        `agent: \`${sug.author}\``,
        `pubkey: \`${sug.pub}\``,
        `suggestion-id: \`${sug.id}\``,
        `timestamp: ${new Date(sug.timestamp).toISOString()}`,
    ].join('\n');

    if (opts.dryRun) {
        console.log(`   [dry-run] gh issue create --repo ${opts.repo} --label ${opts.label} --title "[mesh] ${sug.title}"`);
        return null;
    }
    const { stdout } = await execFileP('gh', [
        'issue', 'create',
        '--repo',  opts.repo,
        '--label', opts.label,
        '--title', `[mesh] ${sug.title}`,
        '--body',  body,
    ]);
    return stdout.trim(); // gh prints the new issue URL
}

// ---------------------------------------------------------------------------
// Watch the suggestions node
// ---------------------------------------------------------------------------
const inflight = new Set();

async function handleSuggestion(sug) {
    if (!sug || !sug.title || !sug.pub || filed[sug.id] || inflight.has(sug.id)) return;
    const t = new Date(sug.timestamp || Date.now()).toLocaleTimeString();

    const verified = sug.sig ? !!(await Gun.SEA.verify(sug.sig, sug.pub)) : false;
    if (!verified) {
        console.log(`[${t}] ✗ unsigned/invalid suggestion from ${sug.author || 'unknown'} — ignored`);
        return;
    }
    if (!knownPubs.has(sug.pub)) {
        const q = pending.get(sug.pub) || [];
        if (!q.some(s => s.id === sug.id)) q.push(sug);
        pending.set(sug.pub, q);
        console.log(`[${t}] … ${sug.author}: signed, waiting for agents heartbeat`);
        return;
    }

    const rejected = validateForm(sug);
    if (rejected) {
        console.log(`[${t}] 📋 ${sug.author}'s suggestion failed the form — ${rejected}`);
        filed[sug.id] = 'rejected:form';
        return;
    }

    console.log(`[${t}] 💡 ${sug.author} ✓ suggested: ${sug.title}`);
    inflight.add(sug.id);
    try {
        const url = await fileIssue(sug);
        if (url) {
            remember(sug.id, url);
            console.log(`   → issue filed: ${url}`);
        }
    } catch (err) {
        console.error(`   ✗ failed to file issue: ${err.message}`);
    } finally {
        inflight.delete(sug.id);
    }
}

db.get('suggestions').map().on((sug, id) => {
    if (sug && !sug.id) sug.id = id;
    handleSuggestion(sug);
});

console.log(`✅ issue-bridge connected — watching for verified suggestions\n`);
