import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  VISUAL_LIMITS,
  attachVisualBlocks,
  describeVisualContentCapabilities,
  extractVisualBlocks,
  parseVisualBlock,
} from "../src/core/content/visualBlocks.js";
import { buildVisualContentPolicy, resolveVisualSurface } from "../src/core/content/visualContentPolicy.js";
import { buildTlineCapabilityManifest } from "../src/core/channels/tlineCapabilities.js";

interface FixtureExpectation {
  ok: boolean;
  kind?: string;
  chartType?: string;
  cardType?: string;
  format?: string;
  series?: number;
  code?: string;
}

interface FixtureCase {
  id: string;
  lang: string;
  body: string;
  expect: FixtureExpectation;
}

const fixturePath = path.join(process.cwd(), "tests", "fixtures", "visual-content-v1", "conformance.json");
const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as { schemaVersion: number; cases: FixtureCase[] };

describe("visual content contract v1 — shared conformance fixtures", () => {
  for (const entry of fixture.cases) {
    it(`fixture ${entry.id}`, () => {
      const result = parseVisualBlock(entry.lang, entry.body);
      expect(result.ok).toBe(entry.expect.ok);
      if (!result.ok) {
        expect(result.code).toBe(entry.expect.code);
        return;
      }
      expect(result.block.kind).toBe(entry.expect.kind);
      if (result.block.kind === "chart") expect(result.block.spec.type).toBe(entry.expect.chartType);
      if (result.block.kind === "card") expect(result.block.spec.type).toBe(entry.expect.cardType);
      if (result.block.kind === "diagram") expect(result.block.format).toBe(entry.expect.format);
      if (result.block.kind === "chart" && entry.expect.series !== undefined) {
        expect(result.block.spec.series).toHaveLength(entry.expect.series);
      }
    });
  }

  it("declares schemaVersion 1", () => {
    expect(fixture.schemaVersion).toBe(1);
  });
});

describe("markdown extraction", () => {
  it("collects valid fences and leaves prose untouched", () => {
    const markdown = [
      "Latency improved by 12%.",
      "```chart",
      '{"v":1,"type":"line","labels":["a","b"],"series":[{"name":"p95","values":[9,5]}]}',
      "```",
      "```chart",
      "{broken",
      "```",
    ].join("\n");
    const { blocks, warnings } = extractVisualBlocks(markdown);
    expect(blocks).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].code).toBe("invalid-spec");
    expect(markdown).toContain("{broken");
  });

  it("warns when a fence never closes", () => {
    const { blocks, warnings } = extractVisualBlocks("```card\n{\"type\":\"facts\"}");
    expect(blocks).toHaveLength(0);
    expect(warnings[0].code).toBe("malformed-fence");
  });

  it("ignores ordinary code fences", () => {
    const { blocks, warnings } = extractVisualBlocks("```ts\nconst a = 1;\n```");
    expect(blocks).toHaveLength(0);
    expect(warnings).toHaveLength(0);
  });
});

describe("limits and normalisation", () => {
  it("caps points, series and card items", () => {
    const points = Array.from({ length: 120 }, (_, index) => ({ label: `p${index}`, value: index }));
    const series = Array.from({ length: 10 }, (_, index) => ({ name: `s${index}`, values: [1, 2, 3] }));
    const chart = parseVisualBlock("chart", JSON.stringify({ v: 1, type: "bar", data: points, series }));
    expect(chart.ok).toBe(true);
    if (chart.ok && chart.block.kind === "chart") {
      expect(chart.block.spec.data).toHaveLength(VISUAL_LIMITS.points);
      expect(chart.block.spec.series).toHaveLength(VISUAL_LIMITS.series);
    }

    const items = Array.from({ length: 50 }, (_, index) => ({ label: `row ${index}`, value: `${index}` }));
    const card = parseVisualBlock("card", JSON.stringify({ v: 1, type: "facts", items }));
    expect(card.ok).toBe(true);
    if (card.ok && card.block.kind === "card") {
      expect(card.block.spec.items).toHaveLength(VISUAL_LIMITS.items);
    }
  });

  it("promotes a single data series for area charts", () => {
    const result = parseVisualBlock("chart", JSON.stringify({
      v: 1, type: "area", data: [{ label: "mon", value: 4 }, { label: "tue", value: 7 }],
    }));
    expect(result.ok).toBe(true);
    if (result.ok && result.block.kind === "chart") {
      expect(result.block.spec.series).toHaveLength(1);
      expect(result.block.spec.labels).toEqual(["mon", "tue"]);
    }
  });

  it("keeps agent-authored HTML out of structured specs", () => {
    const result = parseVisualBlock("chart", JSON.stringify({
      v: 1, type: "bar", data: [{ label: "a", value: 1 }], html: "<img src=x onerror=alert(1)>",
    }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(JSON.stringify(result.block)).not.toContain("onerror");
  });
});

describe("history transport attachment", () => {
  it("adds blocks without mutating or rewriting the stored markdown", () => {
    const content = "Latency 12% better.\n```chart\n{\"v\":1,\"type\":\"sparkline\",\"data\":[{\"label\":\"a\",\"value\":4},{\"label\":\"b\",\"value\":2}]}\n```";
    const message = { role: "assistant", content };
    const enriched = attachVisualBlocks(message);

    expect(enriched.content).toBe(content);
    expect(enriched.blocks).toHaveLength(1);
    expect(enriched.blocks?.[0].kind).toBe("chart");
    expect((message as { blocks?: unknown }).blocks).toBeUndefined();
  });

  it("leaves plain and non-chat messages untouched", () => {
    const plain = { role: "assistant", content: "No visuals here." };
    expect(attachVisualBlocks(plain)).toBe(plain);
    const toolRow = { role: "tool", content: "```chart\n{\"v\":1,\"type\":\"kpi\",\"value\":\"1\"}\n```" };
    expect(attachVisualBlocks(toolRow)).toBe(toolRow);
  });
});

describe("surface policy", () => {
  it("maps client modes to surfaces", () => {
    expect(resolveVisualSurface("tline")).toBe("tline");
    expect(resolveVisualSurface("chrome-extension")).toBe("chrome");
    expect(resolveVisualSurface("cli")).toBe("cli");
    expect(resolveVisualSurface("mcp")).toBe("mcp");
    expect(resolveVisualSurface(undefined)).toBe("unknown");
  });

  it("allows rich fences only where a renderer exists", () => {
    expect(buildVisualContentPolicy("tline")).toContain("```chart");
    expect(buildVisualContentPolicy("chrome")).toContain("```chart");
    expect(buildVisualContentPolicy("cli")).toContain("Do NOT emit");
    expect(buildVisualContentPolicy("mcp")).not.toContain("MAY add one visual block");
  });
});

describe("capability advert", () => {
  it("describes the contract without breaking the manifest schema version", () => {
    const manifest = buildTlineCapabilityManifest("1.0.0-test");
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.render.visualContent).toBe(1);
    expect(manifest.render.kinds).toContain("chart");
    expect(manifest.render.limits.points).toBe(VISUAL_LIMITS.points);
  });

  it("exposes the descriptor independently for other clients", () => {
    const descriptor = describeVisualContentCapabilities();
    expect(descriptor.visualContent).toBe(1);
    expect(descriptor.chartTypes).toContain("area");
    expect(descriptor.diagramFormats).toEqual(["flowchart", "sequence"]);
  });
});
