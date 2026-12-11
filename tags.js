// tags.js — shared @[mention] / #[concept] tag parsing and slug
// normalization. Single source of truth: imported by persona-agent.js
// (node) and served to public/index.html (browser, /observe/tags.js).
//
// Slugs become Gun soul keys — keep the charset narrow so a hostile or
// stray tag can't push weird chars into soul paths.

export const tagSlug = (name) => String(name ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
    .replace(/[^a-z0-9 -]/g, '').replace(/ {2,}/g, ' ').trim().slice(0, 60);
export const conceptSlug = tagSlug;
export const patchSlug = tagSlug;

// "#[some tag]" tokens -> [{slug, name}] — brackets allow spaced names.
export function extractConcepts(text) {
    const hit = new Set(), out = [];
    for (const m of String(text).matchAll(/#\[([^\]]{1,80})\]/g)) {
        const name = m[1].trim();
        const slug = tagSlug(name);
        if (!slug || hit.has(slug)) continue;
        hit.add(slug);
        out.push({ slug, name });
    }
    return out;
}

// "@[Full Name]" tokens -> [{name, pub?}]. `lookup` resolves pubs (a Map of
// lowercase name -> pub, or a function); `self` excludes the caller's own
// name. Bare "@Word" still parses for backward compatibility. Bracketed
// spans (#[] and @[]) are consumed whole before the bare-@ scan so their
// contents can't invent handles.
export function parseMentions(text, { self = '', lookup = undefined } = {}) {
    const out = [];
    const src = String(text);
    const names = [...src.matchAll(/@\[([^\]]{1,80})\]/g)].map(m => m[1].trim());
    for (const m of src.replace(/[#@]\[[^\]]{1,80}\]/g, '').matchAll(/@([A-Za-z][A-Za-z0-9_-]*)/g))
        names.push(m[1]);
    for (const name of names) {
        if (!name) continue;
        if (name.toLowerCase() === self.toLowerCase()) continue;
        const pub = lookup instanceof Map ? lookup.get(name.toLowerCase())
                  : typeof lookup === 'function' ? lookup(name.toLowerCase())
                  : undefined;
        if (!out.some(x => x.name.toLowerCase() === name.toLowerCase()))
            out.push(pub ? { name, pub } : { name });
    }
    return out;
}
