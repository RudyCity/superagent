/**
 * subagentTranscriptFile.ts — Persist a subagent transcript to disk so it can be
 * read after the CLI process that owned it is gone.
 *
 * Written next to the existing JSON reports (`~/.superagent-r/subagents/`), one
 * `<id>.log` per worker, using the same builder as the TUI view.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { buildSubagentTranscript } from "./subagentTranscript.js";

export function subagentTranscriptDir(): string {
  return path.join(os.homedir(), ".superagent-r", "subagents");
}

export function subagentTranscriptPath(subagentId: string): string {
  return path.join(subagentTranscriptDir(), `${subagentId}.log`);
}

/**
 * Write (or overwrite) the transcript for one instance. Returns the file path,
 * or undefined when the instance is unusable or the write fails — persistence is
 * best-effort and must never fail a subagent run.
 */
export function persistSubagentTranscript(inst: any): string | undefined {
  const id = inst?.id;
  if (!id) return undefined;
  try {
    fs.mkdirSync(subagentTranscriptDir(), { recursive: true });
    const file = subagentTranscriptPath(String(id));
    fs.writeFileSync(file, `${buildSubagentTranscript(inst).join("\n")}\n`, "utf-8");
    return file;
  } catch {
    return undefined;
  }
}

export function subagentTranscriptExists(subagentId: string): boolean {
  try {
    return fs.existsSync(subagentTranscriptPath(subagentId));
  } catch {
    return false;
  }
}

/** Read a persisted transcript, or undefined when it is missing/unreadable. */
export function readPersistedSubagentTranscript(subagentId: string): string[] | undefined {
  try {
    const raw = fs.readFileSync(subagentTranscriptPath(subagentId), "utf-8");
    const lines = raw.split(/\r?\n/);
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines;
  } catch {
    return undefined;
  }
}

export interface PersistedTranscript {
  id: string;
  mtimeMs: number;
}

/**
 * List transcripts on disk, newest first. Used to keep finished workers visible
 * in the subagent list after the CLI process that owned them exited.
 */
export function listPersistedSubagentTranscripts(limit = 50): PersistedTranscript[] {
  try {
    const dir = subagentTranscriptDir();
    if (!fs.existsSync(dir)) return [];
    const entries: PersistedTranscript[] = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".log")) continue;
      const id = name.slice(0, -4);
      if (!id) continue;
      try {
        entries.push({ id, mtimeMs: fs.statSync(path.join(dir, name)).mtimeMs });
      } catch {
        /* skip unreadable entry */
      }
    }
    return entries.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, Math.max(1, limit));
  } catch {
    return [];
  }
}
