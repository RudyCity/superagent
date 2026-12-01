# Skills Catalog Documentation Rules

Rules for documenting a skills library (`.agents/skills`, `.claude/skills`, or any
directory of `SKILL.md` packages) inside the codebase wiki.

---

## 1. The Catalog Is Generated, Never Hand-Written

`08-skills-catalog.md` is produced by `extract-skills-catalog.cjs`. Hand edits inside
`<!-- SKILLS_CATALOG_START -->` / `<!-- SKILLS_CATALOG_END -->` are overwritten on the
next sync. Write prose (why the library exists, how skills are loaded, governance)
**outside** the markers; let the generator own the inventory.

## 2. One Row Per Skill, Sourced From Frontmatter

| Column | Source | Fallback |
|:---|:---|:---|
| Skill | directory name (`id`) | — |
| Description | `description` frontmatter (folded or plain) | `—` |
| When to Use | `when_to_use` frontmatter | `—` |
| Version | `version` frontmatter | `—` |
| Files | recursive file count in the skill folder | `0` |

Never invent a description. A missing field is reported in the summary table as an
actionable gap; fabricating text hides the gap from the next maintainer.

## 3. Categorization Order

1. Nested layout: `<root>/<category>/<skill>/SKILL.md` → category from the folder name.
2. Flat layout: `<root>/<skill>/SKILL.md` → `category` frontmatter when present.
3. Otherwise → `General`.

Do not maintain a separate hand-curated category map: it drifts the moment a skill
moves, and the drift is invisible until someone reads the wiki.

## 4. Determinism Is a Review Requirement

The extractor sorts by category and then by skill id, and emits no timestamps.
Re-running it over an unchanged library must produce a byte-identical page, otherwise
every sync adds a meaningless diff and reviewers stop reading the output.

## 5. Drift Gate

`validate-wiki-coverage.cjs` runs the extractor in `--check` mode. A stale catalog is a
**blocking error**, not a warning:

```powershell
node .agents/skills/codebase-wiki-generator/scripts/extract-skills-catalog.cjs --check
```

Fix it by regenerating, never by editing the page:

```powershell
node .agents/skills/codebase-wiki-generator/scripts/extract-skills-catalog.cjs --update-wiki
```

## 6. What the Catalog Must Not Attempt

- **No runtime behavior claims per skill.** Describe what the frontmatter declares; if a
  skill's real loading rules live in application code, link the code instead of guessing.
- **No skill-body summarization.** The catalog is an index, not a replacement for reading
  a `SKILL.md`. Long summaries rot fastest.
- **No duplicate listings.** One canonical catalog page; other pages link to it.

## 7. When to Regenerate

| Change | Action |
|:---|:---|
| Skill added, removed, renamed | Regenerate catalog |
| `description` / `when_to_use` edited | Regenerate catalog |
| Script or asset added inside a skill | Regenerate catalog (file counts change) |
| Skill body edited, frontmatter unchanged | No regeneration required |

`sync-wiki-on-change.cjs` applies these rules automatically for `.agents/skills/**`
changes; the manual command exists for first-time setup and explicit refreshes.
