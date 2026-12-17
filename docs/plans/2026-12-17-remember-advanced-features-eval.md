# remember Advanced Features Evaluation (2026-12-17)

Scope: evaluate two optional `remember` capabilities for the SuperAgent Rust Core integration:
neural embeddings and LLM-assisted consolidation/reflection. Follow-up (same day): the Core-side
LLM consolidation described in the recommendation was implemented; neural embeddings remain
opt-in and unchanged.

## Current integration

- `sa-core/src/remember_tools.rs` spawns `remember serve --http` with no `--embedding` flag.
  The active production binary is `remember/target/release/remember.exe` (10.34 MB, built with
  `mcp-http` only), so it uses the deterministic local **hash** embedder.
- The Core exposes all 15 `remember_*` MCP tools.
- `remember_consolidate` in `remember/src/mcp.rs` hard-codes `llm: None`; its tool schema has
  `threshold`, `max_clusters`, `session_scoped`, and `tenant`, but no `use_llm`/`llm` argument.
  `remember_reflect` also has no LLM option.
- LLM distillation exists only in the CLI path: `remember consolidate --llm` and
  `remember reflect --llm`, built with `--features llm`, configured through
  `REMEMBER_LLM_*` environment variables.
- Existing remember benchmark receipts and docs were reviewed; no repository files in the
  `remember` project were modified by this evaluation.

## Neural embeddings

### Reproducible smoke test

Binary: `remember/data/bench-remember10.exe` (40.44 MB, evaluation build with embeddings/LLM;
production binary is 10.34 MB). Temporary JSON stores, default retrieval settings.

Memories:
1. `We chose Postgres for persisting structured records.`
2. `The onboarding checklist requires a signed laptop agreement before the first day.`

Queries:
1. `Which SQL engine did the project adopt?` (no lexical overlap with the Postgres memory)
2. `What paperwork must a new hire complete before starting?` (shares `before` with memory 2)

| Mode | Q1 result | Q2 result | Time: 2 adds + 2 recalls (cold) |
|---|---|---|---|
| `hash` (default) | `no memories matched` | matched (score 1.30; shared `before`) | 122 ms |
| `bge-small` | matched score 1.99 | matched score 2.52 | 11.0 s |

The Q1 result is the meaningful signal: neural embedding enables a semantic match with no
shared content token. Q2 is not evidence of semantic gain because both modes matched through a
lexical token. The timing includes one-time model loading; it is a smoke test, not a benchmark.

### Existing benchmark evidence

- LoCoMo window 2: hash Recall@5 0.826 vs window 2 + `gemma-q4` 0.826; all-gold@5
  0.745 -> 0.747. Latency 34 ms vs 840 ms per question. Windowing alone added +24.6 points.
- LongMemEval-S strict@5: hash 0.854, BGE GPU 0.858, BGE SessionRrf 0.900. The stronger
  SessionRrf configuration is a retrieval-pipeline change, not merely an embedding swap.
- `bge-small` and `bge-base` are supported by `src/embeddings.rs` even though CLI `--help`
  currently lists only `hash|gemma-q4`.

### Assessment

Neural embeddings are a quality option, not a clear default win for this workspace. For
everyday coding-agent memory, BM25 + hash + windowing already carries most of the signal; the
neural path costs a separate ~30 MB binary footprint, a model download/cache, and roughly an
order of magnitude more latency. It should remain opt-in until an evaluation on the actual
local memory corpus shows a worthwhile recall improvement.

## LLM consolidation

### Smoke test with a local mock endpoint

Temporary store with two episodic entries:

- `Session 1: Alice migrated the billing service to PostgreSQL after the Monday planning meeting.`
- `Session 2: Alice confirmed that the billing service now persists its structured records in PostgreSQL.`

Commands (same temporary store, `--dry-run`, hash embeddings, threshold 0.1):

- `remember --db <tmp> consolidate --threshold 0.1 --dry-run` produced an **extractive** fact
  that concatenated both entries.
- `remember --db <tmp> consolidate --threshold 0.1 --llm --dry-run` with a local
  OpenAI-compatible mock at `REMEMBER_LLM_BASE_URL=http://127.0.0.1:<port>/v1` returned
  `fact: Billing service uses PostgreSQL for durable structured records.` (exit 0).
  The mock response was returned verbatim; the LLM code path was exercised without using a real
  provider key.

No real `REMEMBER_LLM_API_KEY`/`OPENAI_API_KEY` was present in the process environment, and no
credential was written anywhere. The mock server was stopped and temporary files removed.

### Integration gap

The Core's model-facing `remember_consolidate`/`remember_reflect` tools cannot request LLM
distillation today: both MCP handlers are extractive-only. In addition, `remember`'s LLM CLI
reads `REMEMBER_LLM_*` from the environment, while Superagent's hard rule keeps provider
configuration and credentials in `model-config.json`. Passing keys through environment
variables to a sidecar would require an explicit design decision.

## Recommendation

1. **Keep embeddings opt-in; do not switch the default.** Revisit only if a local-corpus
   benchmark shows a meaningful gain; then add a `rememberEmbedding` setting and pass
   `--embedding` from the Core to a binary built with `--features embeddings`.
2. **Do not enable remember's CLI LLM path as-is.** The high-value LLM work belongs in the
   Core's existing provider pipeline: use the configured provider for distillation, then write
   facts back through `remember_add`/`remember_supersede`. **Implemented as a follow-up** (see
   below). An alternative is to extend the remember MCP `consolidate`/`reflect` handlers with
   `use_llm` plus an authenticated credential bridge, but that is a larger cross-repo change.
3. **Low-risk follow-up:** schedule the Core's existing extractive `remember_reflect` tool or
   `remember serve --reflect-every-secs` for maintenance; it does not require provider keys.
4. The new `rememberAutoRecall` / `rememberAutoSummarize` switches and slash commands are
   independent of this decision and can ship with the lexical default.

## Follow-up: Core-side LLM consolidation (2026-12-17)

- `remember_consolidate` now uses the active Superagent turn's provider/model when the active
  model preset allows it. No `remember` LLM build or `REMEMBER_LLM_*` environment key is
  involved.
- The Core lists up to 24 non-superseded `episodic`/`working` entries (was 40; the lower cap
  cuts the maintenance prompt by roughly a third), asks the configured LLM
  for validated JSON clusters, creates one `semantic` fact per accepted cluster with a
  deterministic `llm-consolidated-*` id, and supersedes the source ids via
  `remember_supersede`. Unknown/overlapping ids, malformed JSON, and invalid session-scoped
  clusters are rejected; LLM failure or malformed output falls back to remember's extractive
  `remember_consolidate`.
- Per-preset switch: `rememberLLMConsolidation` (top-level model preset field, default `true`).
  Set it to `false` to force extractive consolidation for that preset. The active preset can be
  toggled with `/setting-remember-llm-consolidation <on|off>`; `/settings` shows the current
  state.
- Live verification: 6/6 `remember_consolidate` tests passed in an isolated worktree, including
  a local mock OpenAI-compatible LLM that returned cluster JSON, real `remember.exe`
  add/supersede verification, and a disabled-preset fallback check with zero extra LLM calls.
- **`remember_reflect` (follow-up)**: with the switch on and `dry_run` false, the Core runs the
  same LLM clustering/distillation, then invokes remember's maintenance pass with an extractive
  cosine threshold of `1.0` so it only prunes superseded entries and cannot rewrite the same
  entries with lower-quality extractive facts. `dry_run` intentionally keeps remember's
  extractive preview so a preview never costs an LLM call. Live probe: one model call,
  `engine: "llm"`, consolidation applied, `pruned_count` reported, `dry_run` and disabled-preset
  paths both bypass the provider (7/7 tests in the isolated worktree).

## Prompt-cost controls (2026-12-17)

Measured with the cl100k tokenizer used by `TokenTracker`: the `[REMEMBER MEMORY CONTEXT]`
header costs 60 tokens, a typical six-entry block 414 tokens (1,618 chars), and the theoretical
4,200-char cap about 1,050 tokens. `remember_consolidate` input was about 1,944 tokens for 20
entries and roughly 7,000 for the old 40 x 700-char worst case. Controls added:

- **Substantive-query gate**: greetings, acknowledgements and prompts shorter than 12 normalized
  characters skip recall entirely, so those turns pay zero memory tokens and zero recall
  round-trips.
- **Transcript duplicate suppression**: a recalled entry whose normalized content is already
  visible in the last eight messages is not re-injected. A full per-session "never re-inject"
  cache was rejected on purpose: the system prompt is rebuilt each turn and is not part of the
  transcript, so dropping a memory there would silently remove knowledge from the model.
- **Configurable caps**: `rememberAutoRecallMaxEntries` (default 4, clamp 1-8) and
  `rememberAutoRecallMaxChars` (default 2,400, clamp 200-4,200), editable via
  `/setting-remember-recall-limits <entries> <chars>`. The block is additionally capped at 12% of
  `promptContextBudget` (tokens x 4 x 12%), so a smaller prompt budget automatically shrinks it.
- **Consolidation candidates**: 40 -> 24 entries per maintenance prompt (~1/3 less input).
- Rough saving for a memory-bearing profile: defaults 4/2,400 instead of 6/4,200 (about -35% per
  turn), 0 tokens on trivial turns, and no re-injection of memories already in the transcript.

## Reproducibility notes

- Evaluation binary: `remember/data/bench-remember10.exe`.
- Production binary size: `remember/target/release/remember.exe` = 10.34 MB.
- Logs/DB were created only under the OS temp directory and removed after the runs.
