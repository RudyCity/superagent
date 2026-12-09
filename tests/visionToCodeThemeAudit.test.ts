import { describe, expect, it } from "vitest";
import { deriveTheme, renderTailwindTheme, themeClassName } from "../src/core/vision/toCode/theme.js";
import { auditSpec, contrastRatio, renderAuditMarkdown } from "../src/core/vision/toCode/audit.js";
import type {
  AtomKind,
  Box,
  SectionRole,
  UiAtom,
  UiRow,
  UiSection,
  UiSpec,
  UiSurface,
} from "../src/core/vision/toCode/types.js";

function atom(
  kind: AtomKind,
  box: Box,
  text: string,
  bg: string,
  fg: string,
  fontSize: number,
  weight: UiAtom["weight"] = 400,
): UiAtom {
  return { kind, box, text, bg, fg, fontSize, weight };
}

function row(box: Box, atoms: UiAtom[], gap = 12, align: UiRow["align"] = "start"): UiRow {
  return { box, atoms, gap, align };
}

function surface(box: Box, background: string, radius: number, rows: UiRow[]): UiSurface {
  return { box, background, rows, radius };
}

function section(
  role: SectionRole,
  box: Box,
  background: string,
  rows: UiRow[] = [],
  surfaces: UiSurface[] = [],
): UiSection {
  return { role, box, background, rows, surfaces };
}

function baseSpec(patch: Partial<UiSpec>): UiSpec {
  return {
    image: { width: 1280, height: 800, background: "#0e1116" },
    palette: [
      { hex: "#0e1116", share: 0.69 },
      { hex: "#161b22", share: 0.11 },
      { hex: "#3f8cff", share: 0.02 },
    ],
    primary: "#3f8cff",
    text: "#e6edf3",
    sections: [],
    container: { maxWidth: 1216, paddingX: 24, align: "center" },
    fontSizeScale: [14, 16, 24, 32],
    tokens: { spacing: [8, 16, 24], radii: [4, 8, 12] },
    warnings: [],
    stats: { elements: 0, lines: 0, atoms: 0, rows: 0, sections: 0 },
    ...patch,
  };
}

/** Dark page with a card surface, an alternate panel, a 16px link and weak copy. */
function themeSpec(): UiSpec {
  const header = section("header", [0, 0, 1280, 72], "#0e1116", [
    row(
      [24, 16, 1244, 56],
      [
        atom("heading", [24, 16, 300, 56], "Acme Console", "#0e1116", "#e6edf3", 24, 600),
        atom("link", [320, 28, 336, 44], "Docs", "#0e1116", "#3f8cff", 14, 500),
        atom("button", [1100, 16, 1220, 56], "Sign in", "#3f8cff", "#ffffff", 16, 600),
      ],
      16,
      "between",
    ),
  ]);
  const hero = section("hero", [0, 80, 1280, 320], "#0e1116", [
    row([24, 100, 940, 148], [
      atom("heading", [24, 100, 600, 148], "Ship faster", "#0e1116", "#e6edf3", 32, 700),
    ]),
    row([24, 170, 940, 190], [
      atom("text", [24, 170, 500, 190], "Secondary hint", "#0e1116", "#6b7280", 14),
    ]),
    row([700, 100, 940, 300], [atom("image", [700, 100, 940, 300], "", "#0e1116", "#e6edf3", 14)]),
  ]);
  const card = surface([24, 350, 624, 600], "#161b22", 12, [
    row([48, 370, 600, 392], [
      atom("text", [48, 370, 300, 392], "Card title", "#161b22", "#e6edf3", 16, 600),
    ]),
    row([48, 400, 600, 424], [
      atom("text", [48, 400, 500, 424], "Body copy here", "#161b22", "#9aa7b8", 14),
    ]),
    row([48, 440, 600, 464], [
      atom("text", [48, 440, 500, 464], "Workspace settings", "#161b22", "#9aa7b8", 14),
    ]),
  ]);
  const panel = surface([648, 350, 1256, 600], "#1f2630", 12, [
    row([672, 380, 1200, 420], [
      atom("field", [672, 380, 1200, 420], "Search projects", "#1f2630", "#e6edf3", 14),
    ]),
  ]);
  const content = section("content", [0, 330, 1280, 640], "#0e1116", [], [card, panel]);
  return baseSpec({ sections: [header, hero, content] });
}

/** Same layout with AA-safe colours, 40px controls and every control labeled. */
function cleanSpec(): UiSpec {
  const header = section("header", [0, 0, 1280, 72], "#0e1116", [
    row(
      [24, 16, 1244, 56],
      [
        atom("heading", [24, 16, 300, 56], "Acme Console", "#0e1116", "#e6edf3", 24, 600),
        atom("link", [320, 16, 352, 56], "Docs", "#0e1116", "#9fc3ff", 14, 500),
        atom("button", [1100, 16, 1220, 56], "Get started", "#1a5fd0", "#ffffff", 16, 600),
      ],
      16,
      "between",
    ),
  ]);
  const hero = section("hero", [0, 80, 1280, 320], "#0e1116", [
    row([24, 100, 940, 148], [
      atom("heading", [24, 100, 600, 148], "Ship faster", "#0e1116", "#e6edf3", 32, 700),
    ]),
    row([24, 170, 940, 190], [
      atom("text", [24, 170, 500, 190], "Fast deploys", "#0e1116", "#c9d4e0", 14),
    ]),
    row([700, 100, 940, 300], [
      atom("image", [700, 100, 940, 300], "Preview", "#0e1116", "#e6edf3", 14),
    ]),
  ]);
  const card = surface([24, 350, 624, 600], "#161b22", 12, [
    row([48, 370, 600, 392], [
      atom("text", [48, 370, 300, 392], "Card title", "#161b22", "#e6edf3", 16, 600),
    ]),
  ]);
  const panel = surface([648, 350, 1256, 600], "#1f2630", 12, [
    row([672, 380, 1200, 420], [
      atom("field", [672, 380, 1200, 420], "Search projects", "#1f2630", "#e6edf3", 14),
    ]),
  ]);
  const content = section("content", [0, 330, 1280, 640], "#0e1116", [], [card, panel]);
  return baseSpec({
    primary: "#1a5fd0",
    sections: [header, hero, content],
  });
}

describe("design tokens", () => {
  it("derives named tokens from measured colours and rhythm", () => {
    const tokens = deriveTheme(themeSpec());
    expect(tokens.colors).toEqual({
      background: "#0e1116",
      surface: "#161b22",
      surfaceAlt: "#1f2630",
      border: "#2c3035",
      text: "#e6edf3",
      muted: "#9aa7b8",
      accent: "#3f8cff",
      accentInk: "#f5f7fa",
    });
    expect(tokens.radius).toEqual({ sm: 4, md: 8, lg: 12, pill: 9999 });
    expect(tokens.spacing).toEqual({ xs: 8, sm: 16, md: 24, lg: 28, xl: 32 });
    expect(tokens.font).toEqual({ body: 15, heading: 32, caption: 14 });
  });

  it("falls back to safe tokens when the spec has no evidence", () => {
    const tokens = deriveTheme(baseSpec({ sections: [], fontSizeScale: [], tokens: { spacing: [], radii: [] } }));
    expect(tokens.colors.background).toBe("#0e1116");
    expect(tokens.colors.surface).toMatch(/^#[0-9a-f]{6}$/);
    expect(tokens.colors.surface).not.toBe(tokens.colors.background);
    expect(tokens.colors.border).toBe("#2c3035");
    expect(tokens.radius).toEqual({ sm: 4, md: 8, lg: 12, pill: 9999 });
    expect(tokens.spacing).toEqual({ xs: 4, sm: 8, md: 12, lg: 16, xl: 24 });
    expect(tokens.font).toEqual({ body: 16, heading: 32, caption: 12 });
  });

  it("renders a deterministic Tailwind v4 @theme block", () => {
    const tokens = deriveTheme(themeSpec());
    const css = renderTailwindTheme(tokens);
    expect(css).toContain("@theme {");
    expect(css).toContain("--color-surface:#161b22;");
    expect(css).toContain("--color-accent:#3f8cff;");
    expect(css).toContain("--radius-md:8px;");
    expect(css).toContain("--spacing-md:24px;");
    expect(css).toContain("--text-body:15px;");
    expect(css).toMatch(/}\n$/);
    expect(css).toBe(renderTailwindTheme(deriveTheme(themeSpec())));
    const declarations = css
      .split("\n")
      .filter((line) => line.startsWith("  --"))
      .map((line) => line.trim());
    expect(declarations.every((line) => /^--[a-z-]+:[^;]+;$/.test(line))).toBe(true);
    expect(new Set(declarations).size).toBe(declarations.length);
  });

  it("exposes a root class string backed by the tokens", () => {
    expect(themeClassName(deriveTheme(themeSpec()))).toBe("bg-background text-text");
  });
});

describe("accessibility audit", () => {
  it("computes WCAG contrast ratios", () => {
    expect(contrastRatio("#ffffff", "#000000")).toBeCloseTo(21, 2);
    expect(contrastRatio("#777777", "#777777")).toBe(1);
    expect(contrastRatio("not-a-colour", "#000000")).toBe(1);
  });

  it("flags weak copy, tiny targets and unlabeled media", () => {
    const findings = auditSpec(themeSpec());
    const expectedRatio = contrastRatio("#6b7280", "#0e1116").toFixed(2);

    const weakCopy = findings.find(
      (finding) => finding.rule === "contrast" && finding.message.includes("Secondary hint"),
    );
    expect(weakCopy?.severity).toBe("error");
    expect(weakCopy?.message).toContain(expectedRatio);

    const tinyTarget = findings.find(
      (finding) => finding.rule === "touch-target" && finding.message.includes("Docs"),
    );
    expect(tinyTarget?.severity).toBe("error");
    expect(tinyTarget?.message).toContain("16×16");

    const unlabeledImage = findings.find(
      (finding) => finding.rule === "unlabeled" && finding.message.includes("image"),
    );
    expect(unlabeledImage?.severity).toBe("info");

    const summary = findings.find((finding) => finding.rule === "contrast-summary");
    expect(summary?.severity).toBe("info");
    expect(summary).toBe(findings[findings.length - 1]);

    const markdown = renderAuditMarkdown(findings);
    expect(markdown).toContain("## error");
    expect(markdown).toContain("touch-target");
    expect(markdown).toContain(expectedRatio);
    expect(markdown).toContain("contrast-summary");
    expect(auditSpec(themeSpec())).toEqual(findings);
  });

  it("reports no errors or warnings for a clean spec", () => {
    const findings = auditSpec(cleanSpec());
    expect(findings.filter((finding) => finding.severity === "error")).toEqual([]);
    expect(findings.filter((finding) => finding.severity === "warn")).toEqual([]);
    expect(findings.length).toBeGreaterThan(0);
  });

  it("renders none for an empty report", () => {
    expect(renderAuditMarkdown([])).toBe("# UI audit\n\nnone");
  });
});
