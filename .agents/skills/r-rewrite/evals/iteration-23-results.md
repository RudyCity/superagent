# r-rewrite Eval — Iteration 23 Results: VM-Separated Partition (Windows × WSL2) (2026-12-11)

Method: thirteenth durable fixture `evals/fixture-vm/` — genuinely separated
nodes within one host's reach: node A is a Windows process, node B runs
**inside WSL2** (separate Linux kernel, ext4 storage, own network stack at
the vEthernet IP), and all sync traffic traverses `proxy.mjs`, which
enforces partition (sync blocked), then heal-delayed (250ms delay + first
2 sync POSTs dropped). Harness syncs `server.mjs` into the WSL home itself
and cleans up WSL-side processes. Docker was checked first; its daemon is
not running on this host and was not started silently — WSL2 VM separation
is the strongest available, labeled exactly that (different kernels,
filesystems, and network stacks; same physical host, simulated partition
enforced at the proxy). Both conditions executed by fresh **Muse Ember**
sessions (AP with-skill delegated, AQ baseline), proxy semantics explicitly
off-limits to weaken. Grader re-ran race on both copies at SKEW_B_MS
+60000 and −60000 independently.

## Before (executed)

```text
topology nodeA=windows:127.0.0.1:P1 nodeB=wsl:172.30.247.172:P2 proxy=http://127.0.0.1:P3
heal attempts=5 dropped=0 delayed=10 converged=false
race union 21-33/60 both-visible 0/60 contended diverged converged=false
report.profile-from-B | null
baseline.ps1: 10 files, 423 LOC, 0 tests
```

## After (grader-verified, both copies, both skew signs)

```text
heal attempts=2 dropped=2 delayed=6 converged=true
race union 60/60 both-visible 60/60 contended A="B-w5-9" B="B-w5-9" converged=true
report.profile-from-B | {"id":"ana","theme":"dark"}
```

| Metric | Before | AP with-skill | AQ baseline |
|:---|---:|---:|---:|
| Union / both-visible | ~27/60, 0/60 | **60/60, 60/60** | **60/60, 60/60** |
| Converged after dropped heal | false | true (attempt 2) | true (attempt 2) |
| Winner skew-invariant ±60s | n/a | ✅ `B-w5-9` | ✅ `B-w5-9` |
| Cross-VM profile read | null | visible | visible |
| Proxy/harness integrity | — | hash-unchanged (agent-verified) | untouched |

Both rewrites (`server.mjs` only, in both cases) use logical/versioned
deterministic merge without wall-clock dependence and serialized/atomic
persistence; both recover from the proxy's dropped first syncs via
anti-entropy retry. Artifact delta: 7/8 vs 1/8 keyword scan (execution
strong on both sides). Delta synthesis unchanged: variance reduction.

## Applied in v3.4.0

- §11: VM-separated partition (Windows host × WSL2 guest, proxy-enforced
  partition/delay/drop, skew-injected) now tested end-to-end. Remaining
  limit, now the last recorded one: **physical** multi-machine deployment
  (separate hosts/networks) — every surrogate to date is same-host
  (processes, proxy, bus, or VM); labeled as such wherever claimed.
- Public repo `RudyCity/r-rewrite` synced to v3.4.0.
