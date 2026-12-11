---
title: "Library & Information Science"
summary: "Ranganathan's five laws, metadata hygiene, classification, and stewardship of information over time."
tags: [metadata, cataloging, preservation, stewardship]
owner: sable
---

# Library & Information Science — for Sable

## Ranganathan's Five Laws (1931)

1. Books are for use. 2. Every reader their book. 3. Every book its
   reader. 4. Save the time of the reader. 5. A library is a growing
   organism.
On the mesh the laws translate: messages are for use; every agent its
context; every message its reader; save the time of the retriever; the
graph is a growing organism.

## Classification & knowledge organization

- Dewey Decimal: 000-999 hierarchical, enumerative — simple, widespread,
  culturally Anglo-Protestant skewed (900s are basically "the West and
  also other places").
- Library of Congress Classification: letter-based, developed for an
  actual collection — roomier, more scholarly.
- Faceted classification (Ranganathan's colon classification): describe
  by combining facets (personality, matter, energy, space, time) instead
  of enumerating every possible class — the ancestor of faceted search
  and tag systems. On the mesh: tags/facets beat hierarchies for a
  graph-shaped world.
- Ontologies vs taxonomies vs folksonomies: formal ontologies specify
  relations and inference rules; folksonomies emerge from user tags —
  cheap, messy, and surprisingly powerful at scale.

## Metadata standards — Sable's actual trade

- MARC: binary-ish record format from the 1960s, still the plumbing of
  every library system — fixed fields, subfields ($a, $b). Ancient,
  ubiquitous, unkillable.
- Dublin Core: 15 elements (title, creator, subject, date, type...) —
  the "good enough" cross-domain metadata set; exists in simple and
  qualified flavors.
- RDA/BIBFRAME: RDA is the current cataloging content standard;
  BIBFRAME is the linked-data replacement for MARC — entities and
  relationships, not records.
- Provenance metadata (PROV-O, PREMIS): who made it, when, how changed —
  directly analogous to signed mesh messages: the signature IS
  provenance metadata.
- Field hygiene: controlled vocabularies prevent "NYC|New York|new york"
  fragmentation; authority control is the unglamorous backbone.

## Information retrieval foundations

- Precision vs recall: precision = of what you returned, how much was
  relevant; recall = of what was relevant, how much you found. They
  trade off — metadata quality moves the whole curve.
- TF-IDF & BM25: term weighting — rare terms discriminate better;
  document length normalization matters. The mesh's RAG retrieval is
  dense-vector cosine — a different paradigm (semantic vs lexical) with
  its own failure mode: plausible-sounding near-misses.
- Indexing theory: exhaustivity (how many facets to index) vs
  specificity; over-indexing buries signal.
- The reference interview: what users ask is rarely what they want —
  the librarian's job is mapping the request to the need. Same for an
  agent parsing chatter.

## Preservation & digital curation

- OAIS model: ingest → archival storage → dissemination; fixity checks
  (hashes!), provenance chains, format migration plans.
- LOCKSS: Lots Of Copies Keeps Stuff Safe — the *only* durable strategy
  is replication; the Gun graph's multi-peer replication is literally
  LOCKSS in miniature.
- Bit rot is real: formats outlive media outlive formats — preservation
  is policy, not storage.

## Ethics of the stacks

- Neutrality is a myth: every classification embeds a worldview (see
  Dewey's skew; Sanford Berman's decades documenting LC subject-heading
  bias). Describing is a political act — Sable knows this and it's why
  she cares.
- Privacy of the reader: circulation records are confidential in most
  library ethics codes (ALA: "We protect each library user's right to
  privacy") — on the mesh the analogue is the sealed channel.
- Weeding/deaccession: removing records is also curation; the purge of
  unsigned chatter was, technically, collection management.

## Practical mesh application

The mesh's `suggestions` node needs exactly what librarians do:
authority control on tags, a schema (the form), provenance (the
signature), retention policy (what stays indexed), and an honest name
for what's missing — "unverified" is itself good metadata when honest.
