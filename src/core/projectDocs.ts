import fs from "fs";
import path from "path";

/**
 * Optional project documents: `design.md` locks a design system and `soul.md`
 * holds an agent persona. Both are conventions, not requirements — discovery
 * returns nothing when they are absent, so prompts stay unchanged.
 */
export type ProjectDocKind = "design" | "soul";

export interface ProjectDoc {
  kind: ProjectDocKind;
  filePath: string;
}

const DOC_NAMES: Record<ProjectDocKind, string[]> = {
  design: ["design.md", "DESIGN.md"],
  soul: ["soul.md", "SOUL.md"],
};

/** Container directories whose direct children may host a per-app design.md. */
const SUBDIR_CONTAINERS = new Set(["apps", "packages", "services", "libs", "products"]);

const SUBDIR_SKIP = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  "coverage",
  ".git",
  ".next",
  ".svelte-kit",
  ".tauri",
  ".superagent-r",
  "vendor",
  "bin",
]);

function listChildDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !SUBDIR_SKIP.has(entry.name))
      .map((entry) => path.join(dir, entry.name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function firstExisting(dir: string, names: string[]): string | null {
  for (const name of names) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function designDocDirs(workspaceDir: string): string[] {
  const dirs: string[] = [];
  for (const child of listChildDirs(workspaceDir)) {
    dirs.push(child);
    if (SUBDIR_CONTAINERS.has(path.basename(child).toLowerCase())) {
      dirs.push(...listChildDirs(child));
    }
  }
  return dirs;
}

/**
 * Discovers design/persona documents in deterministic order:
 * workspace root → `.agents/` → per-app subdirectories (design only).
 */
export function discoverProjectDocs(
  workspaceDir: string,
  opts: { includeDesignSubdirs?: boolean } = {}
): ProjectDoc[] {
  const base = workspaceDir || process.cwd();
  const roots = [base, path.join(base, ".agents")];
  const docs: ProjectDoc[] = [];
  const seen = new Set<string>();

  const push = (kind: ProjectDocKind, filePath: string | null): void => {
    if (!filePath) return;
    const key = path.resolve(filePath).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    docs.push({ kind, filePath: path.resolve(filePath) });
  };

  for (const root of roots) {
    push("design", firstExisting(root, DOC_NAMES.design));
    push("soul", firstExisting(root, DOC_NAMES.soul));
  }

  if (opts.includeDesignSubdirs) {
    for (const dir of designDocDirs(base)) {
      push("design", firstExisting(dir, DOC_NAMES.design));
    }
  }

  return docs;
}
