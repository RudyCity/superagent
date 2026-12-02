# Core cold-boot operator review (chat-turn blockers)

**Status:** Phase A implemented (backend + CLI). The Tray panel that calls these
commands is Phase B and is not wired yet.

## Symptom

Tray reports:

    Failed to start Core: Core bootstrap exited before authenticated readiness on port 7888.

The Core log (`~/.superagent-r/superagent-server.log`) contains the real cause:

    [Core] Error: Core boot refused: runtime evidence requires operator ownership review.

This is a deliberate fail-closed refusal, not a crash. `core boot` audits durable
evidence before starting anything. Any chat turn that never reached a terminal
state counts as an ambiguous external effect, so Core refuses to guess whether a
tool already ran.

## Why it could not self-heal

`chat_turns` states `accepted`, `queued`, `recoverable`, `running` and
`interrupted` are all ambiguous. Nothing in the product could transition an
`interrupted` turn, so one crash during a chat permanently blocked boot on every
port. The blocker is global: it is read from `history.db`, not from the port.

## What Phase A adds

Two CLI actions and one narrow auto-cure.

### Read the blockers

    superagent core blockers --port 7888

Prints JSON: decision, reasons, `unresolvedTurns`, and each blocking turn with a
bounded 240-character preview, session, workspace, state and an `autoResolvable`
hint. Strictly read-only: no checkpoint, DB, or evidence file is written.

### Resolve one turn (operator review)

    superagent core resolve-turn --turn-id <ID> --as failed --reason "..." --confirm

- `--confirm` is mandatory; without it the command refuses.
- Only `interrupted` and `recoverable` turns can be resolved. `running` and
  `accepted` are rejected because they may still be executing.
- Before the UPDATE, the row is backed up to
  `recovery-evidence/core-turn-review-<timestamp>-<turnId>/turn.json`. The backup
  records state, ids, digest and byte size, and deliberately does not copy the
  message payload (it stays in `history.db`).
- The UPDATE is guarded by the previous state, so a concurrent change fails
  closed instead of overwriting it.
- An append-only receipt is written to `core-review-audit.jsonl`.

### Auto-cure (safe subset only)

`core boot` now closes `recoverable` turns whose `started_at IS NULL` before the
audit runs. Such a turn provably never executed, so cancelling it cannot hide a
tool side effect. Auto-cure:

- never touches `interrupted`, `running` or `accepted` turns;
- writes the same backup and audit receipt as an explicit resolution;
- logs how many turns it closed, and every failure, to the Core runtime log.

`interrupted` always needs one human decision. There is deliberately no
force-clean flag and no automatic replay.

## Recovery sequence

    superagent core blockers --port 7888          # inspect
    superagent core boot-audit --port 7888        # confirm the decision
    superagent core boot --port 7888 --client-mode tline

When the last ambiguous turn is gone, the audit returns `cold_reset_allowed`,
boot archives stale guard/supervisor/checkpoint files under
`recovery-archive/core-<port>-<timestamp>-<id>/` with a manifest, then starts a
fresh supervised Core. Nothing is deleted and no accepted work is replayed.

## Evidence locations

| Artifact | Path |
|---|---|
| Turn review backup | `~/.superagent-r/recovery-evidence/core-turn-review-<ts>-<turnId>/turn.json` |
| Review audit receipts | `~/.superagent-r/core-review-audit.jsonl` |
| Archived cold runtime state | `~/.superagent-r/recovery-archive/core-<port>-<ts>-<id>/` |
| Core runtime log | `~/.superagent-r/superagent-server.log` |

## Safety invariants

- Read-only listing never mutates history, checkpoints or evidence.
- Resolution requires `--confirm`, a reviewable state, and a written reason.
- No turn payload is replayed, and no message content is copied into evidence.
- A failed write rolls back; the original row remains untouched.
- Core still refuses to adopt an unverified listener or delete a checkpoint.

## Related

- `docs/guides/core-phase5d-restart-safety.md` — cold-boot policy and decisions.
- `src/core/runtime/chatTurnStateContract.ts` — shared resolved/ambiguous states.
- `src/core/runtime/coreTurnReview.ts` — listing, backup, resolution, auto-cure.
- `tests/coreTurnReview.test.ts` — guards, backup/audit proof, auto-cure scope.
