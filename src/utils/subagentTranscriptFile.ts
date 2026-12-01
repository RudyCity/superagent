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
