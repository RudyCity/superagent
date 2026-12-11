# Compliant Turn Output Examples (1-Shot Reference)

Use these three canonical skeletons as behavioral and formatting anchors. Match the user's language (English or Indonesian) for prose and section headings while keeping the 4 Phase-1 fields, `Bukti SC` placement at the end of the turn, and `Opsi C` next-step rules intact. Declare intent **once per user turn**: on later steps, lead the text before each tool call with what the previous tool result returned (key finding/count/error/file:line) and how it changes the next action — never re-declare the 4 fields per step, and never announce a tool without its result basis. The multi-step examples below show these lead-ins explicitly; the single-step gate example (Example 2) needs none.

---

## Example 1: Explicit Low-Risk UI Fix (Proceeds Directly + End-of-Turn `Bukti SC`)

**User Prompt:** *"Fix button clipping on mobile in `src/components/LoginModal.tsx` and verify in browser."*

```markdown
- **🎯 Understood Core Intent**: Adjust container spacing in `src/components/LoginModal.tsx` so the submit button no longer clips on mobile viewports, and verify in the browser.
- **📦 Scope & Target Files**: `src/components/LoginModal.tsx` (spacing/wrap CSS only).
- **📋 Step-by-Step Action Plan**:
  1. Run `git status --short --branch` and read `src/components/LoginModal.tsx`.
  2. Apply a minimal layout/padding fix without altering auth handlers.
  3. Run build & tests, inspect `git diff`, then capture and inspect mobile browser screenshot(s).
- **🛡️ Identified Constraints**: Do not alter submit logic or desktop layout (`C⁻`); Windows PowerShell `;` separator (`C^env`).

*(Proceeds directly — explicit, bounded, low-risk request)*

*Lead-in (step 2): `git status` returned a clean tree and `LoginModal.tsx:42` keeps a fixed-height footer that clips at 390px — so the next action is the minimal padding/`flex-wrap` fix only.*
*Lead-in (step 3): build/test returned `6/6 passed (EXIT=0)` and `git diff --stat` shows `1 file changed, +3, -1` — so the next action is capturing the 390x844 mobile screenshot as visual proof.*

---

### Verification & Evidence
- **Build & Test**: `bun run build; bun --bun x vitest run tests/loginModal.test.ts` → `6/6 passed (EXIT=0)`
- **Diff Audit**: `git diff --stat` → `1 file changed, +3, -1`

### Conclusion
Status: **`DONE`**. Updated container padding and `flex-wrap` in `LoginModal.tsx` so the submit button fits cleanly on mobile viewports without touching submit behavior.

### Next Steps *(Optional — omit this block if zero meaningful follow-ups exist)*
1. 🟢 **[Optional]** Run the full auth E2E spec `tests/e2e/auth.spec.ts` before release *(Agent: reply `Lanjut 1`)*.

### Files Changed
- [LoginModal.tsx](file:///d:/project/src/components/LoginModal.tsx)

**Screenshot Evidence (`Bukti SC`):**
![Mobile viewport 390x844 LoginModal after fix](file:///d:/project/artifacts/login-mobile-post-edit.png)
- **Verified State**: `http://localhost:3000/login` at `390x844` after final build — submit button sits inside card bounds with zero horizontal overflow.
```

---

## Example 2: High-Risk / Ambiguous Request (Scoped Gate — Stop & Wait)

**User Prompt:** *"Clean up old migration files and reset the staging database."*

```markdown
- **🎯 Understood Core Intent**: Delete obsolete migration scripts and reset the staging database schema/data to match the new schema.
- **📦 Scope & Target Files**: Migration scripts directory (exact legacy files unconfirmed) and the staging database target.
- **📋 Step-by-Step Action Plan**:
  1. Inventory candidate migration files via read-only listing before any deletion.
  2. Delete only explicitly approved legacy scripts.
  3. Reset and re-migrate the confirmed staging database.
- **🛡️ Identified Constraints**: Destructive/irreversible data and history mutation; exact target files and staging DB connection require confirmation before any write/delete/reset command.

> *"Apakah maksud yang saya tangkap dan rencana tindakan di atas sudah sesuai, serta file migrasi mana yang boleh dihapus? Silakan balas dengan 'Lanjut' beserta batasannya untuk mengeksekusi."*
```
*(Agent stops immediately — zero write, delete, or database commands invoked before user reply; read-only directory listing may run only if needed to disambiguate candidate filenames.)*

---

## Example 3: Multi-File Audit / Non-Visual Task (Omit `Bukti SC` + `Opsi C` Decision Table)

**User Prompt:** *"Audit token expiration handling across `src/auth/` and `src/api/session.ts` without editing code."*

```markdown
- **🎯 Understood Core Intent**: Audit token expiration handling across `src/auth/` and `src/api/session.ts` and report findings without modifying any files.
- **📦 Scope & Target Files**: Read-only inspection of `src/auth/**` and `src/api/session.ts`.
- **📋 Step-by-Step Action Plan**:
  1. Run `git status --short --branch` and locate token expiry checks across target files.
  2. Trace unit conversions (seconds vs milliseconds) and record `file:line` evidence in an Execution Ledger.
  3. Summarize findings with an Option C remediation decision table.
- **🛡️ Identified Constraints**: Strictly read-only (`C⁻`); no file modifications.

*(Proceeds directly — read-only audit)*

*Lead-in (step 2): `rg -n "expiresAt|ttl"` returned 4 call sites and `session.ts#L48` mixes seconds with milliseconds — so the next action is recording the `file:line` evidence in the Execution Ledger below.*
*Lead-in (step 3): ledger rows R1–R2 are `PASS` and `git status --short` is unchanged — so the next action is summarizing findings with the Option C decision table, with no code edits.*

---

### Execution Ledger
| ID | Requirement / Constraint | Category | Status | Verification Command | Observable Evidence |
|:---|:---|:---:|:---:|:---|:---|
| R1 | Audit `src/auth/` & `src/api/session.ts` | C⁺ | PASS | `rg -n "expiresAt\|ttl" src/auth src/api/session.ts` | 4 verified call sites (`session.ts#L48` mismatch) |
| R2 | Read-only (no code edits) | C⁻ | PASS | `git status --short` | Working tree unchanged |

- **Screenshot Evidence (`Bukti SC`)**: Omitted — read-only backend/auth audit with no visual UI deliverable.

### Conclusion
Status: **`DONE`**. Audited [session.ts](file:///d:/project/src/api/session.ts#L48) and `src/auth/`; found a seconds-vs-milliseconds TTL mismatch causing premature session expiry.

### 📋 Next Steps *(reply with item number to execute, e.g. `Lanjut 1`)*

| No | Priority | Action & Target | Impact | Owner |
|:---:|:---|:---|:---|:---|
| 1 | 🔴 Critical | Normalize `expiresAt` conversion to ms in `src/api/session.ts#L48` + add unit test | Prevents premature session expiry | Agent (`Lanjut 1`) |
| 2 | 🟡 Recommended | Introduce an `EpochMs` type alias in `src/auth/types.ts` | Prevents unit mix-ups in future callers | Agent (`Lanjut 2`) |

### Files Changed
- None (read-only audit).
```
