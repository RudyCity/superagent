/**
 * `vision_to_code` — screenshot to text for models without image input.
 *
 * The heavy lifting is local and offline: UI-DETR-1 for element boxes, pinned
 * PP-OCRv6 for visible copy, Pillow for palette sampling. The tool returns a
 * compact spec (sections, rows, geometry, colours, copy) plus a React +
 * Tailwind scaffold, so the caller can write and refine code from text alone.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { Tool } from "./types.js";
import type { VisionToCodeResult } from "../vision/toCode/index.js";
import type { ThemeTokens } from "../vision/toCode/theme.js";

type ToCodeModule = typeof import("../vision/toCode/index.js");
type AnalyzeModule = typeof import("../vision/toCode/analyze.js");
let _toCodeModule: ToCodeModule | null = null;
let _analyzeModule: AnalyzeModule | null = null;
async function loadToCodeModule(): Promise<ToCodeModule> {
  if (!_toCodeModule) _toCodeModule = await import("../vision/toCode/index.js");
  return _toCodeModule;
}
async function loadAnalyzeModule(): Promise<AnalyzeModule> {
  if (!_analyzeModule) _analyzeModule = await import("../vision/toCode/analyze.js");
  return _analyzeModule;
}

const MAX_REPORT_CHARS = 60_000;

/** Scoped custom-property overrides for one theme variant. */
function themeOverrides(tokens: ThemeTokens, selector: string): string {
  const { colors, radius, spacing, font } = tokens;
  return [
    `${selector} {`,
    `  --color-background:${colors.background};`,
    `  --color-surface:${colors.surface};`,
    `  --color-surface-alt:${colors.surfaceAlt};`,
    `  --color-border:${colors.border};`,
    `  --color-text:${colors.text};`,
    `  --color-muted:${colors.muted};`,
    `  --color-accent:${colors.accent};`,
    `  --color-accent-ink:${colors.accentInk};`,
    `  --radius-sm:${radius.sm}px;`,
    `  --radius-md:${radius.md}px;`,
    `  --radius-lg:${radius.lg}px;`,
    `  --spacing-xs:${spacing.xs}px;`,
    `  --spacing-sm:${spacing.sm}px;`,
    `  --spacing-md:${spacing.md}px;`,
    `  --spacing-lg:${spacing.lg}px;`,
    `  --spacing-xl:${spacing.xl}px;`,
    `  --text-body:${font.body}px;`,
    `  --text-heading:${font.heading}px;`,
    `  --text-caption:${font.caption}px;`,
    "}",
  ].join("\n");
}

/** Asset indexes the scaffold actually references, e.g. `./assets/asset-7.png`. */
function usedAssetIndexes(scaffold: string): Set<number> {
  const used = new Set<number>();
  for (const match of scaffold.matchAll(/asset-(\d+)\.png/g)) used.add(Number(match[1]));
  return used;
}

/** `theme.css`: the primary token block plus one override block per screenshot variant. */
function buildThemeFile(result: VisionToCodeResult): string {
  const parts = ['/* vision_to_code tokens: drop into a Tailwind v4 entry stylesheet. */', result.themeCss.trimEnd()];
  for (const variant of result.variants) {
    parts.push("", `/* variant: ${variant.name} (${variant.width}×${variant.height}) */`, themeOverrides(variant.theme, variant.selector));
  }
  return `${parts.join("\n")}\n`;
}

function describeFailure(error: any, ErrorClass?: any): string {
  const code = ErrorClass && error instanceof ErrorClass ? error.code : (error?.name === "VisionToCodeError" && typeof error?.code === "string" ? error.code : "vision_to_code_failed");
  const message = String(error?.message || error).slice(0, 600);
  return [
    `VISION_TO_CODE_FAILED [${code}]: ${message}`,
    "",
    "Local prerequisites:",
    "- UI detection: `bun scripts/setup-vision-venv.ts --download-model` (one-time ~510 MB) or `python scripts/vision_server.py 8095`.",
    "- Text recognition: pinned PP-OCRv6 under `~/.superagent-r/models/pdf-ocr-v6` with the `pdf-ocr-rapid` venv.",
    "- Never retry in a loop; if a prerequisite is missing, report it to the user instead of downloading silently.",
  ].join("\n");
}

export const visionToCodeTool: Tool = {
  name: "vision_to_code",
  description:
    "Turn one rendered-UI screenshot into text a non-vision model can code from: a measured UI brief, named design tokens, an accessibility audit and a React+Tailwind scaffold. Local and offline (UI-DETR-1 boxes + pinned PP-OCRv6 text). " +
    "Use when the user attaches a screenshot, mockup, wireframe or design image and asks for a component, page or CSS. Do not use it for photos of screens (ask for an export), for image compression/conversion (use media tools), or when the user already has HTML/Figma source. " +
    "Read-only by default; pass outputPath (inside the workspace) to also write GeneratedScreen.tsx, ui-spec.md, theme.css and assets/. Reply is evidence, not truth: token classes need theme.css, audit errors must be fixed, and copy/radii/spacing are pixel estimates. Render and compare before claiming fidelity; never call it twice for the same image set and never claim pixel-perfect output.",
  parameters: {
    type: "object",
    properties: {
      imagePath: {
        type: "string",
        description:
          "Rendered-UI screenshot (png, jpg/jpeg, webp, bmp). Relative paths resolve against the workspace; symlinks are rejected.",
      },
      outputPath: {
        type: "string",
        description:
          "Optional .tsx path inside the workspace. Writes the scaffold plus ui-spec.md (brief+audit), theme.css and assets/ next to it. Omit for a read-only text reply.",
      },
      threshold: {
        type: "number",
        minimum: 0.1,
        maximum: 0.9,
        description: "UI-DETR-1 confidence threshold, default 0.3. Raise it to drop noisy detections; lower it when controls are missed.",
      },
      skipOcr: {
        type: "boolean",
        description: "Skip text recognition when only colour, layout and geometry matter (faster, no copy).",
      },
      imagePaths: {
        type: "array",
        items: { type: "string" },
        description:
          "Up to 3 extra screenshots of the same UI (light/dark, desktop/mobile). The first image stays the layout source; extras only add [data-theme] token variants.",
      },
    },
    required: ["imagePath"],
  },
  execute: async (args: Record<string, unknown>, cwd: string, signal?: AbortSignal): Promise<string> => {
    const [{ imageToCode }, { VisionToCodeError }] = await Promise.all([loadToCodeModule(), loadAnalyzeModule()]);
    const imagePath = typeof args.imagePath === "string" ? args.imagePath.trim() : "";
    if (!imagePath) {
      return describeFailure(new VisionToCodeError("invalid_input", "imagePath is required."), VisionToCodeError);
    }
    try {
      // Resolve the output target first: a written scaffold may also own a
      // sibling assets directory, and the analyzer writes crops straight there.
      let target: string | null = null;
      let assetsDir: string | null = null;
      if (typeof args.outputPath === "string" && args.outputPath.trim()) {
        target = path.resolve(cwd, args.outputPath.trim());
        const relative = path.relative(cwd, target);
        if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
          throw new VisionToCodeError("invalid_output_path", "outputPath must stay inside the workspace directory.");
        }
        assetsDir = path.join(path.dirname(target), "assets");
        await fs.mkdir(assetsDir, { recursive: true });
      }

      const result = await imageToCode(
        imagePath,
        cwd,
        {
          threshold: typeof args.threshold === "number" ? args.threshold : undefined,
          skipOcr: args.skipOcr === true,
          ...(Array.isArray(args.imagePaths)
            ? { imagePaths: args.imagePaths.filter((value): value is string => typeof value === "string").slice(0, 3) }
            : {}),
          ...(assetsDir ? { assetDir: assetsDir, assetBaseDir: path.dirname(target!) } : {}),
        },
        signal,
      );

      let written: string | null = null;
      let themeFile: string | null = null;
      let specFile: string | null = null;
      if (target) {
        // A pre-existing symlink inside the workspace could redirect the write.
        const existing = await fs.lstat(target).catch(() => null);
        if (existing?.isSymbolicLink()) {
          throw new VisionToCodeError("invalid_output_path", "outputPath must not be a symbolic link.");
        }
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, result.scaffold, "utf8");
        written = target;
        const outDir = path.dirname(target);
        themeFile = path.join(outDir, "theme.css");
        specFile = path.join(outDir, "ui-spec.md");
        await fs.writeFile(themeFile, buildThemeFile(result), "utf8");
        await fs.writeFile(
          specFile,
          `# UI spec — ${result.source}\n\n${result.brief}\n\n${result.auditMarkdown}\n`,
          "utf8",
        );
      }

      const { spec, evidence, theme } = result;
      // The analyzer crops every plausible bitmap; keep only the crops the
      // scaffold actually renders and remove the rejected candidates.
      const usedAssets = usedAssetIndexes(result.scaffold);
      const assets = (evidence.assets ?? []).filter((asset) => usedAssets.has(asset.index));
      if (target) {
        for (const asset of evidence.assets ?? []) {
          if (!usedAssets.has(asset.index)) await fs.rm(asset.path, { force: true }).catch(() => undefined);
        }
        if (!assets.length && assetsDir) await fs.rmdir(assetsDir).catch(() => undefined);
      }

      const section = (title: string, body: string, max: number): string => {
        const trimmed = body.length > max ? `${body.slice(0, max)}\n… truncated` : body;
        return `## ${title}\n${trimmed}`;
      };
      const scaffoldBlock = result.scaffold.length > 30_000
        ? ["```tsx", result.scaffold.slice(0, 30_000), "… truncated", "```"].join("\n")
        : ["```tsx", result.scaffold, "```"].join("\n");
      const variants = result.variants.length
        ? `variants: ${result.variants.map((variant) => `${variant.name} (${variant.background})`).join(" · ")}`
        : "";
      const header = [
        `VISION_TO_CODE — ${result.source} (${spec.image.width}×${spec.image.height})`,
        `engines: detection=${evidence.detectionEngine} · text=${evidence.ocrEngine} · atoms=${spec.stats.atoms} · rows=${spec.stats.rows} · sections=${spec.stats.sections}`,
        `palette: bg ${spec.image.background} · surface ${theme.colors.surface} · accent ${theme.colors.accent} · text ${theme.colors.text} · muted ${theme.colors.muted}`,
        `tokens: radius ${theme.radius.sm}/${theme.radius.md}/${theme.radius.lg} · spacing ${theme.spacing.xs}/${theme.spacing.sm}/${theme.spacing.md}/${theme.spacing.lg} · font ${theme.font.caption}/${theme.font.body}/${theme.font.heading}`,
        `warnings: ${spec.warnings.length ? spec.warnings.join(" | ") : "none"}`,
        written ? `scaffold written to: ${written}` : "",
        themeFile ? `theme written to: ${themeFile}` : "",
        specFile ? `spec + audit written to: ${specFile}` : "",
        assets.length ? `assets written: ${assets.length} PNG under ${path.dirname(assets[0].path)}` : "",
        variants,
      ].filter(Boolean);

      const report = [
        ...header,
        "",
        section("UI SPEC", result.brief, 14_000),
        "",
        section("DESIGN TOKENS (Tailwind v4 @theme)", buildThemeFile(result), 6_000),
        "",
        section("ACCESSIBILITY AUDIT", result.auditMarkdown, 6_000),
        "",
        `## REACT + TAILWIND SCAFFOLD\n${scaffoldBlock}`,
        "",
        "## NEXT",
        "- Replace placeholder copy only where OCR was ambiguous; keep measured type sizes and spacing.",
        "- Keep the generated theme.css next to the component and fix any audit errors it reports before shipping.",
        "- Read the scaffold file (if written) and adjust shadows, hover states and breakpoints with the user.",
        "- Verify the rendered page against the screenshot before claiming parity.",
      ].join("\n");
      return report.length > MAX_REPORT_CHARS ? report.slice(0, MAX_REPORT_CHARS) + "\n… truncated" : report;
    } catch (error: any) {
      return describeFailure(error, VisionToCodeError);
    }
  },
};
