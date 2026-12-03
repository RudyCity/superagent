import { describe, expect, it } from "vitest";
import {
  CANVAS_FALLBACK_RATIO,
  MIN_DOM_ELEMENTS,
  buildDomSomExpression,
  collectDomSom,
  shouldFallbackToUiDetr,
  annotateDomScreenshot
} from "../src/core/tools/chromeVisionDom.js";

const perception = (count: number, canvasRatio = 0) => ({
  elements: Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    label: "element " + index,
    score: 1,
    box: [0, 0, 10, 10] as [number, number, number, number],
    center: [5, 5] as [number, number],
    domSelector: "#el-" + index
  })),
  viewport: { width: 1280, height: 720 },
  canvasRatio
});

describe("DOM/AX vision engine", () => {
  it("builds a page-side collector for visible interactive elements", () => {
    const expression = buildDomSomExpression();
    expect(expression).toContain("getBoundingClientRect");
    expect(expression).toContain("canvas");
    expect(expression).toContain('aria-hidden');
    expect(expression).toContain("MAX_ELEMENTS");
    expect(expression).toContain("selector: selector");
  });

  it("falls back to the UI-DETR model only for DOM-empty or canvas-heavy pages", () => {
    expect(shouldFallbackToUiDetr(perception(MIN_DOM_ELEMENTS))).toBe(false);
    expect(shouldFallbackToUiDetr(perception(MIN_DOM_ELEMENTS + 5))).toBe(false);
    expect(shouldFallbackToUiDetr(perception(0))).toBe(true);
    expect(shouldFallbackToUiDetr(perception(1))).toBe(true);
    expect(shouldFallbackToUiDetr(perception(10, CANVAS_FALLBACK_RATIO))).toBe(true);
    expect(shouldFallbackToUiDetr(perception(10, CANVAS_FALLBACK_RATIO - 0.1))).toBe(false);
  });

  it("maps Runtime.evaluate output into sequential Set-of-Mark elements", async () => {
    const send = async (method: string) => {
      expect(method).toBe("Runtime.evaluate");
      return {
        result: {
          value: {
            elements: [
              { label: "Pay now", selector: "#pay", box: [10, 20, 80, 40], center: [45, 30] },
              { label: "Terms", selector: "a.terms", box: [100, 20, 140, 40], center: [120, 30] },
            ],
            viewport: { width: 1280, height: 720 },
            canvasRatio: 0.1
          }
        }
      };
    };
    const result = await collectDomSom(send);
    expect(result.elements).toHaveLength(2);
    expect(result.elements[0]).toMatchObject({ id: 1, label: "Pay now", domSelector: "#pay", box: [10, 20, 80, 40], center: [45, 30] });
    expect(result.elements[1].id).toBe(2);
    expect(result.viewport).toEqual({ width: 1280, height: 720 });
    expect(result.canvasRatio).toBeCloseTo(0.1);
  });

  it("rejects malformed perception payloads instead of inventing elements", async () => {
    await expect(collectDomSom(async () => ({ result: { value: null } }))).rejects.toThrow(/no element payload/);
    const filtered = await collectDomSom(async () => ({
      result: { value: { elements: [{ label: "broken" }, { label: "ok", box: [1, 2, 3, 4], center: [2, 3] }], viewport: { width: 800, height: 600 }, canvasRatio: 0 } }
    }));
    expect(filtered.elements).toHaveLength(1);
    expect(filtered.elements[0].label).toBe("ok");
  });

  it("renders a Set-of-Mark overlay from a real PNG without any Python", async () => {
    const { createCanvas } = await import("@napi-rs/canvas");
    const source = createCanvas(200, 120);
    const context = source.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 200, 120);
    context.fillStyle = "#111111";
    context.fillRect(20, 30, 60, 20);
    const png = source.toBuffer("image/png").toString("base64");

    const annotated = await annotateDomScreenshot(png, perception(2).elements, { width: 200, height: 120 });
    expect(annotated).toBeTruthy();
    expect(annotated!.startsWith("data:image/png;base64,")).toBe(true);
    expect(annotated!.length).toBeGreaterThan(png.length);
    expect(await annotateDomScreenshot(png, [], { width: 200, height: 120 })).toBeNull();
  });
});
