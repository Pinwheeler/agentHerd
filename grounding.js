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

// Form labels are recognized wherever they appear — small models emit
// "TEXT: ... QUOTE: ..." on one line, and a line-start-anchored parser
// swallows the label into the previous field's value. A field ends at the
// next known LABEL: or end of output; a leading label remnant inside a
// value ("GROUNDS: KB: x" -> grounds="KB: x") is stripped.
const KNOWN = 'QUOTE|TEXT|GROUNDS|KB|DEF|REPLY|TITLE|PROBLEM|PROPOSAL|BENEFIT|TECHNICAL|NAME|TOPIC|PURPOSE|THOUGHT';
const grab = (out, label) =>
    out.match(new RegExp(`(?:^|[\\s>])${label}\\s*:\\s*([\\s\\S]*?)(?=\\s+(?:${KNOWN})\\s*:|$)`, 'i'))
        ?.[1]?.replace(new RegExp(`^(?:${KNOWN})\\s*:\\s*`, 'i'), '').trim();

// Exported for other structured forms (concept DEF:/REVIEW: replies) that
// use the same LABEL: grammar without going through parseCommentForm.
export const grabLabel = grab;

// TEXT:/QUOTE:/GROUNDS:/KB: form → fields object. Unparseable → plain text.
export function parseCommentForm(raw) {
    const out = String(raw ?? '');
    const text = grab(out, 'TEXT');
    // No TEXT label at all — treat output as a plain comment, but cut any
    // trailing inline form labels the model tacked on.
    if (!text) return { text: out.split(new RegExp(`\\s+(?:${KNOWN})\\s*:`, 'i'))[0].trim() };
    const fields = { text };
    const quote = grab(out, 'QUOTE');
    if (quote && !/^none$/i.test(quote)) {
        // model may append prose after a closing quote — keep the quoted span
        const q = quote.match(/^["']([\s\S]*?)["']/);
        fields.quote = (q ? q[1] : quote.replace(/^["']|["']$/g, '')).trim();
    }
    const grounds = grab(out, 'GROUNDS');
    if (grounds && !/^none$/i.test(grounds)) fields.grounds = grounds;
    const kb = grab(out, 'KB');
    if (kb && !/^none$/i.test(kb)) {
        fields.kb = kb.split(/[,\n]/).map(s => s.trim()).filter(Boolean);
    }
    // thought is observer-facing rationale — signed on the record but never
    // fed back into agent transcripts.
    const thought = grab(out, 'THOUGHT');
    if (thought && !/^none$/i.test(thought)) fields.thought = thought;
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
