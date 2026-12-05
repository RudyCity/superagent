/**
 * mcpOAuthAccessSetupPage.ts - Owner-facing access setup page for MCP OAuth.
 *
 * Rendered after the one-time bootstrap code is verified and before the
 * authorization code returns to the client. The operator grants project
 * capabilities to the connection being authorized and may queue pending native
 * active-rule requests for the selected project roots.
 *
 * The page never writes the native host registry; the SuperAgent Tray remains
 * the only writer and still requires its attended dialog.
 *
 * Layout follows the workspace r-ui doctrine: single-screen canvas with an
 * internal scroll pane, 4/8pt rhythm, uniform 1px perimeters, componentized
 * checkbox/switch controls over the native inputs, and colors that resolve
 * exclusively to the page tokens declared in mcpOAuthPageAssets.ts.
 */

import { MCP_OAUTH_PAGE_STYLES, escapeHtml } from "./mcpOAuthPageAssets.js";
import { PROJECT_ACCESS_CAPABILITIES } from "../project/projectAccessPolicy.js";
import type { AccessSetupProject, ActiveRulesSummary } from "./mcpOAuthAccessSetup.js";

export interface AccessSetupPageRequest {
  ticket: string;
  clientId: string;
  connectionName?: string;
  projects: AccessSetupProject[];
  rules: ActiveRulesSummary;
  error?: string;
}

/** Day-to-day capability set pre-selected for the operator. */
const DEFAULT_CAPABILITIES = new Set(["read", "write", "execute"]);

const CAPABILITY_LABELS: Record<string, string> = {
  read: "Read",
  write: "Write",
  execute: "Execute",
  git: "Git",
  worktree: "Worktree",
  planning: "Planning",
  chain: "Chain",
};

const CHECK_SVG = `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7"/></svg>`;

const SETUP_STYLES = `
    body { height: 100dvh; overflow-y: hidden; padding: 16px; }
    .setup-shell {
      max-width: 820px;
      max-height: calc(100dvh - 32px);
      padding: 0;
    }
    .setup-header {
      padding: 16px 24px 12px;
    }
    .setup-header h1 {
      font-size: 20px;
      line-height: 1.2;
      letter-spacing: -0.02em;
      font-weight: 600;
    }
    .setup-header .subtitle {
      margin-top: 6px;
      font-size: 13px;
      line-height: 1.5;
      color: var(--text-muted);
    }
    .setup-identity {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: 12px;
      padding: 8px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--card-surface);
      font-size: 12px;
      color: var(--text-muted);
    }
    .setup-identity-dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: var(--primary);
      flex: none;
    }
    .setup-identity code {
      font-family: var(--font-mono);
      font-size: 11.5px;
      letter-spacing: 0.01em;
      color: var(--text);
      overflow-wrap: anywhere;
    }

    .setup-ribbon {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      border-top: 1px solid var(--border);
      border-bottom: 1px solid var(--border);
      background: var(--card-surface);
    }
    .ribbon-item {
      padding: 8px 24px;
      display: flex;
      align-items: baseline;
      gap: 8px;
    }
    .ribbon-item + .ribbon-item { border-left: 1px solid var(--border); }
    .ribbon-key {
      font-size: 11px;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--text-muted);
    }
    .ribbon-val {
      font-family: var(--font-mono);
      font-size: 13px;
      font-variant-numeric: tabular-nums;
      color: var(--text);
    }

    .setup-header,
    .setup-ribbon,
    .setup-actions { flex: 0 0 auto; }
    .setup-scroll {
      position: relative;
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      scrollbar-width: thin;
      scrollbar-color: var(--secondary-border) transparent;
    }
    .setup-scroll::-webkit-scrollbar { width: 8px; }
    .setup-scroll::-webkit-scrollbar-thumb {
      background: var(--secondary-border);
      border-radius: 999px;
    }

    .setup-section { padding: 16px 24px; }
    .setup-section + .setup-section { border-top: 1px solid var(--border); }
    .section-head {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 8px;
    }
    .section-head h2 {
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--text-muted);
    }
    .section-head p {
      margin-top: 6px;
      font-size: 12.5px;
      line-height: 1.5;
      color: var(--text-muted);
      max-width: 62ch;
    }

    .setup-error {
      margin: 20px 24px 0;
      padding: 10px 12px;
      border: 1px solid var(--danger-border);
      border-radius: 8px;
      background: var(--danger-soft);
      color: var(--danger-text);
      font-size: 12.5px;
      line-height: 1.5;
    }

    /* Bulk selection toolbar; revealed by the page script, so the form stays usable without JS. */
    .bulk-bar {
      display: flex;
      align-items: center;
      flex-wrap: nowrap;
      gap: 6px;
      margin-bottom: 12px;
      padding: 6px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--card-bg);
      overflow-x: auto;
      scrollbar-width: none;
      -webkit-mask-image: linear-gradient(to right, transparent, black 10px, black calc(100% - 10px), transparent);
      mask-image: linear-gradient(to right, transparent, black 10px, black calc(100% - 10px), transparent);
    }
    .bulk-bar::-webkit-scrollbar { display: none; }
    .bulk-bar[hidden] { display: none; }
    .bulk-divider {
      width: 1px;
      height: 16px;
      background: var(--border);
      flex: none;
      margin: 0 2px;
    }
    .bulk-caps {
      display: flex;
      gap: 6px;
      flex: none;
    }
    .bulk-btn {
      height: 26px;
      padding: 0 10px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      border: 1px solid var(--secondary-border);
      border-radius: 999px;
      background: transparent;
      color: var(--text-muted);
      font-family: var(--font-sans);
      font-size: 11.5px;
      line-height: 1;
      white-space: nowrap;
      cursor: pointer;
      transition: border-color 180ms cubic-bezier(0.16, 1, 0.3, 1),
                  background-color 180ms cubic-bezier(0.16, 1, 0.3, 1),
                  color 180ms cubic-bezier(0.16, 1, 0.3, 1);
    }
    .bulk-btn:hover { border-color: var(--border-strong); color: var(--text); }
    .bulk-btn:active { transform: scale(0.975); }
    .bulk-btn:focus-visible {
      outline: 2px solid var(--border-focus);
      outline-offset: 2px;
    }
    .bulk-btn[aria-pressed="true"] {
      border-color: var(--accent-border);
      background: var(--accent-soft);
      color: var(--text);
    }
    .bulk-count {
      margin-left: auto;
      font-family: var(--font-mono);
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      color: var(--text-muted);
      white-space: nowrap;
    }

    .project-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      grid-auto-rows: 1fr;
      gap: 8px;
    }
    /* An odd last card fills the row instead of leaving a large empty cell. */
    .project-grid > .project-card:last-child:nth-child(odd) {
      grid-column: 1 / -1;
    }
    @media (min-width: 700px) {
      /* A full-row card uses its width: identity on the left, capabilities right. */
      .project-grid > .project-card:last-child:nth-child(odd) {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        grid-template-areas: "head caps" "rule rule";
        align-items: start;
        gap: 0;
        row-gap: 12px;
        column-gap: 16px;
      }
      .project-grid > .project-card:last-child:nth-child(odd) .project-head { grid-area: head; }
      .project-grid > .project-card:last-child:nth-child(odd) .cap-row {
        grid-area: caps;
        justify-content: flex-end;
        align-self: center;
      }
      .project-grid > .project-card:last-child:nth-child(odd) .rule-row { grid-area: rule; }
    }
    .project-card {
      border: 1px solid var(--border);
      border-radius: 12px;
      background: var(--card-surface);
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      transition: border-color 180ms cubic-bezier(0.16, 1, 0.3, 1),
                  background-color 180ms cubic-bezier(0.16, 1, 0.3, 1);
      animation: setup-in 240ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
      animation-delay: calc(var(--i, 0) * 35ms);
    }
    .project-card:hover { border-color: var(--border-strong); }
    .project-card:has(input[name="project"]:checked) {
      border-color: var(--accent-border);
      background: var(--accent-soft);
    }

    .project-head {
      position: relative;
      display: flex;
      align-items: flex-start;
      gap: 10px;
      cursor: pointer;
    }
    .project-text { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1; }
    .project-name {
      font-size: 13.5px;
      font-weight: 600;
      line-height: 1.3;
      color: var(--text);
    }
    .project-path {
      font-family: var(--font-mono);
      font-size: 11px;
      line-height: 1.4;
      color: var(--text-muted);
      overflow-wrap: anywhere;
    }
    .project-tag {
      flex: none;
      border: 1px solid var(--badge-border);
      border-radius: 999px;
      padding: 2px 8px;
      font-size: 10.5px;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: var(--text-muted);
    }

    .check {
      width: 16px;
      height: 16px;
      margin-top: 2px;
      border: 1px solid var(--secondary-border);
      border-radius: 4px;
      background: var(--bg);
      color: transparent;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      transition: background-color 180ms cubic-bezier(0.16, 1, 0.3, 1),
                  border-color 180ms cubic-bezier(0.16, 1, 0.3, 1),
                  color 180ms cubic-bezier(0.16, 1, 0.3, 1);
    }
    input[name="project"]:checked + .check {
      background: var(--primary);
      border-color: var(--primary);
      color: var(--primary-text);
    }
    input[name="project"]:focus-visible + .check {
      outline: 2px solid var(--border-focus);
      outline-offset: 2px;
    }

    .cap-row { display: flex; flex-wrap: wrap; gap: 6px; }
    @supports selector(:has(*)) {
      .project-card .cap-row,
      .project-card .rule-row { opacity: 0.5; }
      .project-card:has(input[name="project"]:checked) .cap-row,
      .project-card:has(input[name="project"]:checked) .rule-row { opacity: 1; }
    }
    .cap-row, .rule-row {
      transition: opacity 180ms cubic-bezier(0.16, 1, 0.3, 1);
    }
    .chip {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 24px;
      padding: 0 10px;
      border: 1px solid var(--secondary-border);
      border-radius: 999px;
      font-size: 11.5px;
      color: var(--text-muted);
      cursor: pointer;
      user-select: none;
      transition: border-color 180ms cubic-bezier(0.16, 1, 0.3, 1),
                  background-color 180ms cubic-bezier(0.16, 1, 0.3, 1),
                  color 180ms cubic-bezier(0.16, 1, 0.3, 1);
    }
    .chip:hover { border-color: var(--border-strong); color: var(--text); }
    .chip-dot {
      width: 5px;
      height: 5px;
      border-radius: 999px;
      background: var(--secondary-border);
      transition: background-color 180ms cubic-bezier(0.16, 1, 0.3, 1);
    }
    .chip:has(input:checked) {
      border-color: var(--accent-border);
      background: var(--accent-soft);
      color: var(--text);
    }
    .chip:has(input:checked) .chip-dot { background: var(--primary); }
    .chip:has(input:focus-visible) {
      outline: 2px solid var(--border-focus);
      outline-offset: 2px;
    }

    .rule-row {
      position: relative;
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding-top: 8px;
      border-top: 1px solid var(--border);
      cursor: pointer;
      font-size: 11.5px;
      line-height: 1.45;
      color: var(--text-muted);
    }
    .switch {
      width: 26px;
      height: 15px;
      margin-top: 1px;
      border-radius: 999px;
      border: 1px solid var(--secondary-border);
      background: var(--bg);
      flex: none;
      position: relative;
      transition: background-color 180ms cubic-bezier(0.16, 1, 0.3, 1),
                  border-color 180ms cubic-bezier(0.16, 1, 0.3, 1);
    }
    .switch-knob {
      position: absolute;
      top: 1px;
      left: 1px;
      width: 11px;
      height: 11px;
      border-radius: 999px;
      background: var(--text-dim);
      transition: transform 200ms cubic-bezier(0.16, 1, 0.3, 1),
                  background-color 180ms cubic-bezier(0.16, 1, 0.3, 1);
    }
    input[name="rule"]:checked + .switch {
      background: var(--accent-soft);
      border-color: var(--accent-border);
    }
    input[name="rule"]:checked + .switch .switch-knob {
      transform: translateX(11px);
      background: var(--primary);
    }
    input[name="rule"]:focus-visible + .switch {
      outline: 2px solid var(--border-focus);
      outline-offset: 2px;
    }

    .setup-notice {
      display: flex;
      gap: 8px;
      padding: 8px 12px;
      border: 1px solid var(--warn-border);
      border-radius: 8px;
      background: var(--warn-bg);
      font-size: 12px;
      line-height: 1.5;
      color: var(--warn-text);
    }
    .setup-notice strong { color: var(--warn-title); font-weight: 600; }
    .setup-notice svg { flex: none; margin-top: 1px; color: var(--warn-title); }

    .empty-state {
      border: 1px dashed var(--secondary-border);
      border-radius: 12px;
      padding: 16px;
      font-size: 12.5px;
      line-height: 1.5;
      color: var(--text-muted);
    }

    .setup-actions {
      display: grid;
      grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr) minmax(0, 1fr);
      gap: 8px;
      padding: 12px 24px;
      border-top: 1px solid var(--border);
      background: var(--card-bg);
    }
    .setup-actions .btn { height: 40px; min-height: 40px; padding: 0 18px; line-height: 1; }
    .setup-actions .btn-approve { order: 1; }
    .setup-actions .btn-ghost { order: 2; }
    .setup-actions .btn-deny { order: 3; }
    .setup-actions .btn:active { transform: scale(0.975); }
    .setup-actions .btn:focus-visible {
      outline: 2px solid var(--border-focus);
      outline-offset: 2px;
      box-shadow: 0 0 0 4px var(--card-bg);
    }
    .btn-ghost {
      background: transparent;
      border-color: var(--secondary-border);
      color: var(--text-muted);
    }
    .btn-ghost:hover {
      background: var(--secondary-hover);
      border-color: var(--border-strong);
      color: var(--text);
    }

    .sr-only {
      position: absolute;
      top: 0;
      left: 0;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      clip-path: inset(50%);
      white-space: nowrap;
      border: 0;
      pointer-events: none;
    }

    @keyframes setup-in {
      from { opacity: 0; transform: translateY(6px); }
      to { opacity: 1; transform: translateY(0); }
    }

    @media (prefers-reduced-motion: reduce) {
      .project-card { animation: none; }
      .check, .chip, .switch, .switch-knob, .project-card, .cap-row, .rule-row { transition: none; }
    }

    @media (max-width: 640px) {
      body { height: auto; min-height: 100dvh; overflow: auto; padding: 12px; }
      .setup-shell { max-height: none; }
      .setup-header, .setup-section, .setup-actions { padding-left: 16px; padding-right: 16px; }
      .ribbon-item { padding: 10px 16px; }
      .ribbon-item:nth-child(2) { display: none; }
      .setup-ribbon { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .setup-actions { grid-template-columns: 1fr; }
      .section-head { flex-direction: column; gap: 4px; align-items: flex-start; }
    }
`;

function renderCapabilities(projectId: string): string {
  return PROJECT_ACCESS_CAPABILITIES.map(capability => {
    const checked = DEFAULT_CAPABILITIES.has(capability) ? " checked" : "";
    const id = `cap-${projectId}-${capability}`;
    return `<label class="chip" for="${escapeHtml(id)}">
              <input class="sr-only" type="checkbox" id="${escapeHtml(id)}" name="cap:${escapeHtml(projectId)}" value="${capability}"${checked}>
              <span class="chip-dot" aria-hidden="true"></span>
              <span>${escapeHtml(CAPABILITY_LABELS[capability] || capability)}</span>
            </label>`;
  }).join("\n              ");
}

function renderBulkCapabilities(): string {
  return PROJECT_ACCESS_CAPABILITIES.map(capability => `<button type="button" class="bulk-btn bulk-cap" data-bulk="cap:${capability}" aria-pressed="false">${escapeHtml(CAPABILITY_LABELS[capability] || capability)}</button>`).join("\n");
}

function renderProject(project: AccessSetupProject, index: number, covered: boolean): string {
  const id = escapeHtml(project.projectId);
  const ruleNote = covered
    ? "Active rule already covers this root."
    : "Queue an allow rule for this root. Tray approval is still required.";
  return `<article class="project-card" style="--i:${index}">
            <label class="project-head" for="project-${id}">
              <input class="sr-only" type="checkbox" id="project-${id}" name="project" value="${id}">
              <span class="check" aria-hidden="true">${CHECK_SVG}</span>
              <span class="project-text">
                <span class="project-name">${escapeHtml(project.name)}</span>
                <span class="project-path">${escapeHtml(project.target)}</span>
              </span>
              <span class="project-tag">${escapeHtml(project.type)}</span>
            </label>
            <div class="cap-row">
              ${renderCapabilities(project.projectId)}
            </div>
            <label class="rule-row" for="rule-${id}">
              <input class="sr-only" type="checkbox" id="rule-${id}" name="rule" value="${id}"${covered ? "" : " checked"}>
              <span class="switch" aria-hidden="true"><span class="switch-knob"></span></span>
              <span>${escapeHtml(ruleNote)}</span>
            </label>
          </article>`;
}

export function accessSetupPage(request: AccessSetupPageRequest): string {
  const coveredProjects = new Set(
    request.projects
      .filter(project => request.rules.coveredRoots.some(root => root === project.target))
      .map(project => project.projectId),
  );
  const projectCards = request.projects.length > 0
    ? request.projects
        .map((project, index) => renderProject(project, index, coveredProjects.has(project.projectId)))
        .join("\n          ")
    : `<div class="empty-state">No enabled projects are registered yet. Register a project first, or skip this step and grant access later from SuperAgent Tray.</div>`;
  const identityLabel = request.connectionName
    ? `${request.connectionName} · ${request.clientId}`
    : request.clientId;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Configure project access // SuperAgent</title>
  <style>${MCP_OAUTH_PAGE_STYLES}${SETUP_STYLES}
  </style>
</head>
<body>
  <div class="card card-wide setup-shell">
    <header class="card-header setup-header">
      <div class="brand-bar">
        <div class="brand">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
          <span>SuperAgent</span>
        </div>
        <div class="status-badge">
          <span class="status-dot"></span>
          <span>Setup required</span>
        </div>
      </div>
      <h1>Configure project access</h1>
      <p class="subtitle">Bootstrap code verified. Grant only what this connection needs, then return to the chat.</p>
      <div class="setup-identity">
        <span class="setup-identity-dot" aria-hidden="true"></span>
        <span>Connection</span>
        <code>${escapeHtml(identityLabel)}</code>
      </div>
    </header>

    <div class="setup-ribbon" role="group" aria-label="Active rule policy summary">
      <div class="ribbon-item"><span class="ribbon-key">Default</span><span class="ribbon-val">${escapeHtml(request.rules.defaultEffect)}</span></div>
      <div class="ribbon-item"><span class="ribbon-key">Rules</span><span class="ribbon-val">${request.rules.ruleCount}</span></div>
      <div class="ribbon-item"><span class="ribbon-key">Roots covered</span><span class="ribbon-val">${request.rules.coveredRoots.length}/${request.projects.length}</span></div>
    </div>

    <div class="setup-scroll">
      <form method="post" action="/oauth/authorize/setup" id="setup-form">
        <input type="hidden" name="ticket" value="${escapeHtml(request.ticket)}">
        ${request.error ? `<div class="setup-error" role="alert">${escapeHtml(request.error)}</div>` : ""}

        <section class="setup-section">
          <div class="section-head">
            <div>
              <h2>Project access</h2>
              <p>Select a project and the capabilities this connection may use. Unselected projects grant nothing.</p>
            </div>
          </div>
          <div class="bulk-bar" id="bulk-bar" hidden>
            <button type="button" class="bulk-btn" data-bulk="all">Select all</button>
            <button type="button" class="bulk-btn" data-bulk="none">Clear</button>
            <span class="bulk-divider" aria-hidden="true"></span>
            <button type="button" class="bulk-btn" data-bulk="preset:read" aria-pressed="false" title="Read and planning only">Read only</button>
            <button type="button" class="bulk-btn" data-bulk="preset:full" aria-pressed="false" title="Every project capability">Full</button>
            <span class="bulk-divider" aria-hidden="true"></span>
            <div class="bulk-caps" role="group" aria-label="Toggle a capability for every selected project">
${renderBulkCapabilities()}
            </div>
            <span class="bulk-count" id="bulk-count" role="status" aria-live="polite"></span>
          </div>
          <div class="project-grid">
          ${projectCards}
          </div>
        </section>

        <section class="setup-section">
          <div class="section-head">
            <div>
              <h2>Active rules</h2>
              <p>The host registry stays read-only here. Queued roots appear in SuperAgent Tray as one pending request.</p>
            </div>
          </div>
          <div class="setup-notice">
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.5 14.5 13H1.5L8 1.5Z"/><path d="M8 6v3.5M8 11.5v.5"/></svg>
            <div><strong>Tray approval still required.</strong> Nothing is allowed until an operator approves the queued rule in the native dialog.</div>
          </div>
        </section>
      </form>
    </div>

    <footer class="setup-actions">
      <button type="submit" form="setup-form" name="decision" value="apply" class="btn btn-approve">Save &amp; return to chat</button>
      <button type="submit" form="setup-form" name="decision" value="skip" formnovalidate class="btn btn-ghost">Skip</button>
      <button type="submit" form="setup-form" name="decision" value="deny" formnovalidate class="btn btn-deny">Deny</button>
    </footer>
  </div>
  <script>
    (function () {
      var bar = document.getElementById('bulk-bar');
      if (!bar) return;
      bar.hidden = false;

      function all(selector) {
        return Array.prototype.slice.call(document.querySelectorAll(selector));
      }
      function projectInputs() { return all('input[name="project"]'); }
      function capInputs(projectId) {
        return all('input[name="cap:' + projectId + '"]');
      }
      function selectedIds() {
        return projectInputs().filter(function (i) { return i.checked; }).map(function (i) { return i.value; });
      }
      function targetIds() {
        var selected = selectedIds();
        return selected.length ? selected : projectInputs().map(function (i) { return i.value; });
      }
      function sync() {
        var ids = targetIds();
        var count = selectedIds().length;
        var total = projectInputs().length;
        var countEl = document.getElementById('bulk-count');
        if (countEl) countEl.textContent = count + ' of ' + total + ' selected';
        all('.bulk-cap').forEach(function (button) {
          var cap = (button.getAttribute('data-bulk') || '').replace('cap:', '');
          var on = ids.length > 0 && ids.every(function (id) {
            return capInputs(id).some(function (input) { return input.value === cap && input.checked; });
          });
          button.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        all('button[data-bulk^="preset:"]').forEach(function (button) {
          var name = (button.getAttribute('data-bulk') || '').slice(7);
          var preset = (PRESETS[name] || []).slice().sort();
          var matches = ids.length > 0 && ids.every(function (id) {
            var checked = checkedCaps(id);
            return checked.length === preset.length &&
              checked.every(function (value, index) { return value === preset[index]; });
          });
          button.setAttribute('aria-pressed', matches ? 'true' : 'false');
        });
      }
      function setProjects(checked) {
        projectInputs().forEach(function (input) { input.checked = checked; });
        sync();
      }
      function toggleCapability(cap) {
        var ids = targetIds();
        var anyOff = ids.some(function (id) {
          return !capInputs(id).some(function (input) { return input.value === cap && input.checked; });
        });
        ids.forEach(function (id) {
          capInputs(id).forEach(function (input) {
            if (input.value === cap) input.checked = anyOff;
          });
        });
        sync();
      }
      var PRESETS = {
        read: ['read', 'planning'],
        full: ['read', 'write', 'execute', 'git', 'worktree', 'planning', 'chain']
      };
      function checkedCaps(projectId) {
        return capInputs(projectId).filter(function (input) { return input.checked; })
          .map(function (input) { return input.value; }).sort();
      }
      function applyPreset(name) {
        var preset = (PRESETS[name] || []).slice().sort();
        targetIds().forEach(function (id) {
          capInputs(id).forEach(function (input) {
            input.checked = preset.indexOf(input.value) !== -1;
          });
        });
        sync();
      }

      bar.addEventListener('click', function (event) {
        var button = event.target && event.target.closest ? event.target.closest('button[data-bulk]') : null;
        if (!button) return;
        var action = button.getAttribute('data-bulk') || '';
        if (action === 'all') setProjects(true);
        else if (action === 'none') setProjects(false);
        else if (action.indexOf('cap:') === 0) toggleCapability(action.slice(4));
        else if (action.indexOf('preset:') === 0) applyPreset(action.slice(7));
      });

      all('input[name="project"]').forEach(function (input) { input.addEventListener('change', sync); });
      all('input[name^="cap:"]').forEach(function (input) { input.addEventListener('change', sync); });
      sync();
    })();
  </script>
</body>
</html>`;
}
