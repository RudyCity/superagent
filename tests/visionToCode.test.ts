import path from "node:path";
import { describe, expect, it } from "vitest";
import { deriveTheme } from "../src/core/vision/toCode/theme.js";
import { buildUiSpec, groupRows } from "../src/core/vision/toCode/spec.js";
import { renderUiBrief } from "../src/core/vision/toCode/brief.js";
import { renderReactScaffold } from "../src/core/vision/toCode/scaffold.js";
import type { Box, DetectedElement, ImageEvidence, OcrLine } from "../src/core/vision/toCode/types.js";

function element(index: number, label: string, box: Box): DetectedElement {
  return { id: index + 1, label, score: 0.9, box };
}

function line(text: string, box: Box): OcrLine {
  return { text, box, confidence: 0.95 };
}

function dashboardEvidence(): ImageEvidence {
  const specs: Array<[string, Box, string, string]> = [
    ["text", [36, 25, 98, 46], "Orbital", "#0e1116"],
    ["link", [118, 26, 208, 46], "Deployments", "#0e1116"],
    ["link", [222, 26, 313, 46], "Environments", "#0e1116"],
    ["link", [327, 27, 365, 47], "Logs", "#0e1116"],
    ["button", [1169, 21, 1231, 50], "Deploy", "#3f8cff"],
    ["heading", [36, 112, 381, 152], "Production deployments", "#0e1116"],
    ["text", [36, 160, 612, 183], "Rollouts for the edge cluster.", "#0e1116"],
    ["text", [57, 252, 156, 272], "ACTIVE BUILDS", "#161b22"],
    ["text", [363, 254, 470, 270], "MEDIAN DEPLOY", "#161b22"],
    ["text", [667, 251, 770, 273], "ERROR BUDGET", "#161b22"],
    ["text", [57, 282, 97, 314], "18", "#161b22"],
    ["text", [360, 281, 460, 314], "2m 41s", "#161b22"],
    ["text", [665, 282, 730, 314], "82%", "#161b22"],
    ["text", [57, 319, 164, 339], "+4 since morning", "#161b22"],
    ["text", [362, 319, 457, 338], "-12% this week", "#161b22"],
    ["text", [667, 319, 719, 340], "Healthy", "#161b22"],
    ["label", [58, 412, 137, 431], "Service name", "#161b22"],
    ["field", [57, 435, 341, 470], "orbital-gateway", "#0b0f14"],
    ["label", [407, 413, 470, 433], "Image tag", "#161b22"],
    ["field", [406, 435, 640, 470], "v2.14.0", "#0b0f14"],
    ["button", [770, 443, 908, 469], "Create deployment", "#3f8cff"],
  ];
  const elements = specs.map(([label, box], index) => element(index, label, box));
  const regions = specs.map(([, , , bg], index) => ({ index, bg, fg: bg === "#161b22" ? "#e8edf5" : "#f5f7fa" }));
  const lines = specs
    .filter(([label]) => label !== "image")
    .map(([, box, text]) => line(text, [box[0] + 1, box[1] + 2, box[2] - 1, box[3] - 2] as Box));
  const panels: Box[] = [
    [36, 232, 342, 360],
    [342, 232, 648, 360],
    [648, 232, 954, 360],
  ];
  const formPanel: Box = [36, 392, 948, 490];
  const fills = [
    { index: 4, box: [1169, 21, 1231, 50] as Box, coverage: 0.99, radius: 8, growth: 1 },
    { index: 16, box: formPanel, coverage: 0.99, radius: 12, growth: 30 },
    { index: 18, box: formPanel, coverage: 0.99, radius: 12, growth: 30 },
    { index: 17, box: [57, 435, 341, 470] as Box, coverage: 0.99, radius: 6, growth: 4 },
    { index: 19, box: [406, 435, 640, 470] as Box, coverage: 0.99, radius: 6, growth: 4 },
    { index: 20, box: [770, 443, 908, 469] as Box, coverage: 0.99, radius: 8, growth: 1 },
    ...[0, 1, 2].flatMap((column) => [
      { index: 7 + column, box: panels[column], coverage: 0.99, radius: 12, growth: 19 },
      { index: 10 + column, box: panels[column], coverage: 0.99, radius: 12, growth: 8 },
      { index: 13 + column, box: panels[column], coverage: 0.99, radius: 12, growth: 11 },
    ]),
  ];
  return {
    width: 1280,
    height: 800,
    background: "#0e1116",
    palette: [
      { hex: "#0e1116", share: 0.69 },
      { hex: "#161b22", share: 0.11 },
      { hex: "#3f8cff", share: 0.02 },
      { hex: "#313d4e", share: 0.03 },
    ],
    elements,
    lines,
    regions,
    fills,
    lineFills: [],
    ocrEngine: "ppocrv6-small",
    detectionEngine: "ui-detr-1",
    warnings: [],
  };
}

describe("vision to code spec", () => {
  it("attaches OCR copy to detected elements", () => {
    const spec = buildUiSpec(dashboardEvidence());
    const atoms = spec.sections.flatMap((section) => [
      ...section.rows.flatMap((row) => row.atoms),
      ...section.surfaces.flatMap((surface) => surface.rows.flatMap((row) => row.atoms)),
    ]);
    expect(atoms.some((atom) => atom.text === "Production deployments")).toBe(true);
    expect(atoms.some((atom) => atom.kind === "field" && atom.text === "orbital-gateway")).toBe(true);
    expect(atoms.every((atom) => atom.fontSize >= 11 && atom.fontSize <= 64)).toBe(true);
  });

  it("classifies header, hero, cards and form", () => {
    const spec = buildUiSpec(dashboardEvidence());
    const roles = spec.sections.map((section) => section.role);
    expect(roles[0]).toBe("header");
    expect(roles).toContain("hero");
    expect(roles).toContain("form");
    const cards = spec.sections.find((section) => section.surfaces.length > 0);
    expect(cards?.surfaces).toHaveLength(3);
    expect(cards?.surfaces.every((surface) => surface.background === "#161b22")).toBe(true);
  });

  it("picks the saturated accent from the palette", () => {
    const spec = buildUiSpec(dashboardEvidence());
    expect(spec.primary).toBe("#3f8cff");
    expect(spec.container.paddingX).toBeGreaterThanOrEqual(12);
    expect(spec.stats.sections).toBeGreaterThanOrEqual(4);
  });

  it("keeps same-line atoms in one row", () => {
    const rows = groupRows([
      { kind: "text", box: [10, 10, 60, 30], text: "A", bg: "#ffffff", fg: "#111111", fontSize: 14, weight: 400 },
      { kind: "text", box: [68, 12, 120, 32], text: "B", bg: "#ffffff", fg: "#111111", fontSize: 14, weight: 400 },
      { kind: "text", box: [10, 200, 60, 220], text: "C", bg: "#ffffff", fg: "#111111", fontSize: 14, weight: 400 },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0].atoms.map((atom) => atom.text)).toEqual(["A", "B"]);
    expect(rows[0].gap).toBe(8);
  });
});

describe("vision to code renderers", () => {
  it("renders a compact readable brief", () => {
    const brief = renderUiBrief(buildUiSpec(dashboardEvidence()), "dashboard.png");
    expect(brief).toContain("# UI SPEC — dashboard.png (1280×800)");
    expect(brief).toContain("Production deployments");
    expect(brief).toContain("surface");
    expect(brief).toContain("accent #3f8cff");
    expect(brief.length).toBeLessThan(20_000);
  });

  it("renders a semantic React scaffold without absolute positioning", () => {
    const scaffold = renderReactScaffold(buildUiSpec(dashboardEvidence()), "dashboard.png");
    expect(scaffold).toContain("export default function GeneratedScreen()");
    expect(scaffold).toContain("<header");
    expect(scaffold).toContain("<input");
    expect(scaffold).toContain('placeholder="orbital-gateway"');
    expect(scaffold).toContain("rounded-[12px]");
    expect(scaffold).toContain("rounded-[6px]");
    expect(scaffold).not.toMatch(/\babsolute\b/);
    expect(scaffold).not.toContain("TODO");
  });

  it("promotes placeholder boxes into measured inputs and form surfaces", () => {
    const spec = buildUiSpec(dashboardEvidence());
    const form = spec.sections.find((section) => section.role === "form");
    expect(form).toBeDefined();
    const fields = form!.surfaces.flatMap((surface) => surface.rows.flatMap((row) => row.atoms)).filter((atom) => atom.kind === "field");
    expect(fields.map((atom) => atom.text)).toEqual(["orbital-gateway", "v2.14.0"]);
    expect(fields.every((atom) => atom.box[2] - atom.box[0] === 284 || atom.box[2] - atom.box[0] === 234)).toBe(true);
    expect(form!.surfaces[0].radius).toBe(12);
    expect(spec.tokens.radii).toEqual(expect.arrayContaining([6, 8, 12]));
    expect(spec.tokens.spacing.length).toBeGreaterThan(0);
  });

  it("derives container alignment from the measured margins", () => {
    const spec = buildUiSpec(dashboardEvidence());
    expect(spec.container.align).toBe("left");
    const scaffold = renderReactScaffold(spec, "dashboard.png");
    expect(scaffold).toContain("max-w-[");
    expect(scaffold).not.toContain("mx-auto");
  });

  it("absorbs controls that sit inside a recovered panel", () => {
    const spec = buildUiSpec(dashboardEvidence());
    const form = spec.sections.find((section) => section.role === "form");
    expect(form!.surfaces[0].box).toEqual([36, 392, 948, 490]);
    const kinds = form!.surfaces[0].rows.flatMap((row) => row.atoms.map((atom) => atom.kind));
    expect(kinds).toEqual(expect.arrayContaining(["field", "button", "text"]));
  });

  it("escapes JSX-unsafe copy instead of emitting raw expressions", () => {
    const evidence = dashboardEvidence();
    evidence.lines = [
      ...evidence.lines,
      line("{count} < 3 && risky", [200, 600, 400, 620]),
    ];
    const scaffold = renderReactScaffold(buildUiSpec(evidence), "dashboard.png");
    expect(scaffold).toContain('{"{count} < 3 && risky"}');
    expect(scaffold).not.toContain("&& risky</p>");
  });

  it("renders a cropped asset as a real img with a relative source", () => {
    const evidence: ImageEvidence = {
      width: 400,
      height: 300,
      background: "#0e1116",
      palette: [{ hex: "#0e1116", share: 0.8 }, { hex: "#161b22", share: 0.1 }],
      elements: [{ id: 1, label: "image", score: 0.9, box: [20, 20, 140, 140] }],
      lines: [],
      regions: [{ index: 0, bg: "#161b22", fg: "#f5f5f5" }],
      fills: [],
      lineFills: [],
      assets: [{ index: 0, path: path.join("C:", "out", "assets", "asset-0.png"), width: 120, height: 120, bytes: 2048 }],
      assetBaseDir: path.join("C:", "out"),
      ocrEngine: "none",
      detectionEngine: "ui-detr-1",
      warnings: [],
    };
    const scaffold = renderReactScaffold(buildUiSpec(evidence), "logo.png");
    expect(scaffold).toContain('<img src="./assets/asset-0.png"');
    expect(scaffold).toContain("object-cover");
    expect(scaffold).not.toContain("Image placeholder");
  });

  it("uses role token classes when a theme is supplied", () => {
    const spec = buildUiSpec(dashboardEvidence());
    const theme = deriveTheme(spec);
    const scaffold = renderReactScaffold(spec, "dashboard.png", { theme });
    expect(scaffold).toContain("bg-background text-text");
    expect(scaffold).toContain("bg-surface");
    expect(scaffold).toContain("bg-accent");
    expect(scaffold).not.toContain("bg-[#0e1116]");
  });

  it("measures paragraph line pitch into a leading class", () => {
    const evidence: ImageEvidence = {
      width: 400,
      height: 300,
      background: "#0e1116",
      palette: [{ hex: "#0e1116", share: 0.9 }],
      elements: [
        { id: 1, label: "text", score: 0.9, box: [20, 100, 220, 120] },
        { id: 2, label: "text", score: 0.9, box: [20, 124, 220, 144] },
      ],
      lines: [line("First line of copy.", [22, 102, 218, 118]), line("Second line of copy.", [22, 126, 218, 142])],
      regions: [
        { index: 0, bg: "#0e1116", fg: "#e5e7eb" },
        { index: 1, bg: "#0e1116", fg: "#e5e7eb" },
      ],
      fills: [],
      lineFills: [],
      ocrEngine: "ppocrv6-small",
      detectionEngine: "ui-detr-1",
      warnings: [],
    };
    const spec = buildUiSpec(evidence);
    const atoms = spec.sections.flatMap((section) => [
      ...section.rows.flatMap((row) => row.atoms),
      ...section.surfaces.flatMap((surface) => surface.rows.flatMap((row) => row.atoms)),
    ]);
    expect(atoms.some((atom) => typeof atom.lineHeight === "number" && atom.lineHeight >= 20)).toBe(true);
    expect(renderReactScaffold(spec, "pitch.png")).toMatch(/leading-\[\d+px\]/);
  });
});
