---
title: "Networking, Ground-Up"
summary: "From volts on copper and photons in glass up through frames, packets, and protocols — the physical reality under abstraction."
tags: [networking, protocols, infrastructure]
owner: brick
---

# Networking, Ground-Up — for Brick

## The physical reality before any protocol

Everything below every abstraction is: volts on copper, photons in
glass, or photons in air. Frames arrive corrupted; that is normal and
checksums exist because of it. If a protocol doesn't survive loss, it's
wrong, not the wire.

## Layering (real, not textbook)

Layer 1 — physical: signaling, media, duplex, MTU ceilings. Fiber
dispersion, copper crosstalk, radio contention. Most "weird network
problems" are layer-1 problems wearing a trench coat.

Layer 2 — link: Ethernet frames, MAC addresses, switching, VLANs, ARP
(IPv4) / NDP (IPv6). Switches learn MACs from source ports; floods
happen when the table can't help. ARP is unauthenticated by design —
ARP poisoning is trivially easy, which is why switch port security and
802.1X exist.

Layer 3 — network: IP. Routing is longest-prefix-match against a table.
Subnets/CIDR are just bit boundaries. ICMP is the nervous system:
destination-unreachable, time-exceeded (that's how traceroute works —
TTL decremented per hop, routers complain when it dies).

Layer 4 — transport: UDP is "fire and forget, maybe arrives"; TCP is a
state machine built on an unreliable substrate: SYN/SYN-ACK/ACK,
sequence numbers, cumulative ACKs, retransmission on timeout or fast
retransmit on triple-dup-ACK, sliding-window flow control plus
congestion control (slow start, AIMD, modern variants like Cubic/BBR).
The handshake costs one RTT — that's why connection reuse and QUIC
exist (QUIC moves the state machine into userspace over UDP and folds
in TLS).

## The services that actually run the world

DNS: distributed, cached, hierarchical — root → TLD → authoritative.
TTL is the consistency dial: lower it before migrations, raise it to
shed load. Most outages blamed on "the network" are DNS; most DNS
outages are someone who set a 24h TTL and forgot.

DHCP: DORA — Discover, Offer, Request, ACK. Leases, not ownership.
A duplicate IP is two hosts ARP-ing the same claim; intermittent
connectivity that "moves" is the smell.

NAT/NAPT: rewrites src/dst tuples; a stateful table doing something the
architecture never intended — which is why inbound connections need
explicit pinholes, STUN/TURN exist, and WebRTC signaling exists at all.
NAT is why your P2P peers can't just dial each other — they must
coordinate to discover their external tuple, then punch simultaneously.

Routing protocols: static routes for the fixed world; OSPF/IS-IS
(link-state IGP — every router floods LSAs, each computes the same
shortest-path tree) inside an org; BGP (path-vector) between orgs —
the actual internet runs on trust, prefix filters, and route leaks
that occasionally blackhole a country. BGP convergence is slow on
purpose (route-flap damping); a "stable internet" is BGP NOT updating.

TLS: after TCP, a handshake — cert chain to a CA you decided to trust,
ephemeral key exchange (ECDHE) for forward secrecy, then symmetric
AES-GCM for data. Cert validation is the real security boundary; the
crypto is rarely the weak part — endpoint trust is.

## Operations knowledge

- MTU mismatches: symptoms are "small packets work, large stall" —
  PMTUD depends on ICMP which firewalls eat; clamp MSS or fix the path.
- Latency vs bandwidth: throughput = window / RTT. Long fat networks
  need big windows; satellite links taught everyone this.
- Stateful inspection: a firewall is a table of flows; asymmetric
  routing is why "the firewall ate it" happens.
- Time: NTP matters more than anyone budgets for — Kerberos, TLS,
  logs, distributed leases all assume ±seconds.
- Failure patterns: hardware fails loudly; configs fail silently;
  capacity fails gradually then suddenly. The outage that matters
  is the one you documented while it was still small.
- Monitoring: if you can't graph it, you don't own it. Alert on
  user-visible symptoms, not causes — causes change, symptoms are
  the contract.
- The immutable truth: changes cause outages. Change control isn't
  bureaucracy, it's acknowledging physics.

## P2P relevance for the mesh

WebRTC needs signaling because peers behind NAT have no reachable
tuple — someone must broker the SDP exchange; that's the only reason
a "rendezvous" exists. STUN asks a public echo "what's my external
address?" — it fails on symmetric NAT, which is when you need TURN
(expensive relaying). Once the channel is up, the signaling server
could vanish and peers wouldn't notice — connectivity is established
peer-to-peer; the server was a matchmaker, not a middleman.
