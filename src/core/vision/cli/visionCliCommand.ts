/**
 * `superagent vision-to-code` CLI handler.
 *
 * Text-first developer entry point for the same offline pipeline the
 * `vision_to_code` chat tool and `superagent_vision_to_code` MCP tool use:
 * one local screenshot in, the measured UI brief plus a React/Tailwind
 * scaffold out. Argument parsing lives in visionCliArgs.ts; this module only
 * orchestrates I/O, so it stays testable by injecting `imageToCode` and streams.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { imageToCode, VisionToCodeError, type VisionToCodeResult } from "../toCode/index.js";
import { deriveTheme, renderTailwindTheme } from "../toCode/theme.js";
import { parseVisionCliArgs, VISION_CLI_USAGE } from "./visionCliArgs.js";

export interface VisionCliDependencies {
  /** Injected in tests so the JSON/out contract can be verified without the vision stack. */
  imageToCode?: typeof imageToCode;
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  writeFile?: (filePath: string, content: string) => Promise<void>;
  mkdir?: (dir: string) => Promise<void>;
}

const GENERATED_FILES = ["GeneratedScreen.tsx", "ui-spec.md", "theme.css"] as const;

function failureText(code: string, message: string): string {
  return [
    `VISION_TO_CODE_FAILED [${code}]: ${message}`,
    "",
    "Local prerequisites:",
    "- UI detection: `bun scripts/setup-vision-venv.ts --download-model` or a running `python scripts/vision_server.py 8095`.",
    "- Text recognition: pinned PP-OCRv6 in `~/.superagent-r/venvs/pdf-ocr-rapid`.",
  ].join("\n");
}

function buildJsonPayload(result: VisionToCodeResult, themeCss: string): Record<string, unknown> {
  const { spec } = result;
  return {
    ok: true,
    source: result.source,
    sections: spec.stats.sections,
    atoms: spec.stats.atoms,
    brief: result.brief,
    audit: result.auditMarkdown,
    auditFindings: result.audit.length,
    scaffold: result.scaffold,
    theme: themeCss,
    tokens: result.theme,
    variants: result.variants.map((variant) => ({ name: variant.name, selector: variant.selector, theme: variant.theme })),
    warnings: spec.warnings.slice(0, 12),
  };
}

export async function handleVisionToCodeCliCommand(
  argv: string[],
  deps: VisionCliDependencies = {},
): Promise<number> {
  const cwd = path.resolve(deps.cwd ?? process.cwd());
  const write = deps.stdout ?? ((text: string) => { process.stdout.write(text + "\n"); });
  const writeError = deps.stderr ?? ((text: string) => { process.stderr.write(text + "\n"); });
  const writeFile = deps.writeFile ?? ((filePath: string, content: string) => fs.writeFile(filePath, content, "utf8"));
  const mkdir = deps.mkdir ?? ((dir: string) => fs.mkdir(dir, { recursive: true }).then(() => undefined));

  const parsed = parseVisionCliArgs(argv, cwd);
  if (!parsed.ok) {
    if (argv.includes("--json")) {
      write(JSON.stringify({ ok: false, error: { code: parsed.error.code, message: parsed.error.message } }));
    } else {
      writeError(VISION_CLI_USAGE);
      writeError(`VISION_TO_CODE_FAILED [${parsed.error.code}]: ${parsed.error.message}`);
    }
    return 1;
  }
  const request = parsed.request;

  let result: VisionToCodeResult;
  try {
    result = await (deps.imageToCode ?? imageToCode)(request.imagePath, cwd, {
      threshold: request.threshold,
      skipOcr: request.skipOcr,
    });
  } catch (error) {
    const code = error instanceof VisionToCodeError ? error.code : "vision_to_code_failed";
    const message = String((error as Error)?.message ?? error).slice(0, 600);
    if (request.json) write(JSON.stringify({ ok: false, error: { code, message } }));
    else writeError(failureText(code, message));
    return 1;
  }

  const { spec } = result;
  const themeCss = renderTailwindTheme(deriveTheme(spec));
  const written: string[] = [];
  if (request.outDir) {
    try {
      await mkdir(request.outDir);
      const payloads: Array<[string, string]> = [
        [GENERATED_FILES[0], result.scaffold],
        [GENERATED_FILES[1], `# UI spec — ${result.source}\n\n${result.brief}\n\n${result.auditMarkdown}\n`],
        [GENERATED_FILES[2], themeCss],
      ];
      for (const [name, content] of payloads) {
        const target = path.join(request.outDir, name);
        await writeFile(target, content);
        written.push(target);
      }
    } catch (error) {
      const message = `Cannot write --out files: ${String((error as Error)?.message ?? error)}`.slice(0, 600);
      if (request.json) write(JSON.stringify({ ok: false, error: { code: "output_write_failed", message } }));
      else writeError(`VISION_TO_CODE_FAILED [output_write_failed]: ${message}`);
      return 1;
    }
  }

  if (request.json) {
    const payload = buildJsonPayload(result, themeCss);
    if (written.length) payload.written = written;
    write(JSON.stringify(payload, null, 2));
    return 0;
  }

  const lines = [
    `VISION_TO_CODE — ${result.source} (${spec.image.width}×${spec.image.height})`,
    `sections ${spec.stats.sections} · rows ${spec.stats.rows} · atoms ${spec.stats.atoms}` +
      ` · detection ${result.evidence.detectionEngine} · text ${result.evidence.ocrEngine}`,
    `warnings: ${spec.warnings.length ? spec.warnings.slice(0, 6).join(" | ") : "none"}`,
    "",
    "## UI BRIEF",
    result.brief,
    "",
    "## ACCESSIBILITY AUDIT",
    result.auditMarkdown,
    "",
    "## DESIGN TOKENS",
    themeCss.trimEnd(),
    "",
    "## REACT + TAILWIND SCAFFOLD",
    result.scaffold,
  ];
  if (written.length) lines.push("", "## WRITTEN", ...written.map((filePath) => `- ${filePath}`));
  write(lines.join("\n"));
  return 0;
}
