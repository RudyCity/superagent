/**
 * DOM/Accessibility Set-of-Mark engine for Chrome vision.
 *
 * Fast, dependency-free perception path: it reads the live DOM through CDP,
 * keeps only visible interactive elements with their real selectors, labels and
 * viewport boxes, then renders numbered badges onto a screenshot with
 * @napi-rs/canvas (already bundled). No Python, no model download.
 *
 * The UI-DETR-1 fallback (canvas / WebGL / closed shadow DOM pages) stays in
 * chromeVisionTools.ts; this module only decides when that fallback is needed.
 */

export interface DomVisionElement {
  id: number;
  label: string;
  score: number;
  box: [number, number, number, number];
  center: [number, number];
  text?: string;
  domSelector?: string;
}

export interface DomPerception {
  elements: DomVisionElement[];
  viewport: { width: number; height: number };
  canvasRatio: number;
}

/** Canvas coverage above this ratio means DOM perception is probably blind. */
export const CANVAS_FALLBACK_RATIO = 0.6;
/** Fewer usable DOM targets than this means the page is likely visual-only. */
export const MIN_DOM_ELEMENTS = 2;

export function buildDomSomExpression(): string {
  return `(() => {
    const INTERACTIVE = 'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[role="option"],[contenteditable="true"]';
    const MAX_ELEMENTS = 200;
    const viewport = { width: window.innerWidth, height: window.innerHeight };

    const visibleBox = (el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) return null;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) return null;
      if (rect.bottom < 0 || rect.right < 0 || rect.top > viewport.height || rect.left > viewport.width) return null;
      if (el.closest('[aria-hidden="true"]')) return null;
      return rect;
    };

    const labelOf = (el) => {
      const part = (value) => (value == null ? "" : String(value)).trim().replace(/\\s+/g, " ");
      const labelled = el.labels && el.labels[0] ? part(el.labels[0].textContent) : "";
      const text = part(el.getAttribute("aria-label")) ||
        part(el.getAttribute("alt")) ||
        part(el.getAttribute("title")) ||
        labelled ||
        part(el.textContent) ||
        part(el.getAttribute("placeholder")) ||
        part(el.getAttribute("name")) ||
        part(el.getAttribute("value"));
      return text.slice(0, 80);
    };

    const selectorOf = (el) => {
      if (el.id) return "#" + CSS.escape(el.id);
      if (el.getAttribute("name")) return el.tagName.toLowerCase() + '[name="' + CSS.escape(el.getAttribute("name")) + '"]';
      const parts = [];
      let node = el;
      for (let depth = 0; node && node.nodeType === 1 && depth < 4; depth += 1) {
        let part = node.tagName.toLowerCase();
        if (node.id) {
          parts.unshift("#" + CSS.escape(node.id));
          break;
        }
        if (node.classList && node.classList.length) part += "." + CSS.escape(node.classList[0]);
        else {
          const parent = node.parentElement;
          if (parent) {
            const sameTag = [...parent.children].filter((child) => child.tagName === node.tagName);
            if (sameTag.length > 1) part += ":nth-of-type(" + (sameTag.indexOf(node) + 1) + ")";
          }
        }
        parts.unshift(part);
        node = node.parentElement;
      }
      return parts.join(" > ");
    };

    const elements = [];
    const seen = new Set();
    for (const el of document.querySelectorAll(INTERACTIVE)) {
      const rect = visibleBox(el);
      if (!rect) continue;
      const selector = selectorOf(el);
      const key = selector + "|" + Math.round(rect.x) + "," + Math.round(rect.y);
      if (seen.has(key)) continue;
      seen.add(key);
      elements.push({
        id: elements.length + 1,
        label: labelOf(el) || el.tagName.toLowerCase(),
        selector: selector,
        role: el.getAttribute("role") || el.tagName.toLowerCase(),
        box: [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height],
        center: [rect.x + rect.width / 2, rect.y + rect.height / 2]
      });
      if (elements.length >= MAX_ELEMENTS) break;
    }

    let canvasArea = 0;
    for (const canvas of document.querySelectorAll("canvas")) {
      const rect = visibleBox(canvas);
      if (!rect) continue;
      const width = Math.max(0, Math.min(rect.right, viewport.width) - Math.max(rect.left, 0));
      const height = Math.max(0, Math.min(rect.bottom, viewport.height) - Math.max(rect.top, 0));
      canvasArea += width * height;
    }
    const viewportArea = Math.max(1, viewport.width * viewport.height);

    return { elements: elements, viewport: viewport, canvasRatio: canvasArea / viewportArea };
  })()`;
}

type CdpSend = (method: string, params?: Record<string, unknown>) => Promise<any>;

function toElement(raw: any, index: number): DomVisionElement | null {
  if (!raw || typeof raw !== "object") return null;
  const box = Array.isArray(raw.box) && raw.box.length === 4 ? raw.box.map(Number) : null;
  const center = Array.isArray(raw.center) && raw.center.length === 2 ? raw.center.map(Number) : null;
  if (!box || !center || box.some((value: number) => !Number.isFinite(value))) return null;
  return {
    id: Number.isFinite(Number(raw.id)) ? Number(raw.id) : index + 1,
    label: String(raw.label || raw.role || "element").slice(0, 80),
    score: 1,
    box: [box[0], box[1], box[2], box[3]],
    center: [center[0], center[1]],
    text: String(raw.label || "").slice(0, 120),
    domSelector: raw.selector ? String(raw.selector) : undefined
  };
}

export async function collectDomSom(send: CdpSend): Promise<DomPerception> {
  const response = await send("Runtime.evaluate", {
    expression: buildDomSomExpression(),
    returnByValue: true,
    awaitPromise: false
  });
  const value = response?.result?.value;
  if (!value || !Array.isArray(value.elements)) {
    throw new Error("DOM perception returned no element payload (page may be sandboxed or detached).");
  }
  const elements = value.elements
    .map((raw: any, index: number) => toElement(raw, index))
    .filter((element: DomVisionElement | null): element is DomVisionElement => element !== null)
    .map((element: DomVisionElement, index: number) => ({ ...element, id: index + 1 }));
  const viewport = {
    width: Number(value.viewport?.width) || 0,
    height: Number(value.viewport?.height) || 0
  };
  return { elements, viewport, canvasRatio: Number(value.canvasRatio) || 0 };
}

export function shouldFallbackToUiDetr(result: DomPerception): boolean {
  if (!result || !Array.isArray(result.elements)) return true;
  if (result.elements.length === 0) return true;
  if (result.elements.length < MIN_DOM_ELEMENTS) return true;
  return result.canvasRatio >= CANVAS_FALLBACK_RATIO;
}

/** Draw numbered Set-of-Mark badges onto a PNG screenshot (data URL in, data URL out). */
export async function annotateDomScreenshot(
  pngBase64: string,
  elements: DomVisionElement[],
  viewport: { width: number; height: number }
): Promise<string | null> {
  if (!pngBase64 || elements.length === 0) return null;
  const raw = pngBase64.replace(/^data:image\/png;base64,/, "");
  try {
    const { createCanvas, loadImage } = await import("@napi-rs/canvas");
    const image = await loadImage(Buffer.from(raw, "base64"));
    const width = viewport.width > 0 ? viewport.width : image.width;
    const height = viewport.height > 0 ? viewport.height : image.height;
    const scaleX = width > 0 ? image.width / width : 1;
    const scaleY = height > 0 ? image.height / height : 1;
    const canvas = createCanvas(image.width, image.height);
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);

    for (const element of elements) {
      const [x1, y1, x2, y2] = element.box;
      const left = Math.min(x1, x2) * scaleX;
      const top = Math.min(y1, y2) * scaleY;
      const boxWidth = Math.max(2, Math.abs(x2 - x1) * scaleX);
      const boxHeight = Math.max(2, Math.abs(y2 - y1) * scaleY);
      context.lineWidth = 2;
      context.strokeStyle = "rgba(26, 115, 232, 0.95)";
      context.strokeRect(left, top, boxWidth, boxHeight);
      context.fillStyle = "rgba(26, 115, 232, 0.95)";
      context.fillRect(left, top - 16, 22, 16);
      context.fillStyle = "#ffffff";
      context.font = "12px sans-serif";
      context.fillText(String(element.id), left + 5, top - 4);
    }

    return "data:image/png;base64," + canvas.toBuffer("image/png").toString("base64");
  } catch (error) {
    // Annotation is cosmetic: perception still works without the overlay.
    console.error("[vision-dom] annotation failed:", error);
    return null;
  }
}
