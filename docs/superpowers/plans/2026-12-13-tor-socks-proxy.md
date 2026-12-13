# Tor / SOCKS Proxy Reintroduction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reintroduce `DISPLAY_SOCKS_PROXY` / `DISPLAY_FORCE_TOR` in upstream `data.mjs`, wire them on RaspiBlitz (env generation + 0.5.3-fixture migration) and StartOS (host Tor SOCKS bridge), so a required Tor setup never degrades to direct requests.

**Architecture:** Upstream gets a dependency-free SOCKS5 CONNECT client (`server/socks.mjs`) that hands an already-connected (for https: TLS-wrapped) socket to the existing request code via `createConnection`; local Mempool targets stay direct. The RaspiBlitz `bonus.kindle-display.sh` env generator preserves/derives the two settings; StartOS resolves the Tor bridge with `sdk.host.getBridgeAddress` and injects `DISPLAY_SOCKS_PROXY` into `sharedEnv`.

**Tech Stack:** Node ≥18 ESM (upstream server), `node:test` + `net`/`http` fake servers, bash + bats (raspiblitz), TypeScript + StartOS SDK (packaging repo).

**Spec:** `docs/superpowers/specs/2026-12-13-tor-socks-proxy-design.md`

## Global Constraints

- Env names verbatim: `DISPLAY_SOCKS_PROXY` (format `host:port`, IPv6 as `[::1]:9050`), `DISPLAY_FORCE_TOR` (exact string `true` is forcing; anything else is not).
- No new npm dependencies in upstream `server/package.json`.
- Fail closed: forcing without a set proxy exits 1 **before** any request; a set-but-unreachable proxy never falls back to direct; a malformed proxy value exits 1.
- Local targets (`isLocalUrl` in data.mjs) are never proxied; TLS is only relaxed for those (existing rule).
- Upstream code style: ESM in `data.mjs`/`helpers.mjs`, CJS in `index.js`, tests as `server/test/*.test.cjs` run by `node --test`.
- Raspiblitz script is bash; keep `systemctl` calls via `sudo` as the script does today.
- StartOS: never edit `upstream/`; keep ui interface plain HTTP; the `DISPLAY_THEME` list duplication rule is unaffected.
- Releases (git tag, `gh release`, tarball checksums, submodule pins) are user-gated: Tasks 6 and 8 only run after the user publishes upstream v1.4.0.

## Review Focus

- Proxy set but down → null data, cron.sh aborts on missing block height and keeps the previous image; no direct connection is attempted. Test: `server/test/data.test.cjs` "an unreachable proxy yields null data without direct fallback".
- 0.5.3 fixture (`DISPLAY_FORCE_TOR=true`), Tor down, local Mempool on → migration keeps `true`, writes no active proxy line, next refresh fails closed. Test: bats "upgrade keeps forced Tor without local Mempool when Tor is down".
- Malformed `DISPLAY_SOCKS_PROXY` (`localhost` without port) → exit 1, sentinel data.json untouched. Test: data.test.cjs "invalid DISPLAY_SOCKS_PROXY fails without direct requests".
- IP-literal and bracketed-IPv6 proxy addresses parse and address correctly (ATYP 0x01/0x04 vs 0x03). Test: `server/test/socks.test.cjs`.
- Fresh install on a box without Tor → `DISPLAY_FORCE_TOR=false`, proxy commented, updates work direct. Test: bats "fresh install without Tor stays direct".

---

### Task 1: SOCKS5 CONNECT client (`server/socks.mjs`)

**Files:**
- Create: `server/socks.mjs`
- Test: `server/test/socks.test.cjs`

**Interfaces:**
- Produces (consumed by Task 2):
  - `parseSocksProxy(value: string) -> { host: string, port: number } | null` — splits at the last `:`, strips `[`/`]` from IPv6 hosts, requires integer port 1–65535, returns `null` otherwise.
  - `socksTunnel({ proxy: {host, port}, host: string, port: number, insecure?: boolean, timeoutMs?: number }) -> Promise<Duplex>` — resolves with a socket usable as `createConnection` result: plain `net.Socket` for `http:` targets, `tls.TLSSocket` (`servername: host`, `rejectUnauthorized: !insecure`) for `https:` targets. Rejects (after destroying sockets) on TCP error, handshake error, non-zero SOCKS reply, or timeout (default `timeoutMs` 15000).

SOCKS5 protocol (RFC 1928) — the algorithm the tests don't determine: greet `05 01 00` (no-auth only); on reply `05 <method>` reject unless `00`; send CONNECT `05 01 00` + ATYP (`03` FQDN with 1-byte length, `01` IPv4, `04` IPv6) + address + 2-byte big-endian port; parse the variable-length reply (VER REP RSV ATYP BND.ADDR BND.PORT) and require `REP 00`; then TLS-wrap for https targets.

- [ ] **Step 1: Write failing tests in `server/test/socks.test.cjs`** (CJS, `node:test` + `net`/`assert`):

  - fake SOCKS5 server helper: `net.createServer` that records the client's greeting and CONNECT request into arrays, and is configurable per test: `mode: 'ok-pipe'` (reply `05 00`, then `05 00 00 01 0 0 0 0 <portEcho>`, then pipe between client socket and a fresh `net.connect` to a configured local target), `mode: 'no-auth-options'` (reply `05 FF`), `mode: 'connect-fail'` (reply success bytes then immediately `REP 01`), `mode: 'accept-then-close'` (log CONNECT, reply success, destroy socket — simulates an https peer that won't complete).
  - `test('parses host:port, [IPv6]:port, and rejects malformed values')`: `parseSocksProxy('127.0.0.1:9050')` → `{host:'127.0.0.1',port:9050}`; `'host.docker.internal:9050'` → same shape; `'[::1]:9050'` → `{host:'::1',port:9050}`; `'localhost'`, `'host:0'`, `'host:99999'`, `''` → `null`.
  - `test('tunnels an http target through the proxy with FQDN addressing')`: fake server `ok-pipe` piping to a real local `http.createServer` that answers `{'ok':true}`; `socksTunnel({proxy:{host:'127.0.0.1',port:s}, host:'mempool.test', port:ms})`; then `http.request('http://mempool.test/…', { createConnection: (o,cb) => tunnel.then(t=>cb(null,t), cb) })` asserts the body parses. Assert the recorded CONNECT used ATYP `03` with the exact hostname bytes and port.
  - `test('uses ATYP 01 for IPv4-literal targets')`: target host `127.0.0.1` → recorded ATYP `01`, 4 address bytes.
  - `test('rejects when the proxy offers no acceptable method')` (mode `no-auth-options`) and `test('rejects on non-zero CONNECT reply')` (mode `connect-fail`): both reject; no target connection opened.
  - `test('wraps https targets in TLS with rejectUnauthorized unless insecure')`: mode `accept-then-close`; `socksTunnel({…, host:'www.bitcoin-quotes.com', port:443})` resolves (TLS attempt fails after close → assertion is that the tunnel *attempted* TLS: assert the promise rejects with a TLS/premature-close error, not a SOCKS error). Skip deep-TLS assertions.

- [ ] **Step 2: Run to verify failure** — `cd server && node --test test/socks.test.cjs` → FAIL (module not found).
- [ ] **Step 3: Implement `server/socks.mjs`** (ESM, imports `node:net`, `node:tls`; signatures above).
- [ ] **Step 4: Run tests** → PASS.
- [ ] **Step 5: Commit** — `git add server/socks.mjs server/test/socks.test.cjs && git commit -m "Add SOCKS5 CONNECT tunnel client"`.

### Task 2: Wire proxy into `data.mjs`

**Files:**
- Modify: `server/data.mjs`
- Test: `server/test/data.test.cjs`

**Interfaces:**
- Consumes: `parseSocksProxy`, `socksTunnel` from Task 1.
- Produces: startup rule (exact strings): `DISPLAY_FORCE_TOR === 'true' && !proxy` → stderr `Tor is required, but DISPLAY_SOCKS_PROXY is not set.` + `process.exit(1)`; unparsable `DISPLAY_SOCKS_PROXY` → stderr `Invalid DISPLAY_SOCKS_PROXY: expected host:port.` + `process.exit(1)`. `get(url, insecure)` uses the proxy (via `createConnection: (opts, cb) => socksTunnel({ proxy, host, port, insecure, timeoutMs: TIMEOUT_MS }).then(s => cb(null, s), cb)`) **iff** `proxy && !isLocalUrl(url)`.

- [ ] **Step 1: Write failing tests in `server/test/data.test.cjs`** (CJS, `node:test`; helpers: `mkdtemp` server dir with copies of `data.mjs`+`helpers.mjs`, `node_modules` symlink to the real `server/node_modules`, `data/data.json` preseeded with `{"sentinel":true}`; fake SOCKS5 server as in Task 1 with a `connectLog`; fake Mempool `http.createServer` answering `/api/v1/blocks` with `[{"height":875001}]` and `/api/v1/prices` with `{"USD":60000}` (404 otherwise) plus a request counter; run with `spawnSync(process.execPath, ['data.mjs'], { cwd, env: { …process.env, DISPLAY_THEME: 'plain', …case } })`):

  - `test('exits without requests when Tor is required but no proxy is set')`: `DISPLAY_FORCE_TOR='true'`, `DISPLAY_SOCKS_PROXY=''` (delete from env), no `MEMPOOL_BASE_URL` → status 1, stderr contains `Tor is required`, `data/data.json` still `{"sentinel":true}`.
  - `test('routes external requests through the SOCKS proxy')`: proxy on `127.0.0.1:P` (`ok-pipe`; bitcoin-quotes CONNECTs get accept-then-close), Mempool on `127.0.0.1:M`, env `MEMPOOL_BASE_URL='http://mempool.test:M'`, `DISPLAY_SOCKS_PROXY='127.0.0.1:P'`, `DISPLAY_FORCE_TOR='true'` → status 0; `connectLog` contains `mempool.test:M` **and** `www.bitcoin-quotes.com:443`; written JSON has `block.height === 875001`, `rates[0].rate === 60000`, `quote === null`.
  - `test('local Mempool bypasses the proxy')`: same servers, env `MEMPOOL_BASE_URL='http://127.0.0.1:M'` → status 0; `connectLog` has **no** `127.0.0.1` entry (only bitcoin-quotes); Mempool counter ≥ 2; `block.height === 875001`.
  - `test('an unreachable proxy yields null data without direct fallback')`: `DISPLAY_SOCKS_PROXY='127.0.0.1:1'` (closed port), `MEMPOOL_BASE_URL='http://mempool.test:M'` → status 0; Mempool counter `0`; written JSON `block === null`.
  - `test('invalid DISPLAY_SOCKS_PROXY fails without direct requests')`: `DISPLAY_SOCKS_PROXY='nohost'` → status 1, stderr contains `Invalid DISPLAY_SOCKS_PROXY`, sentinel untouched.
- [ ] **Step 2: Run to verify failure** — `cd server && node --test test/data.test.cjs` → the proxy cases FAIL (data.mjs ignores the env vars).
- [ ] **Step 3: Implement in `server/data.mjs`**: read the two vars, startup checks (exact strings above), extend `get()` with the `createConnection` path. No other behavior changes.
- [ ] **Step 4: Run tests** → PASS (both new files: `node --test test/*.test.cjs`).
- [ ] **Step 5: Commit** — `git add server/data.mjs server/test/data.test.cjs && git commit -m "Route external requests through DISPLAY_SOCKS_PROXY; fail closed under DISPLAY_FORCE_TOR"`.

### Task 3: Upstream docs + version bump

**Files:**
- Modify: `server/.env.sample`, `README.md`, `server/package.json`

- [ ] **Step 1: `.env.sample`** — insert after the port block:

```bash
# SOCKS5 proxy (e.g. Tor) for external API calls (host:port).
# Local services (local Mempool) are always reached directly.
# DISPLAY_SOCKS_PROXY="127.0.0.1:9050"

# Require the SOCKS5 proxy for external API calls: when true, data updates
# fail (exit 1) instead of connecting directly when DISPLAY_SOCKS_PROXY is
# not set.
DISPLAY_FORCE_TOR=false
```

- [ ] **Step 2: `README.md`** — extend the optional-dependencies list with: `A SOCKS5 proxy (e.g. Tor) — set \`DISPLAY_SOCKS_PROXY\` in \`.env\` to route all external API calls through it; set \`DISPLAY_FORCE_TOR=true\` to fail updates rather than connect directly when the proxy is not configured`.
- [ ] **Step 3: `server/package.json`** → `"version": "1.4.0"`.
- [ ] **Step 4: Run `npm test`** (full suite) → PASS.
- [ ] **Step 5: Commit** — `git commit -am "Document DISPLAY_SOCKS_PROXY/DISPLAY_FORCE_TOR, bump to 1.4.0"` (only these three files staged).

### Task 4: RaspiBlitz env generation + migration

**Files:**
- Modify: `/home/d11n/Sources/github/raspiblitz/home.admin/config.scripts/bonus.kindle-display.sh` (branch `kindle-display-tor`)

**Interfaces:**
- Consumes: env semantics from Task 2 (what data.mjs does with the values).
- Produces: `torSocksProxy()` helper (echos `127.0.0.1:9050` iff `sudo systemctl is-active tor` = `active`); `kindleDisplayEnv()` (same `<rate1> <rate2> <theme>` signature, no new args) emits the two new lines by this rule:
  - `oldProxy` / `oldForce` = grep of `^DISPLAY_SOCKS_PROXY=` / `^DISPLAY_FORCE_TOR=` from `$CONFIG_FILE` (empty when absent), `torAddr = $(torSocksProxy)`, `configExists = [ -f "$CONFIG_FILE" ]`.
  - `socksProxy`: `oldProxy` if set; else (`configExists` **and** `oldForce=true` **and** `torAddr` set) → `torAddr`; else fresh install → `torAddr`; else empty.
  - `forceTor`: `oldForce` if set; else fresh install → `true` iff `torAddr` set, else `false`; else upgrade → `false`.

- [ ] **Step 1: Implement** `torSocksProxy()` next to `mempoolBaseURL()` and the rule above inside `kindleDisplayEnv()`; template lines (inside the existing heredoc, after the Mempool block):

```bash
# SOCKS5 proxy (e.g. Tor) for external API calls (host:port).
# Local services (local Mempool) are always reached directly.
${socksLine}

# When true, data updates fail instead of connecting directly when the
# proxy above is not set.
DISPLAY_FORCE_TOR=${forceTor}
```

  `socksLine` is `DISPLAY_SOCKS_PROXY="${socksProxy}"` or `# DISPLAY_SOCKS_PROXY="127.0.0.1:9050"` when empty.
- [ ] **Step 2: Verify by hand** — `bash -n` clean; source a generated env with `set -a; . .env` and eyeball the four upgrade/fresh matrix cells against the rule.
- [ ] **Step 3: Commit** — in the raspiblitz repo: `git add home.admin/config.scripts/bonus.kindle-display.sh && git commit -m "kindle-display: preserve Tor requirement (DISPLAY_SOCKS_PROXY/DISPLAY_FORCE_TOR)"`.

### Task 5: RaspiBlitz bats regression tests

**Files:**
- Modify: `raspiblitz/test/bonus.kindle-display.bats`

- [ ] **Step 1: Fix stale fixture state**: verify the tarball checksum constants — download the real v1.3.0 tarball and `sha256sum` it; align the bats `teardown` restore-value and the `rm -f /home/kindledisplay/v….tar.gz` filename with the current `APP_VERSION` (today the script pins `5b7c8ded…` for v1.3.0 but teardown restores `48a54ae…` for v1.1.1). Keep teardown's SHA-reset mechanism, just with correct values.
- [ ] **Step 2: Add deterministic Tor-state simulation to `teardown`**: `sudo cp -a ../home.admin/config.scripts/bonus.kindle-display.sh /home/admin/config.scripts/` (undoes per-test `sed` patches). Simulations used by tests: Tor active → `sudo sed -i 's/is-active tor /is-active multi-user.target /' /home/admin/config.scripts/bonus.kindle-display.sh`; Tor down → replace with `is-active tor-sim-off `; Mempool active → `sudo sed -i 's/is-active mempool/is-active multi-user.target/'` **plus** `echo 'mempoolExplorer=on' | sudo tee -a /mnt/hdd/app-data/raspiblitz.conf`.
- [ ] **Step 3: Flip the regression test** — rename `upgrade with existing config migrates .env` to `upgrade keeps required Tor from legacy config`: preseed `DISPLAY_FORCE_TOR=true` (+ keep the `DISPLAY_BITCOIN_RPC_USER=olduser` drop-assertion), fake `"version": "0.5.3"`, run `update`, then assert `grep -q '^DISPLAY_FORCE_TOR=true'` on the migrated `.env` **and** `grep -q '^DISPLAY_SOCKS_PROXY="'` (testbed default: Tor detection state decides the value — run this test without sed so it asserts whichever line `kindleDisplayEnv` produced is consistent with `sudo systemctl is-active tor`).
- [ ] **Step 4: Add the feedback's exact scenario** — `upgrade keeps forced Tor without local Mempool when Tor is down`: Tor-down sed, preseed `DISPLAY_FORCE_TOR=true`, fake 0.5.3, `update` → assert `DISPLAY_FORCE_TOR=true` kept, **no** active `^DISPLAY_SOCKS_PROXY=` line (commented line allowed).
- [ ] **Step 5: Add** `upgrade with local Mempool keeps required Tor`: Mempool-active sim + Tor-active sim + preseed `DISPLAY_FORCE_TOR=true`, fake 0.5.3, `update` → assert `^MEMPOOL_BASE_URL="http://.*:4080"`, `^DISPLAY_SOCKS_PROXY="127.0.0.1:9050"`, `^DISPLAY_FORCE_TOR=true`.
- [ ] **Step 6: Add** `fresh install uses Tor when available` (Tor-active sed, `off` then `on`) → assert `^DISPLAY_SOCKS_PROXY="127.0.0.1:9050"` and `^DISPLAY_FORCE_TOR=true`; and `fresh install without Tor stays direct` (Tor-down sed, `off` then `on`) → assert no active proxy line and `^DISPLAY_FORCE_TOR=false`.
- [ ] **Step 7: Verify** — if `bats` + a root-capable raspiblitz-like testbed is available: `cd test && sudo bats ./bonus.kindle-display.bats` → all PASS. Otherwise verify what is possible here (`bats` presence check, `bash -n` on the script) and leave the full run as a documented CI/user step in the commit message ("bats suite not run locally — needs root testbed").
- [ ] **Step 8: Commit** — `git add test/bonus.kindle-display.bats && git commit -m "kindle-display bats: regression tests for Tor requirement preservation"`.

### Task 6: RaspiBlitz version pin (USER-GATED: after upstream v1.4.0 is published)

**Files:**
- Modify: `raspiblitz/home.admin/config.scripts/bonus.kindle-display.sh`

- [ ] **Step 1:** ask the user to publish upstream v1.4.0 (tag + GitHub release; tarball must be live).
- [ ] **Step 2:** set `APP_VERSION=1.4.0`, `SHA256=$(wget -qO- https://github.com/dennisreimann/kindle-display/archive/v1.4.0.tar.gz | sha256sum | cut -d' ' -f1)`; update the bats `teardown` checksum constant likewise.
- [ ] **Step 3: Commit** — `git commit -am "kindle-display: upgrade to v1.4.0"`.

### Task 7: StartOS Tor routing

**Files:**
- Modify: `start9-workspace/kindle-display-startos/startos/utils.ts`, `startos/fileModels/store.json.ts`, `startos/actions/configure.ts`, `startos/main.ts`, `startos/i18n/dictionaries/default.ts`, `startos/i18n/dictionaries/translations.ts`, `README.md`, `instructions.md`, `UPDATING.md` (branch `tor-routing`)
- Before coding: read that repo's `AGENTS.md` fully and the recipe index it points to (`../start-technologies/projects/start-sdk/docs/src/recipes.md`).

**Interfaces:**
- Consumes: `DISPLAY_SOCKS_PROXY` semantics from Task 2; `getBridgeAddress` returns `host:port` (e.g. `10.0.3.1:9050`) — exactly the format data.mjs parses.
- Produces: store field `tor` (boolean, default `true`); `torSocksBridge(effects)` in utils.ts.

- [ ] **Step 1: `utils.ts`** — add:

```ts
export const torSocksBridge = (effects: T.Effects) =>
  sdk.host.getBridgeAddress(effects, {
    hostId: 'socks',
    packageId: 'tor',
    internalPort: 9050,
    fallbackPort: 9050,
  })
```

- [ ] **Step 2: `store.json.ts`** — add `tor: z.boolean().catch(true)` to the looseObject shape.
- [ ] **Step 3: `configure.ts`** — add to the InputSpec:

```ts
tor: Value.toggle({
  name: i18n('Route external requests through Tor'),
  description: i18n(
    'Routes requests to public services (the mempool.space fallback and bitcoin-quotes.com) through the Tor SOCKS proxy of your StartOS server. The local Mempool connection stays direct.',
  ),
  default: true,
}),
```

  and include `tor: current?.tor ?? true` / `tor: input.tor ?? true` in the action's read/merge bodies.
- [ ] **Step 4: `main.ts`** — `const torAddr = (store?.tor ?? true) ? await torSocksBridge(effects).const() : null` and spread into `sharedEnv`: `...(torAddr ? { DISPLAY_SOCKS_PROXY: torAddr } : {})`.
- [ ] **Step 5: i18n** — `default.ts`: append the two new strings as keys `25`, `26`; `translations.ts`: add both to `es_ES`, `de_DE`, `pl_PL`, `fr_FR` (translate; e.g. de_DE: „Externe Anfragen über Tor leiten" / „Leitet Anfragen an öffentliche Dienste (mempool.space-Fallback und bitcoin-quotes.com) durch den Tor-SOCKS-Proxy deines StartOS-Servers. Die lokale Mempool-Verbindung bleibt direkt.").
- [ ] **Step 6: Docs** — `README.md` + `instructions.md`: document the toggle and that it covers mempool.space fallback + bitcoin-quotes.com while the local Mempool bridge stays direct. `UPDATING.md`: extend the env-var checklist line with `DISPLAY_SOCKS_PROXY` (set by `main.ts`).
- [ ] **Step 7: Verify** — `npx tsc --noEmit` clean; then `make` if `start-cli`/docker are available (record result; if unavailable, note it in the commit message).
- [ ] **Step 8: Commit** — `git commit -am "Route external requests through the host Tor SOCKS proxy"`.

### Task 8: StartOS submodule pin + release notes (USER-GATED: after upstream v1.4.0 is published)

**Files:**
- Modify: `kindle-display-startos/upstream` (submodule pin), `startos/versions/current.ts`

- [ ] **Step 1:** follow `UPDATING.md`: `git -C upstream fetch --tags && git -C upstream checkout v1.4.0 && git add upstream`; diff `upstream/server` per its checklist (now includes the new env vars and `socks.mjs`).
- [ ] **Step 2:** bump `VersionInfo` version (per UPDATING.md's registry rule) and write release notes in all five languages: Tor routing via host SOCKS proxy (default on, toggle in config), fail-closed `DISPLAY_FORCE_TOR` support, upstream link `v1.3.0...v1.4.0`.
- [ ] **Step 3: Verify** — `make`; **Commit** — `git add upstream startos/versions/current.ts && git commit -m "Update upstream to v1.4.0: Tor routing"`.

## Execution notes

- Branches: `tor-socks-proxy` (kindle-display, already created), `kindle-display-tor` (raspiblitz), `tor-routing` (kindle-display-startos). Tasks 1–3 run in kindle-display; Tasks 4–5 can run in parallel with 7.
- The plan/spec docs live in the kindle-display repo on this branch; drop `docs/superpowers/` before tagging v1.4.0 if it shouldn't ship in the release tarball.
- `server/test/*.test.cjs` must never touch the real network: every case either exits before fetching or routes through the in-test fake SOCKS server.
