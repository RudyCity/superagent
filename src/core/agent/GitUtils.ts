import chalk from "chalk";
import { execa } from "execa";
import path from "path";
import fs from "fs";
import { applyProcessIntent } from "../process/processSpawnPolicy.js";

function headlessGitOpts(cwd: string) {
  return applyProcessIntent({ cwd, reject: false }, "headless", { caller: "GitUtils", executable: "git", cwd });
}

interface GitFileDiff {
  added: number;
  deleted: number;
  mtime?: number;
}

export type GitSnapshot = Record<string, GitFileDiff>;

export async function captureGitSnapshot(cwd: string, baseRef?: string): Promise<GitSnapshot | null> {
  try {
    const { stdout: isGit } = await execa("git", ["rev-parse", "--is-inside-work-tree"], headlessGitOpts(cwd));
    if (isGit.trim() !== "true") {
      return null;
    }

    const snapshot: GitSnapshot = {};

    // Record the HEAD sha at capture time (non-enumerable so it never counts
    // as a file). The end-of-turn snapshot reuses it as baseRef so files the
    // agent committed mid-turn still diff against the turn-start commit
    // instead of vanishing from `git diff HEAD` and being mislabeled discarded.
    try {
      const { stdout: headSha } = await execa("git", ["rev-parse", "HEAD"], headlessGitOpts(cwd));
      const sha = headSha.trim();
      if (sha) {
        Object.defineProperty(snapshot, "__headSha", { value: sha, enumerable: false });
      }
    } catch {}

    // Get tracked changes relative to HEAD (or fallback to working/staged diff if no HEAD).
    // When baseRef is given (end-of-turn snapshot), diff against that fixed ref
    // so mid-turn commits do not make changed files disappear from the diff.
    const diffRef = baseRef && /^[0-9a-f]{7,40}$/i.test(baseRef) ? baseRef : "HEAD";
    let numstat = "";
    const headResult = await execa("git", ["diff", diffRef, "--numstat"], headlessGitOpts(cwd));
    if (headResult.exitCode === 0 && headResult.stdout) {
      numstat = headResult.stdout;
    } else {
      const diffWorking = await execa("git", ["diff", "--numstat"], headlessGitOpts(cwd));
      const diffStaged = await execa("git", ["diff", "--cached", "--numstat"], headlessGitOpts(cwd));
      numstat = [diffWorking.stdout, diffStaged.stdout].filter(Boolean).join("\n");
    }

    const lines = numstat.split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length >= 3) {
        const added = parts[0] === "-" ? 0 : parseInt(parts[0], 10);
        const deleted = parts[1] === "-" ? 0 : parseInt(parts[1], 10);
        const filepath = parts.slice(2).join(" ");
        let mtime: number | undefined;
        try {
          const stat = fs.statSync(path.resolve(cwd, filepath));
          mtime = stat.mtimeMs;
        } catch {}
        snapshot[filepath] = { added, deleted, mtime };
      }
    }

    // Get untracked files
    const { stdout: untracked } = await execa("git", ["ls-files", "--others", "--exclude-standard"], headlessGitOpts(cwd));
    const untrackedFiles = untracked.split("\n").map(f => f.trim()).filter(Boolean);

    if (untrackedFiles.length > 100) {
      // Avoid parallel disk reads on massive untracked files lists (e.g. build directories)
      for (const filepath of untrackedFiles) {
        let mtime: number | undefined;
        try {
          const stat = fs.statSync(path.resolve(cwd, filepath));
          mtime = stat.mtimeMs;
        } catch {}
        snapshot[filepath] = { added: 0, deleted: 0, mtime };
      }
    } else {
      // Read files concurrently to avoid serial disk I/O bottlenecks
      await Promise.all(
        untrackedFiles.map(async (filepath) => {
          const fullPath = path.resolve(cwd, filepath);
          try {
            const stat = await fs.promises.stat(fullPath);
            if (stat.isFile()) {
              // Only read contents if file is under 1MB to avoid memory blowup on large artifacts
              if (stat.size < 1024 * 1024) {
                const content = await fs.promises.readFile(fullPath, "utf-8");
                const linesCount = content.split(/\r?\n/).length;
                snapshot[filepath] = { added: linesCount, deleted: 0, mtime: stat.mtimeMs };
              } else {
                snapshot[filepath] = { added: 0, deleted: 0, mtime: stat.mtimeMs };
              }
            }
          } catch {
            snapshot[filepath] = { added: 0, deleted: 0 };
          }
        })
      );
    }

    return snapshot;
  } catch {
    return null;
  }
}

export function getGitDiffSummary(start: GitSnapshot | null, end: GitSnapshot | null): string | null {
  if (!end) return null;
  const startMap = start || {};
  const summaryLines: string[] = [];

  // If HEAD moved during the turn (agent committed mid-turn), files that
  // vanish from the end snapshot were most likely committed, not discarded.
  // `__headSha` is a non-enumerable property set by captureGitSnapshot.
  const startHead = (startMap as any).__headSha as string | undefined;
  const endHead = (end as any).__headSha as string | undefined;
  const headMoved = Boolean(startHead && endHead && startHead !== endHead);

  const allFiles = new Set([...Object.keys(startMap), ...Object.keys(end)]);

  for (const file of allFiles) {
    const startVal = startMap[file] || { added: 0, deleted: 0 };
    const endVal = end[file];

    if (!endVal) {
      const addedDiff = -startVal.added;
      const deletedDiff = -startVal.deleted;
      if (addedDiff !== 0 || deletedDiff !== 0) {
        const parts: string[] = [];
        if (addedDiff !== 0) {
          parts.push(addedDiff > 0 ? `+${addedDiff}` : `${addedDiff}`);
        }
        if (deletedDiff !== 0) {
          parts.push(deletedDiff > 0 ? `-${deletedDiff}` : `+${-deletedDiff}`);
        }
        const statusText = headMoved ? chalk.green.bold("committed") : chalk.yellow.bold("discarded");
        summaryLines.push(`- ${file}: ${statusText} (${parts.join(", ")})`);
      }
      continue;
    }

    const addedDiff = endVal.added - startVal.added;
    const deletedDiff = endVal.deleted - startVal.deleted;

    if (addedDiff !== 0 || deletedDiff !== 0) {
      const parts: string[] = [];
      if (addedDiff !== 0) {
        parts.push(addedDiff > 0 ? `+${addedDiff}` : `${addedDiff}`);
      }
      if (deletedDiff !== 0) {
        parts.push(deletedDiff > 0 ? `-${deletedDiff}` : `+${-deletedDiff}`);
      }
      summaryLines.push(`- ${file}: ${parts.join(", ")}`);
    } else if (startVal.mtime !== undefined && endVal.mtime !== undefined && startVal.mtime !== endVal.mtime) {
      summaryLines.push(`- ${file}: modified`);
    }
  }

  if (summaryLines.length === 0) return null;
  return summaryLines.join("\n");
}
