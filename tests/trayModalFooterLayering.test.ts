import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const stylesCss = fs.readFileSync(path.resolve("apps/superagent-tray/ui/styles.css"), "utf8");
const html = fs.readFileSync(path.resolve("apps/superagent-tray/ui/index.html"), "utf8");

function blockZIndex(selector: string): number {
  const start = stylesCss.indexOf("\n" + selector + " {");
  expect(start, `${selector} block must exist in styles.css`).toBeGreaterThan(-1);
  const end = stylesCss.indexOf("}", start);
  const block = stylesCss.slice(start, end);
  const match = block.match(/z-index:\s*(\d+)\s*;/);
  expect(match, `${selector} must declare a numeric z-index`).not.toBeNull();
  return Number(match![1]);
}

describe("SuperAgent Tray modal stacking order", () => {
  it("keeps the fixed status bar below modal overlays so dialogs dim it", () => {
    const footer = blockZIndex(".footer");
    const overlay = blockZIndex(".overlay");

    expect(overlay).toBeGreaterThan(footer);
    // The footer is still page chrome: it must stay above normal page content.
    expect(footer).toBeGreaterThan(0);
  });

  it("keeps window chrome and global toasts above the modal overlay", () => {
    const overlay = blockZIndex(".overlay");

    expect(blockZIndex(".tray-titlebar")).toBeGreaterThan(overlay);
    expect(blockZIndex(".toast")).toBeGreaterThan(overlay);
  });

  it("keeps the status bar outside the scrollable main content", () => {
    const mainStart = html.indexOf('<main class="main">');
    const mainEnd = html.indexOf("</main>", mainStart);
    const footerIndex = html.indexOf('<footer class="footer">');

    expect(mainStart).toBeGreaterThan(-1);
    expect(mainEnd).toBeGreaterThan(mainStart);
    expect(footerIndex).toBeGreaterThan(-1);
    expect(footerIndex > mainEnd).toBe(true);
  });
});
