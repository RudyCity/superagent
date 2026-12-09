/**
 * Surface-aware prompt policy for visual content. The wire format stays identical
 * everywhere; only the "may I emit it / must I stay plain" bit changes per client.
 */
import { VISUAL_LIMITS } from './visualBlocks.js';

export type VisualSurface = 'tline' | 'chrome' | 'cli' | 'mcp' | 'unknown';

export function resolveVisualSurface(clientMode?: string | null): VisualSurface {
  const mode = String(clientMode || '').toLowerCase();
  if (!mode) return 'unknown';
  if (mode === 'tline') return 'tline';
  if (mode.includes('chrome') || mode.includes('extension') || mode === 'ext') return 'chrome';
  if (mode === 'cli' || mode.includes('terminal') || mode.includes('ink')) return 'cli';
  if (mode === 'mcp' || mode.includes('mcp')) return 'mcp';
  return 'unknown';
}

const RICH_POLICY = `# VISUAL CONTENT (contract v1)
- You MAY add one visual block to a reply when it explains numbers, trends, or a flow better than prose. Fences: \`\`\`chart, \`\`\`card, \`\`\`mermaid, \`\`\`svg.
- chart JSON: {"v":1,"type":"bar|line|area|sparkline|donut|kpi","title","unit","labels":[],"series":[{"name","values":[]}]}. Single series may use "data":[{"label","value"}].
- card JSON: {"v":1,"type":"stat|progress|comparison|timeline|facts","title","items":[{"label","value","delta","state"}]}. stat also accepts value/delta/trend.
- Flowchart: \`\`\`mermaid with "graph LR|TB" plus "A[Label] --> B{Label}". Sequence: "sequenceDiagram" with participant/message lines and optional alt/else/opt blocks.
- Keep every block small: <= ${VISUAL_LIMITS.points} points, <= ${VISUAL_LIMITS.series} series, <= ${VISUAL_LIMITS.items} card items. Never inline raw HTML; an \`\`\`svg fence must be static SVG without script or event handlers.
- Always state the headline number in the sentence around the block: clients that cannot render a block fall back to showing the fence as code.`;

const PLAIN_POLICY = `# VISUAL CONTENT (contract v1 — terminal surface)
- This surface renders plain terminal text. Do NOT emit \`\`\`chart, \`\`\`card, \`\`\`mermaid, or \`\`\`svg fences.
- Express numbers and trends as short prose or ASCII rows. Do not rely on bold, headings, or markdown tables here.`;

const NEUTRAL_POLICY = `# VISUAL CONTENT (contract v1)
- Markdown is rendered by an unknown host. Visual fences are allowed but optional, and the host may not render them.
- Keep the key numbers in the prose too, so a host that shows the fence as code still communicates the result. Never inline raw HTML.`;

export function buildVisualContentPolicy(surface: VisualSurface): string {
  if (surface === 'tline' || surface === 'chrome') return RICH_POLICY;
  if (surface === 'cli') return PLAIN_POLICY;
  return NEUTRAL_POLICY;
}
