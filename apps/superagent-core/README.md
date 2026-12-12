# superagent-core (Rune + Rust host) — rewrite in progress

Slice 1 of the Core rewrite tracked in
[`docs/plans/2026-12-12-core-rune-rust-rewrite.md`](../../docs/plans/2026-12-12-core-rune-rust-rewrite.md)
(branch `rewrite/core-rust-rune`).

- Application logic lives in Rune (`src/core.rn`): routing, auth decisions,
  and response shaping.
- The Rust host (`src/main.rs`, `src/host.rs`) owns the HTTP socket, SQLite
  access (`db_query` native over rusqlite/bundled), filesystem reads, path
  resolution, and the `server-info-<port>.json` token bootstrap.
- Requests are dispatched serially into one embedded Rune VM (`rune::Vm` is
  `!Send`); streaming slices will move concurrency into the host.

## Served in slice 1

| Route | Contract |
|:---|:---|
| `GET /api/ping` | `{status:"ok", version, timestamp}` (matches TS Core) |
| `GET /api/history/sessions` | `{success, sessions, totalCount, hasMore}` with workspace subpath filtering, `mode=single`, `crossSession`, `limit`/`offset`, `firstChat`/`lastChat` fallbacks — ported from `listHistorySessionsPaginated`/`listSessionsFromDb` |
| `GET /api/history` | `{success, messages, totalCount, hasMore}` — stored-content decoding (`parseStoredHistoryContent` semantics), toolCalls/toolResults JSON decoding, workspace guard 403. No active-session fallback yet (U9) |
| `GET /api/history/search` | `{success, results}` — FTS5 prefix search with LIKE fallback, then workspace filtering — ported from `searchMessagesInDb` + route filter |
| `GET /api/config` | `{settings, superagentVersion, providers, presets, activePresetId, activeProviderProfileId, trustedDirectories}` — `getSettings` defaults/derivations ported; providers masked after `enc:v1:` AES-256-GCM decryption (`sa_decrypt_secret` native) |

Auth: `Authorization: Bearer <token>` or `x-auth-token`, token read from
`~/.superagent-r/server-info-<port>.json` (generated at boot when absent).
Ping is unauthenticated in this slice (unknown U2 in the handoff artifact).

Known slice limits: loopback HTTP/1.1 only, `content-length` request bodies
only (chunked → 411), local workspace paths only (ssh/chain identifiers are
not resolved — U5), unknown routes return `{error:"not found"}` (U1).

## Run / test

```
cargo run --release -- --server 7888
cargo test
```

Measured slice-1 evidence: contract test green; live against the real
`history.db` the sessions route reproduced the TS Core exactly
(`totalCount=224`, same top-5 ids/order) at 16.6 MB WorkingSet, vs the
TypeScript Core's 136.1 MB idle.

Slice 2 (history + search) evidence: fixture contract test green (history
order/decoding/toolCalls/turnId, 403 guard, pagination, FTS + LIKE fallback,
workspace filtering); live TS-vs-Rune parity script passed all checks on the
real database (history first page deep-equal incl. verbatim `[RMemory]…`
content, guard 403 on both, search session-id sequence equal).

Slice 3 (`/api/config`) evidence: contract test green incl. decryption of a
Node-generated `enc:v1:` vector; live parity on the real config passed fully
(settings deep-equal, all 43 providers' masked keys equal, presets 37=37,
trustedDirectories 102=102).
