# Legacy Metadata Column Cleanup (v1.16.1+)

## Status

Scheduled data cleanup for the retired planning/task subsystem. The feature
removal landed in `1.16.0` (`abd39431`); the schema change landed in `1.16.1`.

## Why the columns are legacy

`1.16.0` stopped reading and writing the retired session and checkpoint
metadata columns. They were kept only so existing `history.db` files would
open without a migration. New databases created by `1.16.1` no longer declare
them (`src/core/storage/historyDb.ts`); databases created earlier still carry
the orphan columns until this cleanup runs.

The exact column set lives in the `TARGETS` table at the top of
`scripts/migrate-drop-legacy-columns.ts` — one session column and five
checkpoint columns.

No current code reads or writes any of them. The only remaining value is
historical: a user could inspect older stored planning text with an external
SQLite browser until the columns are dropped.

## Runbook (scheduled for 2026-12-13, Asia/Jakarta)

```powershell
cd "D:\backup from pc asus\Documents Development\superagent"

# 1. Dry run: prints SQLite version, present columns, and legacy row counts.
bun scripts/migrate-drop-legacy-columns.ts

# 2. Apply (refused if legacy rows exist; creates a timestamped .bak first).
bun scripts/migrate-drop-legacy-columns.ts --apply

# 3. Verify: no target columns remain and integrity is ok.
bun scripts/migrate-drop-legacy-columns.ts
```

`--force` is only for a database whose legacy history is intentionally
discarded. The script refuses without it because the drop is irreversible.

## Safety properties

- Dry run is the default; `--apply` is explicit.
- Refuses on meaningful legacy data (a non-default state value or a non-empty
  stored document) unless `--force`.
- WAL checkpoint + timestamped `history.db.pre-legacy-column-drop-<ISO>.bak`
  backup before any DDL.
- Single `BEGIN IMMEDIATE` transaction for all `DROP COLUMN` statements;
  rollback on failure; `PRAGMA integrity_check` afterwards.
- Idempotent: a second run reports `already-clean` and exits `0`.
- Requires SQLite `>= 3.35` (bundled Bun SQLite is newer).

## Rollback

Restore the backup over `history.db` while Superagent is stopped:

```powershell
Copy-Item "<db>.pre-legacy-column-drop-<stamp>.bak" "<db>" -Force
```

The old schema is additive-only for the removed feature, so rollback does not
break any newer session: transcript and metadata tables are untouched.

## Risks

- Historical planning text inside old checkpoints is lost after `--apply`. The
  feature that produced it is gone, so this only affects archaeology.
- A crash between backup and DROP leaves the database untouched (transaction is
  atomic); a crash after COMMIT leaves the backup as the only copy of the old
  columns.
- Dropping columns on a very old SQLite build is unsupported; the script aborts
  instead of attempting a table rebuild.

## Acceptance

- `bun scripts/migrate-drop-legacy-columns.ts` reports `already-clean`.
- `PRAGMA table_info(sessions)` / `PRAGMA table_info(checkpoints)` contain none
  of the target columns.
- `bun --bun x tsc` exits `0`; `tests/historyDb.test.ts`,
  `tests/conversation.test.ts`, `tests/autoCheckpoint.test.ts` stay green.
