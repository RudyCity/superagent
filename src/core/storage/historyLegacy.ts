import fs from "fs";
import path from "path";
import { getGlobalConfigDir } from "../config/paths.js";
import { loadSessionFromDb, saveSessionToDb, type MessageRecord } from "./historySessions.js";

export function migrateLegacyJsonToDb(): number {
  const configDir = getGlobalConfigDir();
  const historyBase = path.join(configDir, "history");
  if (!fs.existsSync(historyBase)) return 0;

  let importedCount = 0;
  // LEGACY IMPORT: sessions written by the retired multi-agent mode live under
  // history/multi. They are still imported so old transcripts stay loadable;
  // new sessions are written under history/single only.
  const modes = ["single", "multi"];

  for (const mode of modes) {
    const modeDir = path.join(historyBase, mode);
    if (!fs.existsSync(modeDir)) continue;

    try {
      const dirs = fs.readdirSync(modeDir).filter(d => d !== "superagents" && d !== "subagents" && d !== "history-metadata.json");
      for (const d of dirs) {
        const filePath = path.join(modeDir, d, `${d}.json`);
        if (!fs.existsSync(filePath)) continue;

        const existing = loadSessionFromDb(d);
        if (existing.session && existing.messages.length > 0) continue;

        try {
          const raw = fs.readFileSync(filePath, "utf-8");
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== "object") continue;

          let messages: MessageRecord[] = [];
          if (Array.isArray(parsed.messages)) {
            messages = parsed.messages.map((m: any, idx: number) => ({
              sessionId: d,
              role: m.role || "user",
              content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
              toolCalls: m.toolCalls ? JSON.stringify(m.toolCalls) : undefined,
              toolResults: m.toolResults ? JSON.stringify(m.toolResults) : undefined,
              reasoning: m.reasoning,
              timestamp: m.timestamp || Date.now(),
              sequenceOrder: idx,
            }));
          }

          const userMsgs = messages.filter(m => m.role === "user");
          const lastUser = userMsgs[userMsgs.length - 1];
          const preview = lastUser
            ? lastUser.content.slice(0, 60).replace(/\n/g, " ") + (lastUser.content.length > 60 ? "…" : "")
            : "(imported session)";

          saveSessionToDb(
            {
              id: d,
              filePath,
              displayName: d,
              messageCount: messages.length,
              lastModified: fs.statSync(filePath).mtimeMs,
              preview,
              workingDirectory: parsed.workingDirectory,
              activePreset: parsed.activePreset ? JSON.stringify(parsed.activePreset) : undefined,
              extraData: JSON.stringify({
                superagents: parsed.superagents || [],
                subagents: parsed.subagents || [],
                historicalSuperagentTokens: parsed.historicalSuperagentTokens || 0,
                masterPromptTokens: parsed.masterPromptTokens || 0,
                masterCompletionTokens: parsed.masterCompletionTokens || 0,
                lastMasterPromptTokens: parsed.lastMasterPromptTokens || 0,
                lastCapturedTimestamp: parsed.lastCapturedTimestamp || 0,
              }),
            },
            messages,
            parsed.pinnedMessages ? JSON.stringify(parsed.pinnedMessages) : undefined
          );
          importedCount++;
        } catch {}
      }
    } catch {}
  }

  return importedCount;
}

export function cleanLegacyJsonFiles(): number {
  const configDir = getGlobalConfigDir();
  const historyBase = path.join(configDir, "history");
  if (!fs.existsSync(historyBase)) return 0;

  // First migrate any unimported legacy JSON files
  migrateLegacyJsonToDb();

  let cleanedCount = 0;
  const modes = ["single", "multi"];

  for (const mode of modes) {
    const modeDir = path.join(historyBase, mode);
    if (!fs.existsSync(modeDir)) continue;

    try {
      const entries = fs.readdirSync(modeDir);
      for (const entry of entries) {
        const fullPath = path.join(modeDir, entry);
        try {
          const stat = fs.statSync(fullPath);
          if (stat.isFile() && entry.endsWith(".json")) {
            fs.unlinkSync(fullPath);
            cleanedCount++;
          } else if (stat.isDirectory() && entry !== "superagents" && entry !== "subagents") {
            const jsonFile = path.join(fullPath, `${entry}.json`);
            if (fs.existsSync(jsonFile)) {
              // Replace bulky JSON with empty 0-byte file anchor
              fs.writeFileSync(jsonFile, "", "utf-8");
              cleanedCount++;
            }
          }
        } catch {}
      }
    } catch {}
  }

  return cleanedCount;
}
