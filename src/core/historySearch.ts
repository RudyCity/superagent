import fs from "fs";
import path from "path";
import { listHistorySessions, getConfig, getSettings } from "./config.js";
import { searchMessagesInDb, loadSessionFromDb } from "./storage/historySessions.js";
export { searchMessagesInDb };

const stopWords = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "else", "of", "at", "by", "for", "with",
  "about", "against", "between", "into", "through", "during", "before", "after", "above", "below",
  "to", "from", "up", "down", "in", "out", "on", "off", "over", "under", "again", "further",
  "then", "once", "here", "there", "when", "where", "why", "how", "all", "any", "both", "each",
  "few", "more", "most", "other", "some", "such", "no", "nor", "not", "only", "own", "same",
  "so", "than", "too", "very", "can", "will", "just", "should", "now"
]);

/**
 * Calculates a local Hybrid Okapi BM25 + Fuzzy score for a term matching a text.
 * Normalizes document length and saturates term frequency.
 */
export function computeBm25FuzzyScore(
  text: string,
  queryTerms: string[],
  docFreqs: Record<string, number>,
  numDocs: number,
  docLength: number,
  avgDocLength: number
): number {
  const t = text.toLowerCase();
  let score = 0;
  const k1 = 1.2;
  const b = 0.75;

  for (const term of queryTerms) {
    const df = docFreqs[term] || 0;
    // Standard BM25 IDF formula
    const idf = Math.log((numDocs - df + 0.5) / (df + 0.5) + 1.0);

    let tf = 0;
    let matchPenalty = 1.0;

    // 1. Exact match check
    if (t.includes(term)) {
      let pos = t.indexOf(term);
      while (pos !== -1) {
        tf++;
        pos = t.indexOf(term, pos + term.length);
      }
    } else {
      // 2. Fuzzy subsequence match check
      let lastIdx = -1;
      let possibleMatch = true;
      for (let j = 0; j < term.length; j++) {
        const idx = t.indexOf(term[j], lastIdx + 1);
        if (idx === -1) {
          possibleMatch = false;
          break;
        }
        lastIdx = idx;
      }
      if (possibleMatch) {
        tf = 1;
        matchPenalty = 0.4; // 60% penalty for fuzzy/partial matches
      }
    }

    if (tf > 0) {
      const adjustedTf = tf * matchPenalty;
      // BM25 term weight
      const tfWeight = (adjustedTf * (k1 + 1)) / (adjustedTf + k1 * (1 - b + b * (docLength / (avgDocLength || 1))));
      score += idf * tfWeight;
    }
  }

  return score;
}

/**
 * Subsequence fuzzy matching (kept for backward compatibility / tests)
 */
export function fuzzyScore(text: string, query: string): number {
  const t = text.toLowerCase();
  const q = query.toLowerCase();

  if (t.includes(q)) return 1.0;

  const words = q.split(/\s+/).filter(Boolean);
  if (words.length === 0) return 0;

  let matches = 0;
  for (const word of words) {
    if (t.includes(word)) {
      matches += 1.0;
    } else {
      let lastIdx = -1;
      let possibleMatch = true;
      for (let j = 0; j < word.length; j++) {
        const idx = t.indexOf(word[j], lastIdx + 1);
        if (idx === -1) {
          possibleMatch = false;
          break;
        }
        lastIdx = idx;
      }
      if (possibleMatch) {
        matches += 0.5;
      }
    }
  }

  return matches / words.length;
}

/**
 * Filter out verbose tool output logs to save 90-95% of token context.
 */
export function cleanTranscriptForLLM(messages: any[]): string {
  return messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => `[${m.role.toUpperCase()}]: ${m.content || ""}`)
    .join("\n\n");
}

interface HistorySearchCacheEntry {
  mtimeMs: number;
  messages: Array<{ role: string; content: string }>;
  dialogueText: string;
}

const historySearchCache = new Map<string, HistorySearchCacheEntry>();
const MAX_HISTORY_CACHE_SIZE = 100;

function cacheHistorySearchEntry(filePath: string, entry: HistorySearchCacheEntry) {
  if (historySearchCache.size >= MAX_HISTORY_CACHE_SIZE) {
    const oldest = historySearchCache.keys().next().value;
    if (oldest) historySearchCache.delete(oldest);
  }
  historySearchCache.set(filePath, entry);
}

interface SemanticSearchCacheEntry {
  sig: string;
  result: string;
}

const semanticSearchCache = new Map<string, SemanticSearchCacheEntry>();

/**
 * Clear the in-memory semantic search cache.
 */
export function clearSemanticSearchCache(): void {
  semanticSearchCache.clear();
}

/**
 * Perform a hybrid search on local conversation history.
 * @param query - The search query
 * @param isMulti - Whether to search multi-agent sessions
 * @param crossSession - If true, search ALL sessions regardless of working directory
 */
export async function searchHistory(
  query: string,
  isMulti = false,
  crossSession = false,
  onDebug?: (msg: string) => void,
  workspaceDir?: string
): Promise<string> {
  const effectiveWorkspaceDir = workspaceDir || process.cwd();
  if (onDebug) {
    onDebug(`[DEBUG] Starting history search for query: "${query}" (isMulti: ${isMulti}, crossSession: ${crossSession})`);
  }

  const settings = getSettings();
  if (settings.enableRmemory) {
    if (onDebug) {
      onDebug("[DEBUG] RMemory is active. Performing semantic history search.");
    }
    try {
      const { getRMemoryClient, getRMemoryProjectId, getRMemorySessionKey } = await import("./rmemoryUtil.js");
      const client = getRMemoryClient(3000);
      // crossSession broadens sessions within the workspace, not project authorization.
      const res = await client.searchConversation({ query, limit: 30, projectId: getRMemoryProjectId(effectiveWorkspaceDir) });
      const messages = res.messages || [];
      if (messages.length > 0) {
        const grouped = new Map<string, typeof messages>();
        for (const msg of messages) {
          if (msg.session_id) {
            if (!grouped.has(msg.session_id)) {
              grouped.set(msg.session_id, []);
            }
            grouped.get(msg.session_id)!.push(msg);
          }
        }

        const sessions = listHistorySessions(isMulti, crossSession, effectiveWorkspaceDir);
        const sessionMap = new Map(sessions.flatMap(s => [
          [s.id, s], [getRMemorySessionKey(s.filePath), s],
        ] as const));

        const lines: string[] = [
          "----------------------------------------------------------------------",
          `[RMEMORY SEMANTIC SEARCH] Found relevant history for "${query}"`,
          "----------------------------------------------------------------------",
        ];

        const sessionMessagesMap = new Map<string, Array<{ role: string; content: string }>>();

        for (const [sid, msgs] of grouped.entries()) {
          const sessionMeta = sessionMap.get(sid);
          if (!crossSession && !sessionMeta) {
            continue;
          }

          const displayName = sessionMeta ? sessionMeta.displayName : `Session ${sid}`;
          lines.push(`📁 ${displayName}`);

          // Fetch full conversation messages for context
          let sessionMsgs = sessionMessagesMap.get(sid);
          if (!sessionMsgs) {
            if (sessionMeta) {
              try {
                const raw = fs.readFileSync(sessionMeta.filePath, "utf-8");
                if (raw.trim()) {
                  const parsed = JSON.parse(raw);
                  let rawMsgs: any[] = [];
                  if (parsed && typeof parsed === "object" && Array.isArray(parsed.messages)) {
                    rawMsgs = parsed.messages;
                  } else if (Array.isArray(parsed)) {
                    rawMsgs = parsed;
                  }
                  const fromFile = rawMsgs
                    .filter(m => m.role === "user" || m.role === "assistant")
                    .map(m => ({
                      role: m.role,
                      content: typeof m.content === "string" ? m.content : String(m.content || ""),
                    }));
                  if (fromFile.length > 0) {
                    sessionMsgs = fromFile;
                  }
                }
              } catch {}
            }
            if (!sessionMsgs) {
              try {
                const dbResult = loadSessionFromDb(sessionMeta?.id || sid);
                if (dbResult.session && dbResult.messages.length > 0) {
                  sessionMsgs = dbResult.messages
                    .filter(m => m.role === "user" || m.role === "assistant")
                    .map(m => ({
                      role: m.role,
                      content: typeof m.content === "string" ? m.content : String(m.content || ""),
                    }));
                }
              } catch {}
            }
            if (!sessionMsgs) {
              sessionMsgs = await client.getConversationMessages(sid);
            }
            sessionMessagesMap.set(sid, sessionMsgs);
          }

          // Show context around each matched message (up to 3 matches per session)
          const shownMatches = msgs.slice(0, 3);
          for (const matchMsg of shownMatches) {
            const matchIdx = sessionMsgs.findIndex(
              m => m.content.trim() === matchMsg.content.trim() && m.role === matchMsg.role
            );
            if (matchIdx !== -1) {
              const start = Math.max(0, matchIdx - 1);
              const end = Math.min(sessionMsgs.length - 1, matchIdx + 1);
              for (let i = start; i <= end; i++) {
                const m = sessionMsgs[i];
                const marker = i === matchIdx ? "→" : " ";
                const roleStr = m.role.toUpperCase();
                const contentClean = m.content.replace(/\r?\n/g, " ");
                const preview = contentClean.length > 90 ? contentClean.slice(0, 87) + "..." : contentClean;
                lines.push(`     ${marker} [${roleStr}] ${preview}`);
              }
            } else {
              // Fallback to match message only
              const roleStr = matchMsg.role.toUpperCase();
              const contentClean = matchMsg.content.replace(/\r?\n/g, " ");
              const preview = contentClean.length > 90 ? contentClean.slice(0, 87) + "..." : contentClean;
              lines.push(`      → [${roleStr}] ${preview}`);
            }
          }
          lines.push("----------------------------------------------------------------------");
        }

        if (lines.length > 3) {
          const finalResult = lines.join("\n").trim();
          const config = getConfig();
          const cacheKey = `${query}:${isMulti}:${crossSession}:${effectiveWorkspaceDir}:${config.model || ""}:${config.provider || ""}`;
          semanticSearchCache.set(cacheKey, { sig: "rmemory", result: finalResult });
          return finalResult;
        }
      }
    } catch (err: any) {
      if (onDebug) {
        onDebug(`[DEBUG] RMemory semantic search failed: ${err.message}. Falling back to hybrid search.`);
      }
    }
  }

  const sessions = listHistorySessions(isMulti, crossSession, effectiveWorkspaceDir);
  if (onDebug) {
    onDebug(`[DEBUG] Found ${sessions.length} total history sessions.`);
  }
  if (sessions.length === 0) {
    return crossSession
      ? "No conversation history sessions found across any sessions."
      : "No conversation history sessions found in the workspace.";
  }

  const config = getConfig();

  // Generate cache signature from sessions paths and modification times
  const sig = sessions
    .map((s) => `${s.filePath}:${s.lastModified.getTime()}`)
    .join("|");
  const cacheKey = `${query}:${isMulti}:${crossSession}:${effectiveWorkspaceDir}:${config.model || ""}:${config.provider || ""}`;
  const cachedEntry = semanticSearchCache.get(cacheKey);
  if (cachedEntry && cachedEntry.sig === sig) {
    if (onDebug) {
      onDebug(`[DEBUG] Cache hit for query: "${query}". Returning cached results.`);
    }
    return cachedEntry.result;
  }

  const scoredSessions: Array<{
    session: any;
    messages: any[];
    dialogueText: string;
    score: number;
  }> = [];

  const getWordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;

  const sessionsData: Array<{
    session: any;
    messages: any[];
    dialogueText: string;
    wordCount: number;
  }> = [];

  const promises = sessions.map(async (session) => {
    try {
      const mtimeMs = session.lastModified.getTime();
      const cached = historySearchCache.get(session.filePath);

      let messages: any[];
      let dialogueText: string;

      if (cached && cached.mtimeMs === mtimeMs) {
        messages = cached.messages;
        dialogueText = cached.dialogueText;
      } else {
        let parsedMessages: any[] | null = null;
        try {
          const raw = await fs.promises.readFile(session.filePath, "utf-8");
          if (raw.trim()) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && Array.isArray(parsed.messages)) {
              parsedMessages = parsed.messages;
            } else if (Array.isArray(parsed)) {
              parsedMessages = parsed;
            }
          }
        } catch {
          parsedMessages = null;
        }

        if (parsedMessages) {
          messages = parsedMessages;
        } else {
          // Session JSON files are 0-byte placeholders; SQLite is the
          // transcript source of truth, so fall back to the DB record.
          const sessionId = session.id || path.basename(session.filePath, ".json");
          const dbResult = loadSessionFromDb(sessionId);
          if (!dbResult.session || dbResult.messages.length === 0) {
            return;
          }
          messages = dbResult.messages.map((m) => ({
            role: m.role,
            content: typeof m.content === "string" ? m.content : String(m.content || ""),
          }));
        }

        dialogueText = cleanTranscriptForLLM(messages);

        // Cache it, saving only role and content of messages to keep memory low
        cacheHistorySearchEntry(session.filePath, {
          mtimeMs,
          messages: messages.map((m) => ({
            role: m.role,
            content: typeof m.content === "string" ? m.content : String(m.content || ""),
          })),
          dialogueText,
        });
      }

      sessionsData.push({
        session,
        messages,
        dialogueText,
        wordCount: getWordCount(dialogueText),
      });
    } catch {
      // Ignore corrupted or missing files
    }
  });

  await Promise.all(promises);

  // Tokenize query
  const queryTerms = query.toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .split(/\s+/)
    .filter((k) => k.length > 1 && !stopWords.has(k));

  const finalQueryTerms = queryTerms.length > 0 ? queryTerms : query.toLowerCase().split(/\s+/).filter(Boolean);

  if (onDebug) {
    onDebug(`[DEBUG] Tokenized query terms: ${JSON.stringify(finalQueryTerms)}`);
  }

  // Calculate Document Frequency
  const numDocs = sessionsData.length;
  const docFreqs: Record<string, number> = {};
  for (const term of finalQueryTerms) {
    let freq = 0;
    for (const data of sessionsData) {
      if (data.dialogueText.toLowerCase().includes(term)) {
        freq++;
      } else {
        const t = data.dialogueText.toLowerCase();
        let lastIdx = -1;
        let possibleMatch = true;
        for (let j = 0; j < term.length; j++) {
          const idx = t.indexOf(term[j], lastIdx + 1);
          if (idx === -1) {
            possibleMatch = false;
            break;
          }
          lastIdx = idx;
        }
        if (possibleMatch) {
          freq++;
        }
      }
    }
    docFreqs[term] = freq;
  }

  // Calculate average document length
  const totalLength = sessionsData.reduce((sum, d) => sum + d.wordCount, 0);
  const avgDocLength = numDocs > 0 ? totalLength / numDocs : 1;

  // Calculate Hybrid Okapi BM25 scores
  for (const data of sessionsData) {
    const score = computeBm25FuzzyScore(data.dialogueText, finalQueryTerms, docFreqs, numDocs, data.wordCount, avgDocLength);
    if (score > 0) {
      scoredSessions.push({
        ...data,
        score,
      });
    }
  }

  // Sort: highest score first, then most recently modified first
  scoredSessions.sort(
    (a, b) =>
      b.score - a.score ||
      b.session.lastModified.getTime() - a.session.lastModified.getTime()
  );

  if (onDebug) {
    onDebug(`[DEBUG] Scored ${scoredSessions.length} session(s) using hybrid BM25 + Fuzzy:`);
    for (const item of scoredSessions.slice(0, 5)) {
      const formattedScore = Math.round(item.score * 10) / 10;
      onDebug(`  - 📁 ${item.session.displayName} (Score: ${formattedScore}, last modified: ${item.session.lastModified.toISOString()})`);
    }
  }

  // Generate hybrid result text directly (No LLM summarizes, we show contextual matching turns)
  const generateHybridResultText = () => {
    if (scoredSessions.length === 0) {
      return `No matches found for query: "${query}"`;
    }

    const lines = [
      "----------------------------------------------------------------------",
      `[HYBRID SEMANTIC SEARCH] Found ${scoredSessions.length} matching session(s) for "${query}"`,
      "----------------------------------------------------------------------",
    ];
    for (const item of scoredSessions.slice(0, 5)) {
      const scoreFormatted = Math.round(item.score * 10) / 10;
      lines.push(`📁 ${item.session.displayName} (Score: ${scoreFormatted})`);
      const matchedTurns: string[] = [];
      for (const msg of item.messages) {
        if ((msg.role === "user" || msg.role === "assistant") && typeof msg.content === "string") {
          const contentLower = msg.content.toLowerCase();
          if (finalQueryTerms.some((word) => contentLower.includes(word))) {
            const cleaned = msg.content.replace(/\r?\n/g, " ");
            const truncated =
              cleaned.length > 120 ? cleaned.slice(0, 117) + "..." : cleaned;
            matchedTurns.push(`      [${msg.role.toUpperCase()}] ${truncated}`);
            if (matchedTurns.length >= 3) break;
          }
        }
      }
      if (matchedTurns.length > 0) {
        lines.push(matchedTurns.join("\n"));
      } else {
        const firstUser = item.messages.find(m => m.role === "user");
        if (firstUser) {
          const cleaned = firstUser.content.replace(/\r?\n/g, " ");
          const truncated = cleaned.length > 120 ? cleaned.slice(0, 117) + "..." : cleaned;
          lines.push(`      [USER] ${truncated}`);
        }
      }
      lines.push("----------------------------------------------------------------------");
    }
    return lines.join("\n").trim();
  };

  const finalResult = generateHybridResultText();
  semanticSearchCache.set(cacheKey, { sig, result: finalResult });
  return finalResult;
}

export async function syncAllHistoryToRMemory(): Promise<void> {
  if (!getSettings().enableRmemory) return;
  const { getRMemoryClient, getRMemoryProjectId, getRMemorySessionKey } = await import("./rmemoryUtil.js");
  const { getRootConfigDir } = await import("./config/paths.js");
  const { loadSessionFromDb } = await import("./storage/historySessions.js");;
  const { createHash } = await import("node:crypto");
  const { redactMemorySecrets } = await import("./memoryLifecycle.js");
  const rmemoryDir = path.join(getRootConfigDir(), "rmemory");
  fs.mkdirSync(rmemoryDir, { recursive: true });
  const registryPath = path.join(rmemoryDir, "synced_sessions.json");
  const lockPath = path.join(rmemoryDir, "history-sync.lock");

  // Independent CLI instances may start at the same time. Only one backfill
  // runs at once; the next startup can resume where the previous one stopped.
  let lockFd: number | undefined;
  try {
    lockFd = fs.openSync(lockPath, "wx", 0o600);
    fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  } catch (error: any) {
    if (error?.code !== "EEXIST") throw error;
    try {
      const owner = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number };
      if (typeof owner.pid === "number" && owner.pid > 0) {
        try { process.kill(owner.pid, 0); return; }
        catch (err: any) { if (err?.code !== "ESRCH") return; }
      } else { return; }
      fs.unlinkSync(lockPath);
      lockFd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    } catch {
      // A crashed process can leave an empty/malformed lock before writing PID.
      // Only recover an old abandoned lock; never reclaim a fresh unknown owner.
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs < 30 * 60 * 1000) return;
        fs.unlinkSync(lockPath);
        lockFd = fs.openSync(lockPath, "wx", 0o600);
        fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      } catch { return; }
    }
  }

  try {
    let registry: { version: number; sessions: Record<string, string>; cursors: Record<string, { count: number; prefixHash: string }> } =
      { version: 2, sessions: {}, cursors: {} };
    if (fs.existsSync(registryPath)) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(registryPath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
            (parsed as any).version === 2 && (parsed as any).sessions &&
            typeof (parsed as any).sessions === "object" && !Array.isArray((parsed as any).sessions)) {
          registry = { version: 2, sessions: (parsed as any).sessions,
            cursors: (parsed as any).cursors && typeof (parsed as any).cursors === "object" &&
              !Array.isArray((parsed as any).cursors) ? (parsed as any).cursors : {} };
        }
        // Legacy arrays only marked entire sessions; reindex with scoped IDs.
      } catch { console.warn("[RMemory] Registry unreadable; rechecking sessions idempotently."); }
    }
    const client = getRMemoryClient(5000);
    let importedSessions = 0;
    let unchangedSessions = 0;
    let unsafeScopeSessions = 0;
    let failedSessions = 0;
    const sessions = new Map([...listHistorySessions(false, true), ...listHistorySessions(true, true)]
      .map((session) => [session.id, session] as const));
    for (const session of sessions.values()) {
      try {
        const stored = loadSessionFromDb(session.id);
        if (!stored.session?.workingDirectory) {
          unsafeScopeSessions++;
          console.warn(`[RMemory] Skipping session ${session.id}: missing working directory; scope cannot be proven.`);
          continue;
        }
        const projectId = getRMemoryProjectId(stored.session.workingDirectory);
        const sessionId = getRMemorySessionKey(stored.session.filePath || session.filePath || null);
        const filtered = (stored.messages || [])
          .filter((m) => m.role === "user" || m.role === "assistant")
          .map((m) => {
            const content = typeof m.content === "string" ? m.content.trim() : String(m.content || "");
            return {
              role: m.role as "user" | "assistant",
              content: content || "[empty message]",
              timestamp: new Date(m.timestamp || 0).toISOString(),
            };
          });
        // Fingerprint contents, not just session ID or message count; edits
        // and newly appended messages must be imported on a later startup.
        const key = `${projectId}:${session.id}`;
        const fingerprint = createHash("sha256").update(JSON.stringify([sessionId, filtered])).digest("hex");
        if (registry.sessions[key] === fingerprint) { unchangedSessions++; continue; }
        const previousCursor = registry.cursors[key];
        const prefixHash = (items: typeof filtered) => createHash("sha256").update(JSON.stringify(items)).digest("hex");
        const appendedOnly = previousCursor && Number.isInteger(previousCursor.count) &&
          previousCursor.count >= 0 && previousCursor.count <= filtered.length &&
          previousCursor.prefixHash === prefixHash(filtered.slice(0, previousCursor.count));
        const toImport = appendedOnly ? filtered.slice(previousCursor.count) : filtered;
        // Historical edits are fully rechecked, while pure appends only send
        // the delta; deterministic message IDs make interrupted batches safe.
        if (toImport.length > 0) await client.addConversation({ session_id: sessionId, projectId, messages: toImport });
        registry.sessions[key] = fingerprint;
        registry.cursors[key] = { count: filtered.length, prefixHash: prefixHash(filtered) };
        const temp = `${registryPath}.${process.pid}.tmp`;
        fs.writeFileSync(temp, JSON.stringify(registry), { encoding: "utf8", mode: 0o600 });
        fs.renameSync(temp, registryPath);
        importedSessions++;
      } catch (error) {
        failedSessions++;
        console.warn(`[RMemory] History sync failed for ${session.id}: ${redactMemorySecrets(error instanceof Error ? error.message : String(error)).slice(0, 300)}`);
      }
    }
    console.info(`[RMemory] History backfill: imported=${importedSessions}, unchanged=${unchangedSessions}, unscoped=${unsafeScopeSessions}, errors=${failedSessions}`);
  } finally {
    if (lockFd !== undefined) {
      fs.closeSync(lockFd);
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
}
