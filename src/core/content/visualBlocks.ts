/**
 * Visual content contract v1 — the portable payload the Core emits and every
 * client (T-Line, Chrome sidepanel, CLI, MCP hosts) may render.
 *
 * The Core never renders: it validates agent-authored fenced blocks and returns
 * inert data. Unknown or invalid bodies stay in the markdown, so a client that
 * cannot render a block still shows the original fence instead of losing text.
 */

export const VISUAL_CONTENT_VERSION = 1 as const;

export const VISUAL_LIMITS = {
  points: 40,
  series: 6,
  items: 24,
  svgBytes: 200_000,
  specChars: 60_000,
} as const;

export type VisualChartType = 'bar' | 'line' | 'area' | 'sparkline' | 'donut' | 'kpi';
export type VisualCardType = 'stat' | 'progress' | 'comparison' | 'timeline' | 'facts';
export type VisualDiagramFormat = 'flowchart' | 'sequence';
export type VisualKind = 'chart' | 'card' | 'diagram' | 'svg';

export interface VisualChartPoint {
  label: string;
  value: number;
}

export interface VisualChartSeries {
  name: string;
  values: number[];
}

export interface VisualChartSpec {
  type: VisualChartType;
  title?: string;
  unit?: string;
  caption?: string;
  labels: string[];
  series: VisualChartSeries[];
  data: VisualChartPoint[];
  value?: string;
  delta?: string;
}

export interface VisualCardItem {
  label: string;
  value?: string;
  max?: number;
  delta?: string;
  detail?: string;
  state?: 'done' | 'active' | 'pending';
}

export interface VisualCardSpec {
  type: VisualCardType;
  title?: string;
  unit?: string;
  caption?: string;
  value?: string;
  delta?: string;
  trend?: number[];
  items: VisualCardItem[];
}

export type VisualBlock =
  | { kind: 'chart'; v: 1; spec: VisualChartSpec }
  | { kind: 'card'; v: 1; spec: VisualCardSpec }
  | { kind: 'diagram'; v: 1; format: VisualDiagramFormat; source: string }
  | { kind: 'svg'; v: 1; markup: string };

export type VisualWarningCode =
  | 'malformed-fence'
  | 'invalid-spec'
  | 'unsupported-version'
  | 'over-limit'
  | 'unsafe-svg';

export interface VisualWarning {
  code: VisualWarningCode;
  fence: string;
  message: string;
}

export type VisualParseResult =
  | { ok: true; block: VisualBlock }
  | { ok: false; code: VisualWarningCode; message: string };

const CHART_TYPES: VisualChartType[] = ['bar', 'line', 'area', 'sparkline', 'donut', 'kpi'];
const CARD_TYPES: VisualCardType[] = ['stat', 'progress', 'comparison', 'timeline', 'facts'];
const DIAGRAM_LANGS = new Set(['mermaid', 'flowchart', 'sequence']);
const FENCE_LANGS = new Set(['chart', 'card', 'svg', ...DIAGRAM_LANGS]);

function text(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function number(value: unknown): number | null {
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function parseJson(body: string): Record<string, unknown> | null {
  if (!body.trim() || body.length > VISUAL_LIMITS.specChars) return null;
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readVersion(source: Record<string, unknown>): number {
  const raw = source.v ?? source.version;
  const numeric = typeof raw === 'number' ? raw : 1;
  return Number.isFinite(numeric) ? numeric : 1;
}

export function parseChartSpec(source: Record<string, unknown>): VisualParseResult {
  const type = CHART_TYPES.includes(source.type as VisualChartType) ? (source.type as VisualChartType) : null;
  const data: VisualChartPoint[] = [];
  if (Array.isArray(source.data)) {
    for (const entry of source.data.slice(0, VISUAL_LIMITS.points)) {
      if (!entry || typeof entry !== 'object') continue;
      const point = entry as Record<string, unknown>;
      const value = number(point.value);
      if (value === null) continue;
      data.push({ label: text(point.label) ?? String(data.length + 1), value });
    }
  }

  const series: VisualChartSeries[] = [];
  if (Array.isArray(source.series)) {
    for (const entry of source.series.slice(0, VISUAL_LIMITS.series)) {
      if (!entry || typeof entry !== 'object') continue;
      const row = entry as Record<string, unknown>;
      const values = Array.isArray(row.values)
        ? row.values.slice(0, VISUAL_LIMITS.points).map(number).filter((value): value is number => value !== null)
        : [];
      if (values.length === 0) continue;
      series.push({ name: text(row.name) ?? `series ${series.length + 1}`, values });
    }
  }

  let labels: string[] = Array.isArray(source.labels)
    ? source.labels.slice(0, VISUAL_LIMITS.points).map(label => String(label))
    : [];
  if (series.length > 0) {
    const width = Math.min(...series.map(item => item.values.length));
    series.forEach(item => { item.values = item.values.slice(0, width); });
    labels = labels.slice(0, width);
    while (labels.length < width) labels.push(String(labels.length + 1));
  } else if (data.length > 0) {
    labels = data.map(point => point.label);
  }

  if (type === 'area' && series.length === 0 && data.length > 0) {
    series.push({ name: text(source.title) ?? 'value', values: data.map(point => point.value) });
    labels = data.map(point => point.label);
  }

  const value = text(source.value);
  const usable = series.length > 0 || data.length > 0;
  if (!type) return { ok: false, code: 'invalid-spec', message: 'Unknown chart type.' };
  if (type === 'kpi' && !value && !usable) {
    return { ok: false, code: 'invalid-spec', message: 'A kpi chart needs value or data.' };
  }
  if (type !== 'kpi' && !usable) {
    return { ok: false, code: 'invalid-spec', message: 'A chart needs data or series points.' };
  }

  return {
    ok: true,
    block: {
      kind: 'chart',
      v: 1,
      spec: {
        type,
        title: text(source.title),
        unit: text(source.unit),
        caption: text(source.caption),
        labels,
        series,
        data,
        value,
        delta: text(source.delta),
      },
    },
  };
}

export function parseCardSpec(source: Record<string, unknown>): VisualParseResult {
  const type = CARD_TYPES.includes(source.type as VisualCardType) ? (source.type as VisualCardType) : null;
  if (!type) return { ok: false, code: 'invalid-spec', message: 'Unknown card type.' };

  const items: VisualCardItem[] = [];
  if (Array.isArray(source.items)) {
    for (const entry of source.items.slice(0, VISUAL_LIMITS.items)) {
      if (!entry || typeof entry !== 'object') continue;
      const row = entry as Record<string, unknown>;
      const label = text(row.label);
      if (!label) continue;
      const max = number(row.max);
      const state = row.state === 'done' || row.state === 'active' || row.state === 'pending' ? row.state : undefined;
      items.push({
        label,
        value: text(row.value),
        max: max !== null && max > 0 ? max : undefined,
        delta: text(row.delta),
        detail: text(row.detail),
        state,
      });
    }
  }

  const value = text(source.value);
  if (type === 'stat' && !value && !items[0]?.value) {
    return { ok: false, code: 'invalid-spec', message: 'A stat card needs value or one item value.' };
  }
  if (type !== 'stat' && items.length === 0) {
    return { ok: false, code: 'invalid-spec', message: 'This card needs at least one item.' };
  }

  const trend = Array.isArray(source.trend)
    ? source.trend.slice(0, VISUAL_LIMITS.points).map(number).filter((value): value is number => value !== null)
    : [];

  return {
    ok: true,
    block: {
      kind: 'card',
      v: 1,
      spec: {
        type,
        title: text(source.title),
        unit: text(source.unit),
        caption: text(source.caption),
        value,
        delta: text(source.delta),
        trend: trend.length > 1 ? trend : undefined,
        items,
      },
    },
  };
}

export function parseDiagram(source: string): VisualParseResult {
  const firstLine = source.split('\n').map(line => line.trim()).find(Boolean) ?? '';
  const format: VisualDiagramFormat | null = /^sequenceDiagram\b/i.test(firstLine)
    ? 'sequence'
    : /^(?:graph|flowchart)\s+(?:TB|TD|BT|LR|RL)\b/i.test(firstLine)
      ? 'flowchart'
      : null;
  if (!format) {
    return { ok: false, code: 'invalid-spec', message: 'Diagram must start with sequenceDiagram or graph/flowchart DIR.' };
  }
  return { ok: true, block: { kind: 'diagram', v: 1, format, source } };
}

export function parseSvg(source: string): VisualParseResult {
  if (!/<svg[\s>]/i.test(source)) {
    return { ok: false, code: 'invalid-spec', message: 'SVG block has no <svg> root.' };
  }
  if (Buffer.byteLength(source, 'utf8') > VISUAL_LIMITS.svgBytes) {
    return { ok: false, code: 'over-limit', message: 'SVG block exceeds the byte limit.' };
  }
  if (/<script\b/i.test(source) || /\son[a-z]+\s*=/i.test(source)) {
    return { ok: false, code: 'unsafe-svg', message: 'SVG block contains script or inline event handlers.' };
  }
  return { ok: true, block: { kind: 'svg', v: 1, markup: source } };
}

/** Validates one fence body. Language decides the shape, never the client. */
export function parseVisualBlock(lang: string, body: string): VisualParseResult {
  const language = lang.trim().toLowerCase();
  if (!FENCE_LANGS.has(language)) {
    return { ok: false, code: 'unsupported-version', message: `Unknown visual fence "${lang}".` };
  }
  if (language === 'svg') return parseSvg(body);
  if (DIAGRAM_LANGS.has(language)) return parseDiagram(body);

  const source = parseJson(body);
  if (!source) return { ok: false, code: 'invalid-spec', message: 'Fence body is not a JSON object.' };
  const version = readVersion(source);
  if (version > VISUAL_CONTENT_VERSION) {
    return { ok: false, code: 'unsupported-version', message: `Visual spec v${version} is newer than v${VISUAL_CONTENT_VERSION}.` };
  }
  return language === 'chart' ? parseChartSpec(source) : parseCardSpec(source);
}

export interface VisualExtraction {
  blocks: VisualBlock[];
  warnings: VisualWarning[];
}

/**
 * Scans assistant markdown for visual fences. The markdown is never mutated:
 * callers may keep rendering it verbatim for clients without a renderer.
 */
export function extractVisualBlocks(markdown: string): VisualExtraction {
  const blocks: VisualBlock[] = [];
  const warnings: VisualWarning[] = [];
  if (!markdown) return { blocks, warnings };

  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  let index = 0;
  while (index < lines.length) {
    const trimmed = lines[index].trim();
    if (!trimmed.startsWith('```')) {
      index += 1;
      continue;
    }
    const lang = trimmed.slice(3).trim().split(/\s+/)[0] ?? '';
    const body: string[] = [];
    index += 1;
    let closed = false;
    while (index < lines.length) {
      if (lines[index].trim().startsWith('```')) {
        closed = true;
        index += 1;
        break;
      }
      body.push(lines[index]);
      index += 1;
    }
    if (!closed) {
      warnings.push({ code: 'malformed-fence', fence: lang, message: 'Fence opened but never closed.' });
      break;
    }
    if (!FENCE_LANGS.has(lang.toLowerCase())) continue;
    const parsed = parseVisualBlock(lang, body.join('\n'));
    if (parsed.ok) blocks.push(parsed.block);
    else warnings.push({ code: parsed.code, fence: lang, message: parsed.message });
  }

  return { blocks, warnings };
}

/**
 * Adds `blocks` to a stored message without touching its text. Clients that do
 * not read `blocks` keep rendering the same markdown.
 */
export function attachVisualBlocks<T extends { role?: unknown; content?: unknown; text?: unknown }>(
  message: T,
): T & { blocks?: VisualBlock[] } {
  const role = typeof message.role === 'string' ? message.role : '';
  if (role !== 'assistant' && role !== 'user') return message;
  const text = typeof message.content === 'string'
    ? message.content
    : typeof message.text === 'string'
      ? message.text
      : '';
  if (!text) return message;
  const { blocks } = extractVisualBlocks(text);
  return blocks.length > 0 ? { ...message, blocks } : message;
}

/** Compact capability descriptor advertised to clients that negotiate support. */
export function describeVisualContentCapabilities() {
  return {
    visualContent: VISUAL_CONTENT_VERSION,
    kinds: ['chart', 'card', 'diagram', 'svg'] as VisualKind[],
    chartTypes: [...CHART_TYPES],
    cardTypes: [...CARD_TYPES],
    diagramFormats: ['flowchart', 'sequence'] as VisualDiagramFormat[],
    limits: { ...VISUAL_LIMITS },
  };
}
