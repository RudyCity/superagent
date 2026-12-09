/** Public entry points for the vision-to-code pipeline. */
import { analyzeImage } from "./analyze.js";
import { auditSpec, renderAuditMarkdown, type AuditFinding } from "./audit.js";
import { renderUiBrief } from "./brief.js";
import { renderReactScaffold } from "./scaffold.js";
import { buildUiSpec } from "./spec.js";
import { deriveTheme, renderTailwindTheme, themeClassName, type ThemeTokens } from "./theme.js";
import type { ImageEvidence, PaletteEntry, UiSpec, VisionToCodeOptions } from "./types.js";

export { analyzeImage, VisionToCodeError } from "./analyze.js";
export { buildUiSpec } from "./spec.js";
export { renderUiBrief } from "./brief.js";
export { renderReactScaffold } from "./scaffold.js";
export { deriveTheme, renderTailwindTheme, themeClassName } from "./theme.js";
export type { ThemeTokens } from "./theme.js";
export { auditSpec, renderAuditMarkdown, contrastRatio } from "./audit.js";
export type { AuditFinding } from "./audit.js";
export type * from "./types.js";

/** A secondary screenshot (light/dark, desktop/mobile) used for theme variants. */
export interface ImageVariant {
  name: string;
  source: string;
  width: number;
  height: number;
  background: string;
  palette: PaletteEntry[];
  theme: ThemeTokens;
  /** CSS selector that scopes this variant's tokens, e.g. [data-theme="dark"]. */
  selector: string;
}

export interface VisionToCodeResult {
  source: string;
  evidence: ImageEvidence;
  spec: UiSpec;
  brief: string;
  scaffold: string;
  /** Named design tokens for the primary image. */
  theme: ThemeTokens;
  /** Tailwind v4 `@theme` block for the primary image. */
  themeCss: string;
  /** Contrast and touch-target findings for the primary spec. */
  audit: AuditFinding[];
  auditMarkdown: string;
  /** Additional screenshots analyzed for theme variants, bounded to three. */
  variants: ImageVariant[];
}

const MAX_VARIANTS = 3;

function baseName(value: string): string {
  return value.split(/[\\/]/).pop() || value;
}

/** Two screenshots can share a basename; keep selectors unique per variant. */
function freshSelector(name: string, index: number, used: Set<string>): string {
  const slug = name
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || `variant-${index + 1}`;
  let candidate = slug;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${slug}-${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return `[data-theme="${candidate}"]`;
}

/**
 * Resolve an image to a textual spec and a React/Tailwind scaffold. The model
 * never sees pixels: everything it needs is in `brief` and `scaffold`.
 *
 * Extra `options.imagePaths` screenshots are analyzed only for their theme
 * evidence; the first image stays the layout source.
 */
export async function imageToCode(
  imagePath: string,
  cwd: string,
  options: VisionToCodeOptions = {},
  signal?: AbortSignal,
): Promise<VisionToCodeResult> {
  const evidence = await analyzeImage(imagePath, cwd, options, signal);
  const variants: ImageVariant[] = [];
  const usedSelectors = new Set<string>();
  for (const [index, variantPath] of (options.imagePaths ?? []).slice(0, MAX_VARIANTS).entries()) {
    if (signal?.aborted) break;
    try {
      const variantEvidence = await analyzeImage(variantPath, cwd, {
        threshold: options.threshold,
        skipOcr: options.skipOcr,
      }, signal);
      const variantSpec = buildUiSpec(variantEvidence);
      const name = baseName(variantPath);
      variants.push({
        name,
        source: variantPath,
        width: variantEvidence.width,
        height: variantEvidence.height,
        background: variantEvidence.background,
        palette: variantEvidence.palette,
        theme: deriveTheme(variantSpec),
        selector: freshSelector(name, index, usedSelectors),
      });
    } catch (error: any) {
      evidence.warnings.push(
        `variant-unavailable: ${baseName(variantPath)} — ${String(error?.message || error).slice(0, 160)}`,
      );
    }
  }

  const spec = buildUiSpec(evidence);
  const theme = deriveTheme(spec);
  const audit = auditSpec(spec);
  return {
    source: imagePath,
    evidence,
    spec,
    brief: renderUiBrief(spec, baseName(imagePath)),
    scaffold: renderReactScaffold(spec, baseName(imagePath), { theme }),
    theme,
    themeCss: renderTailwindTheme(theme),
    audit,
    auditMarkdown: renderAuditMarkdown(audit),
    variants,
  };
}
