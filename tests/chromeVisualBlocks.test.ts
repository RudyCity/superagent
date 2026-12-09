import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const scriptPath = path.join(process.cwd(), "chrome-extension", "sidepanel-markdown.js");
const source = fs.readFileSync(scriptPath, "utf8");

function loadRenderer(): { render: (markdown: string) => string; plain: (markdown: string) => string } {
  const sandbox: { window: Record<string, unknown> } = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return (sandbox.window as { SidepanelMarkdown: { render: (markdown: string) => string; plain: (markdown: string) => string } }).SidepanelMarkdown;
}

describe("sidepanel visual fences", () => {
  it("renders a bar chart without executing markup from labels", () => {
    const { render } = loadRenderer();
    const html = render([
      "```chart",
      JSON.stringify({
        v: 1,
        type: "bar",
        title: "Build duration",
        unit: "s",
        labels: ["install<img src=x onerror=alert(1)>", "test"],
        series: [{ name: "p50", values: [42, 61] }],
      }),
      "```",
    ].join("\n"));

    expect(html).toContain("sa-visual-bars");
    expect(html).toContain("Build duration");
    expect(html).toContain("42");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img");
  });

  it("renders sparkline and kpi variants", () => {
    const { render } = loadRenderer();
    const sparkline = render("```chart\n" + JSON.stringify({
      v: 1, type: "sparkline", data: [{ label: "a", value: 4 }, { label: "b", value: 2 }],
    }) + "\n```");
    expect(sparkline).toContain("<svg");
    expect(sparkline).toContain("polyline");

    const kpi = render("```chart\n" + JSON.stringify({
      v: 1, type: "kpi", title: "MRR", value: "12,400", unit: "USD", delta: "+18%",
    }) + "\n```");
    expect(kpi).toContain("sa-visual-kpi-value");
    expect(kpi).toContain("12,400");
    expect(kpi).toContain("+18%");
  });

  it("renders facts and progress cards, and falls back for unsupported card types", () => {
    const { render } = loadRenderer();
    const facts = render("```card\n" + JSON.stringify({
      v: 1, type: "facts", items: [{ label: "owner", value: "platform" }],
    }) + "\n```");
    expect(facts).toContain("sa-visual-facts");
    expect(facts).toContain("owner");
    expect(facts).toContain("platform");

    const progress = render("```card\n" + JSON.stringify({
      v: 1, type: "progress", items: [{ label: "backend", value: "82%" }],
    }) + "\n```");
    expect(progress).toContain("sa-visual-progress-fill");
    expect(progress).toContain("width:82%");

    const unsupported = render("```card\n" + JSON.stringify({ v: 1, type: "timeline", items: [{ label: "x" }] }) + "\n```");
    expect(unsupported).toContain("<pre><code");
  });

  it("falls back to a code block for invalid or newer specs", () => {
    const { render } = loadRenderer();
    expect(render("```chart\n{not-json\n```")).toContain("<pre><code");
    expect(render("```chart\n" + JSON.stringify({ v: 2, type: "bar", data: [{ label: "a", value: 1 }] }) + "\n```"))
      .toContain("<pre><code");
  });

  it("keeps plain markdown rendering unchanged", () => {
    const { render } = loadRenderer();
    const html = render("# Title\n\nA **bold** claim and `code`.");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>code</code>");
  });
});
