import path from "path";
import fs from "fs";
import { getPackageRootDir, getSettings } from "../config.js";
import { inferAssistantDomain, isEngineeringIntent } from "../assistantRouting.js";
import { discoverProjectDocs, type ProjectDoc } from "../projectDocs.js";

export class GuidelineLoader {
  private static readonly MAX_SKILL_LINES = 300;
  /** Fast-path replies get a condensed digest, not the full rulebook. */
  private static readonly MAX_FASTPATH_RULE_LINES = 40;
  /** Optional design system / persona documents are capped to stay token-bounded. */
  private static readonly MAX_DESIGN_DOC_LINES = 120;
  private static readonly MAX_SOUL_DOC_LINES = 80;
  /** Skill names whose headers (not full bodies) are shown on the fast path. */
  private static readonly FASTPATH_SKILL_KEYS = [
    "instruction-fidelity",
    "karpathy-guidelines",
    "superagent-planning",
  ];
  private static readonly MANDATORY_SKILLS: Array<{ key: string; label: string }> = [
    { key: "karpathy-guidelines",           label: "BEHAVIORAL CODING GUIDELINES (karpathy-guidelines)" },
    { key: "superagent-planning",            label: "PLANNING AND TASK GUIDELINES (superagent-planning)" },
  ];

  public static compressTelegraphic(text: string): string {
    let cleaned = text.replace(/<!--[\s\S]*?-->/g, "");
    cleaned = cleaned.replace(/please\s+make\s+sure\s+to\s+/gi, "");
    cleaned = cleaned.replace(/please\s+ensure\s+that\s+you\s+/gi, "");
    cleaned = cleaned.replace(/you\s+should\s+always\s+/gi, "Always ");
    cleaned = cleaned.replace(/in\s+order\s+to\s+/gi, "To ");
    cleaned = cleaned.replace(/it\s+is\s+recommended\s+that\s+you\s+/gi, "Recommend: ");
    cleaned = cleaned.replace(/remember\s+to\s+/gi, "");
    cleaned = cleaned.replace(/it\s+is\s+mandatory\s+to\s+/gi, "Mandatory: ");
    cleaned = cleaned.replace(/note\s+that\s+/gi, "");
    cleaned = cleaned.replace(/do\s+not\s+forget\s+to\s+/gi, "Must ");
    cleaned = cleaned.replace(/\n\s*\n\s*\n+/g, "\n\n");
    return cleaned;
  }

  public static trimSkillContent(raw: string, absolutePath: string): string {
    const minified = this.compressTelegraphic(raw);
    const lines = minified.split("\n");
    let frontmatterEnd = 0;
    if (lines[0]?.trim() === "---") {
      for (let i = 1; i < lines.length; i++) {
        if (lines[i]?.trim() === "---") {
          frontmatterEnd = i + 1;
          break;
        }
      }
    }
    const frontmatter = lines.slice(0, frontmatterEnd);
    const body = lines.slice(frontmatterEnd);
    if (body.length <= this.MAX_SKILL_LINES) {
      return minified;
    }
    const trimmedBody = body.slice(0, this.MAX_SKILL_LINES);
    return [
      ...frontmatter,
      ...trimmedBody,
      "",
      `... [truncated — full content at: ${absolutePath}]`,
    ].join("\n");
  }

  private static readCappedDoc(filePath: string, maxLines: number): string {
    const cleaned = this.compressTelegraphic(fs.readFileSync(filePath, "utf-8")).trim();
    const lines = cleaned.split("\n");
    if (lines.length <= maxLines) return cleaned;
    return [...lines.slice(0, maxLines), `... [truncated — full content at: ${filePath}]`].join("\n");
  }

  /**
   * Optional project documents (`design.md` locks a design system, `soul.md`
   * holds an agent persona). Both are optional conventions: when absent the
   * prompt is byte-identical to before.
   */
  private static buildProjectDocSections(workspaceDir: string): string[] {
    const sections: string[] = [];
    for (const doc of discoverProjectDocs(workspaceDir, { includeDesignSubdirs: true })) {
      const maxLines = doc.kind === "design" ? this.MAX_DESIGN_DOC_LINES : this.MAX_SOUL_DOC_LINES;
      let content = "";
      try {
        content = this.readCappedDoc(doc.filePath, maxLines);
      } catch {
        continue;
      }
      if (!content) continue;
      const label = this.docLabel(doc, workspaceDir);
      const header = doc.kind === "design" ? "PROJECT DESIGN SYSTEM" : "AGENT PERSONA";
      sections.push(`${header} (${label}):\n${content}`);
    }
    return sections;
  }

  private static docLabel(doc: ProjectDoc, workspaceDir: string): string {
    const rel = path.relative(workspaceDir, doc.filePath).replace(/\\/g, "/");
    return rel && !rel.startsWith("..") ? rel : path.basename(doc.filePath);
  }

  /** First heading line of a SKILL.md (frontmatter stripped), without its body. */
  private static extractSkillHeader(filePath: string): string {
    const lines = fs.readFileSync(filePath, "utf-8").split(/\r?\n/);
    let start = 0;
    if (lines[0]?.trim() === "---") {
      for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim() === "---") {
          start = i + 1;
          break;
        }
      }
    }
    for (let i = start; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      return line.replace(/^#+\s*/, "").slice(0, 240);
    }
    return "";
  }

  private static buildFastPathSkillHeaders(workspaceDir: string): string {
    const rows: string[] = [];
    for (const key of this.FASTPATH_SKILL_KEYS) {
      const candidates = [
        path.join(workspaceDir, ".agents", "skills", key, "SKILL.md"),
        path.join(process.cwd(), ".agents", "skills", key, "SKILL.md"),
        path.join(getPackageRootDir(), ".agents", "skills", key, "SKILL.md"),
      ];
      const found = candidates.find((candidate) => fs.existsSync(candidate));
      if (!found) continue;
      try {
        const header = this.extractSkillHeader(found);
        if (header) rows.push(`- ${key} (full text: ${found}): ${header}`);
      } catch {}
    }
    return rows.join("\n");
  }

  /** `settings.guidelines.fastPathRulesLines`; 0 disables the digest, default 40. */
  public static getFastPathRuleLineBudget(): number {
    try {
      const configured = getSettings().guidelines?.fastPathRulesLines;
      if (typeof configured === "number" && Number.isFinite(configured)) {
        return Math.min(300, Math.max(0, Math.floor(configured)));
      }
    } catch {}
    return this.MAX_FASTPATH_RULE_LINES;
  }

  public static buildFastPathWorkspaceContext(workingDirectory: string, includeProjectRules = true): string {
    const workspaceDir = workingDirectory || process.cwd();
    const sections: string[] = [
      `# ACTIVE WORKSPACE: "${workspaceDir}"`,
      `- WORKSPACE_GROUNDING: The active workspace directory is "${workspaceDir}". NEVER invent, guess, or hallucinate other workspace paths (such as default user home directories) or claim there is no active project when project files exist in this workspace.`,
      `- RESPONSE_FORMAT: Terminal-rendered plain text and flat single-level bullet points (-) only. Do NOT use **bold**, ## headings, *italic*, __underline__, or markdown tables.`,
    ];

    if (!includeProjectRules) return sections.join("\n\n");

    const scopedRulePaths = [
      path.join(workspaceDir, ".agents", "AGENTS.md"),
      path.join(workspaceDir, ".agents", "agents.md"),
    ];
    let loadedScopedPath: string | null = null;
    const ruleBudget = this.getFastPathRuleLineBudget();
    for (const p of scopedRulePaths) {
      if (fs.existsSync(p)) {
        try {
          const digest = ruleBudget > 0 ? this.readCappedDoc(p, ruleBudget) : "";
          if (digest) {
            sections.push(
              `PROJECT-SCOPED RULES (condensed — read the full ${p} before any file change):\n${digest}`
            );
            loadedScopedPath = p;
          }
        } catch {}
        break;
      }
    }

    for (const docSection of this.buildProjectDocSections(workspaceDir)) {
      sections.push(docSection);
    }

    const skillHeaders = this.buildFastPathSkillHeaders(workspaceDir);
    if (skillHeaders) {
      sections.push(`MANDATORY SKILLS (headers only — read the full SKILL.md before acting):\n${skillHeaders}`);
    }

    const pkgPath = path.join(workspaceDir, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
        if (pkg && (pkg.name || pkg.description)) {
          sections.push(
            `PROJECT METADATA (package.json):\n- Name: ${pkg.name || "unknown"}\n- Version: ${pkg.version || "unknown"}${pkg.description ? `\n- Description: ${pkg.description}` : ""}`
          );
        }
      } catch {}
    }

    const agentsPaths = [
      path.join(workspaceDir, "agents.md"),
      path.join(workspaceDir, "AGENTS.md"),
      path.join(workspaceDir, ".agents", "agents.md"),
      path.join(workspaceDir, ".agents", "AGENTS.md"),
    ];
    for (const p of agentsPaths) {
      if (p !== loadedScopedPath && fs.existsSync(p)) {
        try {
          const lines = fs.readFileSync(p, "utf-8").split("\n").slice(0, 60).join("\n").trim();
          if (lines) {
            sections.push(`PROJECT OVERVIEW (agents.md):\n${lines}`);
          }
        } catch {}
        break;
      }
    }

    return sections.join("\n\n");
  }

  public static buildGuidelines(opts: {
    workingDirectory: string;
    workspaceCacheAgentsMd?: string;
    isSimpleTask: boolean;
    planState: string;
    userQuery?: string;
    tier: string;
    skillContentCache: Map<string, string>;
    preloadedSkillKeys: Set<string>;
  }): string {
    let text = "";
    const baseDir = opts.workingDirectory || process.cwd();

    const scopedRulePaths = [
      path.join(baseDir, ".agents", "AGENTS.md"),
      path.join(baseDir, ".agents", "agents.md"),
      path.join(process.cwd(), ".agents", "AGENTS.md"),
      path.join(process.cwd(), ".agents", "agents.md"),
    ];
    let loadedScopedRulePath: string | null = null;
    for (const p of scopedRulePaths) {
      if (fs.existsSync(p)) {
        try {
          text += `\n\nPROJECT-SCOPED RULES (.agents/AGENTS.md):\n${fs.readFileSync(p, "utf-8")}\n`;
          loadedScopedRulePath = p;
        } catch {}
        break;
      }
    }

    for (const docSection of this.buildProjectDocSections(baseDir)) {
      text += `\n\n${docSection}\n`;
    }

    // We accept both the legacy lowercase `agents.md` and the
    // conventional `AGENTS.md` (uppercase, AGENTS.md-spec). Lowercase
    // wins if both exist, to preserve existing behavior.
    const searchPaths = [
      path.join(baseDir, "agents.md"),
      path.join(baseDir, "AGENTS.md"),
      path.join(baseDir, ".agents", "agents.md"),
      path.join(baseDir, ".agents", "AGENTS.md"),
      path.join(process.cwd(), "agents.md"),
      path.join(process.cwd(), "AGENTS.md"),
      path.join(process.cwd(), ".agents", "agents.md"),
      path.join(process.cwd(), ".agents", "AGENTS.md"),
    ];
    if (!opts.workspaceCacheAgentsMd) {
      const pkgPaths = [
        path.join(baseDir, "package.json"),
        path.join(process.cwd(), "package.json"),
      ];
      for (const pkgPath of pkgPaths) {
        if (fs.existsSync(pkgPath)) {
          try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
            if (pkg && (pkg.name || pkg.description)) {
              text += `\n\nPROJECT METADATA (package.json):\n- Name: ${pkg.name || "unknown"}\n- Version: ${pkg.version || "unknown"}${pkg.description ? `\n- Description: ${pkg.description}` : ""}\n`;
            }
          } catch {}
          break;
        }
      }

      for (const p of searchPaths) {
        if (p !== loadedScopedRulePath && fs.existsSync(p)) {
          text += `\n\nPROJECT GUIDELINES (agents.md):\n${fs.readFileSync(p, "utf-8")}\n`;
          break;
        }
      }
    }

    const targetSkills: Array<{ key: string; label: string }> = [];
    const query = opts.userQuery || "";
    const domain = inferAssistantDomain(query);
    const engineering = opts.tier === "subagent" || (domain === null && isEngineeringIntent(query));
    const karpathy = this.MANDATORY_SKILLS.find(s => s.key === "karpathy-guidelines");
    if (engineering && karpathy) targetSkills.push(karpathy);

    if (!opts.isSimpleTask && engineering) {
      const planning = this.MANDATORY_SKILLS.find(s => s.key === "superagent-planning");
      if (planning) targetSkills.push(planning);
    }

    opts.preloadedSkillKeys.clear();

    for (const skill of targetSkills) {
      let trimmedContent = opts.skillContentCache.get(skill.key) || "";
      if (!trimmedContent) {
        const candidatePaths = [
          path.join(process.cwd(), ".agents", "skills", skill.key, "SKILL.md"),
          path.join(opts.workingDirectory, ".agents", "skills", skill.key, "SKILL.md"),
          path.join(getPackageRootDir(), ".agents", "skills", skill.key, "SKILL.md"),
        ];
        for (const p of candidatePaths) {
          if (fs.existsSync(p)) {
            const rawContent = fs.readFileSync(p, "utf-8");
            trimmedContent = this.trimSkillContent(rawContent, p);
            opts.skillContentCache.set(skill.key, trimmedContent);
            break;
          }
        }
      }
      if (trimmedContent) {
        text += `\n\n${skill.label}:\n${trimmedContent}\n`;
        opts.preloadedSkillKeys.add(skill.key);
      }
    }
    return text;
  }

  public static markPreloadedSkills(skillsPrompt: string, preloadedSkillKeys: Set<string>): string {
    if (preloadedSkillKeys.size === 0) return skillsPrompt;
    let result = skillsPrompt;
    for (const key of preloadedSkillKeys) {
      const escapedKey = key.replace(/[-]/g, "[-]");
      const regex = new RegExp(`(Instruction File: [^\\n]*${escapedKey}[^\\n]*)`, "gi");
      result = result.replace(regex, `$1 [Content already loaded in context above — no need to re-read]`);
    }
    return result;
  }
}