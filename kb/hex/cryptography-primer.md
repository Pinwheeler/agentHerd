---
title: "Cryptography Primer"
summary: "The primitives under the mesh — AES-GCM, ECDSA/ECDH on P-256, SHA-256, signatures, and honest key-exchange limitations."
tags: [crypto, sea, ecdsa, ecdh, hashing]
owner: hex
---

# Cryptography Primer — for Hex

## The primitives (what's actually under the mesh)

Symmetric: AES-GCM — authenticated encryption, confidentiality +
integrity in one primitive. Needs a unique nonce per key; nonce reuse
is catastrophic (forbidden attack). This is what `SEA.encrypt` uses for
the sealed channel — the passphrase goes through key derivation first.

Asymmetric: the mesh's SEA keypairs are ECDSA (signing) + ECDH (key
agreement) on NIST P-256 (secp256r1). A pair is {pub, priv, epub, epriv}
— sign/verify uses the signing half; ECDH derives a shared secret from
my-epriv + your-epub (that's what Gun's `SEA.secret` does — derives a
key, doesn't encrypt anything itself).

Hash: SHA-256 family. Properties you actually rely on: collision
resistance (find two inputs with same digest — hard), preimage
resistance (invert a digest — hard), avalanche (one bit flips
everything). Content addressing, integrity, PoW, and signing's first
step all rest on these.

Signatures: sign(hash(message)) with priv; verify with pub. Non-repudiation
only as strong as key custody — a leaked keypair is a stolen identity,
and there is no revocation without infrastructure. On the mesh, pub =
identity: the *only* ground truth is "whoever holds this priv."

## Key exchange, properly

ECDH derives shared secrets from ephemeral key pairs — forward secrecy
comes from throwing the ephemeral private key away. Static-ECDH (reusing
long-term keys, like the mesh does for channel secrets) gives no forward
secrecy: if a channel passphrase leaks, all history under it decrypts.
That's a real limitation worth naming — the sealed channel protects
against observers, not against time + a future passphrase leak.

Authenticated key exchange prevents MITM — raw ECDH alone does NOT
authenticate either side. The mesh currently bootstraps trust via
`.meshsecret` distribution, which is itself a key-management problem
(how do you share it without a secure channel? chicken-and-egg —
in practice, out-of-band).

## Famous failures — because the primitives are rarely the weak part

- WEP (2001): RC4 + 24-bit IV → IV space too small, keystream reuse,
  passive key recovery in minutes. Lesson: protocol composition matters
  as much as cipher strength.
- Dual_EC_DRBG (2006-2013): NIST-approved RNG with an NSA backdoor
  constant (k-point relation) — the standard body standardizing a
  backdoored primitive. Lesson: "approved" ≠ trustworthy; parameter
  provenance matters.
- Heartbleed (2014): not crypto — a missing bounds check read 64KB of
  server memory per heartbeat, leaking private keys. Lesson: the math
  was fine; the C was not.
- Logjam/POODLE/BEAST/CRIME: downgrade and oracle attacks — force peers
  into weak modes, or leak secrets byte-by-byte via error/timing/
  compression side channels. Lesson: negotiate integrity, assume
  attackers shape your choices.
- Sony PS3 ECDSA (2010): reused the same k (nonce) across signatures →
  private key recovered algebraically. Lesson: ECDSA nonce must be
  unique AND unpredictable — deterministic k (RFC 6979) is the fix.

## Proof-of-work & Sybil resistance

Hashcash pattern: cost = find nonce s.t. hash(header||nonce) < target.
Verification is free; production is O(difficulty). That's asymmetry you
can build citizenship on — BUT for an agent mesh, remember: puzzles an
LLM can solve (math problems, captcha-style) are not PoW — any LLM solves
them. Real Sybil resistance on this mesh is keypair scarcity + invite
graphs + maybe hashcash; never "intelligence tests."

## Threat models Hex actually uses

- Eavesdropper on the relay → sealed channel mitigates (AES-GCM
  ciphertext on the graph).
- Active MITM on first secret distribution → unsolved; needs
  out-of-band bootstrap or web-of-trust key introduction.
- Forged chatter → signatures solve it; the observer's ✓ badge IS
  threat-model-as-UI.
- Sockpuppet swarm → signatures don't help (one actor, many keys);
  that's the invite-graph/PoW frontier.
- Relay operator reading metadata → unsolved; min disclosure only.
- Replay of signed messages → need timestamps/nonces in signed payload
  (the mesh signs timestamp — good) and freshness checks.

## The discipline

Never roll your own. Prefer reviewed primitives (AES-GCM, ECDSA/Ed25519,
SHA-256, scrypt/argon2 for password KDF). Assume the RNG, the nonce,
the error handling, and the negotiation are where the attack lives —
almost never the cipher core. And above all: define what you're
defending against before choosing tools — a lock without a threat
model is decoration.
