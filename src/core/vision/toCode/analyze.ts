/**
 * Image evidence collection for vision-to-code.
 *
 * Three local, offline sources are merged:
 *  1. UI-DETR-1 (existing vision daemon, 127.0.0.1:8095) for element boxes.
 *  2. Pinned PP-OCRv6 (profile `pdf-ocr-rapid` venv) for the visible text.
 *  3. Local colour sampling for the palette and per-region foreground/background.
 *
 * Each source degrades independently: a missing daemon still yields text and
 * colours, a missing OCR model still yields boxes and colours, and the caller
 * always receives explicit warnings instead of invented content.
 */
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureVisionDaemon } from "../../runtime/visionDaemonWake.js";
import { isHexColor } from "./geometry.js";
import type {
  DetectedElement,
  FillRegion,
  ImageAsset,
  ImageEvidence,
  OcrLine,
  PaletteEntry,
  RegionColours,
  VisionToCodeOptions,
} from "./types.js";

const SUPPORTED = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp"]);
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const DETECT_TIMEOUT_MS = 240_000;
const ANALYZE_TIMEOUT_MS = 240_000;
const workerScript = fileURLToPath(new URL("../../../../scripts/vision_image_analyze.py", import.meta.url));

export class VisionToCodeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function visionPort(): number {
  return Number(process.env.SUPERAGENT_VISION_PORT) || 8095;
}

function pythonExecutable(): string {
  return path.join(
    os.homedir(),
    ".superagent-r",
    "venvs",
    "pdf-ocr-rapid",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
}

interface RawAnalysisLine {
  text?: unknown;
  box?: unknown;
  confidence?: unknown;
  textHeight?: unknown;
}

interface RawAnalysis {
  status?: string;
  code?: string;
  message?: string;
  width?: number;
  height?: number;
  background?: string;
  palette?: Array<{ hex?: unknown; share?: unknown }>;
  regions?: Array<{ index?: unknown; bg?: unknown; fg?: unknown }>;
  fills?: Array<{ index?: unknown; box?: unknown; coverage?: unknown; radius?: unknown; growth?: unknown; bg?: unknown; fg?: unknown }>;
  lineFills?: Array<{ index?: unknown; box?: unknown; coverage?: unknown; radius?: unknown; growth?: unknown; bg?: unknown; fg?: unknown }>;
  lines?: RawAnalysisLine[];
  assets?: Array<{ index?: unknown; path?: unknown; width?: unknown; height?: unknown; bytes?: unknown }>;
  engine?: string;
  warnings?: string[];
}

function clampThreshold(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0.3;
  return Math.min(0.9, Math.max(0.1, value));
}

function postJson(port: number, route: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<any> {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path: route,
        method: "POST",
        timeout: timeoutMs,
        headers: { "Content-Type": "application/json", "Content-Length": payload.length },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (response.statusCode !== 200) {
            reject(new Error(`vision daemon responded ${response.statusCode}: ${text.slice(0, 200)}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error("vision daemon returned non-JSON output"));
          }
        });
      },
    );
    request.on("timeout", () => {
      request.destroy(new Error(`vision daemon timed out after ${timeoutMs}ms`));
    });
    request.on("error", reject);
    if (signal) {
      const abort = () => request.destroy(new Error("cancelled"));
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    }
    request.end(payload);
  });
}

async function detectElements(
  imagePath: string,
  threshold: number,
  signal?: AbortSignal,
): Promise<DetectedElement[]> {
  await ensureVisionDaemon({ port: visionPort(), timeoutMs: 90_000 });
  const response = await postJson(visionPort(), "/detect", { image_path: imagePath, threshold }, DETECT_TIMEOUT_MS, signal);
  if (!response || !Array.isArray(response.elements)) {
    throw new Error(String(response?.error || "vision daemon returned no elements"));
  }
  const elements: DetectedElement[] = [];
  for (const raw of response.elements.slice(0, 400)) {
    const box = raw?.box;
    if (!Array.isArray(box) || box.length !== 4 || !box.every((value: unknown) => typeof value === "number")) continue;
    const clamped = [Math.max(0, box[0]), Math.max(0, box[1]), Math.max(0, box[2]), Math.max(0, box[3])];
    if (clamped[2] <= clamped[0] || clamped[3] <= clamped[1]) continue;
    elements.push({
      id: typeof raw.id === "number" ? raw.id : elements.length + 1,
      label: typeof raw.label === "string" ? raw.label : "text",
      score: typeof raw.score === "number" ? raw.score : 0,
      box: clamped as DetectedElement["box"],
    });
  }
  return elements;
}

function runWorker(request: unknown, signal?: AbortSignal): Promise<RawAnalysis> {
  const python = pythonExecutable();
  const payload = Buffer.from(JSON.stringify(request), "utf8");
  return new Promise((resolve, reject) => {
    const child = spawn(python, [workerScript], {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, OMP_NUM_THREADS: "4", OPENBLAS_NUM_THREADS: "4" },
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      if (error) {
        reject(error);
        return;
      }
      const line = stdout
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .filter((entry) => entry.startsWith("{"))
        .pop();
      if (!line) {
        reject(new Error(stderr.trim().slice(0, 300) || "image analysis worker returned no JSON"));
        return;
      }
      try {
        resolve(JSON.parse(line) as RawAnalysis);
      } catch {
        reject(new Error("image analysis worker returned invalid JSON"));
      }
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`image analysis worker timed out after ${ANALYZE_TIMEOUT_MS}ms`));
    }, ANALYZE_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 4_000_000) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 64_000) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      finish(new Error(`cannot start image analysis worker: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && !stdout.includes('"status"')) {
        finish(new Error(stderr.trim().slice(0, 300) || `image analysis worker exited with ${code}`));
        return;
      }
      finish(null);
    });
    if (signal) {
      const abort = () => {
        child.kill();
        finish(new Error("cancelled"));
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    }
    child.stdin.end(payload);
  });
}

function normalizePalette(raw: RawAnalysis["palette"]): PaletteEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry) => typeof entry?.hex === "string" && isHexColor(entry.hex))
    .slice(0, 10)
    .map((entry) => ({ hex: entry.hex as string, share: typeof entry.share === "number" ? entry.share : 0 }));
}

function normalizeRegions(raw: RawAnalysis["regions"]): RegionColours[] {
  if (!Array.isArray(raw)) return [];
  const regions: RegionColours[] = [];
  for (const entry of raw) {
    if (typeof entry?.index !== "number") continue;
    if (typeof entry.bg !== "string" || !isHexColor(entry.bg)) continue;
    regions.push({ index: entry.index, bg: entry.bg, fg: typeof entry.fg === "string" && isHexColor(entry.fg) ? entry.fg : "" });
  }
  return regions;
}

function normalizeLines(raw: RawAnalysis["lines"]): OcrLine[] {
  if (!Array.isArray(raw)) return [];
  const lines: OcrLine[] = [];
  for (const entry of raw) {
    if (typeof entry?.text !== "string" || !entry.text.trim()) continue;
    const box = entry.box;
    if (!Array.isArray(box) || box.length !== 4 || !box.every((value) => typeof value === "number")) continue;
    lines.push({
      text: entry.text.trim().slice(0, 200),
      box: [box[0], box[1], box[2], box[3]] as OcrLine["box"],
      confidence: typeof entry.confidence === "number" ? entry.confidence : 0,
      ...(typeof entry.textHeight === "number" && entry.textHeight > 0
        ? { textHeight: Math.min(400, Math.round(entry.textHeight)) }
        : {}),
    });
  }
  return lines;
}

async function normalizeAssets(
  raw: RawAnalysis["assets"],
  assetDir: string,
  signal?: AbortSignal,
): Promise<ImageAsset[]> {
  if (!Array.isArray(raw)) return [];
  const root = path.resolve(assetDir);
  const assets: ImageAsset[] = [];
  for (const entry of raw.slice(0, 20)) {
    if (typeof entry?.index !== "number" || typeof entry.path !== "string") continue;
    const resolved = path.resolve(entry.path);
    const relative = path.relative(root, resolved);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
    if (!resolved.toLowerCase().endsWith(".png")) continue;
    const stat = await fs.stat(resolved).catch(() => null);
    if (!stat || !stat.isFile() || stat.size <= 0 || stat.size > 8 * 1024 * 1024) continue;
    assets.push({
      index: entry.index,
      path: resolved,
      width: typeof entry.width === "number" ? Math.round(entry.width) : 0,
      height: typeof entry.height === "number" ? Math.round(entry.height) : 0,
      bytes: stat.size,
    });
    if (signal?.aborted) break;
  }
  return assets;
}

function normalizeFills(raw: RawAnalysis["fills"], width: number, height: number): FillRegion[] {
  if (!Array.isArray(raw)) return [];
  const fills: FillRegion[] = [];
  for (const entry of raw) {
    if (typeof entry?.index !== "number") continue;
    const box = entry.box;
    if (!Array.isArray(box) || box.length !== 4 || !box.every((value) => typeof value === "number")) continue;
    const [x1, y1, x2, y2] = box;
    if (x2 - x1 < 6 || y2 - y1 < 6) continue;
    fills.push({
      index: entry.index,
      box: [
        Math.max(0, Math.min(width, x1)),
        Math.max(0, Math.min(height, y1)),
        Math.max(0, Math.min(width, x2)),
        Math.max(0, Math.min(height, y2)),
      ],
      coverage: typeof entry.coverage === "number" ? entry.coverage : 0,
      radius: typeof entry.radius === "number" ? Math.max(0, Math.min(32, entry.radius)) : 0,
      growth: typeof entry.growth === "number" ? entry.growth : 0,
      ...(typeof entry.bg === "string" && isHexColor(entry.bg) ? { bg: entry.bg } : {}),
      ...(typeof entry.fg === "string" && isHexColor(entry.fg) ? { fg: entry.fg } : {}),
    });
  }
  return fills;
}

export async function analyzeImage(
  imagePath: string,
  cwd: string,
  options: VisionToCodeOptions = {},
  signal?: AbortSignal,
): Promise<ImageEvidence> {
  const resolved = path.resolve(cwd, imagePath);
  const link = await fs.lstat(resolved).catch(() => null);
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat || !stat.isFile()) throw new VisionToCodeError("image_missing", `Image not found: ${resolved}`);
  // The analyzer refuses symlinked inputs; reject them here so both layers agree.
  if (link?.isSymbolicLink()) {
    throw new VisionToCodeError("unsupported_image", "Symbolic links are not accepted as screenshot inputs.");
  }
  if (!SUPPORTED.has(path.extname(resolved).toLowerCase())) {
    throw new VisionToCodeError("unsupported_image", "Supported formats: png, jpg, jpeg, webp, bmp.");
  }
  if (stat.size > MAX_IMAGE_BYTES) throw new VisionToCodeError("image_too_large", "Image exceeds the 25 MiB limit.");

  const warnings: string[] = [];
  const threshold = clampThreshold(options.threshold);

  let elements: DetectedElement[] = [];
  try {
    elements = await detectElements(resolved, threshold, signal);
  } catch (error: any) {
    warnings.push(
      `ui-detection-unavailable: ${String(error?.message || error).slice(0, 200)}. ` +
        "Layout falls back to OCR text boxes; run `bun scripts/setup-vision-venv.ts --download-model` to enable UI-DETR-1.",
    );
  }

  let analysis: RawAnalysis | null = null;
  try {
    analysis = await runWorker(
      {
        imagePath: resolved,
        boxes: elements.map((element) => element.box),
        skipOcr: options.skipOcr === true,
        ...(options.assetDir
          ? {
              assetDir: options.assetDir,
              assetBoxes: elements
                .filter((element) => element.label === "image" || element.label === "iframe")
                .map((element) => element.box),
            }
          : {}),
      },
      signal,
    );
    if (analysis.status !== "ok") {
      warnings.push(`image-analysis-failed: ${analysis.code ?? "unknown"} ${analysis.message ?? ""}`.trim());
      analysis = null;
    }
  } catch (error: any) {
    warnings.push(`image-analysis-unavailable: ${String(error?.message || error).slice(0, 200)}`);
    analysis = null;
  }

  if (analysis?.warnings) warnings.push(...analysis.warnings.map((entry) => String(entry).slice(0, 200)));

  const palette = normalizePalette(analysis?.palette);
  const lines = normalizeLines(analysis?.lines);
  const regions = normalizeRegions(analysis?.regions);
  const width = Math.max(
    8,
    Math.round(
      analysis?.width ??
        Math.max(...elements.map((element) => element.box[2]), ...lines.map((line) => line.box[2]), 0),
    ),
  );
  const height = Math.max(
    8,
    Math.round(
      analysis?.height ??
        Math.max(...elements.map((element) => element.box[3]), ...lines.map((line) => line.box[3]), 0),
    ),
  );
  elements = elements.map((element) => ({
    ...element,
    box: [
      Math.min(width, element.box[0]),
      Math.min(height, element.box[1]),
      Math.min(width, element.box[2]),
      Math.min(height, element.box[3]),
    ] as DetectedElement["box"],
  }));
  const fills = normalizeFills(analysis?.fills, width, height);
  const lineFills = normalizeFills(analysis?.lineFills, width, height);
  const assets = options.assetDir ? await normalizeAssets(analysis?.assets, options.assetDir, signal) : [];

  if (!elements.length && !lines.length) {
    throw new VisionToCodeError(
      "no_evidence",
      "Neither UI detection nor OCR produced usable evidence for this image. " +
        "Check that the screenshot is a rendered interface (not a photo) and that the local vision stack is provisioned.",
    );
  }
  if (!palette.length) warnings.push("palette-unavailable: no colour sampling backend was reachable");

  return {
    width,
    height,
    background: typeof analysis?.background === "string" && isHexColor(analysis.background) ? analysis.background : "#ffffff",
    palette,
    elements,
    lines,
    regions,
    fills,
    lineFills,
    ...(assets.length
      ? { assets, assetBaseDir: options.assetBaseDir ?? options.assetDir }
      : {}),
    ocrEngine: typeof analysis?.engine === "string" ? analysis.engine : "none",
    detectionEngine: elements.length ? "ui-detr-1" : "none",
    warnings,
  };
}
