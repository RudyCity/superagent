
/**
 * Default subagent roles registered before any subagent is spawned.
 *
 * This lives outside `./index.js` so the CLI can register roles without
 * building the full tool catalog at startup. The prompts import stays lazy
 * because `../prompts.js` and `./toolsets.js` reference each other; a static
 * import here would resolve prompts as an empty module.
 */
let _defaultTypesRegistered = false;
let _promptsReady: Promise<{ SUBAGENT_SYSTEM_PROMPTS: Record<string, string> }> | null = null;

async function loadPrompts() {
  if (!_promptsReady) {
    _promptsReady = import("../prompts.js").then((m) => ({
      SUBAGENT_SYSTEM_PROMPTS: m.SUBAGENT_SYSTEM_PROMPTS as Record<string, string>,
    }));
  }
  return _promptsReady;
}

export async function bootstrapSubagentTypes(): Promise<void> {
  const { registerSubagentType } = await import("./state.js");
  if (_defaultTypesRegistered) return;
  const { SUBAGENT_SYSTEM_PROMPTS } = await loadPrompts();
  registerSubagentType(
    "researcher",
    "Specialized in codebase research, file analysis, web searching, and gathering context/information without modifications.",
    SUBAGENT_SYSTEM_PROMPTS.researcher
  );
  registerSubagentType(
    "coder",
    "Specialized in writing code, editing files, implementing features, and refactoring codebase files.",
    SUBAGENT_SYSTEM_PROMPTS.coder
  );
  registerSubagentType(
    "reviewer",
    "Specialized in code review, quality checks, debugging, testing, and finding bugs/flaws.",
    SUBAGENT_SYSTEM_PROMPTS.reviewer
  );
  registerSubagentType(
    "software-tester",
    "Specialized in browser testing (Playwright), analyzing console logs/errors, and visual UI/UX design taste checks.",
    SUBAGENT_SYSTEM_PROMPTS["software-tester"]
  );
  registerSubagentType(
    "security-engineer",
    "Specialized in identifying vulnerabilities, performing threat modeling, auditing code, and security architecture review.",
    SUBAGENT_SYSTEM_PROMPTS["security-engineer"]
  );
  registerSubagentType(
    "general",
    "General purpose subagent for multi-disciplinary tasks, versatile execution, and general problem solving.",
    SUBAGENT_SYSTEM_PROMPTS.general
  );
  registerSubagentType(
    "writer",
    "Specialized in technical writing, documentation, blog posts, articles, release notes, and copy creation.",
    SUBAGENT_SYSTEM_PROMPTS.writer
  );
  registerSubagentType(
    "chrome-agent",
    "Specialized subagent for browser automation, web research, Chrome profiles, DOM automation, and handling all Chrome-related tools.",
    SUBAGENT_SYSTEM_PROMPTS["chrome-agent"]
  );
  registerSubagentType(
    "architect",
    "Read-only architecture authority: maps modules, data flow, seams and trade-offs, and returns decision-ready options with file:line evidence.",
    SUBAGENT_SYSTEM_PROMPTS.architect,
    { toolset: "researcher" }
  );
  registerSubagentType(
    "docs-writer",
    "Documentation specialist for READMEs, guides, changelogs and release notes; verifies commands and API signatures before writing.",
    SUBAGENT_SYSTEM_PROMPTS["docs-writer"],
    { toolset: "docs-writer" }
  );
  registerSubagentType(
    "devops-engineer",
    "CI/CD and platform specialist: pipelines, build scripts, containers, packaging and release automation with rollback awareness.",
    SUBAGENT_SYSTEM_PROMPTS["devops-engineer"],
    { toolset: "coder" }
  );
  registerSubagentType(
    "performance-engineer",
    "Profiling and benchmarking specialist: measures a baseline first, changes one variable, and keeps only measured wins that stay correct.",
    SUBAGENT_SYSTEM_PROMPTS["performance-engineer"],
    { toolset: "coder" }
  );
  registerSubagentType(
    "data-analyst",
    "Data specialist for SQL, datasets, logs and metrics turned into evidence-backed tables with explicit assumptions (read-only against production data).",
    SUBAGENT_SYSTEM_PROMPTS["data-analyst"],
    { toolset: "data-analyst" }
  );
  _defaultTypesRegistered = true;
}
