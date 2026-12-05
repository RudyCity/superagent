/**
 * mcpOAuthPageStyles.ts - Shared inline stylesheet for MCP OAuth owner pages.
 *
 * Single source of truth for the consent page and the project-access setup
 * page so both keep identical theming without duplicating the stylesheet.
 */

export const MCP_OAUTH_PAGE_STYLES = String.raw`
    :root {
      --bg: #080c14;
      --card-bg: #0f172a;
      --card-surface: #131d33;
      --border: #1e293b;
      --border-focus: #38bdf8;
      --text: #f8fafc;
      --text-muted: #94a3b8;
      --text-dim: #64748b;
      --primary: #10b981;
      --primary-hover: #059669;
      --primary-active: #047857;
      --primary-text: #022c22;
      --secondary-bg: #1e293b;
      --secondary-border: #334155;
      --secondary-hover: #29384d;
      --danger-hover: #e11d48;
      --danger-border: #9f1239;
      --warn-border: #d97706;
      --warn-bg: rgba(245, 158, 11, 0.08);
      --warn-title: #fbbf24;
      --warn-text: #fef3c7;
      --badge-bg: #1e293b;
      --badge-border: #334155;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
      --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      /* Derived tokens for the access setup page; declared once, never inlined. */
      --border-strong: var(--secondary-border);
      --accent-soft: rgba(16, 185, 129, 0.08);
      --accent-border: rgba(16, 185, 129, 0.35);
      --danger-soft: rgba(244, 63, 94, 0.10);
      --danger-text: #fecdd3;
    }

    *, *::before, *::after {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }

    body {
      background-color: var(--bg);
      background-image: radial-gradient(ellipse 70% 50% at 50% 0%, rgba(56, 189, 248, 0.06), transparent);
      background-repeat: no-repeat;
      color: var(--text);
      font-family: var(--font-sans);
      min-height: 100dvh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: safe center;
      padding: 1.5rem 1rem;
      line-height: 1.5;
      overflow-x: clip;
      -webkit-font-smoothing: antialiased;
    }

    .card {
      width: 100%;
      max-width: 520px;
      margin: auto 0;
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 16px;
      box-shadow: 0 20px 40px -15px rgba(0, 0, 0, 0.7), 0 0 0 1px rgba(255, 255, 255, 0.04);
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }

    .card-header {
      padding: 1.75rem 1.75rem 1.25rem;
      border-bottom: 1px solid var(--border);
      background: linear-gradient(180deg, rgba(255, 255, 255, 0.02) 0%, transparent 100%);
    }

    .brand-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 0.875rem;
    }

    .brand {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      font-size: 0.75rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #94a3b8;
    }

    .brand svg {
      width: 16px;
      height: 16px;
      color: #38bdf8;
    }

    .status-badge {
      display: inline-flex;
      align-items: center;
      gap: 0.375rem;
      font-family: var(--font-mono);
      font-size: 0.6875rem;
      font-weight: 500;
      padding: 0.2rem 0.55rem;
      border-radius: 9999px;
      background: rgba(16, 185, 129, 0.12);
      border: 1px solid rgba(16, 185, 129, 0.3);
      color: #34d399;
    }

    .status-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #10b981;
      box-shadow: 0 0 6px #10b981;
    }

    h1 {
      font-size: 1.375rem;
      font-weight: 700;
      line-height: 1.3;
      color: var(--text);
      letter-spacing: -0.02em;
      margin-bottom: 0.35rem;
    }

    .subtitle {
      font-size: 0.875rem;
      color: var(--text-muted);
      line-height: 1.45;
    }

    .card-body {
      padding: 1.5rem 1.75rem;
      display: flex;
      flex-direction: column;
      gap: 1.25rem;
    }

    .meta-card {
      background: var(--card-surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 0.875rem 1rem;
      display: flex;
      flex-direction: column;
      gap: 0.875rem;
    }

    .meta-row {
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
    }

    .meta-label {
      font-size: 0.6875rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-dim);
    }

    .meta-val {
      font-size: 0.875rem;
      color: var(--text);
      word-break: break-all;
    }

    .meta-val.mono {
      font-family: var(--font-mono);
      font-size: 0.8125rem;
      color: #e2e8f0;
    }

    .meta-val code {
      font-family: var(--font-mono);
      font-size: 0.8125rem;
      color: #7dd3fc;
      background: rgba(14, 165, 233, 0.08);
      padding: 0.15rem 0.35rem;
      border-radius: 4px;
    }

    .scopes-container {
      display: flex;
      flex-wrap: wrap;
      gap: 0.4rem;
      margin-top: 0.15rem;
    }

    .scope-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      font-family: var(--font-mono);
      font-size: 0.75rem;
      padding: 0.25rem 0.55rem;
      border-radius: 6px;
      background: var(--badge-bg);
      border: 1px solid var(--badge-border);
      color: #93c5fd;
    }

    .scope-chip small {
      font-family: var(--font-sans);
      font-size: 0.6875rem;
      color: var(--text-muted);
      opacity: 0.9;
    }

    .scope-chip.admin {
      background: rgba(245, 158, 11, 0.12);
      border-color: rgba(245, 158, 11, 0.35);
      color: #fbbf24;
    }

    .scope-chip.admin small {
      color: #fde68a;
    }

    .scope-chip.write {
      background: rgba(56, 189, 248, 0.1);
      border-color: rgba(56, 189, 248, 0.3);
      color: #38bdf8;
    }

    .scope-chip.read {
      background: rgba(16, 185, 129, 0.1);
      border-color: rgba(16, 185, 129, 0.25);
      color: #34d399;
    }

    .alert-privileged {
      background: var(--warn-bg);
      border: 1px solid var(--warn-border);
      border-radius: 10px;
      padding: 0.875rem 1rem;
      display: flex;
      gap: 0.75rem;
      align-items: flex-start;
    }

    .alert-icon {
      flex-shrink: 0;
      margin-top: 1px;
      color: var(--warn-title);
    }

    .alert-icon svg {
      width: 18px;
      height: 18px;
    }

    .alert-body {
      font-size: 0.8125rem;
      line-height: 1.45;
      color: var(--warn-text);
    }

    .alert-body strong {
      color: var(--warn-title);
      font-weight: 600;
    }

    form {
      display: flex;
      flex-direction: column;
      gap: 1.25rem;
    }

    .form-group {
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }

    .form-label {
      font-size: 0.8125rem;
      font-weight: 500;
      color: var(--text-muted);
    }

    .input-wrapper {
      position: relative;
      display: flex;
      align-items: center;
    }

    input[type="password"],
    input[type="text"] {
      width: 100%;
      height: 44px;
      padding: 0 2.5rem 0 0.875rem;
      background: #090e18;
      border: 1px solid var(--border);
      border-radius: 8px;
      color: var(--text);
      font-family: var(--font-mono);
      font-size: 0.875rem;
      letter-spacing: 0.05em;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }

    input:focus {
      outline: none;
      border-color: var(--border-focus);
      box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.2);
    }

    .toggle-btn {
      position: absolute;
      right: 0.5rem;
      background: transparent;
      border: none;
      color: var(--text-dim);
      padding: 0.35rem;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border-radius: 4px;
      transition: color 0.15s ease;
    }

    .toggle-btn:hover {
      color: var(--text);
    }

    .toggle-btn:focus-visible {
      outline: 2px solid var(--border-focus);
      outline-offset: 1px;
    }

    .toggle-btn svg {
      width: 16px;
      height: 16px;
    }

    .form-hint {
      font-size: 0.75rem;
      color: var(--text-dim);
    }

    .actions {
      display: grid;
      grid-template-columns: 1fr 1.4fr;
      gap: 0.75rem;
      margin-top: 0.25rem;
    }

    .btn {
      height: 40px;
      min-height: 40px;
      padding: 0 18px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
      border-radius: 8px;
      font-family: var(--font-sans);
      font-size: 0.875rem;
      font-weight: 600;
      line-height: 1;
      cursor: pointer;
      border: 1px solid transparent;
      transition: background-color 180ms cubic-bezier(0.16, 1, 0.3, 1),
                  border-color 180ms cubic-bezier(0.16, 1, 0.3, 1),
                  color 180ms cubic-bezier(0.16, 1, 0.3, 1);
      text-decoration: none;
      user-select: none;
    }

    .btn:active {
      transform: scale(0.975);
    }

    .btn-deny {
      order: 1;
      background: var(--secondary-bg);
      border-color: var(--secondary-border);
      color: var(--text);
    }

    .btn-deny:hover {
      background: var(--secondary-hover);
      border-color: var(--danger-border);
      color: var(--danger-text);
    }

    .btn-deny:focus-visible {
      outline: 2px solid #f43f5e;
      outline-offset: 2px;
    }

    .btn-approve {
      order: 2;
      background: var(--primary);
      color: var(--primary-text);
      box-shadow: 0 2px 8px rgba(16, 185, 129, 0.25);
    }

    .btn-approve:hover {
      background: var(--primary-hover);
      box-shadow: 0 4px 12px rgba(16, 185, 129, 0.35);
    }

    .btn-approve:focus-visible {
      outline: 2px solid #34d399;
      outline-offset: 2px;
    }

    .card-footer {
      padding: 0.875rem 1.75rem;
      background: rgba(0, 0, 0, 0.2);
      border-top: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
      font-size: 0.75rem;
      color: var(--text-dim);
    }

    .card-footer svg {
      width: 14px;
      height: 14px;
      color: #10b981;
    }

    @media (max-width: 480px) {
      .card-header {
        padding: 1.25rem 1.25rem 1rem;
      }
      .card-body {
        padding: 1.25rem;
      }
      .actions {
        grid-template-columns: 1fr;
      }
      .btn-deny {
        order: 2;
      }
      .btn-approve {
        order: 1;
      }
    }
  `;

/** Escapes untrusted text for HTML text and quoted attribute contexts. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character] as string));
}