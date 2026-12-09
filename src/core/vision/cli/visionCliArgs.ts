/**
 * Pure argv parsing for `superagent vision-to-code`.
 *
 * Kept free of filesystem and process access so the CLI contract can be unit
 * tested without starting the local vision stack.
 */
import path from "node:path";

export interface VisionCliRequest {
  imagePath: string;
  /** Absolute directory that must stay inside the current working directory. */
  outDir?: string;
  threshold?: number;
  skipOcr: boolean;
  json: boolean;
}

export type VisionCliErrorCode =
  | "missing_image"
  | "invalid_threshold"
  | "missing_option_value"
  | "out_outside_workspace"
  | "unknown_option"
  | "unexpected_argument";

export interface VisionCliParseError {
  code: VisionCliErrorCode;
  message: string;
}

export type VisionCliParseResult =
  | { ok: true; request: VisionCliRequest }
  | { ok: false; error: VisionCliParseError };

export const VISION_CLI_USAGE = [
  "Usage: superagent vision-to-code <imagePath> [--out <dir>] [--threshold <n>] [--skip-ocr] [--json]",
  "",
  "  <imagePath>        png/jpg/jpeg/webp/bmp screenshot to convert.",
  "  --out <dir>        Write GeneratedScreen.tsx, ui-spec.md and theme.css inside the current working directory.",
  "  --threshold <n>    UI-DETR-1 confidence threshold, 0.1-0.9 (default 0.3).",
  "  --skip-ocr         Skip text recognition for a faster colour-and-layout pass.",
  "  --json             Print one JSON object instead of headed text.",
].join("\n");

/** Resolve `raw` against `cwd`, rejecting absolute or relative escapes. */
export function resolveInsideWorkspace(raw: string, cwd: string): string | null {
  const root = path.resolve(cwd);
  const resolved = path.resolve(root, raw);
  const relative = path.relative(root, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return resolved;
}

function error(code: VisionCliErrorCode, message: string): VisionCliParseResult {
  return { ok: false, error: { code, message } };
}

function optionValue(argv: string[], index: number, name: string):
  | { ok: true; value: string; next: number }
  | { ok: false; error: VisionCliParseError } {
  const inline = argv[index].slice(name.length + 1);
  if (argv[index].startsWith(name + "=")) return { ok: true, value: inline, next: index };
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("-")) {
    return { ok: false, error: { code: "missing_option_value", message: `${name} requires a value.` } };
  }
  return { ok: true, value, next: index + 1 };
}

export function parseVisionCliArgs(argv: string[], cwd: string): VisionCliParseResult {
  let imagePath: string | undefined;
  let outDir: string | undefined;
  let threshold: number | undefined;
  let skipOcr = false;
  let json = false;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--skip-ocr") {
      skipOcr = true;
      continue;
    }
    if (arg === "--out" || arg.startsWith("--out=")) {
      const read = optionValue(argv, index, "--out");
      if (!read.ok) return { ok: false, error: read.error };
      index = read.next;
      if (!read.value.trim()) return error("out_outside_workspace", "--out requires a non-empty directory.");
      const resolved = resolveInsideWorkspace(read.value.trim(), cwd);
      if (!resolved) {
        return error("out_outside_workspace", `--out must stay inside the current working directory: ${read.value}`);
      }
      outDir = resolved;
      continue;
    }
    if (arg === "--threshold" || arg.startsWith("--threshold=")) {
      const read = optionValue(argv, index, "--threshold");
      if (!read.ok) return { ok: false, error: read.error };
      index = read.next;
      const numeric = Number(read.value);
      if (!read.value.trim() || !Number.isFinite(numeric) || numeric < 0.1 || numeric > 0.9) {
        return error("invalid_threshold", `--threshold must be a number between 0.1 and 0.9, received: ${read.value}`);
      }
      threshold = numeric;
      continue;
    }
    if (arg.startsWith("-")) return error("unknown_option", `Unknown option: ${arg}`);
    if (imagePath !== undefined) return error("unexpected_argument", `Unexpected extra argument: ${arg}`);
    imagePath = arg;
  }

  if (!imagePath || !imagePath.trim()) return error("missing_image", "An image path is required.");
  return { ok: true, request: { imagePath: imagePath.trim(), outDir, threshold, skipOcr, json } };
}
