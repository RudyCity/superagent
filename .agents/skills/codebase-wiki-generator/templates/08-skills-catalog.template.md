# Skills & Capability Catalog

The skills library is the reusable capability layer of this repository: each
`SKILL.md` package declares when an agent should load it and what it contains. This
page is the human-readable index of that library.

## Why This Page Exists

Agent behavior is shaped by which skill is loaded and when. A stale skills index is
worse than no index, because it makes a capability look available after it was
removed and hides capabilities that were added. The inventory below is generated from
the live library, so it cannot silently drift.

## How Skills Are Structured

```text
<skills-root>/
├── <skill>/SKILL.md          # frontmatter (name, description, when_to_use) + body
├── <skill>/scripts/          # optional executable helpers
└── <category>/<skill>/       # optional category level
```

Loading rules, filtering, and the runtime integration live in application code —
describe them here only when you can link the implementation that enforces them.

## Catalog

<!-- SKILLS_CATALOG_START -->
<!-- SKILLS_CATALOG_END -->

## Maintenance

1. Regenerate after adding, renaming, or re-describing a skill:

   ```powershell
   node .agents/skills/codebase-wiki-generator/scripts/extract-skills-catalog.cjs --update-wiki
   ```

2. Verify the page matches the library (blocking gate):

   ```powershell
   node .agents/skills/codebase-wiki-generator/scripts/validate-wiki-coverage.cjs --strict
   ```

3. Keep prose outside the generated markers; the generator replaces everything between
   them.

See [`skills-catalog-rules.md`](../references/skills-catalog-rules.md) for the full
documentation contract.
