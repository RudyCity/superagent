/**
 * Minimal Ink terminal for `superagent --attach`: renders chat from an
 * already-running Core over REST+SSE. This process imports only Ink/React
 * and the thin protocol core — no local agent, tools, MCP, or SQLite — so
 * extra terminals attach cheaply instead of each booting a full runtime.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Box, Text, render, useApp, useInput } from "ink";
import TextInput from "ink-text-input";
import {
  ThinCoreClient,
  reduceThinEvent,
  resolveAttachConfig,
  type ThinLine,
} from "./thinClientCore.js";

interface PendingPermission {
  permissionId: string;
  description: string;
  toolName: string;
  sessionId?: string;
}

interface PendingQuestion {
  questionId: string;
  question: string;
  options?: string[];
  sessionId?: string;
}

function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;
}

function linePrefix(line: ThinLine): string {
  switch (line.kind) {
    case "user": return "❯ ";
    case "tool": return "  ";
    case "system": return "• ";
    case "error": return "⚠ ";
    default: return "  ";
  }
}

function lineColor(line: ThinLine): string | undefined {
  switch (line.kind) {
    case "user": return "cyan";
    case "error": return "red";
    case "system": return "yellow";
    case "tool": return "gray";
    default: return undefined;
  }
}

export function ThinAttachApp({ client }: { client: ThinCoreClient }) {
  const { exit } = useApp();
  const [lines, setLines] = useState<ThinLine[]>([]);
  const [status, setStatus] = useState("connecting…");
  const [sessionId, setSessionId] = useState("");
  const [pendingPermission, setPendingPermission] = useState<PendingPermission | null>(null);
  const [pendingQuestion, setPendingQuestion] = useState<PendingQuestion | null>(null);
  const [rows, setRows] = useState(process.stdout.rows || 30);
  const [inputValue, setInputValue] = useState("");
  const sessionIdRef = useRef("");
  const subRef = useRef<{ close: () => void } | null>(null);
  const mountedRef = useRef(true);
  const streamingRef = useRef(false);

  const applyEvent = useCallback((raw: unknown) => {
    if (!mountedRef.current) return;
    const data = asRecord(raw);
    if (data?.type === "permission_required") {
      setPendingPermission({
        permissionId: String(data.permissionId || ""),
        description: String(data.description || "The agent needs permission to continue."),
        toolName: String(data.toolCall?.name || data.toolName || "tool"),
        sessionId: typeof data.sessionId === "string" ? data.sessionId : undefined,
      });
      return;
    }
    if (data?.type === "question_required") {
      setPendingQuestion({
        questionId: String(data.questionId || ""),
        question: String(data.question || "Question"),
        options: Array.isArray(data.options) && data.options.length ? data.options.map(String) : undefined,
        sessionId: typeof data.sessionId === "string" ? data.sessionId : undefined,
      });
      return;
    }
    if (data?.type === "chat_turn_status") {
      if (data.state === "running") setStatus("working…");
      else if (data.state === "queued") setStatus("queued…");
      else if (data.state === "completed" || data.state === "failed" || data.state === "cancelled" || data.state === "interrupted") setStatus("ready");
    }
    setLines((prev) => {
      const next = reduceThinEvent({ lines: prev, streaming: streamingRef.current }, raw);
      streamingRef.current = next.streaming;
      return next.lines;
    });
  }, []);

  const subscribe = useCallback((sid?: string) => {
    subRef.current?.close();
    subRef.current = client.subscribe(sid || undefined, applyEvent);
  }, [client, applyEvent]);

  useEffect(() => {
    mountedRef.current = true;
    subscribe();
    setStatus("ready — send a message to start a session on the Core");
    const onResize = () => setRows(process.stdout.rows || 30);
    process.stdout.on("resize", onResize);
    return () => {
      mountedRef.current = false;
      subRef.current?.close();
      process.stdout.off("resize", onResize);
    };
  }, [subscribe]);

  const resolvePermission = useCallback(async (approval: boolean | "session") => {
    const pending = pendingPermission;
    setPendingPermission(null);
    if (!pending?.permissionId) return;
    try {
      await client.approve(pending.permissionId, approval, pending.sessionId || sessionIdRef.current || undefined);
    } catch (err: any) {
      setLines((prev) => [...prev, { kind: "error", text: `Permission response failed: ${err?.message || String(err)}` }]);
    }
  }, [client, pendingPermission]);

  const resolveQuestion = useCallback(async (answer: unknown) => {
    const pending = pendingQuestion;
    setPendingQuestion(null);
    if (!pending?.questionId) return;
    try {
      await client.answer(pending.questionId, answer, pending.sessionId || sessionIdRef.current || undefined);
    } catch (err: any) {
      setLines((prev) => [...prev, { kind: "error", text: `Answer failed: ${err?.message || String(err)}` }]);
    }
  }, [client, pendingQuestion]);

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      subRef.current?.close();
      exit();
      return;
    }
    if (pendingPermission) {
      const k = input.toLowerCase();
      if (k === "y") void resolvePermission(true);
      else if (k === "n") void resolvePermission(false);
      else if (k === "s") void resolvePermission("session");
      return;
    }
    if (pendingQuestion?.options?.length && /^[1-9]$/.test(input)) {
      const option = pendingQuestion.options[Number(input) - 1];
      if (option !== undefined) void resolveQuestion(option);
    }
  });

  const handleSubmit = useCallback(async (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (pendingQuestion && !pendingQuestion.options?.length) {
      void resolveQuestion(trimmed);
      return;
    }
    streamingRef.current = false;
    setLines((prev) => [...prev.slice(-999), { kind: "user", text: trimmed }]);
    setStatus("working…");
    try {
      const result = await client.sendChat(trimmed, sessionIdRef.current || undefined);
      if (result.sessionId && result.sessionId !== sessionIdRef.current) {
        sessionIdRef.current = result.sessionId;
        setSessionId(result.sessionId);
        subscribe(result.sessionId);
      }
    } catch (err: any) {
      setStatus("ready");
      setLines((prev) => [...prev, { kind: "error", text: err?.message || String(err) }]);
    }
  }, [client, pendingQuestion, resolveQuestion, subscribe]);

  const visible = lines.slice(-Math.max(5, rows - 8));

  return (
    <Box flexDirection="column">
      <Text dimColor>
        superagent attach · {client.config.baseUrl} · session {sessionId || "(new on first message)"} · {status}
      </Text>
      {visible.map((line, i) => (
        <Text key={i} color={lineColor(line)}>
          {linePrefix(line)}{line.text}
        </Text>
      ))}
      {pendingPermission && (
        <Box borderStyle="round" borderColor="yellow" paddingX={1}>
          <Text>
            PERMISSION {pendingPermission.toolName}: {pendingPermission.description}{" "}
            <Text color="green">[y]es</Text> <Text color="red">[n]o</Text> [s]ession
          </Text>
        </Box>
      )}
      {pendingQuestion && (
        <Box borderStyle="round" borderColor="cyan" paddingX={1} flexDirection="column">
          <Text>{pendingQuestion.question}</Text>
          {pendingQuestion.options?.map((option, i) => (
            <Text key={i}>  [{i + 1}] {option}</Text>
          ))}
          {!pendingQuestion.options?.length && <Text dimColor>Type your answer and press Enter</Text>}
        </Box>
      )}
      {!pendingPermission && (
        <Box>
          <Text color="cyan">❯ </Text>
          <TextInput
            value={inputValue}
            onChange={setInputValue}
            onSubmit={(value) => { setInputValue(""); void handleSubmit(value); }}
          />
        </Box>
      )}
    </Box>
  );
}

export async function runThinClient(args: string[]): Promise<number> {
  const config = resolveAttachConfig(args);
  const client = new ThinCoreClient(config);
  if (!(await client.ping())) {
    process.stderr.write(
      `Cannot reach a SuperAgent Core at ${config.baseUrl}.\n` +
      `Start one first, e.g.: superagent --server ${config.port}\n` +
      `Then re-run: superagent --attach ${config.port}\n`
    );
    return 1;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write("--attach needs an interactive terminal (TTY stdin/stdout); pipe output is not supported.\n");
    return 1;
  }
  if (!config.token) {
    process.stderr.write(
      `Warning: no auth token found for port ${config.port} (looked in ~/.superagent-r/server-info*.json). ` +
      `Requests may be rejected; pass --attach-token <token> if the Core requires one.\n`
    );
  }
  const app = render(<ThinAttachApp client={client} />, { exitOnCtrlC: false });
  await app.waitUntilExit();
  return 0;
}
