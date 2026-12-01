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
| Skills | 282 |
| Categories | 3 |
| Files inside skill folders | 1398 |
| Automation scripts | 225 |
| Skill content size | 17.71 MB |
| Missing frontmatter `description` | 0 |
| Missing frontmatter `when_to_use` | 238 |

## Category Index

| Category | Skills |
|:---|:---|
| General | 277 |
| MCP & Tooling | 4 |
| UI & Design | 1 |

## General

| Skill | Description | When to Use | Version | Files |
|:---|:---|:---|:---|:---|
| `accessibility-compliance` | Implement WCAG 2.2 compliant interfaces with mobile accessibility, inclusive design patterns, and assistive technology support. Use when auditing accessibility, implementing ARIA patterns, building for screen readers, o… | — | — | 5 |
| `adhd` | Designed to assist users with ADHD (Attention Deficit Hyperactivity Disorder) by mitigating task paralysis, managing distractions, providing dopamine-driven progress tracking, and using executive-friendly visual formatt… | — | — | 1 |
| `agent-browser` | Browser automation CLI for AI agents. Use when the user needs to interact with websites, including navigating pages, filling forms, clicking buttons, taking screenshots, extracting data, testing web apps, or automating… | — | — | 1 |
| `airflow-dag-patterns` | Build production Apache Airflow DAGs with best practices for operators, sensors, testing, and deployment. Use when creating data pipelines, orchestrating workflows, or scheduling batch jobs. | — | — | 2 |
| `algorithmic-art` | Creating algorithmic art using p5.js with seeded randomness and interactive parameter exploration. Use this when users request creating art using code, generative art, algorithmic art, flow fields, or particle systems.… | — | — | 4 |
| `angular-migration` | Migrate from AngularJS to Angular using hybrid mode, incremental component rewriting, and dependency injection updates. Use when upgrading AngularJS applications, planning framework migrations, or modernizing legacy Ang… | — | — | 2 |
| `anti-reversing-techniques` | Understand anti-reversing, obfuscation, and protection techniques encountered during software analysis. Use this skill when analyzing malware evasion techniques, when implementing anti-debugging protections for CTF chal… | — | — | 3 |
| `antislop` | Anti Slop: Rules for AI Coding Agents. The core filter. Load always to stop generic AI slop. | — | — | 1 |
| `antislop-code` | Code comment hygiene for AI coding agents: remove generic AI-slop comments, keep the valuable ones, never touch the code. | — | — | 1 |
| `antislop-copywriting` | Copy and text skill for antislop. Use when writing or editing prose: headlines, tone, CTAs, and anti-AI-writing patterns. Load with the core. | — | — | 1 |
| `antislop-human` | Human and accessibility skill for antislop. Contrast, keyboard, focus, and states for real people. Includes the contrast checker. | — | — | 3 |
| `antislop-layoutmobile` | Mobile layout skill for antislop. Use for layouts that reflow across screen sizes, phone to desktop: grids, overflow, tap targets. Load with the core. | — | — | 1 |
| `antislop-ui` | UI and visual skill for antislop. Use when building or editing any interface: color, layout, components, motion. Load with the core. | — | — | 1 |
| `api-design-principles` | Master REST and GraphQL API design principles to build intuitive, scalable, and maintainable APIs that delight developers. Use when designing new APIs, reviewing API specifications, or establishing API design standards. | — | — | 6 |
| `architecture-decision-records` | Write and maintain Architecture Decision Records (ADRs) following best practices for technical decision documentation. Use when documenting significant technical decisions, reviewing past architectural choices, or estab… | — | — | 1 |
| `architecture-patterns` | Implement proven backend architecture patterns including Clean Architecture, Hexagonal Architecture, and Domain-Driven Design. Use this skill when designing clean architecture for a new microservice, when refactoring a… | — | — | 3 |
| `article-writing` | Write articles, guides, blog posts, tutorials, newsletter issues, and other long-form content in a distinctive voice derived from supplied examples or brand guidance. Use when the user wants polished written content lon… | — | — | 1 |
| `ask-matt` | Ask which skill or flow fits your situation. A router over the user-invoked skills in this repo. | — | — | 1 |
| `async-python-patterns` | Master Python asyncio, concurrent programming, and async/await patterns for high-performance applications. Use when building async APIs, concurrent systems, or I/O-bound applications requiring non-blocking operations. | — | — | 2 |
| `attack-tree-construction` | Build comprehensive attack trees to visualize threat paths. Use when mapping attack scenarios, identifying defense gaps, or communicating security risks to stakeholders. | — | — | 2 |
| `auth-implementation-patterns` | Master authentication and authorization patterns including JWT, OAuth2, session management, and RBAC to build secure, scalable access control systems. Use when implementing auth systems, securing APIs, or debugging secu… | — | — | 2 |
| `backtesting-frameworks` | Build robust backtesting systems for trading strategies with proper handling of look-ahead bias, survivorship bias, and transaction costs. Use when developing trading algorithms, validating strategies, or building backt… | — | — | 2 |
| `bash-defensive-patterns` | Master defensive Bash programming techniques for production-grade scripts. Use when writing robust shell scripts, CI/CD pipelines, or system utilities requiring fault tolerance and safety. | — | — | 2 |
| `bats-testing-patterns` | Master Bash Automated Testing System (Bats) for comprehensive shell script testing. Use when writing tests for shell scripts, CI/CD pipelines, or requiring test-driven development of shell utilities. | — | — | 2 |
| `bazel-build-optimization` | Optimize Bazel builds for large-scale monorepos. Use when configuring Bazel, implementing remote execution, or optimizing build performance for enterprise codebases. | — | — | 2 |
| `billing-automation` | Build automated billing systems for recurring payments, invoicing, subscription lifecycle, and dunning management. Use when implementing subscription billing, automating invoicing, or managing recurring payment systems. | — | — | 2 |
| `binary-analysis-patterns` | Master binary analysis patterns including disassembly, decompilation, control flow analysis, and code pattern recognition. Use when analyzing executables, understanding compiled code, or performing static analysis on bi… | — | — | 2 |
| `block-no-verify-hook` | Configure a PreToolUse hook to prevent AI agents from skipping git pre-commit hooks with --no-verify and other bypass flags. Use when setting up Claude Code projects that enforce commit quality gates. | — | — | 1 |
| `brainstorming-ideas-into-designs` | Interactive idea refinement using Socratic method to develop fully-formed designs | when partner describes any feature or project idea, before writing code or implementation plans | 2.2.0 | 1 |
| `brand-guidelines` | Applies Anthropic's official brand colors and typography to any sort of artifact that may benefit from having Anthropic's look-and-feel. Use it when brand colors or style guidelines, visual formatting, or company design… | — | — | 2 |
| `brand-landingpage` | Brand-first landing page designer — runs a brand-identity interview (colors, typography, shape language), then generates and iterates on a polished landing page via Stitch with deployment-ready HTML. Use when the user a… | — | — | 4 |
| `canvas-design` | Create beautiful visual art in .png and .pdf documents using design philosophy. You should use this skill when the user asks to create a poster, piece of art, design, or other static piece. Create original visual design… | — | — | 83 |
| `changelog-automation` | Automate changelog generation from commits, PRs, and releases following Keep a Changelog format. Use when setting up release workflows, generating release notes, or standardizing commit conventions. | — | — | 2 |
| `claude-api` | Reference for the Claude API / Anthropic SDK — model ids, pricing, params, streaming, tool use, MCP, agents, caching, token counting, model migration. TRIGGER — read BEFORE opening the target file; don't skip because it… | — | — | 49 |
| `cli-bridge` | Delegate tasks and collaborate with external AI CLI assistants (Codex, Claude Code, AGY, or custom binaries) via one-shot execution or persistent multi-turn sessions. | when delegating tasks to external AI CLI assistants, running Codex, Claude Code, or AGY from Superagent, orchestrating multi-CLI workflows, or managing interac… | 1.2.0 | 1 |
| `code-review-excellence` | Master effective code review practices to provide constructive feedback, catch bugs early, and foster knowledge sharing while maintaining team morale. Use when reviewing pull requests, establishing review standards, or… | — | — | 1 |
| `code-review-reception` | Receive and act on code review feedback with technical rigor, not performative agreement or blind implementation | when receiving code review feedback, before implementing suggestions, especially if feedback seems unclear or technically questionable | 1.1.0 | 1 |
| `codebase-design` | Shared vocabulary for designing deep modules. Use when the user wants to design or improve a module's interface, find deepening opportunities, decide where a seam goes, make code more testable or AI-navigable, or when a… | — | — | 3 |
| `codebase-wiki-generator` | Triggered when creating, generating, updating, or maintaining a comprehensive, multi-tiered codebase wiki (architecture documentation, C4 system design, domain models & ERD, API catalogs, data flows, deployment runbooks… | — | — | 29 |
| `collision-zone-thinking` | Force unrelated concepts together to discover emergent properties - "What if we treated X like Y?" | when conventional approaches feel inadequate and you need breakthrough innovation by forcing unrelated concepts together | 1.1.0 | 1 |
| `competitive-landscape` | Analyze competition, identify differentiation opportunities, and develop winning market positioning strategies using Porter's Five Forces, Blue Ocean Strategy, and positioning maps. Use this skill when evaluating compet… | — | 1.0.0 | 1 |
| `condition-based-waiting` | Replace arbitrary timeouts with condition polling for reliable async tests | when tests have race conditions, timing dependencies, or inconsistent pass/fail behavior | 1.1.0 | 2 |
| `context-driven-development` | Creates and maintains project context artifacts (product.md, tech-stack.md, workflow.md, tracks.md) in a `conductor/` directory. Scaffolds new projects from scratch, extracts context from existing codebases, validates a… | — | 1.0.0 | 3 |
| `cost-optimization` | Optimize cloud costs across AWS, Azure, GCP, and OCI through resource rightsizing, tagging strategies, reserved instances, and spending analysis. Use when reducing cloud expenses, analyzing infrastructure costs, or impl… | — | — | 2 |
| `cqrs-implementation` | Implement Command Query Responsibility Segregation for scalable architectures. Use when separating read and write models, optimizing query performance, or building event-sourced systems. | — | — | 2 |
| `curated-design-references` | Authoritative design references guide for AI agents: jiro.build (1,400+ designs via MCP), designspells.com (micro-interactions), styles.refero.design (real color and type systems), supahero.io (hero sections), and mobbi… | — | — | 1 |
| `data-quality-frameworks` | Implement data quality validation with Great Expectations, dbt tests, and data contracts. Use when building data quality pipelines, implementing validation rules, or establishing data contracts. | — | — | 2 |
| `data-storytelling` | Transform data into compelling narratives using visualization, context, and persuasive structure. Use when presenting analytics to stakeholders, creating data reports, or building executive presentations. | — | — | 2 |
| `database-migration` | Execute database migrations across ORMs and platforms with zero-downtime strategies, data transformation, and rollback procedures. Use when migrating databases, changing schemas, performing data transformations, or impl… | — | — | 2 |
| `dbt-transformation-patterns` | Master dbt (data build tool) for analytics engineering with model organization, testing, documentation, and incremental strategies. Use when building data transformations, creating data models, or implementing analytics… | — | — | 2 |
| `debugging-strategies` | Master systematic debugging techniques, profiling tools, and root cause analysis to efficiently track down bugs across any codebase or technology stack. Use when investigating bugs, performance issues, or unexpected beh… | — | — | 1 |
| `decision-mapping` | Turn a loose idea into a sequenced map of investigation tickets, then drive them to resolution one at a time. | — | — | 1 |
| `defense-in-depth-validation` | Validate at every layer data passes through to make bugs impossible | when invalid data causes failures deep in execution, requiring validation at multiple system layers | 1.1.0 | 1 |
| `defi-protocol-templates` | Implement DeFi protocols with production-ready templates for staking, AMMs, governance, and lending systems. Use when building decentralized finance applications or smart contract protocols. | — | — | 2 |
| `dependency-upgrade` | Manage major dependency version upgrades with compatibility analysis, staged rollout, and comprehensive testing. Use when upgrading framework versions, updating major dependencies, or managing breaking changes in librar… | — | — | 1 |
| `deploy-to-vercel` | Deploy applications and websites to Vercel. Use when the user requests deployment actions like "deploy my app", "deploy and give me the link", "push this live", or "create a preview deployment". | — | — | 3 |
| `deployment-pipeline-design` | Design multi-stage CI/CD pipelines with approval gates, security checks, and deployment orchestration. Use this skill when designing zero-downtime deployment pipelines, implementing canary rollout strategies, setting up… | — | — | 3 |
| `design-an-interface` | Generate multiple radically different interface designs for a module using parallel sub-agents. Use when user wants to design an API, explore interface options, compare module shapes, or mentions "design it twice". | — | — | 1 |
| `design-system-patterns` | Build scalable design systems with design tokens, theming infrastructure, and component architecture patterns. Use when creating design tokens, implementing theme switching, building component libraries, or establishing… | — | — | 5 |
| `diagnosing-bugs` | Diagnosis loop for hard bugs and performance regressions. Use when the user says "diagnose"/"debug this", or reports something broken/throwing/failing/slow. | — | — | 2 |
| `dispatching-parallel-agents` | Use multiple Claude agents to investigate and fix independent problems concurrently | when facing 3+ independent failures that can be investigated without shared state or dependencies | 1.1.0 | 1 |
| `distributed-tracing` | Implement distributed tracing with Jaeger and Tempo to track requests across microservices and identify performance bottlenecks. Use when debugging microservices, analyzing request flows, or implementing observability f… | — | — | 2 |
| `doc-coauthoring` | Guide users through a structured workflow for co-authoring documentation. Use when user wants to write documentation, proposals, technical specs, decision docs, or similar structured content. This workflow helps users e… | — | — | 1 |
| `docx` | Use this skill whenever the user wants to create, read, edit, or manipulate Word documents (.docx files). Triggers include: any mention of 'Word doc', 'word document', '.docx', or requests to produce professional docume… | — | — | 61 |
| `domain-modeling` | Build and sharpen a project's domain model. Use when the user wants to pin down domain terminology or a ubiquitous language, record an architectural decision, or when another skill needs to maintain the domain model. | — | — | 3 |
| `dotnet-backend-patterns` | Master C#/.NET backend development patterns for building robust APIs, MCP servers, and enterprise applications. Covers async/await, dependency injection, Entity Framework Core, Dapper, configuration, caching, and testin… | — | — | 5 |
| `e2e-testing-patterns` | Master end-to-end testing with Playwright and Cypress to build reliable test suites that catch bugs, improve confidence, and enable fast deployment. Use when implementing E2E tests, debugging flaky tests, or establishin… | — | — | 2 |
| `edit-article` | Edit and improve articles by restructuring sections, improving clarity, and tightening prose. Use when user wants to edit, revise, or improve an article draft. | — | — | 1 |
| `embedding-strategies` | Select and optimize embedding models for semantic search and RAG applications. Use when choosing embedding models, implementing chunking strategies, or optimizing embedding quality for specific domains. | — | — | 2 |
| `employment-contract-templates` | Create employment contracts, offer letters, and HR policy documents following legal best practices. Use when drafting employment agreements, creating HR policies, or standardizing employment documentation. | — | — | 2 |
| `error-handling-patterns` | Master error handling patterns across languages including exceptions, Result types, error propagation, and graceful degradation to build resilient applications. Use when implementing error handling, designing APIs, or i… | — | — | 2 |
| `evaluation-methodology` | PluginEval quality methodology — dimensions, rubrics, statistical methods, and scoring formulas. Use this skill when understanding how plugin quality is measured, when interpreting a low score on a specific dimension, w… | — | — | 2 |
| `event-store-design` | Design and implement event stores for event-sourced systems. Use when building event sourcing infrastructure, choosing event store technologies, or implementing event persistence patterns. | — | — | 2 |
| `executing-plans` | Execute detailed plans in batches with review checkpoints | when partner provides a complete implementation plan to execute in controlled batches with review checkpoints | 2.2.0 | 1 |
| `fastapi-templates` | Create production-ready FastAPI projects with async patterns, dependency injection, and comprehensive error handling. Use when building new FastAPI applications or setting up backend API projects. | — | — | 2 |
| `feature-gap-bottleneck-analysis` | Triggered when the agent needs to audit, discover, and resolve missing features, architectural or functional gaps, performance/process bottlenecks, and structural complexity liabilities across a codebase, delivering lea… | — | — | 1 |
| `find-skills` | Helps users discover and install agent skills when they ask questions like "how do I do X", "find a skill for X", "is there a skill that can...", or express interest in extending capabilities. This skill should be used… | — | — | 1 |
| `frontend-design` | Guidance for distinctive, intentional visual design when building new UI or reshaping an existing one. Helps with aesthetic direction, typography, and making choices that don't read as templated defaults. | — | — | 2 |
| `gardening-skills-wiki` | Maintain skills wiki health - check links, naming, cross-references, and coverage | when adding, removing, or reorganizing skills, or periodically to maintain wiki health and validate links | 1.1.0 | 6 |
| `gdpr-data-handling` | Implement GDPR-compliant data handling with consent management, data subject rights, and privacy by design. Use when building systems that process EU personal data, implementing privacy controls, or conducting GDPR comp… | — | — | 2 |
| `getting-started-with-skills` | Skills wiki intro - mandatory workflows, search tool, brainstorming triggers | when starting any conversation | 4.0.2 | 3 |
| `git-advanced-workflows` | Master advanced Git workflows including rebasing, cherry-picking, bisect, worktrees, and reflog to maintain clean history and recover from any situation. Use when managing complex Git histories, collaborating on feature… | — | — | 2 |
| `git-guardrails-claude-code` | Set up Claude Code hooks to block dangerous git commands (push, reset --hard, clean, branch -D, etc.) before they execute. Use when user wants to prevent destructive git operations, add git safety hooks, or block git pu… | — | — | 2 |
| `github-actions-templates` | Create production-ready GitHub Actions workflows for automated testing, building, and deploying applications. Use when setting up CI/CD with GitHub Actions, automating development workflows, or creating reusable workflo… | — | — | 1 |
| `gitlab-ci-patterns` | Build GitLab CI/CD pipelines with multi-stage workflows, caching, and distributed runners for scalable automation. Use when implementing GitLab CI/CD, optimizing pipeline performance, or setting up automated testing and… | — | — | 1 |
| `gitops-workflow` | Implement GitOps workflows with ArgoCD and Flux for automated, declarative Kubernetes deployments with continuous reconciliation. Use when implementing GitOps practices, automating Kubernetes deployments, or setting up… | — | — | 3 |
| `go-concurrency-patterns` | Master Go concurrency with goroutines, channels, sync primitives, and context. Use when building concurrent Go applications, implementing worker pools, or debugging race conditions. | — | — | 2 |
| `godot-gdscript-patterns` | Master Godot 4 GDScript patterns including signals, scenes, state machines, and optimization. Use when building Godot games, implementing game systems, or learning GDScript best practices. | — | — | 3 |
| `grafana-dashboards` | Create and manage production Grafana dashboards for real-time visualization of system and application metrics. Use when building monitoring dashboards, visualizing metrics, or creating operational observability interfac… | — | — | 1 |
| `grill-me` | A relentless interview to sharpen a plan or design. | — | — | 1 |
| `grill-with-docs` | A relentless interview to sharpen a plan or design, which also creates docs (ADR's and glossary) as we go. | — | — | 1 |
| `grilling` | Interview the user relentlessly about a plan or design. Use when the user wants to stress-test a plan before building, or uses any 'grill' trigger phrases. | — | — | 1 |
| `hads` | Use when writing technical documentation that needs to be readable by both humans and AI models, converting existing docs to HADS format, validating a HADS document, or optimizing documentation for token-efficient AI co… | — | — | 1 |
| `hallmark` | Anti-AI-slop design skill for greenfield pages, audits, redesigns, and design extraction from URLs or screenshots. Use when the user asks to build a new app or landing page, wants to redesign something, invokes Hallmark… | — | 1.1.0 | 106 |
| `handoff` | Compact the current conversation into a handoff document for another agent to pick up. | — | — | 1 |
| `helm-chart-scaffolding` | Design, organize, and manage Helm charts for templating and packaging Kubernetes applications with reusable configurations. Use when creating Helm charts, packaging Kubernetes applications, or implementing templated dep… | — | — | 6 |
| `hundred-minds-collective` | Triggered when the agent needs to solve complex, multi-faceted problems by simulating the collective intelligence of 100 specialized minds divided into 6 functional teams (Strategy, Domain Experts, Red Team, Empirical T… | — | — | 1 |
| `hybrid-cloud-networking` | Configure secure, high-performance connectivity between on-premises infrastructure and cloud platforms using VPN and dedicated connections. Use when building hybrid cloud architectures, connecting data centers to cloud,… | — | — | 2 |
| `hybrid-search-implementation` | Combine vector and keyword search for improved retrieval. Use when implementing RAG systems, building search engines, or when neither approach alone provides sufficient recall. | — | — | 2 |
| `implement` | Implement a piece of work based on a PRD or set of issues. | — | — | 1 |
| `improve-codebase-architecture` | Scan a codebase for deepening opportunities, present them as a visual HTML report, then grill through whichever one you pick. | — | — | 2 |
| `incident-runbook-templates` | Create structured incident response runbooks with step-by-step procedures, escalation paths, and recovery actions. Use this skill when building a service outage runbook for a payment processing system; creating database… | — | — | 2 |
| `instruction-fidelity` | Universal execution discipline that ensures AI agents faithfully execute legitimate user instructions from request to verified completion across any workspace, stack, or agent architecture. Enforces mandatory user inten… | mandatory for all tasks, implementation, bug fixing, refactoring, code reviews, audits, architectural changes, subagent delegation, and CLI bridge workflows | 2.1.0 | 5 |
| `interaction-design` | Design and implement microinteractions, motion design, transitions, and user feedback patterns. Use when adding polish to UI interactions, implementing loading states, or creating delightful user experiences. | — | — | 4 |
| `internal-comms` | A set of resources to help me write all kinds of internal communications, using the formats that my company likes to use. Claude should use this skill whenever asked to write some sort of internal communications (status… | — | — | 6 |
| `inversion-exercise` | Flip core assumptions to reveal hidden constraints and alternative approaches - "what if the opposite were true?" | when stuck on unquestioned assumptions or feeling forced into "the only way" to do something | 1.1.0 | 1 |
| `istio-traffic-management` | Configure Istio traffic management including routing, load balancing, circuit breakers, and canary deployments. Use when implementing service mesh traffic policies, progressive delivery, or resilience patterns. | — | — | 1 |
| `javascript-testing-patterns` | Implement comprehensive testing strategies using Jest, Vitest, and Testing Library for unit tests, integration tests, and end-to-end testing with mocking, fixtures, and test-driven development. Use when writing JavaScri… | — | — | 2 |
| `k8s-manifest-generator` | Create production-ready Kubernetes manifests for Deployments, Services, ConfigMaps, and Secrets following best practices and security standards. Use when generating Kubernetes YAML manifests, creating K8s resources, or… | — | — | 7 |
| `k8s-security-policies` | Implement Kubernetes security policies including NetworkPolicy, PodSecurityPolicy, and RBAC for production-grade security. Use when securing Kubernetes clusters, implementing network isolation, or enforcing pod security… | — | — | 3 |
| `karpathy-guidelines` | Behavioral rules to minimize common LLM coding pitfalls. Applies to all code creation, modification, review, and validation tasks. | — | — | 1 |
| `kpi-dashboard-design` | Design effective KPI dashboards with metrics selection, visualization best practices, and real-time monitoring patterns. Use this skill when building an executive SaaS metrics dashboard tracking MRR, churn, and LTV/CAC… | — | — | 2 |
| `langchain-architecture` | Design LLM applications using LangChain 1.x and LangGraph for agents, memory, and tool integration. Use when building LangChain applications, implementing AI agents, or creating complex LLM workflows. | — | — | 2 |
| `linkerd-patterns` | Implement Linkerd service mesh patterns for lightweight, security-focused service mesh deployments. Use when setting up Linkerd, configuring traffic policies, or implementing zero-trust networking with minimal overhead. | — | — | 1 |
| `llm-evaluation` | Implement comprehensive evaluation strategies for LLM applications using automated metrics, human feedback, and benchmarking. Use when testing LLM performance, measuring AI application quality, or establishing evaluatio… | — | — | 2 |
| `market-sizing-analysis` | Calculate TAM/SAM/SOM for market opportunities using top-down, bottom-up, and value theory methodologies. Use this skill when sizing markets, estimating addressable revenue, validating market opportunity for a new ventu… | — | 1.0.0 | 4 |
| `master-agent-orchestration` | Guide for the Master Agent to orchestrate, monitor, and merge tasks across the 3-tier multi-agent architecture | when operating as the Master Agent (depth 0), spawning feature-level Superagents, managing worktrees, or merging branches in multi-agent mode | 1.0.0 | 1 |
| `mcp-builder` | Guide for creating high-quality MCP (Model Context Protocol) servers that enable LLMs to interact with external services through well-designed tools. Use when building MCP servers to integrate external APIs or services,… | — | — | 10 |
| `memory-forensics` | Master memory forensics techniques including memory acquisition, process analysis, and artifact extraction using Volatility and related tools. Use when analyzing memory dumps, investigating incidents, or performing malw… | — | — | 2 |
| `memory-safety-patterns` | Implement memory-safe programming with RAII, ownership, smart pointers, and resource management across Rust, C++, and C. Use when writing safe systems code, managing resources, or preventing memory bugs. | — | — | 2 |
| `meta-pattern-recognition` | Spot patterns appearing in 3+ domains to find universal principles | when noticing the same pattern across 3+ different domains or experiencing déjà vu in problem-solving | 1.1.0 | 1 |
| `microservices-patterns` | Design microservices architectures with service boundaries, event-driven communication, and resilience patterns. Use when building distributed systems, decomposing monoliths, or implementing microservices. | — | — | 2 |
| `migrate-to-shoehorn` | Migrate test files from `as` type assertions to @total-typescript/shoehorn. Use when user mentions shoehorn, wants to replace `as` in tests, or needs partial test data. | — | — | 1 |
| `ml-pipeline-workflow` | Build end-to-end MLOps pipelines from data preparation through model training, validation, and production deployment. Use when creating ML pipelines, implementing MLOps practices, or automating model training and deploy… | — | — | 1 |
| `mobile-android-design` | Master Material Design 3 and Jetpack Compose patterns for building native Android apps. Use when designing Android interfaces, implementing Compose UI, or following Google's Material Design guidelines. | — | — | 5 |
| `mobile-ios-design` | Master iOS Human Interface Guidelines and SwiftUI patterns for building native iOS apps. Use when designing iOS interfaces, implementing SwiftUI views, or ensuring apps follow Apple's design principles. | — | — | 4 |
| `modern-javascript-patterns` | Master ES6+ features including async/await, destructuring, spread operators, arrow functions, promises, modules, iterators, generators, and functional programming patterns for writing clean, efficient JavaScript code. U… | — | — | 3 |
| `monorepo-management` | Master monorepo management with Turborepo, Nx, and pnpm workspaces to build efficient, scalable multi-package repositories with optimized builds and dependency management. Use when setting up monorepos, optimizing build… | — | — | 2 |
| `mtls-configuration` | Configure mutual TLS (mTLS) for zero-trust service-to-service communication. Use when implementing zero-trust networking, certificate management, or securing internal service communication. | — | — | 2 |
| `multi-cloud-architecture` | Design multi-cloud architectures using a decision framework to select and integrate services across AWS, Azure, GCP, and OCI. Use when building multi-cloud systems, avoiding vendor lock-in, or leveraging best-of-breed s… | — | — | 3 |
| `multi-reviewer-patterns` | Coordinate parallel code reviews across multiple quality dimensions with finding deduplication, severity calibration, and consolidated reporting. Use this skill when organizing multi-reviewer code reviews, calibrating f… | — | 1.0.2 | 2 |
| `nextjs-app-router-patterns` | Master Next.js 14+ App Router with Server Components, streaming, parallel routes, and advanced data fetching. Use when building Next.js applications, implementing SSR/SSG, or optimizing React Server Components. | — | — | 2 |
| `nft-standards` | Implement NFT standards (ERC-721, ERC-1155) with proper metadata handling, minting strategies, and marketplace integration. Use when creating NFT contracts, building NFT marketplaces, or implementing digital asset syste… | — | — | 2 |
| `nodejs-backend-patterns` | Build production-ready Node.js backend services with Express/Fastify, implementing middleware patterns, error handling, authentication, database integration, and API design best practices. Use when creating Node.js serv… | — | — | 3 |
| `non-linear-debugging` | Triggered when the agent needs to debug complex errors, analyze obscure runtime failures, find subtle bugs, or trace system anomalies using non-linear, multidimensional hypothesis graphs, backward-forward triangulation,… | when encountering complex bugs, obscure runtime errors, race conditions, async failures, multi-service anomalies, or when traditional linear debugging stalls | 2.0.0 | 4 |
| `nx-workspace-patterns` | Configure and optimize Nx monorepo workspaces. Use when setting up Nx, configuring project boundaries, optimizing build caching, or implementing affected commands. | — | — | 2 |
| `obsidian-vault` | Search, create, and manage notes in the Obsidian vault with wikilinks and index notes. Use when user wants to find, create, or organize notes in Obsidian. | — | — | 1 |
| `officecli` | Create, analyze, proofread, and modify Office documents (.docx, .xlsx, .pptx) using the officecli CLI tool. Use when the user wants to create, inspect, check formatting, find issues, add charts, or modify Office documen… | — | — | 1 |
| `on-call-handoff-patterns` | Master on-call shift handoffs with context transfer, escalation procedures, and documentation. Use this skill when transitioning on-call responsibilities between engineers and ensuring the incoming responder has full si… | — | — | 2 |
| `openapi-spec-generation` | Generate and maintain OpenAPI 3.1 specifications from code, design-first specs, and validation patterns. Use when creating API documentation, generating SDKs, or ensuring API contract compliance. | — | — | 3 |
| `parallel-debugging` | Debug complex issues using competing hypotheses with parallel investigation, evidence collection, and root cause arbitration. Use this skill when debugging bugs with multiple potential causes, performing root cause anal… | — | 1.0.2 | 2 |
| `parallel-feature-development` | Coordinate parallel feature development with file ownership strategies, conflict avoidance rules, and integration patterns for multi-agent implementation. Use this skill when decomposing a large feature into independent… | — | 1.0.2 | 3 |
| `paraphrasing-expert` | Critical paraphrasing skills to restate text in original words while preserving meaning, avoiding plagiarism, and adapting tone across academic, professional, and popular contexts. | — | — | 1 |
| `paypal-integration` | Integrate PayPal payment processing with support for express checkout, subscriptions, and refund management. Use when implementing PayPal payments, processing online transactions, or building e-commerce checkout flows. | — | — | 2 |
| `pci-compliance` | Implement PCI DSS compliance requirements for secure handling of payment card data and payment systems. Use when securing payment processing, achieving PCI compliance, or implementing payment card security measures. | — | — | 2 |
| `pdf` | Use this skill whenever the user wants to do anything with PDF files. This includes reading or extracting text/tables from PDFs, combining or merging multiple PDFs into one, splitting PDFs apart, rotating pages, adding… | — | — | 12 |
| `plugin-authoring` | Create, configure, and develop plugins under plugins/ — custom tools, slash commands, event hooks, prompt slots, and packaged skills | when creating, debugging, testing, or updating custom tools, slash commands, or event-driven lifecycles in Superagent | 2.0.0 | 1 |
| `postgresql-table-design` | Use this skill when designing or reviewing a PostgreSQL-specific schema. Covers best-practices, data types, indexing, constraints, performance patterns, and advanced features | — | — | 1 |
| `postmortem-writing` | Write effective blameless postmortems with root cause analysis, timelines, and action items. Use when conducting incident reviews, writing postmortem documents, or improving incident response processes. | — | — | 2 |
| `pptx` | Use this skill any time a .pptx file is involved in any way — as input, output, or both. This includes: creating slide decks, pitch decks, or presentations; reading, parsing, or extracting text from any .pptx file (even… | — | — | 59 |
| `pragmatic-minimalism` | Enforces lean coding, minimizes codebase footprint, and reviews/audits for over-engineering or complexity. Triggered by topics: - Core Mindset: "pragmatic minimalism", "lean coding", "simplify code", "zero code", "minim… | — | — | 1 |
| `preserving-productive-tensions` | Recognize when disagreements reveal valuable context, preserve multiple valid approaches instead of forcing premature resolution | when oscillating between equally valid approaches that optimize for different legitimate priorities | 1.1.0 | 1 |
| `preventing-subagent-collisions` | Prevent task duplication, file conflicts, and coordination failures when multiple subagents work in parallel on the same Superagent project. Covers both Superagent→Subagent coordination and Master Agent→Superagent workt… | when spawning multiple subagents in parallel in the same project, when subagents might claim the same task or edit overlapping files, when coordinating paralle… | 4.0.0 | 1 |
| `projection-patterns` | Build read models and projections from event streams. Use when implementing CQRS read sides, building materialized views, or optimizing query performance in event-sourced systems. | — | — | 2 |
| `prometheus-configuration` | Set up Prometheus for comprehensive metric collection, storage, and monitoring of infrastructure and applications. Use when implementing metrics collection, setting up monitoring infrastructure, or configuring alerting… | — | — | 2 |
| `prompt-engineering-patterns` | This skill should be used when the user asks to "optimize a prompt", "improve prompt performance", "design a prompt template", "write better prompts", "debug prompt issues", "use chain-of-thought", "structured prompting… | — | — | 10 |
| `protect-mcp-setup` | Configure Cedar policy enforcement and Ed25519 signed receipts for Claude Code tool calls. Use when setting up projects that need cryptographic audit trails, policy-gated tool execution, or compliance-ready evidence of… | — | — | 1 |
| `protocol-reverse-engineering` | Master network protocol reverse engineering including packet analysis, protocol dissection, and custom protocol documentation. Use when analyzing network traffic, understanding proprietary protocols, or debugging networ… | — | — | 1 |
| `prototype` | Build a throwaway prototype to flesh out a design — a runnable terminal app for state/business-logic questions, or several radically different UI variations toggleable from one route. | — | — | 3 |
| `pulling-updates-from-skills-repository` | Sync local skills repository with upstream changes from obra/superpowers-skills | when session start indicates new upstream skills available, or when manually updating to latest versions | 1.2.0 | 1 |
| `python-anti-patterns` | Use this skill when reviewing Python code for common anti-patterns to avoid. Use as a checklist when reviewing code, before finalizing implementations, or when debugging issues that might stem from known bad practices. | — | — | 1 |
| `python-background-jobs` | Python background job patterns including task queues, workers, and event-driven architecture. Use when implementing async task processing, job queues, long-running operations, or decoupling work from request/response cy… | — | — | 2 |
| `python-code-style` | Python code style, linting, formatting, naming conventions, and documentation standards. Use when writing new code, reviewing style, configuring linters, writing docstrings, or establishing project standards. | — | — | 1 |
| `python-configuration` | Python configuration management via environment variables and typed settings. Use when externalizing config, setting up pydantic-settings, managing secrets, or implementing environment-specific behavior. | — | — | 2 |
| `python-design-patterns` | Python design patterns including KISS, Separation of Concerns, Single Responsibility, and composition over inheritance. Use this skill when designing a new service or component from scratch and choosing how to layer res… | — | — | 2 |
| `python-error-handling` | Python error handling patterns including input validation, exception hierarchies, and partial failure handling. Use when implementing validation logic, designing exception strategies, handling batch processing failures,… | — | — | 2 |
| `python-observability` | Python observability patterns including structured logging, metrics, and distributed tracing. Use when adding logging, implementing metrics collection, setting up tracing, or debugging production systems. | — | — | 2 |
| `python-packaging` | Create distributable Python packages with proper project structure, setup.py/pyproject.toml, and publishing to PyPI. Use when packaging Python libraries, creating CLI tools, or distributing Python code. | — | — | 3 |
| `python-performance-optimization` | Profile and optimize Python code using cProfile, memory profilers, and performance best practices. Use when debugging slow Python code, optimizing bottlenecks, or improving application performance. | — | — | 3 |
| `python-project-structure` | Python project organization, module architecture, and public API design. Use when setting up new projects, organizing modules, defining public interfaces with __all__, or planning directory layouts. | — | — | 1 |
| `python-resilience` | Python resilience patterns including automatic retries, exponential backoff, timeouts, and fault-tolerant decorators. Use when adding retry logic, implementing timeouts, building fault-tolerant services, or handling tra… | — | — | 2 |
| `python-resource-management` | Python resource management with context managers, cleanup patterns, and streaming. Use when managing connections, file handles, implementing cleanup logic, or building streaming responses with accumulated state. | — | — | 2 |
| `python-testing-patterns` | Implement comprehensive testing strategies with pytest, fixtures, mocking, and test-driven development. Use when writing Python tests, setting up test suites, or implementing testing best practices. | — | — | 3 |
| `python-type-safety` | Python type safety with type hints, generics, protocols, and strict type checking. Use when adding type annotations, implementing generic classes, defining structural interfaces, or configuring mypy/pyright. | — | — | 2 |
| `qa` | Interactive QA session where user reports bugs or issues conversationally, and the agent files GitHub issues. Explores the codebase in the background for context and domain language. Use when user wants to report bugs,… | — | — | 1 |
| `r-ui` | Universal UI/UX Design System, Multi-Theme, Modular Color Accent, 9-Pillar Complete Dashboard Kit Architecture (45+ Production Components), Spatial Harmony & Layout Precision Doctrine, Color Science & Palette Architectu… | Use whenever designing, building, auditing, refactoring, or reviewing user interfaces (UI), user experiences (UX), dashboard kits, admin consoles, SaaS platfor… | 3.5.0 | 23 |
| `rag-implementation` | Build Retrieval-Augmented Generation (RAG) systems for LLM applications with vector databases and semantic search. Use when implementing knowledge-grounded AI, building document Q&A systems, or integrating LLMs with ext… | — | — | 2 |
| `react-modernization` | Upgrade React applications to latest versions, migrate from class components to hooks, and adopt concurrent features. Use when modernizing React codebases, migrating to React Hooks, or upgrading to latest React versions. | — | — | 2 |
| `react-native-architecture` | Build production React Native apps with Expo, navigation, native modules, offline sync, and cross-platform patterns. Use when developing mobile apps, implementing native integrations, or architecting React Native projec… | — | — | 2 |
| `react-native-design` | Master React Native styling, navigation, and Reanimated animations for cross-platform mobile development. Use when building React Native apps, implementing navigation patterns, or creating performant animations. | — | — | 5 |
| `react-state-management` | Master modern React state management with Redux Toolkit, Zustand, Jotai, and React Query. Use when setting up global state, managing server state, or choosing between state management solutions. | — | — | 2 |
| `recsys-pipeline-architect` | Design composable recommendation, ranking, and feed pipelines using the six-stage Source→Hydrator→Filter→Scorer→Selector→SideEffect framework popularized by xAI's open-sourced X For You algorithm. Use when building any… | — | — | 1 |
| `remembering-conversations` | Search previous Claude Code conversations for facts, patterns, decisions, and context using semantic or text search | when partner mentions past discussions, debugging familiar issues, or seeking historical context about decisions and patterns | 1.1.0 | 29 |
| `request-refactor-plan` | Create a detailed refactor plan with tiny commits via user interview, then file it as a GitHub issue. Use when user wants to plan a refactor, create a refactoring RFC, or break a refactor into safe incremental steps. | — | — | 1 |
| `requesting-code-review` | Dispatch code-reviewer subagent to review implementation against plan or requirements before proceeding | when completing tasks, implementing major features, or before merging, to verify work meets requirements | 1.1.0 | 2 |
| `resolving-merge-conflicts` | Use when you need to resolve an in-progress git merge/rebase conflict. | — | — | 1 |
| `responsive-design` | Implement modern responsive layouts using container queries, fluid typography, CSS Grid, and mobile-first breakpoint strategies. Use when building adaptive interfaces, implementing fluid layouts, or creating component-l… | — | — | 5 |
| `review` | Review the changes since a fixed point (commit, branch, tag, or merge-base) along two axes — Standards (does the code follow this repo's documented coding standards?) and Spec (does the code match what the originating i… | — | — | 1 |
| `review-agent-setup` | Configure human-in-the-loop gating for AI agent review actions in Claude Code. Use when setting up a project where an agent may post PR reviews, comments, merges, or edit CI configuration, and you want a cryptographical… | — | — | 1 |
| `risk-metrics-calculation` | Calculate portfolio risk metrics including VaR, CVaR, Sharpe, Sortino, and drawdown analysis. Use when measuring portfolio risk, implementing risk limits, or building risk monitoring systems. | — | — | 2 |
| `root-cause-tracing` | Systematically trace bugs backward through call stack to find original trigger | when errors occur deep in execution and you need to trace back to find the original trigger | 1.1.0 | 2 |
| `rust-async-patterns` | Master Rust async programming with Tokio, async traits, error handling, and concurrent patterns. Use when building async Rust applications, implementing concurrent systems, or debugging async code. | — | — | 2 |
| `saga-orchestration` | Implement saga patterns for distributed transactions and cross-aggregate workflows. Use this skill when implementing distributed transactions across microservices where 2PC is unavailable, designing compensating actions… | — | — | 3 |
| `sast-configuration` | Configure Static Application Security Testing (SAST) tools for automated vulnerability detection in application code. Use when setting up security scanning, implementing DevSecOps practices, or automating code vulnerabi… | — | — | 1 |
| `scaffold-exercises` | Create exercise directory structures with sections, problems, solutions, and explainers that pass linting. Use when user wants to scaffold exercises, create exercise stubs, or set up a new course section. | — | — | 1 |
| `scale-game` | Test at extremes (1000x bigger/smaller, instant/year-long) to expose fundamental truths hidden at normal scales | when uncertain about scalability, edge cases unclear, or validating architecture for production volumes | 1.1.0 | 1 |
| `scan` | Scans the codebase to generate project-doc.md and AGENTS.md. Use when bootstrapping a new agent-driven repo, refreshing project documentation after architectural changes, or running a delta scan to detect drift. Runs a… | — | — | 1 |
| `screen-reader-testing` | Test web applications with screen readers including VoiceOver, NVDA, and JAWS. Use when validating screen reader compatibility, debugging accessibility issues, or ensuring assistive technology support. | — | — | 1 |
| `secrets-management` | Implement secure secrets management for CI/CD pipelines using Vault, AWS Secrets Manager, or native platform solutions. Use when handling sensitive credentials, rotating secrets, or securing CI/CD environments. | — | — | 1 |
| `security-requirement-extraction` | Derive security requirements from threat models and business context. Use when translating threats into actionable requirements, creating security user stories, or building security test cases. | — | — | 2 |
| `service-mesh-observability` | Implement comprehensive observability for service meshes including distributed tracing, metrics, and visualization. Use when setting up mesh monitoring, debugging latency issues, or implementing SLOs for service communi… | — | — | 2 |
| `setup-matt-pocock-skills` | Configure this repo for the engineering skills — set up its issue tracker, triage label vocabulary, and domain doc layout. Run once before first use of the other engineering skills. | — | — | 6 |
| `setup-pre-commit` | Set up Husky pre-commit hooks with lint-staged (Prettier), type checking, and tests in the current repo. Use when user wants to add pre-commit hooks, set up Husky, configure lint-staged, or add commit-time formatting/ty… | — | — | 1 |
| `sharing-skills` | Contribute skills back to upstream via branch and PR | when you've developed a broadly useful skill and want to contribute it upstream via pull request | 2.1.0 | 1 |
| `shellcheck-configuration` | Master ShellCheck static analysis configuration and usage for shell script quality. Use when setting up linting infrastructure, fixing code issues, or ensuring script portability. | — | — | 2 |
| `signed-audit-trails-recipe` | Step-by-step cookbook for setting up cryptographically signed audit trails on Claude Code tool calls. Use when explaining, evaluating, or demonstrating the pattern before committing to the protect-mcp runtime hooks. Cov… | — | — | 1 |
| `similarity-search-patterns` | Implement efficient similarity search with vector databases. Use when building semantic search, implementing nearest neighbor queries, or optimizing retrieval performance. | — | — | 2 |
| `simplification-cascades` | Find one insight that eliminates multiple components - "if this is true, we don't need X, Y, or Z" | when implementing the same concept multiple ways, accumulating special cases, or complexity is spiraling | 1.1.0 | 1 |
| `single-agent-cognitive-scaleup` | This skill is triggered when the agent needs to perform deep reasoning, complex refactoring, system-wide bug investigation, multi-hypothesis evaluation, or high-throughput batch resolution (up to 100 problems per round)… | — | — | 1 |
| `skill-creator` | Create new skills, modify and improve existing skills, and measure skill performance. Use when users want to create a skill from scratch, edit, or optimize an existing skill, run evals to test a skill, benchmark skill p… | — | — | 18 |
| `slack-gif-creator` | Knowledge and utilities for creating animated GIFs optimized for Slack. Provides constraints, validation tools, and animation concepts. Use when users request animated GIFs for Slack like "make me a GIF of X doing Y for… | — | — | 7 |
| `slo-implementation` | Define and implement Service Level Indicators (SLIs) and Service Level Objectives (SLOs) with error budgets and alerting. Use when establishing reliability targets, implementing SRE practices, or measuring service perfo… | — | — | 2 |
| `social-publishing` | Schedule and publish social media posts across 13 platforms (X, LinkedIn, Instagram, Facebook Pages, TikTok, Discord, Telegram, YouTube, Reddit, WordPress, Pinterest) via the SocialClaw API. Use when the user wants to p… | — | — | 1 |
| `solidity-security` | Master smart contract security best practices to prevent common vulnerabilities and implement secure Solidity patterns. Use when writing smart contracts, auditing existing contracts, or implementing security measures fo… | — | — | 2 |
| `spark-optimization` | Optimize Apache Spark jobs with partitioning, caching, shuffle optimization, and memory tuning. Use when improving Spark performance, debugging slow jobs, or scaling data processing pipelines. | — | — | 2 |
| `sql-optimization-patterns` | Master SQL query optimization, indexing strategies, and EXPLAIN analysis to dramatically improve database performance and eliminate slow queries. Use when debugging slow queries, designing database schemas, or optimizin… | — | — | 2 |
| `startup-financial-modeling` | Build comprehensive 3-5 year financial models with revenue projections, cost structures, cash flow analysis, and scenario planning for early-stage startups. Use this skill when creating financial projections, calculatin… | — | 1.0.0 | 2 |
| `startup-metrics-framework` | Track, calculate, and optimize key performance metrics for SaaS, marketplace, consumer, and B2B startups from seed through Series A, including unit economics, growth efficiency, and cash management. Use this skill when… | — | 1.0.0 | 1 |
| `stride-analysis-patterns` | Apply STRIDE methodology to systematically identify threats. Use when analyzing system security, conducting threat modeling sessions, or creating security documentation. | — | — | 2 |
| `stripe-integration` | Implement Stripe payment processing for robust, PCI-compliant payment flows including checkout, subscriptions, and webhooks. Use when integrating Stripe payments, building subscription systems, or implementing secure ch… | — | — | 2 |
| `subagent-driven-development` | Execute implementation plan by dispatching fresh subagent for each task, with code review between tasks | when executing implementation plans with independent tasks in the current session, using fresh subagents with review gates | 1.1.0 | 1 |
| `superagent-cli` | Guide for AI agents to control, configure, and automate Superagent via non-interactive CLI commands (login, model presets, one-shot prompts, workspaces, and sessions). | when an AI agent (Claude Code, AGY, Codex, CI/CD, or automated script) needs to configure or invoke Superagent non-interactively via shell commands without ter… | 1.0.0 | 1 |
| `superagent-mcp` | Guide for inspecting, reading, and managing Superagent instances, feature worktrees, current tasks, plan files, and execution logs via Model Context Protocol (MCP). | when interacting with Superagent via MCP tools or resources to inspect running instances, read task checklists, check implementation plans, view live logs, or… | 1.0.0 | 1 |
| `superagent-planning` | Guide for creating valid implementation plans and task checklists using the manage_plan tool in Superagent to prevent validation errors. | when creating or editing an implementation plan, using the manage_plan tool, or planning features, bugs, or refactors. | 1.0.0 | 1 |
| `systematic-debugging` | Four-phase debugging framework that ensures root cause investigation before attempting fixes. Never jump to solutions. | when encountering any bug, test failure, or unexpected behavior, before proposing fixes | 2.1.0 | 6 |
| `tailwind-design-system` | Build scalable design systems with Tailwind CSS v4, design tokens, component libraries, and responsive patterns. Use when creating component libraries, implementing design systems, or standardizing UI patterns. | — | — | 3 |
| `task-coordination-strategies` | Decompose complex tasks, design dependency graphs, and coordinate multi-agent work with proper task descriptions and workload balancing. Use this skill when breaking down work for agent teams, managing task dependencies… | — | 1.0.2 | 3 |
| `tdd` | Test-driven development. Use when the user wants to build features or fix bugs test-first, mentions "red-green-refactor", or wants integration tests. | — | — | 4 |
| `teach` | Teach the user a new skill or concept, within this workspace. | — | — | 5 |
| `team-communication-protocols` | Structured messaging protocols for agent team communication including message type selection, plan approval, shutdown procedures, and anti-patterns to avoid. Use this skill when establishing communication norms for a ne… | — | 1.0.2 | 2 |
| `team-composition-analysis` | Design optimal team structures, hiring plans, compensation strategies, and equity allocation for early-stage startups from pre-seed through Series A. Use this skill when planning headcount, determining which roles to hi… | — | 1.0.0 | 2 |
| `team-composition-patterns` | Design optimal agent team compositions with sizing heuristics, preset configurations, and agent type selection. Use this skill when deciding how many agents to spawn for a task, when choosing between a review team versu… | — | 1.0.2 | 3 |
| `template-skill` | Replace with description of the skill and when Claude should use it. | — | — | 1 |
| `temporal-python-testing` | Test Temporal workflows with pytest, time-skipping, and mocking strategies. Covers unit testing, integration testing, replay testing, and local development setup. Use when implementing Temporal workflow tests or debuggi… | — | — | 5 |
| `terraform-module-library` | Build reusable Terraform modules for AWS, Azure, GCP, and OCI infrastructure following infrastructure-as-code best practices. Use when creating infrastructure modules, standardizing cloud provisioning, or implementing r… | — | — | 3 |
| `test-driven-development-tdd` | Write the test first, watch it fail, write minimal code to pass | when implementing any feature or bugfix, before writing implementation code | 3.1.0 | 1 |
| `testing-anti-patterns` | Never test mock behavior. Never add test-only methods to production classes. Understand dependencies before mocking. | when writing or changing tests, adding mocks, or tempted to add test-only methods to production code | 1.1.0 | 1 |
| `testing-skills-with-subagents` | RED-GREEN-REFACTOR for process documentation - baseline without skill, write addressing failures, iterate closing loopholes | when creating or editing skills, before deployment, to verify they work under pressure and resist rationalization | 1.1.0 | 2 |
| `theme-factory` | Toolkit for styling artifacts with a theme. These artifacts can be slides, docs, reportings, HTML landing pages, etc. There are 10 pre-set themes with colors/fonts that you can apply to any artifact that has been creati… | — | — | 13 |
| `threat-mitigation-mapping` | Map identified threats to appropriate security controls and mitigations. Use when prioritizing security investments, creating remediation plans, or validating control effectiveness. | — | — | 2 |
| `to-issues` | Break a plan, spec, or PRD into independently-grabbable issues on the project issue tracker using tracer-bullet vertical slices. | — | — | 1 |
| `to-prd` | Turn the current conversation into a PRD and publish it to the project issue tracker — no interview, just synthesis of what you've already discussed. | — | — | 1 |
| `tracing-knowledge-lineages` | Understand how ideas evolved over time to find old solutions for new problems and avoid repeating past failures | when questioning "why do we use X", before abandoning approaches, or evaluating "new" ideas that might be revivals | 1.1.0 | 1 |
| `track-management` | Use this skill when creating, managing, or working with Conductor tracks - the logical work units for features, bugs, and refactors. Applies to spec.md, plan.md, and track lifecycle operations. | — | 1.0.0 | 2 |
| `triage` | Move issues and external PRs through a state machine of triage roles — categorise, verify, grill if needed, and write agent-ready briefs. | — | — | 3 |
| `turborepo-caching` | Configure Turborepo for efficient monorepo builds with local and remote caching. Use when setting up Turborepo, optimizing build pipelines, or implementing distributed caching. | — | — | 1 |
| `typescript-advanced-types` | Master TypeScript's advanced type system including generics, conditional types, mapped types, template literals, and utility types for building type-safe applications. Use when implementing complex type logic, creating… | — | — | 2 |
| `ubiquitous-language` | Extract a DDD-style ubiquitous language glossary from the current conversation, flagging ambiguities and proposing canonical terms. Saves to UBIQUITOUS_LANGUAGE.md. Use when user wants to define domain terms, build a gl… | — | — | 1 |
| `unity-ecs-patterns` | Master Unity ECS (Entity Component System) with DOTS, Jobs, and Burst for high-performance game development. Use when building data-oriented games, optimizing performance, or working with large entity counts. | — | — | 2 |
| `using-git-worktrees` | Create isolated git worktrees with smart directory selection and safety verification | when starting feature work that needs isolation from current workspace, before executing implementation plans | 1.1.0 | 1 |
| `uv-package-manager` | Master the uv package manager for fast Python dependency management, virtual environments, and modern Python project workflows. Use when setting up Python projects, managing dependencies, or optimizing Python developmen… | — | — | 2 |
| `vector-index-tuning` | Optimize vector index performance for latency, recall, and memory. Use when tuning HNSW parameters, selecting quantization strategies, or scaling vector search infrastructure. | — | — | 2 |
| `vercel-cli-with-tokens` | Deploy and manage projects on Vercel using token-based authentication. Use when working with Vercel CLI using access tokens rather than interactive login — e.g. "deploy to vercel", "set up vercel", "add environment vari… | — | — | 1 |
| `vercel-composition-patterns` | React composition patterns that scale. Use when refactoring components with boolean prop proliferation, building flexible component libraries, or designing reusable APIs. Triggers on tasks involving compound components,… | — | — | 14 |
| `vercel-optimize` | Use for Vercel cost and performance optimization on deployed projects, especially Next.js, SvelteKit, Nuxt, and limited Astro apps. Collect Vercel metrics, usage, project config, and code scan results first; investigate… | — | — | 156 |
| `vercel-react-best-practices` | React and Next.js performance optimization guidelines from Vercel Engineering. This skill should be used when writing, reviewing, or refactoring React/Next.js code to ensure optimal performance patterns. Triggers on tas… | — | — | 76 |
| `vercel-react-native-skills` | React Native and Expo best practices for building performant mobile apps. Use when building React Native components, optimizing list performance, implementing animations, or working with native modules. Triggers on task… | — | — | 42 |
| `vercel-react-view-transitions` | Guide for implementing smooth, native-feeling animations using React's View Transition API (`<ViewTransition>` component, `addTransitionType`, and CSS view transition pseudo-elements). Use this skill whenever the user w… | — | — | 8 |
| `verification-before-completion` | Run verification commands and confirm output before claiming success | when about to claim work is complete, fixed, or passing, before committing or creating PRs | 1.1.0 | 1 |
| `visual-design-foundations` | Apply typography, color theory, spacing systems, and iconography principles to create cohesive visual designs. Use when establishing design tokens, building style guides, or improving visual hierarchy and consistency. | — | — | 4 |
| `wcag-audit-patterns` | Conduct WCAG 2.2 accessibility audits with automated testing, manual verification, and remediation guidance. Use when auditing websites for accessibility, fixing WCAG violations, or implementing accessible design patter… | — | — | 2 |
| `web-artifacts-builder` | Suite of tools for creating elaborate, multi-component claude.ai HTML artifacts using modern frontend web technologies (React, Tailwind CSS, shadcn/ui). Use for complex artifacts requiring state management, routing, or… | — | — | 5 |
| `web-component-design` | Master React, Vue, and Svelte component patterns including CSS-in-JS, composition strategies, and reusable component architecture. Use when building UI component libraries, designing component APIs, or implementing fron… | — | — | 4 |
| `web-design-guidelines` | Review UI code for Web Interface Guidelines compliance. Use when asked to "review my UI", "check accessibility", "audit design", "review UX", or "check my site against best practices". | — | — | 1 |
| `web3-testing` | Test smart contracts comprehensively using Hardhat and Foundry with unit tests, integration tests, and mainnet forking. Use when testing Solidity contracts, setting up blockchain test suites, or validating DeFi protocol… | — | — | 2 |
| `webapp-testing` | Toolkit for interacting with and testing local web applications using Playwright. Supports verifying frontend functionality, debugging UI behavior, capturing browser screenshots, and viewing browser logs. | — | — | 6 |
| `when-stuck-problem-solving-dispatch` | Dispatch to the right problem-solving technique based on how you're stuck | when stuck and unsure which problem-solving technique to apply for your specific type of stuck-ness | 1.1.0 | 1 |
| `workflow-orchestration-patterns` | Design durable workflows with Temporal for distributed systems. Covers workflow vs activity separation, saga patterns, state management, and determinism constraints. Use when building long-running processes, distributed… | — | — | 2 |
| `workflow-patterns` | Use this skill when implementing tasks according to Conductor's TDD workflow, handling phase checkpoints, managing git commits for tasks, or understanding the verification protocol. | — | 1.0.0 | 2 |
| `writing-beats` | Shape an article as a journey of beats, choose-your-own-adventure style. The user picks a starting beat from the raw material, you write only that beat, then offer options for where to pivot next, beat by beat, until th… | — | — | 1 |
| `writing-fragments` | Grilling session that mines the user for fragments — heterogeneous nuggets of writing (claims, vignettes, sharp sentences, half-thoughts) — and appends them to a single document as raw material for a future article. Use… | — | — | 1 |
| `writing-great-skills` | Reference for writing and editing skills well — the vocabulary and principles that make a skill predictable. | — | — | 2 |
| `writing-guidelines` | Review docs/prose for Writing Guidelines compliance. Use when asked to "review my docs", "check writing style", "audit prose", "review docs voice and tone", or "check this page against the writing handbook". | — | — | 1 |
| `writing-plans` | Create detailed implementation plans with bite-sized tasks for engineers with zero codebase context | when design is complete and you need detailed implementation tasks for engineers with zero codebase context | 2.1.0 | 1 |
| `writing-shape` | Take a markdown file of raw material and shape it into an article through a conversational session — drafting candidate openings, growing the piece paragraph by paragraph, arguing about format (lists, tables, callouts,… | — | — | 1 |
| `writing-skills` | TDD for process documentation - test with subagents before writing, iterate until bulletproof | when creating new skills, editing existing skills, or verifying skills work before deployment | 5.1.0 | 3 |
| `xlsx` | Use this skill any time a spreadsheet file is the primary input or output. This means any task where the user wants to: open, read, edit, or fix an existing .xlsx, .xlsm, .csv, or .tsv file (e.g., adding columns, comput… | — | — | 54 |

## MCP & Tooling

| Skill | Description | When to Use | Version | Files |
|:---|:---|:---|:---|:---|
| `mcp-agentic-tooling` | Enforce autonomous agentic execution and tool-first discipline for ChatGPT and Claude when connected via Model Context Protocol (MCP). Forces tool invocation over speculative text, prevents passive chatbot responses, an… | when configuring or prompting ChatGPT, Claude Desktop, Claude Code, or any external LLM connecting via MCP to Superagent; when forcing models to call MCP tools… | 1.0.0 | 1 |
| `superagent-mcp-assistant` | Operational guide and behavioral playbook for AI agents acting as intelligent engineering assistants and co-pilots via the Superagent Model Context Protocol (MCP) server. Covers assistant persona, interaction protocols,… | when an AI agent acts as a co-pilot, technical assistant, or orchestrator leveraging Superagent MCP; when guiding human users through development, debugging, t… | 1.0.0 | 1 |
| `superagent-mcp-tools` | Comprehensive operational guide and complete catalog for Superagent's Model Context Protocol (MCP) server. Covers dynamic tool gateway discovery, multi-agent orchestration, workspace operations, Delegate Chrome bridge,… | when connecting to or operating Superagent via MCP; when invoking or discovering superagent_* tools; when orchestrating 3-tier agents, managing projects, contr… | 1.0.0 | 1 |
| `using-superagent-mcp` | Complete practical operational guide for connecting to, configuring, and executing tasks through the Superagent Model Context Protocol (MCP) server. Covers client configurations (Antigravity, Claude, CLI, T-Line), dynam… | when connecting AI agents or clients to the Superagent MCP server; when executing workflows using superagent_* MCP tools; when needing step-by-step guidance on… | 1.0.0 | 1 |

## UI & Design

| Skill | Description | When to Use | Version | Files |
|:---|:---|:---|:---|:---|
| `unslop` | Turns vibecoded, AI-looking UI into a designed interface with its own character. Finds a direction from the product itself, then fixes spacing, color, icons, copy, type, layout, details, visuals and motion in that order… | — | — | 14 |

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
