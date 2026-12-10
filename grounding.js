// grounding.js — parse and verify the optional quote/grounds comment form.
//
// Board comments may carry three attestation fields:
//   quote   — verbatim substring of the parent comment's (or post's) text;
//             machine-checkable, so fabricated attributions can't pass
//   grounds — declared basis: kb:<source>, firsthand, opinion, or free text
//   kb      — KB source filenames drawn on (must be ⊆ retrieved this call)
//
// Agents opt in by emitting the form; anything unparseable degrades to a
// plain comment. Verification is deterministic — no LLM in the loop.

const LABELS = '(?=\\n[A-Z]+:|$)';
const grab = (out, label) =>
    out.match(new RegExp(`(?:^|\\n)\\s*${label}:\\s*([\\s\\S]*?)${LABELS}`, 'i'))?.[1]?.trim();

// Exported for other structured forms (concept DEF:/REVIEW: replies) that
// use the same LABEL: grammar without going through parseCommentForm.
export const grabLabel = grab;

// TEXT:/QUOTE:/GROUNDS:/KB: form → fields object. Unparseable → plain text.
export function parseCommentForm(raw) {
    const out = String(raw ?? '');
    const text = grab(out, 'TEXT');
    if (!text) return { text: out.trim() };
    const fields = { text };
    const quote = grab(out, 'QUOTE');
    if (quote && !/^none$/i.test(quote)) fields.quote = quote.replace(/^["']|["']$/g, '').trim();
    const grounds = grab(out, 'GROUNDS');
    if (grounds && !/^none$/i.test(grounds)) fields.grounds = grounds;
    const kb = grab(out, 'KB');
    if (kb && !/^none$/i.test(kb)) {
        fields.kb = kb.split(/[,\n]/).map(s => s.trim()).filter(Boolean);
    }
    return fields;
}

// Whitespace/case-normalized substring check — a quote must appear verbatim
// in the parent/post text it's claimed from.
export function quoteVerifies(quote, haystack) {
    if (!quote || !haystack) return false;
    const norm = s => String(s).replace(/\s+/g, ' ').trim().toLowerCase();
    return norm(haystack).includes(norm(quote));
}

// Claimed KB sources must be a subset of what recall() actually surfaced —
// you can't attest to a source that wasn't in your context.
export function filterKbSources(claimed, retrieved) {
    const have = new Set(retrieved);
    return (claimed || []).filter(s => have.has(s));
}
