# Skills & Capability Catalog

Superagent ships a skills library under [`.agents/skills/`](../../.agents/skills/): self-contained
`SKILL.md` packages that declare when an agent should load them and what they contain. This page
indexes that library so capability changes are visible in review instead of discovered later by an
agent that silently stopped following a deleted skill.

## How Skills Reach an Agent

- **Discovery and filtering** happen at runtime; the primary agent receives skill candidates through
  the `get_skills` tool and the `/skills` command. The classification and filtering rules are
  documented in [Features & Core Workflows](04-features-and-workflows.md#5-skill-classification-filtering).
- **Authoring** follows the same frontmatter contract the catalog reads: `name`, `description`,
  `when_to_use`, and optional `version` / `category` / `languages`.
- **Synthesis** can create new skills automatically (`src/core/skills/`); a synthesized skill is not
  documented until this catalog is regenerated.

## Why the Inventory Is Generated

The table below is produced from the live library by
[`extract-skills-catalog.cjs`](../../.agents/skills/codebase-wiki-generator/scripts/extract-skills-catalog.cjs).
Hand-maintained indexes drift the moment a skill is renamed, so the page is treated as generated
output: only the prose outside the markers is editable.

<!-- SKILLS_CATALOG_START -->
# Skills & Capability Catalog

Auto-generated from `.agents/skills` — **do not edit by hand**. Regenerate with `node .agents/skills/codebase-wiki-generator/scripts/extract-skills-catalog.cjs --update-wiki`.

## Summary

| Metric | Value |
|:---|:---|
| Skills | 46 |
| Categories | 2 |
| Files inside skill folders | 282 |
| Automation scripts | 28 |
| Skill content size | 2.30 MB |
| Missing frontmatter `description` | 0 |
| Missing frontmatter `when_to_use` | 29 |

## Category Index

| Category | Skills |
|:---|:---|
| General | 45 |
| MCP & Tooling | 1 |

## General

| Skill | Description | When to Use | Version | Files |
|:---|:---|:---|:---|:---|
| `accessibility-compliance` | Implement WCAG 2.2 compliant interfaces with mobile accessibility, inclusive design patterns, and assistive technology support. Use when auditing accessibility, implementing ARIA patterns, building for screen readers, o… | — | — | 5 |
| `antislop` | Anti Slop: Rules for AI Coding Agents. The core filter. Load always to stop generic AI slop. | — | — | 1 |
| `api-design-principles` | Master REST and GraphQL API design principles to build intuitive, scalable, and maintainable APIs that delight developers. Use when designing new APIs, reviewing API specifications, or establishing API design standards. | — | — | 6 |
| `architecture-decision-records` | Write and maintain Architecture Decision Records (ADRs) following best practices for technical decision documentation. Use when documenting significant technical decisions, reviewing past architectural choices, or estab… | — | — | 1 |
| `architecture-patterns` | Implement proven backend architecture patterns including Clean Architecture, Hexagonal Architecture, and Domain-Driven Design. Use this skill when designing clean architecture for a new microservice, when refactoring a… | — | — | 3 |
| `cli-bridge` | Delegate tasks and collaborate with external AI CLI assistants (Codex, Claude Code, AGY, or custom binaries) via one-shot execution or persistent multi-turn sessions. | when delegating tasks to external AI CLI assistants, running Codex, Claude Code, or AGY from Superagent, orchestrating multi-CLI workflows, or managing interac… | 1.2.0 | 1 |
| `codebase-design` | Shared vocabulary for designing deep modules. Use when the user wants to design or improve a module's interface, find deepening opportunities, decide where a seam goes, make code more testable or AI-navigable, or when a… | — | — | 3 |
| `codebase-wiki-generator` | Triggered when creating, generating, updating, or maintaining a comprehensive, multi-tiered codebase wiki (architecture documentation, C4 system design, domain models & ERD, API catalogs, data flows, deployment runbooks… | — | — | 29 |
| `diagnosing-bugs` | Diagnosis loop for hard bugs and performance regressions. Use when the user says "diagnose"/"debug this", or reports something broken/throwing/failing/slow. | — | — | 2 |
| `e2e-testing-patterns` | Master end-to-end testing with Playwright and Cypress to build reliable test suites that catch bugs, improve confidence, and enable fast deployment. Use when implementing E2E tests, debugging flaky tests, or establishin… | — | — | 2 |
| `error-handling-patterns` | Master error handling patterns across languages including exceptions, Result types, error propagation, and graceful degradation to build resilient applications. Use when implementing error handling, designing APIs, or i… | — | — | 2 |
| `executing-plans` | Execute detailed plans in batches with review checkpoints | when partner provides a complete implementation plan to execute in controlled batches with review checkpoints | 2.2.0 | 1 |
| `frontend-design` | Guidance for distinctive, intentional visual design when building new UI or reshaping an existing one. Helps with aesthetic direction, typography, and making choices that don't read as templated defaults. | — | — | 2 |
| `git-advanced-workflows` | Master advanced Git workflows including rebasing, cherry-picking, bisect, worktrees, and reflog to maintain clean history and recover from any situation. Use when managing complex Git histories, collaborating on feature… | — | — | 2 |
| `hallmark` | Anti-AI-slop design skill for greenfield pages, audits, redesigns, and design extraction from URLs or screenshots. Use when the user asks to build a new app or landing page, wants to redesign something, invokes Hallmark… | — | 1.1.0 | 106 |
| `instruction-fidelity` | Universal execution discipline that ensures AI agents faithfully execute legitimate user instructions from request to verified completion across any workspace, stack, or agent architecture. Enforces mandatory user inten… | mandatory for all tasks, implementation, bug fixing, refactoring, code reviews, audits, architectural changes, subagent delegation, and CLI bridge workflows | 2.1.0 | 5 |
| `javascript-testing-patterns` | Implement comprehensive testing strategies using Jest, Vitest, and Testing Library for unit tests, integration tests, and end-to-end testing with mocking, fixtures, and test-driven development. Use when writing JavaScri… | — | — | 2 |
| `karpathy-guidelines` | Behavioral rules to minimize common LLM coding pitfalls. Applies to all code creation, modification, review, and validation tasks. | — | — | 1 |
| `llm-evaluation` | Implement comprehensive evaluation strategies for LLM applications using automated metrics, human feedback, and benchmarking. Use when testing LLM performance, measuring AI application quality, or establishing evaluatio… | — | — | 2 |
| `mcp-builder` | Guide for creating high-quality MCP (Model Context Protocol) servers that enable LLMs to interact with external services through well-designed tools. Use when building MCP servers to integrate external APIs or services,… | — | — | 10 |
| `modern-javascript-patterns` | Master ES6+ features including async/await, destructuring, spread operators, arrow functions, promises, modules, iterators, generators, and functional programming patterns for writing clean, efficient JavaScript code. U… | — | — | 3 |
| `nodejs-backend-patterns` | Build production-ready Node.js backend services with Express/Fastify, implementing middleware patterns, error handling, authentication, database integration, and API design best practices. Use when creating Node.js serv… | — | — | 3 |
| `non-linear-debugging` | Triggered when the agent needs to debug complex errors, analyze obscure runtime failures, find subtle bugs, or trace system anomalies using non-linear, multidimensional hypothesis graphs, backward-forward triangulation,… | when encountering complex bugs, obscure runtime errors, race conditions, async failures, multi-service anomalies, or when traditional linear debugging stalls | 2.0.0 | 4 |
| `plugin-authoring` | Create, configure, and develop plugins under plugins/ — custom tools, slash commands, event hooks, prompt slots, and packaged skills | when creating, debugging, testing, or updating custom tools, slash commands, or event-driven lifecycles in Superagent | 2.0.0 | 1 |
| `pragmatic-minimalism` | Enforces lean coding, minimizes codebase footprint, and reviews/audits for over-engineering or complexity. Triggered by topics: - Core Mindset: "pragmatic minimalism", "lean coding", "simplify code", "zero code", "minim… | — | — | 1 |
| `preventing-subagent-collisions` | Prevent task duplication, file conflicts, and coordination failures when multiple subagents work in parallel on the same Superagent project. Covers both Superagent→Subagent coordination and Master Agent→Superagent workt… | when spawning multiple subagents in parallel in the same project, when subagents might claim the same task or edit overlapping files, when coordinating paralle… | 4.0.0 | 1 |
| `prompt-engineering-patterns` | This skill should be used when the user asks to "optimize a prompt", "improve prompt performance", "design a prompt template", "write better prompts", "debug prompt issues", "use chain-of-thought", "structured prompting… | — | — | 10 |
| `r-ui` | Universal UI/UX Design System, Multi-Theme, Modular Color Accent, 9-Pillar Complete Dashboard Kit Architecture (45+ Production Components), Spatial Harmony & Layout Precision Doctrine, Color Science & Palette Architectu… | Use whenever designing, building, auditing, refactoring, or reviewing user interfaces (UI), user experiences (UX), dashboard kits, admin consoles, SaaS platfor… | 3.5.0 | 23 |
| `resolving-merge-conflicts` | Use when you need to resolve an in-progress git merge/rebase conflict. | — | — | 1 |
| `responsive-design` | Implement modern responsive layouts using container queries, fluid typography, CSS Grid, and mobile-first breakpoint strategies. Use when building adaptive interfaces, implementing fluid layouts, or creating component-l… | — | — | 5 |
| `root-cause-tracing` | Systematically trace bugs backward through call stack to find original trigger | when errors occur deep in execution and you need to trace back to find the original trigger | 1.1.0 | 2 |
| `scan` | Scans the codebase to generate project-doc.md and AGENTS.md. Use when bootstrapping a new agent-driven repo, refreshing project documentation after architectural changes, or running a delta scan to detect drift. Runs a… | — | — | 1 |
| `single-agent-cognitive-scaleup` | This skill is triggered when the agent needs to perform deep reasoning, complex refactoring, system-wide bug investigation, multi-hypothesis evaluation, or high-throughput batch resolution (up to 100 problems per round)… | — | — | 1 |
| `skill-creator` | Create new skills, modify and improve existing skills, and measure skill performance. Use when users want to create a skill from scratch, edit, or optimize an existing skill, run evals to test a skill, benchmark skill p… | — | — | 18 |
| `superagent-cli` | Guide for AI agents to control, configure, and automate Superagent via non-interactive CLI commands (login, model presets, one-shot prompts, workspaces, and sessions). | when an AI agent (Claude Code, AGY, Codex, CI/CD, or automated script) needs to configure or invoke Superagent non-interactively via shell commands without ter… | 1.0.0 | 1 |
| `superagent-mcp` | Guide for inspecting, reading, and managing Superagent instances, feature worktrees, current tasks, plan files, and execution logs via Model Context Protocol (MCP). | when interacting with Superagent via MCP tools or resources to inspect running instances, read task checklists, check implementation plans, view live logs, or… | 1.0.0 | 1 |
| `superagent-planning` | Guide for creating valid implementation plans and task checklists using the manage_plan tool in Superagent to prevent validation errors. | when creating or editing an implementation plan, using the manage_plan tool, or planning features, bugs, or refactors. | 1.0.0 | 1 |
| `systematic-debugging` | Four-phase debugging framework that ensures root cause investigation before attempting fixes. Never jump to solutions. | when encountering any bug, test failure, or unexpected behavior, before proposing fixes | 2.1.0 | 6 |
| `tdd` | Test-driven development. Use when the user wants to build features or fix bugs test-first, mentions "red-green-refactor", or wants integration tests. | — | — | 4 |
| `testing-anti-patterns` | Never test mock behavior. Never add test-only methods to production classes. Understand dependencies before mocking. | when writing or changing tests, adding mocks, or tempted to add test-only methods to production code | 1.1.0 | 1 |
| `track-management` | Use this skill when creating, managing, or working with Conductor tracks - the logical work units for features, bugs, and refactors. Applies to spec.md, plan.md, and track lifecycle operations. | — | 1.0.0 | 2 |
| `typescript-advanced-types` | Master TypeScript's advanced type system including generics, conditional types, mapped types, template literals, and utility types for building type-safe applications. Use when implementing complex type logic, creating… | — | — | 2 |
| `using-git-worktrees` | Create isolated git worktrees with smart directory selection and safety verification | when starting feature work that needs isolation from current workspace, before executing implementation plans | 1.1.0 | 1 |
| `verification-before-completion` | Run verification commands and confirm output before claiming success | when about to claim work is complete, fixed, or passing, before committing or creating PRs | 1.1.0 | 1 |
| `writing-plans` | Create detailed implementation plans with bite-sized tasks for engineers with zero codebase context | when design is complete and you need detailed implementation tasks for engineers with zero codebase context | 2.1.0 | 1 |

## MCP & Tooling

| Skill | Description | When to Use | Version | Files |
|:---|:---|:---|:---|:---|
| `mcp-agentic-tooling` | Enforce autonomous agentic execution and tool-first discipline for ChatGPT and Claude when connected via Model Context Protocol (MCP). Forces tool invocation over speculative text, prevents passive chatbot responses, an… | when configuring or prompting ChatGPT, Claude Desktop, Claude Code, or any external LLM connecting via MCP to Superagent; when forcing models to call MCP tools… | 1.0.0 | 1 |

## Maintenance Contract

1. Run the extractor after adding, renaming, or re-describing any skill.
2. Treat this page as generated output: hand edits are overwritten on the next sync.
3. `validate-wiki-coverage.cjs` fails when this catalog drifts from the live skills directory.
<!-- SKILLS_CATALOG_END -->

## Maintenance

Regenerate after adding, renaming, or re-describing a skill:

```powershell
node ".agents/skills/codebase-wiki-generator/scripts/extract-skills-catalog.cjs" --update-wiki
```

Verify the page still matches the library (this is a blocking gate, not a hint):

```powershell
node ".agents/skills/codebase-wiki-generator/scripts/validate-wiki-coverage.cjs" --strict
```

The full documentation contract lives in
[`skills-catalog-rules.md`](../../.agents/skills/codebase-wiki-generator/references/skills-catalog-rules.md).
