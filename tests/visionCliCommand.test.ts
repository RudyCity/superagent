import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseVisionCliArgs } from "../src/core/vision/cli/visionCliArgs.js";
import { handleVisionToCodeCliCommand } from "../src/core/vision/cli/visionCliCommand.js";
import { VisionToCodeError } from "../src/core/vision/toCode/analyze.js";
import type { VisionToCodeResult } from "../src/core/vision/toCode/index.js";

let cwd: string;

beforeEach(async () => {
  cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "superagent-vision-cli-")));
});

afterEach(async () => {
  await fs.rm(cwd, { recursive: true, force: true });
});

function stubResult(): VisionToCodeResult {
  return {
    source: "screen.png",
    evidence: {
      width: 1280,
      height: 800,
      background: "#0e1116",
      palette: [{ hex: "#0e1116", share: 0.6 }, { hex: "#161b22", share: 0.2 }, { hex: "#3f8cff", share: 0.05 }],
      elements: [],
      lines: [],
      regions: [],
      fills: [],
      lineFills: [],
      ocrEngine: "ppocrv6-small",
      detectionEngine: "ui-detr-1",
      warnings: ["ui-detection-unavailable: fixture"],
    },
    spec: {
      image: { width: 1280, height: 800, background: "#0e1116" },
      palette: [{ hex: "#0e1116", share: 0.6 }, { hex: "#161b22", share: 0.2 }],
      primary: "#3f8cff",
      text: "#f5f7fa",
      sections: [],
      container: { maxWidth: 1216, paddingX: 32, align: "left" },
      fontSizeScale: [14, 32],
      tokens: { spacing: [8, 16, 24], radii: [6, 12, 18] },
      warnings: ["ui-detection-unavailable: fixture"],
      stats: { elements: 0, lines: 0, atoms: 3, rows: 2, sections: 1 },
    },
    brief: "# UI SPEC — screen.png (1280×800)",
    scaffold: "export default function GeneratedScreen() {\n  return <main className=\"bg-[#0e1116]\" />;\n}\n",
    theme: {
      colors: {
        background: "#0e1116",
        surface: "#161b22",
        surfaceAlt: "#13181e",
        border: "#2d3035",
        text: "#f5f7fa",
        muted: "#8b97a8",
        accent: "#3f8cff",
        accentInk: "#f5f7fa",
      },
      radius: { sm: 6, md: 12, lg: 18, pill: 9999 },
      spacing: { xs: 8, sm: 16, md: 24, lg: 24, xl: 24 },
      font: { body: 14, heading: 32, caption: 12 },
    },
    themeCss: "@theme {\n  --color-background:#0e1116;\n}\n",
    audit: [],
    auditMarkdown: "# UI audit\n\nnone",
    variants: [],
  };
}

const stubImageToCode = (async () => stubResult()) as unknown as typeof import("../src/core/vision/toCode/index.js").imageToCode;

describe("vision-to-code argv parsing", () => {
  it("accepts every documented flag", () => {
    const parsed = parseVisionCliArgs(
      ["shot.png", "--out", "generated", "--threshold", "0.55", "--skip-ocr", "--json"],
      cwd,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.request.imagePath).toBe("shot.png");
    expect(parsed.request.outDir).toBe(path.join(cwd, "generated"));
    expect(parsed.request.threshold).toBe(0.55);
    expect(parsed.request.skipOcr).toBe(true);
    expect(parsed.request.json).toBe(true);
  });

  it("supports --out=<dir> and --threshold=<n>", () => {
    const parsed = parseVisionCliArgs(["shot.png", "--out=nested/out", "--threshold=0.2"], cwd);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.request.outDir).toBe(path.join(cwd, "nested", "out"));
    expect(parsed.request.threshold).toBe(0.2);
  });

  it("requires an image path", () => {
    const parsed = parseVisionCliArgs(["--json"], cwd);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.code).toBe("missing_image");
  });

  it("rejects an out-of-range or non-numeric threshold", () => {
    for (const value of ["0.05", "0.95", "1.4", "nope"]) {
      const parsed = parseVisionCliArgs(["shot.png", "--threshold", value], cwd);
      expect(parsed.ok, value).toBe(false);
      if (parsed.ok) continue;
      expect(parsed.error.code).toBe("invalid_threshold");
    }
  });

  it("refuses --out paths outside the working directory", () => {
    const relative = parseVisionCliArgs(["shot.png", "--out", "../escape"], cwd);
    expect(relative.ok).toBe(false);
    if (!relative.ok) expect(relative.error.code).toBe("out_outside_workspace");

    const absolute = parseVisionCliArgs(["shot.png", "--out", os.tmpdir()], cwd);
    expect(absolute.ok).toBe(false);
    if (!absolute.ok) expect(absolute.error.code).toBe("out_outside_workspace");
  });

  it("rejects unknown options and extra positionals", () => {
    const unknown = parseVisionCliArgs(["shot.png", "--verbose"], cwd);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error.code).toBe("unknown_option");

    const extra = parseVisionCliArgs(["shot.png", "other.png"], cwd);
    expect(extra.ok).toBe(false);
    if (!extra.ok) expect(extra.error.code).toBe("unexpected_argument");
  });
});

describe("vision-to-code CLI command", () => {
  it("prints one JSON object with the documented shape", async () => {
    const out: string[] = [];
    const exit = await handleVisionToCodeCliCommand(["screen.png", "--json"], {
      cwd,
      imageToCode: stubImageToCode,
      stdout: (text) => out.push(text),
    });
    expect(exit).toBe(0);
    expect(out).toHaveLength(1);
    const parsed = JSON.parse(out[0]);
    expect(parsed).toMatchObject({ ok: true, source: "screen.png", sections: 1, atoms: 3 });
    expect(parsed.brief).toContain("UI SPEC");
    expect(parsed.scaffold).toContain("GeneratedScreen");
    expect(typeof parsed.theme).toBe("string");
    expect(parsed.theme).toContain("@theme");
    expect(parsed.warnings).toEqual(["ui-detection-unavailable: fixture"]);
    expect(out[0]).not.toMatch(/\u001b\[/);
  });

  it("passes the resolved options and cwd to the pipeline", async () => {
    const calls: Array<{ imagePath: string; cwd: string; options: Record<string, unknown> }> = [];
    const spy = (async (imagePath: string, cmd: string, options: Record<string, unknown>) => {
      calls.push({ imagePath, cwd: cmd, options });
      return stubResult();
    }) as unknown as typeof import("../src/core/vision/toCode/index.js").imageToCode;
    const exit = await handleVisionToCodeCliCommand(["screen.png", "--threshold", "0.4", "--skip-ocr"], {
      cwd, imageToCode: spy, stdout: () => {},
    });
    expect(exit).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ imagePath: "screen.png", cwd, options: { threshold: 0.4, skipOcr: true } });
  });

  it("writes GeneratedScreen.tsx, ui-spec.md and theme.css under --out", async () => {
    const out: string[] = [];
    const exit = await handleVisionToCodeCliCommand(["screen.png", "--out", "generated", "--json"], {
      cwd,
      imageToCode: stubImageToCode,
      stdout: (text) => out.push(text),
    });
    expect(exit).toBe(0);
    const parsed = JSON.parse(out[0]);
    expect(parsed.written).toHaveLength(3);
    const generatedDir = path.join(cwd, "generated");
    expect(await fs.readFile(path.join(generatedDir, "GeneratedScreen.tsx"), "utf8")).toContain("GeneratedScreen");
    expect(await fs.readFile(path.join(generatedDir, "ui-spec.md"), "utf8")).toContain("UI SPEC");
    expect(await fs.readFile(path.join(generatedDir, "theme.css"), "utf8")).toContain("@theme");
    expect(parsed.written).toEqual(expect.arrayContaining([
      path.join(generatedDir, "GeneratedScreen.tsx"),
      path.join(generatedDir, "ui-spec.md"),
      path.join(generatedDir, "theme.css"),
    ]));
  });

  it("groups the brief and scaffold under clear headings without --json", async () => {
    const out: string[] = [];
    const exit = await handleVisionToCodeCliCommand(["screen.png"], {
      cwd, imageToCode: stubImageToCode, stdout: (text) => out.push(text),
    });
    expect(exit).toBe(0);
    expect(out[0]).toContain("## UI BRIEF");
    expect(out[0]).toContain("## REACT + TAILWIND SCAFFOLD");
    expect(out[0]).toContain("GeneratedScreen");
  });

  it("reports pipeline failures as structured JSON and exit code 1", async () => {
    const out: string[] = [];
    const failing = (async () => {
      throw new VisionToCodeError("image_missing", "Image not found: screen.png");
    }) as unknown as typeof import("../src/core/vision/toCode/index.js").imageToCode;
    const exit = await handleVisionToCodeCliCommand(["screen.png", "--json"], {
      cwd, imageToCode: failing, stdout: (text) => out.push(text),
    });
    expect(exit).toBe(1);
    expect(JSON.parse(out[0])).toMatchObject({ ok: false, error: { code: "image_missing" } });
  });

  it("reports argv errors as structured JSON with --json", async () => {
    const out: string[] = [];
    const exit = await handleVisionToCodeCliCommand(["--json"], {
      cwd, imageToCode: stubImageToCode, stdout: (text) => out.push(text),
    });
    expect(exit).toBe(1);
    expect(JSON.parse(out[0])).toMatchObject({ ok: false, error: { code: "missing_image" } });
  });
});
