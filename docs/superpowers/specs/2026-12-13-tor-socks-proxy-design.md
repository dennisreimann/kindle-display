# Tor / SOCKS Proxy Reintroduction — Design

**Date:** 2026-12-13
**Status:** approved in conversation
**Repos:** `kindle-display` (upstream), `raspiblitz` (config script), `kindle-display-startos` (packaging)

## Intent and why

Reviewer feedback on 3dd02ad: existing installations lose their Tor requirement —
0.5.3 wrote `DISPLAY_FORCE_TOR=true`, 1.3.0 silently contacts mempool.space /
bitcoin-quotes.com directly. Preserve the user's Tor requirement; fail closed
rather than connect directly until the user explicitly accepts it. On StartOS an
existing host-level Tor SOCKS connection should be used for all external requests.

## Goals

- Reintroduce `DISPLAY_SOCKS_PROXY` (host:port) and `DISPLAY_FORCE_TOR` with the
  0.5.3/3dd02ad names, so old fixtures keep working without renames.
- RaspiBlitz: fresh installs use Tor when available (0.5.3 posture); upgrades
  preserve the user's setting — a 0.5.3 fixture (`DISPLAY_FORCE_TOR=true`) stays
  fail-closed with or without local Mempool, even when Tor is down.
- StartOS: route external requests through the host Tor SOCKS proxy
  (`getBridgeAddress`, socks/9050, fallbackPort 9050), user toggle, default on.
- Regression tests: upstream `node:test` with a fake SOCKS5 server; raspiblitz
  bats (0.5.3 fixture, with/without local Mempool, Tor down); StartOS build.

## Non-goals

- No Tor-verification request (no check.torproject.org); `DISPLAY_FORCE_TOR=true`
  now means "require `DISPLAY_SOCKS_PROXY`, else exit 1 before any request".
- No Bitcoin-RPC proxying rules beyond existing behavior (no RPC in data.mjs).
- The systemd upgrade-ordering fixes from the same review (install-before-remove,
  poll-loop sleep status, rollback retention) are a separate follow-up.

## Constraints

- No new npm dependencies in upstream; SOCKS5 CONNECT is hand-rolled (RFC 1928,
  FQDN addressing so DNS resolves inside Tor).
- Once `DISPLAY_SOCKS_PROXY` is set, external requests never fall back to direct
  — not on proxy failure, not on malformed values (exit 1 instead).
- Local targets (`isLocalUrl` in data.mjs) are never proxied.
- StartOS: `upstream/` submodule is never edited; ui stays plain HTTP.

## Approaches considered

1. **SOCKS5 client hand-rolled** (~100 lines, zero deps, fake-server testable,
   auditable) — **chosen**.
2. `socks-proxy-agent` dependency — battle-tested but adds a dependency chain to
   a deliberately minimal repo and is harder to audit.
3. torsocks wrapper around node (0.5.3 approach) — rejected: fragile with the
   Node pipeline and not available on StartOS containers.

## Decided behavior

- `DISPLAY_SOCKS_PROXY="host:port"` → all external requests (mempool.space
  fallback, bitcoin-quotes.com) via SOCKS5 CONNECT; malformed value → exit 1.
- `DISPLAY_FORCE_TOR=true` → exit 1 before any request when the proxy is unset.
- Proxy set but unreachable → requests fail, data fields null; cron.sh aborts on
  missing block height and keeps the previous display (no direct fallback).
- RaspiBlitz env generation rule: explicit old proxy wins; legacy
  `DISPLAY_FORCE_TOR=true` without proxy gains `127.0.0.1:9050` while the Tor
  service is active and keeps failing closed when it is not; fresh installs
  default to Tor+force when Tor is active, direct otherwise.
- StartOS: `DISPLAY_SOCKS_PROXY` from the Tor bridge when the store toggle
  (`tor`, default true) is on; no FORCE variable.

## Left to the builder

- Exact SOCKS5 handshake byte handling and timeouts (RFC 1928; overall budget =
  data.mjs `TIMEOUT_MS`).
- bats test mechanics for simulating Tor active/inactive on the testbed.
- i18n translations for the new StartOS toggle; release coordination (tags,
  checksums) after code lands.
