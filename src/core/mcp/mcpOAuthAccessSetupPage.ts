/**
 * mcpOAuthAccessSetupPage.ts - Owner-facing access setup HTML for MCP OAuth.
 *
 * Rendered after the one-time bootstrap code is verified and before the
 * authorization code is returned to the client. The operator picks project
 * capabilities bound to the connection being authorized and may queue pending
 * native active-rule requests for the selected project roots.
 *
 * The page never writes the native host registry itself; the SuperAgent Tray
 * remains the only writer and still requires its attended dialog.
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

/** Default capability set offered to the operator: day-to-day, not destructive. */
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

const SETUP_STYLES = `
    .card.card-wide { max-width: 780px; }
    .setup-intro { padding: 0 1.75rem 1.25rem; }
    .setup-intro p { color: var(--text-muted); font-size: .8125rem; }
    .setup-section { padding: 1.25rem 1.75rem; border-top: 1px solid var(--border); }
    .setup-section-head h2 { font-size: .9375rem; font-weight: 650; letter-spacing: -.01em; }
    .setup-section-head p { color: var(--text-muted); font-size: .8125rem; margin-top: .3125rem; }
    .project-list { display: grid; gap: .625rem; margin-top: 1rem; }
    .project-card { border: 1px solid var(--border); border-radius: 12px; background: var(--card-surface); padding: .875rem; }
    .project-card:hover { border-color: #334155; }
    .project-top { display: flex; align-items: flex-start; gap: .625rem; }
    .project-top input[type="checkbox"] { width: 1rem; height: 1rem; margin-top: .1875rem; accent-color: var(--primary); flex: none; }
    .project-name { font-size: .875rem; font-weight: 600; color: var(--text); }
    .project-path { font-family: var(--font-mono); font-size: .6875rem; color: var(--text-dim); overflow-wrap: anywhere; margin-top: .1875rem; }
    .cap-grid { display: flex; flex-wrap: wrap; gap: .375rem; margin: .75rem 0 0 1.625rem; }
    .cap-chip { display: inline-flex; align-items: center; gap: .375rem; border: 1px solid var(--secondary-border); border-radius: 999px; padding: .25rem .625rem; font-size: .75rem; color: var(--text-muted); cursor: pointer; user-select: none; }
    .cap-chip:hover { border-color: #475569; color: var(--text); }
    .cap-chip input { width: .8125rem; height: .8125rem; accent-color: var(--primary); }
    .rule-row { display: flex; align-items: flex-start; gap: .5rem; margin: .75rem 0 0 1.625rem; font-size: .75rem; color: var(--text-muted); }
    .rule-row input { width: .875rem; height: .875rem; margin-top: .125rem; accent-color: var(--primary); flex: none; }
    .notice { display: flex; gap: .625rem; border: 1px solid var(--warn-border); background: var(--warn-bg); border-radius: 10px; padding: .75rem; margin-top: 1rem; font-size: .75rem; color: var(--warn-text); }
    .notice strong { color: var(--warn-title); }
    .setup-error { border: 1px solid #9f1239; background: rgba(225, 29, 72, .08); color: #fecdd3; border-radius: 10px; padding: .75rem; margin: 0 1.75rem 1rem; font-size: .8125rem; }
    .stat-line { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .75rem; }
    .stat-pill { border: 1px solid var(--badge-border); background: var(--badge-bg); border-radius: 999px; padding: .1875rem .625rem; font-size: .6875rem; color: var(--text-muted); }
    .empty-state { border: 1px dashed var(--secondary-border); border-radius: 12px; padding: 1rem; color: var(--text-muted); font-size: .8125rem; margin-top: 1rem; }
    .actions-stack { display: grid; grid-template-columns: 1fr auto auto; gap: .625rem; padding: 1.25rem 1.75rem; border-top: 1px solid var(--border); }
    @media (max-width: 560px) { .actions-stack { grid-template-columns: 1fr; } }
`;

function renderCapabilities(projectId: string): string {
  return PROJECT_ACCESS_CAPABILITIES.map(capability => {
    const checked = DEFAULT_CAPABILITIES.has(capability) ? " checked" : "";
    const id = `cap-${projectId}-${capability}`;
    return `<label class="cap-chip" for="${escapeHtml(id)}">
            <input type="checkbox" id="${escapeHtml(id)}" name="cap:${escapeHtml(projectId)}" value="${capability}"${checked}>
            <span>${escapeHtml(CAPABILITY_LABELS[capability] || capability)}</span>
          </label>`;
  }).join("\n          ");
}

function renderProject(project: AccessSetupProject, covered: Set<string>): string {
  const id = escapeHtml(project.projectId);
  const coveredByRule = covered.has(project.projectId);
  const ruleNote = coveredByRule
    ? "An active allow rule already covers this project root."
    : "Queue a pending allow rule for this root. SuperAgent Tray must still approve it in the native dialog.";
  return `<div class="project-card">
          <div class="project-top">
            <input type="checkbox" id="project-${id}" name="project" value="${id}">
            <div>
              <label class="project-name" for="project-${id}">${escapeHtml(project.name)}</label>
              <div class="project-path">${escapeHtml(project.target)}</div>
              <div class="stat-line"><span class="stat-pill">${escapeHtml(project.type)}</span></div>
            </div>
          </div>
          <div class="cap-grid">
          ${renderCapabilities(project.projectId)}
          </div>
          <label class="rule-row" for="rule-${id}">
            <input type="checkbox" id="rule-${id}" name="rule" value="${id}"${coveredByRule ? "" : " checked"}>
            <span>${escapeHtml(ruleNote)}</span>
          </label>
        </div>`;
}

export function accessSetupPage(request: AccessSetupPageRequest): string {
  const coveredProjects = new Set(
    request.projects
      .filter(project => request.rules.coveredRoots.some(root => root === project.target))
      .map(project => project.projectId),
  );
  const projectCards = request.projects.length > 0
    ? request.projects.map(project => renderProject(project, coveredProjects)).join("\n        ")
    : `<div class="empty-state">No enabled projects are registered yet. Register a project first, or skip this step and grant access later from SuperAgent Tray &rarr; Akses Proyek.</div>`;
  const identityLabel = request.connectionName
    ? `${request.connectionName} (${request.clientId})`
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
  <div class="card card-wide">
    <div class="card-header">
      <div class="brand-bar">
        <div class="brand">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
          <span>SuperAgent</span>
        </div>
        <div class="status-badge">
          <span class="status-dot"></span>
          <span>Setup required</span>
        </div>
      </div>
      <h1>Configure project access</h1>
      <p class="subtitle">Bootstrap code verified. Grant only what this connection needs before returning to the chat.</p>
    </div>

    <div class="setup-intro">
      <p>Connection <b>${escapeHtml(identityLabel)}</b>. Access is bound to this OAuth connection and stays active until an operator revokes it.</p>
      <div class="stat-line">
        <span class="stat-pill">Active rules: ${request.rules.ruleCount}</span>
        <span class="stat-pill">Default effect: ${escapeHtml(request.rules.defaultEffect)}</span>
        <span class="stat-pill">Roots already allowed: ${request.rules.coveredRoots.length}</span>
      </div>
    </div>

    ${request.error ? `<div class="setup-error" role="alert">${escapeHtml(request.error)}</div>` : ""}

    <form method="post" action="/oauth/authorize/setup">
      <input type="hidden" name="ticket" value="${escapeHtml(request.ticket)}">

      <div class="setup-section">
        <div class="setup-section-head">
          <h2>Project access</h2>
          <p>Select a project and the capabilities this connection may use. Unselected projects grant nothing.</p>
        </div>
        <div class="project-list">
        ${projectCards}
        </div>
      </div>

      <div class="setup-section">
        <div class="setup-section-head">
          <h2>Active rules</h2>
          <p>The host registry stays read-only here. Queued roots appear in SuperAgent Tray as a pending request that still needs one attended approval.</p>
        </div>
        <div class="notice">
          <div>
            <strong>Native approval is still mandatory.</strong>
            <div>Nothing is allowed until an operator approves the pending rule in the Tray dialog. Files outside these roots remain denied.</div>
          </div>
        </div>
      </div>

      <div class="actions-stack">
        <button type="submit" name="decision" value="apply" class="btn btn-approve">Save &amp; return to chat</button>
        <button type="submit" name="decision" value="skip" formnovalidate class="btn btn-deny">Skip</button>
        <button type="submit" name="decision" value="deny" formnovalidate class="btn btn-deny">Deny connection</button>
      </div>
    </form>

    <div class="card-footer">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
      <span>Protected by SuperAgent Secure MCP Gateway</span>
    </div>
  </div>
</body>
</html>`;
}
