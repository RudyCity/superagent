# r-ui: Complete Component Anatomy & Interaction Specifications (v4.7.7)

Comprehensive modular component specifications for production-grade Universal UI/UX Design System.
**Visual-first**, anti-slop, free of murky dark shadows, free of neon/glow effects, and 100% powered by native --r-ui-* tokens.

---

## 1. Action Button System & Precision Height Scale (Law 12 Compliance)
Interactive buttons with tactile spring physics, standardized height rhythm, zero-neon discipline, and strict visual precision.
**Strict Ban (Law 12)**: Never generate bloated/oversized buttons (>42px in dashboards/SaaS) or mismatched heights between sibling buttons in toolbars or modal action bars.

```css
.r-ui-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--r-ui-space-2);
  line-height: 1;
  font-family: inherit;
  font-weight: 600;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid transparent;
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
  touch-action: manipulation;
  transition: transform var(--r-ui-duration-fast) var(--r-ui-ease-spring-snappy),
              background-color var(--r-ui-duration-fast) ease,
              border-color var(--r-ui-duration-fast) ease,
              box-shadow var(--r-ui-duration-fast) ease;
}
.r-ui-btn:active { transform: scale(0.97); }

/* STANDARDIZED HEIGHT TIERS (ANTI-BLOAT & STRICT SCALE HARMONY) */
.r-ui-btn--xs {
  height: 24px;
  min-height: 24px;
  padding: 0 8px;
  font-size: 0.6875rem; /* 11px */
  gap: 4px;
}
.r-ui-btn--sm {
  height: 30px;
  min-height: 30px;
  padding: 0 10px;
  font-size: 0.75rem; /* 12px */
  gap: 6px;
}
.r-ui-btn--md,
.r-ui-btn:not([class*="--xs"]):not([class*="--sm"]):not([class*="--lg"]) {
  height: 34px; /* Standard default */
  min-height: 34px;
  padding: 0 14px;
  font-size: 0.8125rem; /* 13px */
  gap: 6px;
}
.r-ui-btn--lg {
  height: 40px; /* Hard ceiling: max 42px */
  min-height: 40px;
  padding: 0 18px;
  font-size: 0.875rem; /* 14px */
  gap: 8px;
}

/* BUTTON GROUPS & ACTION BARS (STRICT HEIGHT HARMONY & BASELINE ALIGNMENT) */
.r-ui-btn-group {
  display: inline-flex;
  align-items: center;
  gap: var(--r-ui-space-2);
}
/* Ensure all sibling buttons in group share identical height */
.r-ui-btn-group > .r-ui-btn {
  flex-shrink: 0;
}

/* Attached Button Group (Segmented / Connected actions) */
.r-ui-btn-group--attached {
  gap: 0;
}
.r-ui-btn-group--attached > .r-ui-btn:not(:first-child) {
  margin-left: -1px;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}
.r-ui-btn-group--attached > .r-ui-btn:not(:last-child) {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}
.r-ui-btn-group--attached > .r-ui-btn:hover,
.r-ui-btn-group--attached > .r-ui-btn:focus {
  z-index: 1;
}

/* Variants */
.r-ui-btn--primary {
  background-color: var(--r-ui-color-accent-primary);
  color: var(--r-ui-color-text-inverse);
  box-shadow: var(--r-ui-shadow-xs);
}
.r-ui-btn--primary:hover {
  filter: brightness(1.08);
  box-shadow: var(--r-ui-shadow-sm);
}
.r-ui-btn--secondary {
  background-color: var(--r-ui-color-surface-elevated);
  border-color: var(--r-ui-color-border-standard);
  color: var(--r-ui-color-text-primary);
  box-shadow: var(--r-ui-border-inner-glass);
}
.r-ui-btn--secondary:hover {
  background-color: var(--r-ui-color-surface-hover);
  border-color: var(--r-ui-color-border-strong);
}
.r-ui-btn--ghost {
  background: transparent;
  color: var(--r-ui-color-text-secondary);
}
.r-ui-btn--ghost:hover {
  background-color: var(--r-ui-color-surface-hover);
  color: var(--r-ui-color-text-primary);
}
.r-ui-btn--destructive {
  background: var(--r-ui-color-error-bg);
  border-color: rgba(244, 63, 94, 0.25);
  color: var(--r-ui-color-error);
}
.r-ui-btn--destructive:hover {
  background: rgba(244, 63, 94, 0.15);
  border-color: rgba(244, 63, 94, 0.4);
}
.r-ui-btn--outline {
  background: transparent;
  border-color: var(--r-ui-color-border-standard);
  color: var(--r-ui-color-text-primary);
}
.r-ui-btn--outline:hover {
  background-color: var(--r-ui-color-surface-hover);
  border-color: var(--r-ui-color-border-strong);
}
```

---

## 2. Unified Form Envelope & Accessible Form Controls (Zero Native Forms)
All form controls (`Input`, `Textarea`, `NumberStepper`, `Select`, `MultiSelect`, `DatePicker`, `DateRangePicker`, `TimePicker`, `Button`) share `--r-ui-control-h-sm` (30px), `--r-ui-control-h-md` (34px), and `--r-ui-control-h-lg` (40px) for 100% horizontal alignment.

```css
/* Form Envelope & Layout Grid */
.r-ui-form {
  display: flex;
  flex-direction: column;
  gap: var(--r-ui-space-4);
  width: 100%;
}
.r-ui-form-section {
  display: flex;
  flex-direction: column;
  gap: var(--r-ui-space-3);
  padding-top: var(--r-ui-space-3);
  border-top: 1px solid var(--r-ui-color-border-subtle);
}
.r-ui-form-section:first-child {
  padding-top: 0;
  border-top: none;
}
.r-ui-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--r-ui-space-3);
}
@media (max-width: 640px) {
  .r-ui-form-grid { grid-template-columns: 1fr; }
}
.r-ui-form-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--r-ui-space-2);
  padding-top: var(--r-ui-space-3);
  border-top: 1px solid var(--r-ui-color-border-subtle);
}

/* Field Group Envelope */
.r-ui-field-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
}
.r-ui-field-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--r-ui-space-2);
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--r-ui-color-text-primary);
}
.r-ui-field-required {
  color: var(--r-ui-color-error);
  margin-left: 2px;
}
.r-ui-field-hint {
  font-size: 0.6875rem;
  color: var(--r-ui-color-text-tertiary);
}
.r-ui-field-error {
  font-size: 0.6875rem;
  color: var(--r-ui-color-error);
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.r-ui-field-success {
  font-size: 0.6875rem;
  color: var(--r-ui-color-success);
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

/* Input, Prefix/Suffix Group & Textarea */
.r-ui-input-group {
  position: relative;
  display: flex;
  align-items: center;
  width: 100%;
  min-height: var(--r-ui-control-h-md, 34px);
  background-color: var(--r-ui-color-surface-elevated);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-xs);
  transition: border-color var(--r-ui-duration-fast) var(--r-ui-ease-spring),
              box-shadow var(--r-ui-duration-fast) var(--r-ui-ease-spring),
              background-color var(--r-ui-duration-fast) ease;
}
.r-ui-input-group:focus-within {
  border-color: var(--r-ui-color-accent-primary);
  box-shadow: 0 0 0 1px var(--r-ui-color-focus-ring);
  background-color: var(--r-ui-color-surface);
}
.r-ui-input-group.is-error {
  border-color: var(--r-ui-color-error);
  box-shadow: 0 0 0 1px var(--r-ui-color-error);
}
.r-ui-input-group.is-success {
  border-color: var(--r-ui-color-success);
}
.r-ui-input-group__addon {
  display: inline-flex;
  align-items: center;
  padding: 0 10px;
  color: var(--r-ui-color-text-tertiary);
  font-size: 0.75rem;
  font-family: var(--r-ui-font-family-mono);
  white-space: nowrap;
  user-select: none;
}
.r-ui-input-group .r-ui-input {
  border: none;
  box-shadow: none;
  background: transparent;
  min-height: calc(var(--r-ui-control-h-md, 34px) - 2px);
}
.r-ui-input-group .r-ui-input:focus {
  border: none;
  box-shadow: none;
  background: transparent;
}
.r-ui-input {
  width: 100%;
  height: var(--r-ui-control-h-md, 34px);
  min-height: var(--r-ui-control-h-md, 34px);
  padding: 0 var(--r-ui-space-3);
  background-color: var(--r-ui-color-surface-elevated);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-xs);
  color: var(--r-ui-color-text-primary);
  font-size: 0.8125rem;
  font-family: inherit;
  outline: none;
  transition: all var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}
.r-ui-input--sm { height: var(--r-ui-control-h-sm, 30px); min-height: var(--r-ui-control-h-sm, 30px); font-size: 0.75rem; }
.r-ui-input--lg { height: var(--r-ui-control-h-lg, 40px); min-height: var(--r-ui-control-h-lg, 40px); font-size: 0.875rem; }
.r-ui-input:focus {
  border-color: var(--r-ui-color-accent-primary);
  box-shadow: 0 0 0 1px var(--r-ui-color-focus-ring);
  background-color: var(--r-ui-color-surface);
}
.r-ui-input.is-error {
  border-color: var(--r-ui-color-error);
  box-shadow: 0 0 0 1px var(--r-ui-color-error);
}
.r-ui-input.is-success {
  border-color: var(--r-ui-color-success);
}

/* Textarea with Character Counter */
.r-ui-textarea {
  width: 100%;
  min-height: 84px;
  padding: 8px var(--r-ui-space-3);
  background-color: var(--r-ui-color-surface-elevated);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-xs);
  color: var(--r-ui-color-text-primary);
  font-size: 0.8125rem;
  font-family: inherit;
  line-height: 1.45;
  resize: vertical;
  outline: none;
  transition: all var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}
.r-ui-textarea:focus {
  border-color: var(--r-ui-color-accent-primary);
  box-shadow: 0 0 0 1px var(--r-ui-color-focus-ring);
  background-color: var(--r-ui-color-surface);
}
.r-ui-textarea-meta {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 0.6875rem;
  color: var(--r-ui-color-text-tertiary);
}
.r-ui-textarea-counter {
  font-family: var(--r-ui-font-family-mono);
  font-variant-numeric: tabular-nums;
}

/* Number Stepper */
.r-ui-number-stepper {
  display: inline-flex;
  align-items: center;
  height: var(--r-ui-control-h-md, 34px);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-xs);
  background-color: var(--r-ui-color-surface-elevated);
  overflow: hidden;
}
.r-ui-number-stepper__btn {
  width: 32px;
  height: 100%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: none;
  color: var(--r-ui-color-text-secondary);
  cursor: pointer;
  font-size: 0.875rem;
  font-weight: 600;
  transition: background-color var(--r-ui-duration-fast) ease, color var(--r-ui-duration-fast) ease;
}
.r-ui-number-stepper__btn:hover:not(:disabled) {
  background-color: var(--r-ui-color-surface-hover);
  color: var(--r-ui-color-text-primary);
}
.r-ui-number-stepper__btn:disabled { opacity: 0.4; cursor: not-allowed; }
.r-ui-number-stepper__input {
  width: 64px;
  height: 100%;
  border: none;
  border-left: 1px solid var(--r-ui-color-border-subtle);
  border-right: 1px solid var(--r-ui-color-border-subtle);
  background: transparent;
  color: var(--r-ui-color-text-primary);
  text-align: center;
  font-family: var(--r-ui-font-family-mono);
  font-variant-numeric: tabular-nums;
  font-size: 0.8125rem;
  outline: none;
}
```

---

## 3. Custom Accessible Select Component (BANS RAW NATIVE <select>)

Raw native <select> and <option> elements are **strictly banned** because OS popups break dark themes and CSS custom properties. Use -ui Custom Select Component:

```css
.r-ui-custom-select {
  position: relative;
  display: inline-block;
  width: 100%;
}

.r-ui-select-trigger {
  width: 100%;
  min-height: 34px;
  padding: 6px var(--r-ui-space-3);
  background-color: var(--r-ui-color-surface-elevated);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-xs);
  color: var(--r-ui-color-text-primary);
  font-size: 0.8125rem;
  font-family: inherit;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--r-ui-space-2);
  cursor: pointer;
  user-select: none;
  box-shadow: var(--r-ui-border-inner-glass);
  transition: all var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}

.r-ui-select-trigger:hover {
  border-color: var(--r-ui-color-border-strong);
  background-color: var(--r-ui-color-surface-overlay);
}

.r-ui-select-trigger:focus-visible,
.r-ui-custom-select.is-open .r-ui-select-trigger {
  border-color: var(--r-ui-color-accent-primary);
  box-shadow: 0 0 0 1px var(--r-ui-color-focus-ring);
  outline: none;
}

.r-ui-select-chevron {
  width: 14px;
  height: 14px;
  color: var(--r-ui-color-text-tertiary);
  transition: transform var(--r-ui-duration-fast) var(--r-ui-ease-spring);
  flex-shrink: 0;
}

.r-ui-custom-select.is-open .r-ui-select-chevron {
  transform: rotate(180deg);
  color: var(--r-ui-color-accent-primary);
}

.r-ui-select-popover {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  z-index: var(--r-ui-z-dropdown);
  background-color: var(--r-ui-color-surface);
  border: 1px solid var(--r-ui-color-border-strong);
  border-radius: var(--r-ui-radius-xs);
  box-shadow: var(--r-ui-shadow-lg), var(--r-ui-border-inner-glass);
  max-height: 240px;
  overflow-y: auto;
  display: none;
  flex-direction: column;
  padding: 4px;
  gap: 2px;
  animation: r-ui-popover-in 0.16s var(--r-ui-ease-spring);
}

.r-ui-custom-select.is-open .r-ui-select-popover {
  display: flex;
}

.r-ui-select-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px;
  border-radius: 2px;
  color: var(--r-ui-color-text-secondary);
  font-size: 0.8125rem;
  cursor: pointer;
  transition: all var(--r-ui-duration-fast) ease;
}

.r-ui-select-option:hover,
.r-ui-select-option.is-focused,
.r-ui-select-option.is-active {
  background-color: var(--r-ui-color-surface-elevated);
  color: var(--r-ui-color-text-primary);
}

.r-ui-select-option.is-selected {
  background-color: var(--r-ui-color-surface-overlay);
  color: var(--r-ui-color-accent-primary);
  font-weight: 600;
}
```

---

## 4. Tactile Spring Toggle / Switch
```css
.r-ui-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 40px;
  height: 22px;
  background-color: var(--r-ui-color-surface-overlay);
  border-radius: var(--r-ui-radius-full);
  border: 1px solid var(--r-ui-color-border-standard);
  cursor: pointer;
  transition: background-color var(--r-ui-duration-fast) ease;
}
.r-ui-switch.is-active {
  background-color: var(--r-ui-color-accent-primary);
  border-color: var(--r-ui-color-accent-primary);
}
.r-ui-switch__thumb {
  position: absolute;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background-color: #ffffff;
  box-shadow: var(--r-ui-shadow-xs);
  transition: transform var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}
.r-ui-switch.is-active .r-ui-switch__thumb {
  transform: translateX(18px);
  background-color: var(--r-ui-color-text-inverse);
}
```

---

## 5. Custom Checkbox & Radio
```css
.r-ui-checkbox, .r-ui-radio {
  display: inline-flex;
  align-items: center;
  gap: var(--r-ui-space-2);
  cursor: pointer;
  font-size: 0.8125rem;
  user-select: none;
}
.r-ui-checkbox__box {
  width: 16px;
  height: 16px;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid var(--r-ui-color-border-strong);
  background-color: var(--r-ui-color-surface-elevated);
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all var(--r-ui-duration-fast) ease;
}
.r-ui-checkbox.is-checked .r-ui-checkbox__box {
  background-color: var(--r-ui-color-accent-primary);
  border-color: var(--r-ui-color-accent-primary);
  color: var(--r-ui-color-text-inverse);
}
/* Visually-hidden native checkbox keeps real keyboard/focus semantics;
   the double-ring lands on the visible box via the sibling selector. */
.r-ui-checkbox__input:focus-visible + .r-ui-checkbox__box {
  outline: 2px solid var(--r-ui-color-accent-primary);
  outline-offset: 2px;
  box-shadow: 0 0 0 4px var(--r-ui-color-canvas);
}
.r-ui-radio__circle {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  border: 1px solid var(--r-ui-color-border-strong);
  background-color: var(--r-ui-color-surface-elevated);
  display: flex;
  align-items: center;
  justify-content: center;
}
.r-ui-radio.is-checked .r-ui-radio__circle::after {
  content: '';
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background-color: var(--r-ui-color-accent-primary);
}
```

---

## 6. Status Badges & Pulse Indicators
```css
.r-ui-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-family: var(--r-ui-font-family-mono);
  font-size: 0.6875rem;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid transparent;
}
.r-ui-badge--success { background: var(--r-ui-color-success-bg); color: var(--r-ui-color-success); border-color: rgba(16, 185, 129, 0.2); }
.r-ui-badge--warning { background: var(--r-ui-color-warning-bg); color: var(--r-ui-color-warning); border-color: rgba(245, 158, 11, 0.2); }
.r-ui-badge--error { background: var(--r-ui-color-error-bg); color: var(--r-ui-color-error); border-color: rgba(244, 63, 94, 0.2); }
.r-ui-badge--info { background: var(--r-ui-color-info-bg); color: var(--r-ui-color-info); border-color: rgba(14, 165, 233, 0.2); }
```

---

## 7. Avatars & Avatar Groups
```css
.r-ui-avatar {
  position: relative;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background-color: var(--r-ui-color-surface-overlay);
  border: 1px solid var(--r-ui-color-border-standard);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 0.75rem;
  font-weight: 700;
}
.r-ui-avatar-group {
  display: flex;
  align-items: center;
}
.r-ui-avatar-group .r-ui-avatar {
  margin-left: -8px;
  border: 2px solid var(--r-ui-color-surface);
}
.r-ui-avatar-group .r-ui-avatar:first-child { margin-left: 0; }
```

---

## 8. Tabs & Accordions
```css
.r-ui-tabs-nav {
  display: flex;
  align-items: center;
  gap: var(--r-ui-space-2);
  border-bottom: 1px solid var(--r-ui-color-border-standard);
}
.r-ui-tab-btn {
  background: transparent;
  border: none;
  border-bottom: 2px solid transparent;
  color: var(--r-ui-color-text-secondary);
  font-size: 0.8125rem;
  font-weight: 600;
  padding: 8px var(--r-ui-space-3);
  cursor: pointer;
  transition: all var(--r-ui-duration-fast) ease;
}
.r-ui-tab-btn.is-active {
  color: var(--r-ui-color-accent-primary);
  border-bottom-color: var(--r-ui-color-accent-primary);
}
.r-ui-accordion-item {
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-xs);
  overflow: hidden;
  background-color: var(--r-ui-color-surface);
}
.r-ui-accordion-header {
  padding: var(--r-ui-space-3) var(--r-ui-space-4);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 0.8125rem;
  font-weight: 600;
  background-color: var(--r-ui-color-surface-elevated);
}
.r-ui-accordion-content {
  padding: var(--r-ui-space-3) var(--r-ui-space-4);
  font-size: 0.8125rem;
  color: var(--r-ui-color-text-secondary);
  display: none;
}
.r-ui-accordion-item.is-open .r-ui-accordion-content {
  display: block;
}
```

---

## 9. Actionable Toast Notifications & Above-Form Page Alerts

```css
/* ==========================================================================
   TOAST NOTIFICATION STACK (ACTIONABLE WITH TACTILE COPY)
   ========================================================================== */
.r-ui-toast-container {
  position: fixed;
  bottom: var(--r-ui-space-5);
  right: var(--r-ui-space-5);
  display: flex;
  flex-direction: column;
  gap: var(--r-ui-space-2);
  z-index: var(--r-ui-z-toast);
  pointer-events: none;
  max-width: calc(100vw - 32px);
}

.r-ui-toast {
  pointer-events: auto;
  background-color: var(--r-ui-color-surface-elevated);
  border: 1px solid var(--r-ui-color-border-strong);
  border-radius: var(--r-ui-radius-sm);
  padding: var(--r-ui-space-3) var(--r-ui-space-4);
  box-shadow: var(--r-ui-shadow-lg);
  display: flex;
  align-items: flex-start;
  gap: var(--r-ui-space-3);
  font-size: 0.8125rem;
  min-width: min(300px, 100%);
  max-width: 440px;
  animation: r-ui-slide-toast 0.24s var(--r-ui-ease-spring-snappy);
  transition: transform var(--r-ui-duration-fast) var(--r-ui-ease-spring-snappy),
              opacity var(--r-ui-duration-fast) ease,
              border-color var(--r-ui-duration-fast) ease;
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}

.r-ui-toast--success {
  border-color: rgba(16, 185, 129, 0.4);
  background-color: var(--r-ui-color-surface-elevated);
}
.r-ui-toast--success .r-ui-toast__icon {
  color: #10b981;
}

.r-ui-toast--error {
  border-color: rgba(239, 68, 68, 0.45);
  background-color: var(--r-ui-color-surface-elevated);
}
.r-ui-toast--error .r-ui-toast__icon {
  color: #ef4444;
}

.r-ui-toast--warning {
  border-color: rgba(245, 158, 11, 0.45);
  background-color: var(--r-ui-color-surface-elevated);
}
.r-ui-toast--warning .r-ui-toast__icon {
  color: #f59e0b;
}

.r-ui-toast--info {
  border-color: rgba(14, 165, 233, 0.45);
  background-color: var(--r-ui-color-surface-elevated);
}
.r-ui-toast--info .r-ui-toast__icon {
  color: #0ea5e9;
}

.r-ui-toast__icon {
  display: flex;
  align-items: center;
  justify-content: center;
  margin-top: 2px;
  flex-shrink: 0;
}

.r-ui-toast__content {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.r-ui-toast__title {
  font-weight: 600;
  color: var(--r-ui-color-text-primary);
  font-size: 0.8125rem;
  line-height: 1.25;
}

.r-ui-toast__message {
  color: var(--r-ui-color-text-secondary);
  font-size: 0.75rem;
  line-height: 1.4;
  word-break: break-word;
}

.r-ui-toast__actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  margin-left: var(--r-ui-space-1);
}

/* ==========================================================================
   REUSABLE TACTILE COPY BUTTON (.r-ui-copy-btn)
   ========================================================================== */
.r-ui-copy-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 4px 6px;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid var(--r-ui-color-border-standard);
  background-color: var(--r-ui-color-surface);
  color: var(--r-ui-color-text-secondary);
  cursor: pointer;
  font-size: 0.6875rem;
  font-weight: 500;
  line-height: 1;
  transition: all var(--r-ui-duration-fast) var(--r-ui-ease-spring-snappy);
}

.r-ui-copy-btn:hover {
  background-color: var(--r-ui-color-surface-hover);
  color: var(--r-ui-color-text-primary);
  border-color: var(--r-ui-color-border-strong);
  transform: translateY(-1px);
}

.r-ui-copy-btn:active {
  transform: scale(0.94);
}

.r-ui-copy-btn.is-copied {
  border-color: rgba(16, 185, 129, 0.5);
  background-color: rgba(16, 185, 129, 0.12);
  color: #10b981;
}

.r-ui-toast__copy-btn {
  padding: 4px;
}

.r-ui-toast__action-btn {
  padding: 3px 8px;
  font-size: 0.6875rem;
  font-weight: 600;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid var(--r-ui-color-border-standard);
  background: var(--r-ui-color-surface);
  color: var(--r-ui-color-text-primary);
  cursor: pointer;
  transition: all var(--r-ui-duration-fast) var(--r-ui-ease-spring-snappy);
}
.r-ui-toast__action-btn:hover {
  background: var(--r-ui-color-surface-hover);
  border-color: var(--r-ui-color-border-strong);
}

.r-ui-toast__close-btn,
.r-ui-alert__close-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 4px;
  border-radius: var(--r-ui-radius-xs);
  border: none;
  background: transparent;
  color: var(--r-ui-color-text-muted);
  cursor: pointer;
  transition: all var(--r-ui-duration-fast) ease;
}
.r-ui-toast__close-btn:hover,
.r-ui-alert__close-btn:hover {
  color: var(--r-ui-color-text-primary);
  background-color: var(--r-ui-color-surface-hover);
}

/* ==========================================================================
   IN-PAGE NOTIFICATIONS & ABOVE-FORM ALERTS
   (Strictly Enforces Anti-Slop Law 11: 100% Crisp 1px Perimeter Border)
   ========================================================================== */
.r-ui-alert {
  width: 100%;
  display: block;
  border-radius: var(--r-ui-radius-sm);
  border: 1px solid var(--r-ui-color-border-standard);
  background-color: var(--r-ui-color-surface-elevated);
  font-size: 0.8125rem;
  line-height: var(--r-ui-leading-normal);
  transition: all var(--r-ui-duration-fast) var(--r-ui-ease-spring-snappy);
}

/* Specific Above-Form Placement Hierarchy */
.r-ui-alert--above-form {
  margin-bottom: var(--r-ui-space-4);
  position: relative;
  z-index: 2;
  box-shadow: var(--r-ui-shadow-xs);
  animation: r-ui-fade-down 0.2s var(--r-ui-ease-spring-snappy);
}

.r-ui-alert__inner {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--r-ui-space-3);
  padding: var(--r-ui-space-3) var(--r-ui-space-4);
}

.r-ui-alert__body {
  flex: 1;
  min-width: 0;
}

.r-ui-alert__title {
  font-size: 0.8125rem;
  font-weight: 600;
  margin-bottom: 2px;
  color: var(--r-ui-color-text-primary);
}

.r-ui-alert__description {
  font-size: 0.75rem;
  color: var(--r-ui-color-text-secondary);
  line-height: 1.45;
}

.r-ui-alert__actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  margin-left: var(--r-ui-space-2);
}

/* Intent Theming (Crisp 1px border + Soft Tinted Surface, Zero border-l-4) */
.r-ui-alert--info {
  border-color: rgba(14, 165, 233, 0.35);
  background-color: rgba(14, 165, 233, 0.08);
}
.r-ui-alert--info .r-ui-alert__title {
  color: #0ea5e9;
}

.r-ui-alert--warning {
  border-color: rgba(245, 158, 11, 0.35);
  background-color: rgba(245, 158, 11, 0.08);
}
.r-ui-alert--warning .r-ui-alert__title {
  color: #f59e0b;
}

.r-ui-alert--error {
  border-color: rgba(239, 68, 68, 0.38);
  background-color: rgba(239, 68, 68, 0.08);
}
.r-ui-alert--error .r-ui-alert__title {
  color: #ef4444;
}

.r-ui-alert--success {
  border-color: rgba(16, 185, 129, 0.35);
  background-color: rgba(16, 185, 129, 0.08);
}
.r-ui-alert--success .r-ui-alert__title {
  color: #10b981;
}

@keyframes r-ui-slide-toast {
  from {
    opacity: 0;
    transform: translateY(12px) scale(0.97);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@keyframes r-ui-fade-down {
  from {
    opacity: 0;
    transform: translateY(-6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
```

---

## 10. High-Density Data Grid & Table Pagination
```css
.r-ui-table-container {
  width: 100%;
  overflow-x: auto;
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-sm);
  background-color: var(--r-ui-color-surface);
}

.r-ui-table {
  width: 100%;
  border-collapse: collapse;
  text-align: left;
  font-size: 0.8125rem;
}

.r-ui-table th {
  padding: 10px 14px;
  background-color: var(--r-ui-color-surface-elevated);
  color: var(--r-ui-color-text-secondary);
  font-weight: 600;
  font-size: 0.75rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  border-bottom: 1px solid var(--r-ui-color-border-standard);
  user-select: none;
}

.r-ui-table th.is-sortable {
  cursor: pointer;
  transition: color var(--r-ui-duration-fast) ease;
}

.r-ui-table th.is-sortable:hover {
  color: var(--r-ui-color-text-primary);
}

/* Sortable headers are real buttons (keyboard focus + Enter/Space);
   the <th> carries aria-sort (ascending/descending/none). */
.r-ui-table-sort {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: none;
  border: none;
  padding: 0;
  color: inherit;
  font: inherit;
  font-weight: inherit;
  text-transform: inherit;
  letter-spacing: inherit;
  cursor: pointer;
}

.r-ui-table-sort:focus-visible {
  outline: 2px solid var(--r-ui-color-accent-primary);
  outline-offset: 2px;
}

.r-ui-table td {
  padding: 10px 14px;
  border-bottom: 1px solid var(--r-ui-color-border-subtle);
  color: var(--r-ui-color-text-primary);
  vertical-align: middle;
}

.r-ui-table tr:hover td {
  background-color: var(--r-ui-color-surface-overlay);
}

.r-ui-table tr.is-selected td {
  background-color: rgba(var(--r-ui-color-accent-primary-rgb, 56, 189, 248), 0.08);
}

.r-ui-table td.is-number {
  text-align: right;
  font-family: var(--r-ui-font-family-mono);
  font-variant-numeric: tabular-nums;
}

.r-ui-pagination {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-top: 1px solid var(--r-ui-color-border-standard);
  font-size: 0.8125rem;
  color: var(--r-ui-color-text-secondary);
  background-color: var(--r-ui-color-surface-elevated);
}
```

---

## 11. Metric KPI Cards & Architectural Telemetry Ribbon
```css
/* Metric Stat Card */
.r-ui-stat-card {
  background-color: var(--r-ui-color-surface);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-sm);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-shadow: var(--r-ui-border-inner-glass);
}

.r-ui-stat-card__label {
  font-size: 0.75rem;
  color: var(--r-ui-color-text-secondary);
  font-weight: 500;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.r-ui-stat-card__value {
  font-size: 1.5rem;
  font-weight: 700;
  color: var(--r-ui-color-text-primary);
  font-family: var(--r-ui-font-family-mono);
  letter-spacing: -0.02em;
}

.r-ui-stat-card__footer {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 0.75rem;
}

/* Card & Workspace Item Active Selection (BANS THICK ASYMMETRICAL LEFT BORDERS) */
/* Pattern classes below are consumer-applied via className on Card/custom
   markup (showcase equivalents: .r-ui-card, .r-ui-telemetry-strip). */
/* ❌ STRICTLY BANNED: .r-ui-card.is-active { border-left: 4px solid #10b981; } (Corner collision slop) */
/* ✅ R-UI APPROVED PATTERN 1: Crisp 1px perimeter + soft accent background tint */
.r-ui-stat-card.is-active,
.r-ui-card--active,
.r-ui-workspace-card.is-active {
  border: 1px solid rgba(var(--r-ui-color-accent-primary-rgb), 0.45);
  background-color: rgba(var(--r-ui-color-accent-primary-rgb), 0.08);
  box-shadow: 0 0 0 1px rgba(var(--r-ui-color-accent-primary-rgb), 0.2);
}

/* ✅ R-UI APPROVED PATTERN 2: Decoupled floating vertical indicator pill inside padding */
.r-ui-workspace-card {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--r-ui-space-3);
  padding: 10px 14px;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid var(--r-ui-color-border-standard);
  background-color: var(--r-ui-color-surface);
}
.r-ui-workspace-card.is-active .r-ui-workspace-card__pill {
  position: absolute;
  left: 6px;
  top: 50%;
  transform: translateY(-50%);
  width: 3px;
  height: 18px;
  border-radius: var(--r-ui-radius-full);
  background-color: var(--r-ui-color-accent-primary);
}

/* Telemetry Ribbon (Anti-Card Overuse) */
.r-ui-telemetry-ribbon {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  background-color: var(--r-ui-color-surface);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-sm);
  overflow: hidden;
}

.r-ui-telemetry-item {
  padding: 12px 16px;
  border-right: 1px solid var(--r-ui-color-border-standard);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.r-ui-telemetry-item:last-child {
  border-right: none;
}
```

---

## 12. Modal Dialog & Slide-Over Inspector Drawer
```css
/* Modal Backdrop & Dialog — class names match what <Modal> actually
   renders: .r-ui-overlay-backdrop (shared backdrop), .r-ui-modal-surface,
   .r-ui-modal__header / __title / __body / __footer. */
.r-ui-overlay-backdrop {
  position: fixed;
  inset: 0;
  background-color: rgba(0, 0, 0, 0.65);
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: var(--r-ui-z-modal);
  padding: var(--r-ui-space-4);
  animation: r-ui-fade-in 0.18s ease;
}

.r-ui-modal-surface {
  background-color: var(--r-ui-color-surface);
  border: 1px solid var(--r-ui-color-border-strong);
  border-radius: var(--r-ui-radius-md);
  box-shadow: var(--r-ui-shadow-lg);
  width: 100%;
  max-width: 540px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  animation: r-ui-modal-in 0.2s var(--r-ui-ease-spring);
}

.r-ui-modal__header {
  padding: 14px 18px;
  border-bottom: 1px solid var(--r-ui-color-border-standard);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-weight: 600;
  font-size: 0.9375rem;
}

.r-ui-modal__body {
  padding: 18px;
  overflow-y: auto;
  max-height: 70vh;
}

.r-ui-modal__footer {
  padding: 12px 18px;
  border-top: 1px solid var(--r-ui-color-border-standard);
  background-color: var(--r-ui-color-surface-elevated);
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--r-ui-space-2);
}

/* Slide-Over Drawer */
.r-ui-drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: 100%;
  max-width: 460px;
  background-color: var(--r-ui-color-surface);
  border-left: 1px solid var(--r-ui-color-border-strong);
  box-shadow: var(--r-ui-shadow-lg);
  z-index: var(--r-ui-z-modal);
  display: flex;
  flex-direction: column;
  animation: r-ui-slide-in-right 0.22s var(--r-ui-ease-spring);
}
```

---

## 13. Command Palette (`Ctrl + K`)
```css
/* Selectors match what <CommandPalette> renders: root .r-ui-command,
   input .r-ui-command__input, list .r-ui-command__list, items
   .r-ui-command__item (group renders inline as .r-ui-command__group). */
.r-ui-command {
  width: 100%;
  max-width: 600px;
  background-color: var(--r-ui-color-surface);
  border: 1px solid var(--r-ui-color-border-strong);
  border-radius: var(--r-ui-radius-md);
  box-shadow: var(--r-ui-shadow-lg);
  overflow: hidden;
}

.r-ui-command__input {
  width: 100%;
  background: transparent;
  border: none;
  border-bottom: 1px solid var(--r-ui-color-border-standard);
  padding: 12px 16px;
  color: var(--r-ui-color-text-primary);
  font-size: 0.9375rem;
  outline: none;
}

.r-ui-command__list {
  max-height: 320px;
  overflow-y: auto;
  padding: 6px;
}

.r-ui-command__group {
  font-size: 0.6875rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--r-ui-color-text-tertiary);
  padding: 8px 10px 4px;
  font-weight: 600;
}

.r-ui-command__item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  border-radius: var(--r-ui-radius-xs);
  color: var(--r-ui-color-text-secondary);
  font-size: 0.8125rem;
  cursor: pointer;
}

.r-ui-command__item:hover,
.r-ui-command__item.is-active {
  background-color: var(--r-ui-color-surface-elevated);
  color: var(--r-ui-color-text-primary);
}
```

---

## 14. Floating Bulk Action Bar
```css
.r-ui-bulk-bar {
  position: fixed;
  bottom: 24px;
  left: 50%;
  transform: translateX(-50%);
  z-index: var(--r-ui-z-toast);
  background-color: var(--r-ui-color-surface-elevated);
  border: 1px solid var(--r-ui-color-border-strong);
  border-radius: var(--r-ui-radius-full);
  padding: 8px 18px;
  box-shadow: var(--r-ui-shadow-lg);
  display: flex;
  align-items: center;
  gap: 12px;
  animation: r-ui-slide-up 0.2s var(--r-ui-ease-spring);
}

.r-ui-bulk-bar__count {
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--r-ui-color-text-primary);
  padding-right: 12px;
  border-right: 1px solid var(--r-ui-color-border-standard);
}
```

---

## 15. Single-Screen Viewport-Fit Cockpit Layout
Strict 100dvh zero-page-scroll architecture with independent bounded scroll zones.

> **Showcase mapping:** the interactive showcase implements this same anatomy in its Card 0 demo with demo-scoped names — `.r-ui-cockpit-demo` (viewport), `.r-ui-cockpit-demo-header`, `.r-ui-cockpit-body` (workspace), `.r-ui-cockpit-demo-sidebar`, `.r-ui-cockpit-demo-main`, `.r-ui-cockpit-scroll-pane` (bounded pane). The unprefixed names below are the consumer-facing shell pattern; anatomy and behavior are identical.

```css
/* Root Cockpit Framework */
.r-ui-cockpit-viewport {
  width: 100vw;
  height: 100dvh;
  max-height: 100dvh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--r-ui-color-canvas);
  color: var(--r-ui-color-text-primary);
}

/* Compact Top Header */
.r-ui-cockpit-header {
  height: var(--r-ui-header-compact-h, 48px);
  min-height: var(--r-ui-header-compact-h, 48px);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 var(--r-ui-space-4);
  border-bottom: 1px solid var(--r-ui-color-border-standard);
  background-color: var(--r-ui-color-surface);
  z-index: var(--r-ui-z-sticky);
}

/* Main Split Workspace */
.r-ui-cockpit-workspace {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  overflow: hidden;
  position: relative;
}

/* Collapsible Cockpit Sidebar */
.r-ui-cockpit-sidebar {
  width: var(--r-ui-sidebar-expanded-w, 240px);
  min-width: var(--r-ui-sidebar-expanded-w, 240px);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  border-right: 1px solid var(--r-ui-color-border-standard);
  background-color: var(--r-ui-color-surface);
  transition: width var(--r-ui-duration-normal) var(--r-ui-ease-spring),
              min-width var(--r-ui-duration-normal) var(--r-ui-ease-spring);
  overflow: hidden;
}

.r-ui-cockpit-sidebar.is-rail {
  width: var(--r-ui-sidebar-rail-w, 60px);
  min-width: var(--r-ui-sidebar-rail-w, 60px);
}

/* Central Workspace & Split Panes */
.r-ui-cockpit-main {
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* Bounded Scroll Inner Container (showcase demo equivalent: .r-ui-cockpit-scroll-pane) */
.r-ui-bounded-pane {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--r-ui-color-border-standard) transparent;
  padding: var(--r-ui-space-4);
}

.r-ui-bounded-pane::-webkit-scrollbar {
  width: 6px;
}
.r-ui-bounded-pane::-webkit-scrollbar-thumb {
  background: var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-full);
}
```

---

## 16. Horizontal Icon & Tab Scroll Rail (Fade-Masked)
Clean zero-wrap horizontal scrolling for category icons, filters, and toolbars.

```css
.r-ui-fade-rail {
  position: relative;
  display: flex;
  align-items: center;
  width: 100%;
  overflow: hidden;
}

.r-ui-fade-rail__track {
  display: flex;
  align-items: center;
  gap: var(--r-ui-space-2);
  overflow-x: auto;
  scroll-behavior: smooth;
  scroll-snap-type: x mandatory;
  scrollbar-width: none;
  -ms-overflow-style: none;
  padding: 4px 2px;
  mask-image: linear-gradient(
    to right,
    transparent 0px,
    black 20px,
    black calc(100% - 20px),
    transparent 100%
  );
  -webkit-mask-image: linear-gradient(
    to right,
    transparent 0px,
    black 20px,
    black calc(100% - 20px),
    transparent 100%
  );
}
.r-ui-fade-rail__track::-webkit-scrollbar {
  display: none;
}

.r-ui-fade-rail__item {
  flex-shrink: 0;
  scroll-snap-align: start;
}

/* Chevron scroll indicators */
.r-ui-fade-rail__btn {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  width: 24px;
  height: 24px;
  border-radius: var(--r-ui-radius-full);
  background: var(--r-ui-color-surface-elevated);
  border: 1px solid var(--r-ui-color-border-standard);
  color: var(--r-ui-color-text-primary);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  z-index: 2;
  box-shadow: var(--r-ui-shadow-xs);
  opacity: 0.9;
  transition: all var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}
.r-ui-fade-rail__btn:hover {
  opacity: 1;
  background: var(--r-ui-color-surface-overlay);
  border-color: var(--r-ui-color-accent-primary);
}
.r-ui-fade-rail__btn--prev { left: 2px; }
.r-ui-fade-rail__btn--next { right: 2px; }
```

---

## 17. Multi-Tier Optical Icon Size Utilities
Calibrated sizing classes with integer pixel grid snapping and proportional strokes.

```css
.r-ui-icon {
  display: inline-block;
  vertical-align: middle;
  flex-shrink: 0;
  color: currentColor;
}

/* 12px Micro Icon */
.r-ui-icon--micro {
  width: var(--r-ui-icon-micro, 12px);
  height: var(--r-ui-icon-micro, 12px);
  stroke-width: var(--r-ui-icon-stroke-heavy, 2);
}

/* 16px Compact Icon */
.r-ui-icon--sm {
  width: var(--r-ui-icon-sm, 16px);
  height: var(--r-ui-icon-sm, 16px);
  stroke-width: var(--r-ui-icon-stroke-std, 1.5);
}

/* 20px Standard Icon */
.r-ui-icon--md {
  width: var(--r-ui-icon-md, 20px);
  height: var(--r-ui-icon-md, 20px);
  stroke-width: var(--r-ui-icon-stroke-std, 1.5);
}

/* 24px Prominent Icon */
.r-ui-icon--lg {
  width: var(--r-ui-icon-lg, 24px);
  height: var(--r-ui-icon-lg, 24px);
  stroke-width: var(--r-ui-icon-stroke-std, 1.5);
}

/* 32px Hero Icon */
.r-ui-icon--xl {
  width: var(--r-ui-icon-xl, 32px);
  height: var(--r-ui-icon-xl, 32px);
  stroke-width: var(--r-ui-icon-stroke-thin, 1.25);
}
```

---

## 18. Micro-Typography & Optical Scale Classes
High-density visual rhythm balancing bold metrics against legible micro-metadata.

```css
/* Big KPI Stat Metric */
.r-ui-text-kpi {
  font-size: clamp(1.75rem, 1.25rem + 1.5vw, 2.25rem);
  line-height: var(--r-ui-leading-tight, 1.15);
  font-weight: 800;
  letter-spacing: var(--r-ui-tracking-hero, -0.035em);
  font-variant-numeric: tabular-nums;
}

/* Section Subhead */
.r-ui-text-section-title {
  font-size: 0.875rem; /* 14px */
  line-height: var(--r-ui-leading-snug, 1.35);
  font-weight: 600;
  letter-spacing: var(--r-ui-tracking-title, -0.02em);
  color: var(--r-ui-color-text-primary);
}

/* Standard UI Label */
.r-ui-text-ui {
  font-size: 0.8125rem; /* 13px */
  line-height: var(--r-ui-leading-snug, 1.35);
  font-weight: 500;
  color: var(--r-ui-color-text-primary);
}

/* Micro Metadata Label */
.r-ui-text-caption {
  font-size: var(--r-ui-font-caption, 0.6875rem); /* 11px */
  line-height: 1.2;
  font-weight: 700;
  letter-spacing: var(--r-ui-tracking-wide, 0.04em);
  text-transform: uppercase;
  color: var(--r-ui-color-text-tertiary);
}

/* Nano Status Timestamp */
.r-ui-text-nano {
  font-size: var(--r-ui-font-nano, 0.625rem); /* 10px */
  line-height: 1.15;
  font-weight: 600;
  letter-spacing: var(--r-ui-tracking-wider, 0.08em);
  font-variant-numeric: tabular-nums;
  color: var(--r-ui-color-text-muted);
}
```

---

## 19. Searchable Custom Dropdown Popover
Accessible W3C compliant dropdown maintaining pristine screen real-estate.

```css
.r-ui-dropdown {
  position: relative;
  display: inline-block;
}

.r-ui-dropdown-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--r-ui-space-2);
  min-height: 32px;
  padding: 4px 10px;
  background-color: var(--r-ui-color-surface-elevated);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-xs);
  color: var(--r-ui-color-text-primary);
  font-size: 0.8125rem;
  font-weight: 500;
  cursor: pointer;
  transition: all var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}

.r-ui-dropdown-trigger:hover {
  border-color: var(--r-ui-color-border-strong);
  background-color: var(--r-ui-color-surface-overlay);
}

.r-ui-dropdown-trigger[aria-expanded="true"] .r-ui-dropdown-chevron {
  transform: rotate(180deg);
}

.r-ui-dropdown-chevron {
  transition: transform var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}

.r-ui-dropdown-menu {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  min-width: 180px;
  background-color: var(--r-ui-color-surface-overlay);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-sm);
  box-shadow: var(--r-ui-shadow-md);
  backdrop-filter: blur(12px);
  padding: 4px;
  z-index: var(--r-ui-z-dropdown);
  display: flex;
  flex-direction: column;
  gap: 2px;
  animation: r-ui-slide-down var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}

.r-ui-dropdown-item {
  display: flex;
  align-items: center;
  gap: var(--r-ui-space-2);
  padding: 6px 8px;
  border-radius: var(--r-ui-radius-xs);
  color: var(--r-ui-color-text-secondary);
  font-size: 0.8125rem;
  cursor: pointer;
  transition: all var(--r-ui-duration-instant) ease;
}

.r-ui-dropdown-item:hover,
.r-ui-dropdown-item.is-selected {
  background-color: var(--r-ui-color-surface-elevated);
  color: var(--r-ui-color-text-primary);
}

.r-ui-dropdown-item.is-selected {
  color: var(--r-ui-color-accent-primary);
  font-weight: 600;
}
```

---

## 20. Componentized Date, Date-Range & Time Pickers (Law 9 Mandatory)
Replaces all native `<input type="date">`, `<input type="datetime-local">`, and `<input type="time">` with theme-reactive, accessible popovers.

```css
.r-ui-date-picker,
.r-ui-date-range-picker,
.r-ui-time-picker {
  position: relative;
  display: inline-block;
  width: 100%;
}

.r-ui-date-trigger {
  width: 100%;
  min-height: var(--r-ui-control-h-md, 34px);
  padding: 4px 10px;
  background-color: var(--r-ui-color-surface-elevated);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-xs);
  color: var(--r-ui-color-text-primary);
  font-size: 0.8125rem;
  font-family: inherit;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--r-ui-space-2);
  cursor: pointer;
  user-select: none;
  transition: all var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}
.r-ui-date-trigger:hover {
  border-color: var(--r-ui-color-border-strong);
  background-color: var(--r-ui-color-surface-overlay);
}
.r-ui-date-trigger:focus-visible,
.r-ui-date-picker.is-open .r-ui-date-trigger,
.r-ui-date-range-picker.is-open .r-ui-date-trigger,
.r-ui-time-picker.is-open .r-ui-date-trigger {
  border-color: var(--r-ui-color-accent-primary);
  box-shadow: 0 0 0 1px var(--r-ui-color-focus-ring);
  outline: none;
}
.r-ui-date-trigger__value {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-family: var(--r-ui-font-family-mono);
  font-variant-numeric: tabular-nums;
  font-size: 0.75rem;
}

.r-ui-date-popover {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: var(--r-ui-z-popover, 60);
  min-width: 280px;
  background-color: var(--r-ui-color-surface);
  border: 1px solid var(--r-ui-color-border-strong);
  border-radius: var(--r-ui-radius-sm);
  box-shadow: var(--r-ui-shadow-lg);
  padding: 12px;
  display: none;
  flex-direction: column;
  gap: 10px;
  animation: r-ui-popover-in 0.16s var(--r-ui-ease-spring);
}
.r-ui-date-range-picker .r-ui-date-popover {
  min-width: 320px;
}
.r-ui-date-picker.is-open .r-ui-date-popover,
.r-ui-date-range-picker.is-open .r-ui-date-popover,
.r-ui-time-picker.is-open .r-ui-date-popover {
  display: flex;
}

.r-ui-date-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--r-ui-color-border-subtle);
}
.r-ui-date-preset-btn {
  height: 24px;
  padding: 0 8px;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid var(--r-ui-color-border-standard);
  background: var(--r-ui-color-surface-elevated);
  color: var(--r-ui-color-text-secondary);
  font-size: 0.6875rem;
  font-weight: 600;
  cursor: pointer;
  transition: all var(--r-ui-duration-fast) ease;
}
.r-ui-date-preset-btn:hover {
  border-color: var(--r-ui-color-border-strong);
  color: var(--r-ui-color-text-primary);
}
.r-ui-date-preset-btn.is-active {
  background-color: rgba(var(--r-ui-color-accent-primary-rgb, 56, 189, 248), 0.14);
  border-color: var(--r-ui-color-accent-primary);
  color: var(--r-ui-color-accent-primary);
}

.r-ui-calendar-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.r-ui-calendar-title {
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--r-ui-color-text-primary);
}
.r-ui-calendar-nav-btn {
  width: 26px;
  height: 26px;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid var(--r-ui-color-border-standard);
  background: var(--r-ui-color-surface-elevated);
  color: var(--r-ui-color-text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.r-ui-calendar-nav-btn:hover {
  color: var(--r-ui-color-text-primary);
  border-color: var(--r-ui-color-border-strong);
}

.r-ui-calendar-grid {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  gap: 2px;
}
.r-ui-calendar-weekday {
  text-align: center;
  font-size: 0.625rem;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--r-ui-color-text-tertiary);
  padding: 4px 0;
}
.r-ui-calendar-day {
  height: 30px;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid transparent;
  background: transparent;
  color: var(--r-ui-color-text-primary);
  font-family: var(--r-ui-font-family-mono);
  font-variant-numeric: tabular-nums;
  font-size: 0.75rem;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: all var(--r-ui-duration-instant) ease;
}
.r-ui-calendar-day:hover:not(:disabled) {
  background-color: var(--r-ui-color-surface-elevated);
  border-color: var(--r-ui-color-border-standard);
}
.r-ui-calendar-day.is-outside {
  color: var(--r-ui-color-text-muted);
}
.r-ui-calendar-day.is-today {
  border-color: rgba(var(--r-ui-color-accent-primary-rgb, 56, 189, 248), 0.45);
}
.r-ui-calendar-day.is-in-range {
  background-color: rgba(var(--r-ui-color-accent-primary-rgb, 56, 189, 248), 0.14);
  color: var(--r-ui-color-text-primary);
  border-radius: 0;
}
.r-ui-calendar-day.is-selected,
.r-ui-calendar-day.is-range-start,
.r-ui-calendar-day.is-range-end {
  background-color: var(--r-ui-color-accent-primary);
  color: var(--r-ui-color-text-inverse);
  font-weight: 700;
}
.r-ui-calendar-day:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.r-ui-date-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--r-ui-color-border-subtle);
}

/* Radio Card Selector (100% Uniform 1px Perimeter, Zero Thick Left Border) */
.r-ui-radio-cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: var(--r-ui-space-2);
}
.r-ui-radio-card {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--r-ui-space-2);
  padding: 10px 12px;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid var(--r-ui-color-border-standard);
  background-color: var(--r-ui-color-surface-elevated);
  cursor: pointer;
  transition: all var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}
.r-ui-radio-card:hover {
  border-color: var(--r-ui-color-border-strong);
}
.r-ui-radio-card.is-selected {
  border-color: rgba(var(--r-ui-color-accent-primary-rgb, 56, 189, 248), 0.5);
  background-color: rgba(var(--r-ui-color-accent-primary-rgb, 56, 189, 248), 0.08);
  box-shadow: 0 0 0 1px rgba(var(--r-ui-color-accent-primary-rgb, 56, 189, 248), 0.2);
}

/* Input + Custom Select Combo (.r-ui-input-select-combo) */
.r-ui-input-select-combo {
  display: flex;
  align-items: stretch;
  width: 100%;
  height: var(--r-ui-control-h-md, 34px);
  min-height: var(--r-ui-control-h-md, 34px);
  background-color: var(--r-ui-color-surface-elevated);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-xs);
  transition: border-color var(--r-ui-duration-fast) var(--r-ui-ease-spring),
              box-shadow var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}
.r-ui-input-select-combo:focus-within {
  border-color: var(--r-ui-color-accent-primary);
  box-shadow: 0 0 0 1px var(--r-ui-color-focus-ring);
}
.r-ui-input-select-combo.is-error {
  border-color: var(--r-ui-color-error);
  box-shadow: 0 0 0 1px var(--r-ui-color-error);
}
.r-ui-input-select-combo .r-ui-input {
  flex: 1 1 auto;
  min-width: 0;
  height: calc(var(--r-ui-control-h-md, 34px) - 2px);
  min-height: calc(var(--r-ui-control-h-md, 34px) - 2px);
  border: none;
  box-shadow: none;
  background: transparent;
}
.r-ui-input-select-combo .r-ui-input:focus {
  border: none;
  box-shadow: none;
  background: transparent;
}
.r-ui-input-select-combo .r-ui-custom-select {
  width: auto;
  flex-shrink: 0;
}
.r-ui-input-select-combo .r-ui-select-trigger {
  height: calc(var(--r-ui-control-h-md, 34px) - 2px);
  min-height: calc(var(--r-ui-control-h-md, 34px) - 2px);
  border: none;
  box-shadow: none;
  border-radius: 0;
  background: var(--r-ui-color-surface-overlay);
  padding: 0 10px;
  gap: 6px;
}
.r-ui-input-select-combo--left .r-ui-custom-select .r-ui-select-trigger {
  border-right: 1px solid var(--r-ui-color-border-standard);
  border-top-left-radius: var(--r-ui-radius-xs);
  border-bottom-left-radius: var(--r-ui-radius-xs);
}
.r-ui-input-select-combo--right .r-ui-custom-select .r-ui-select-trigger {
  border-left: 1px solid var(--r-ui-color-border-standard);
  border-top-right-radius: var(--r-ui-radius-xs);
  border-bottom-right-radius: var(--r-ui-radius-xs);
}

/* Searchable Select Input inside Popover */
.r-ui-select-search {
  position: sticky;
  top: 0;
  padding: 4px;
  background-color: var(--r-ui-color-surface);
  border-bottom: 1px solid var(--r-ui-color-border-subtle);
  margin-bottom: 2px;
}

/* Switch Field Row (Label + Description + Spring Switch) */
.r-ui-switch-field {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--r-ui-space-3);
  padding: 10px 12px;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid var(--r-ui-color-border-standard);
  background-color: var(--r-ui-color-surface-elevated);
}
.r-ui-switch-field__meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.r-ui-switch-field__title {
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--r-ui-color-text-primary);
}

/* Checkbox Group */
.r-ui-checkbox-group {
  display: flex;
  flex-wrap: wrap;
  gap: var(--r-ui-space-3);
}
.r-ui-checkbox-group--vertical {
  flex-direction: column;
  gap: var(--r-ui-space-2);
}

/* Inline Tag Input */
.r-ui-tag-input {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  min-height: var(--r-ui-control-h-md, 34px);
  padding: 4px 8px;
  background-color: var(--r-ui-color-surface-elevated);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-xs);
}
.r-ui-tag-input:focus-within {
  border-color: var(--r-ui-color-accent-primary);
  box-shadow: 0 0 0 1px var(--r-ui-color-focus-ring);
}
.r-ui-tag-input__field {
  flex: 1 1 100px;
  min-width: 80px;
  height: 24px;
  border: none;
  background: transparent;
  color: var(--r-ui-color-text-primary);
  font-size: 0.8125rem;
  outline: none;
}

/* Color Swatch Picker (Bans native <input type="color">) */
.r-ui-color-swatch-picker {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.r-ui-color-swatch-btn {
  width: 24px;
  height: 24px;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid var(--r-ui-color-border-strong);
  cursor: pointer;
  padding: 0;
  transition: transform var(--r-ui-duration-instant) ease;
}
.r-ui-color-swatch-btn:hover { transform: scale(1.1); }
.r-ui-color-swatch-btn.is-selected {
  box-shadow: 0 0 0 2px var(--r-ui-color-canvas), 0 0 0 4px var(--r-ui-color-accent-primary);
}

/* Segmented OTP / PIN Input */
.r-ui-otp-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.r-ui-otp-cell {
  width: 34px;
  height: var(--r-ui-control-h-lg, 40px);
  text-align: center;
  font-family: var(--r-ui-font-family-mono);
  font-variant-numeric: tabular-nums;
  font-size: 0.9375rem;
  font-weight: 700;
  background-color: var(--r-ui-color-surface-elevated);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-xs);
  color: var(--r-ui-color-text-primary);
  outline: none;
}
.r-ui-otp-cell:focus {
  border-color: var(--r-ui-color-accent-primary);
  box-shadow: 0 0 0 1px var(--r-ui-color-focus-ring);
}
```

---

## 21. Extended Form & Dashboard Suite (DualRangeSlider, Combobox, MonthPicker, CheckboxCardGroup, ToggleGroup, Tooltip, TreeView, ConfirmDialog, Spinner)
Completes full 9-Pillar parity across form controls, overlays, navigation, and feedback states.

```css
/* Dual-Thumb Range Slider */
.r-ui-slider-field { display: flex; flex-direction: column; gap: 6px; width: 100%; }
.r-ui-dual-range {
  position: relative;
  width: 100%;
  height: 24px;
  display: flex;
  align-items: center;
}
.r-ui-dual-range__track {
  position: relative;
  width: 100%;
  height: 6px;
  border-radius: var(--r-ui-radius-full);
  background-color: var(--r-ui-color-surface-overlay);
  border: 1px solid var(--r-ui-color-border-subtle);
}
.r-ui-dual-range__fill {
  position: absolute;
  top: -1px;
  bottom: -1px;
  border-radius: var(--r-ui-radius-full);
  background-color: var(--r-ui-color-accent-primary);
}
.r-ui-dual-range__input {
  position: absolute;
  inset: 0;
  width: 100%;
  margin: 0;
  background: transparent;
  pointer-events: none;
  -webkit-appearance: none;
  appearance: none;
}
.r-ui-dual-range__input::-webkit-slider-thumb {
  pointer-events: auto;
  -webkit-appearance: none;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background-color: var(--r-ui-color-accent-primary);
  border: 2px solid var(--r-ui-color-canvas);
  box-shadow: var(--r-ui-shadow-xs);
  cursor: pointer;
}

/* Month Picker Grid */
.r-ui-month-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
}
.r-ui-month-cell {
  height: 30px;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid var(--r-ui-color-border-standard);
  background: var(--r-ui-color-surface-elevated);
  color: var(--r-ui-color-text-secondary);
  font-size: 0.75rem;
  font-weight: 600;
  cursor: pointer;
}
.r-ui-month-cell:hover { border-color: var(--r-ui-color-border-strong); color: var(--r-ui-color-text-primary); }
.r-ui-month-cell.is-selected {
  background-color: var(--r-ui-color-accent-primary);
  border-color: var(--r-ui-color-accent-primary);
  color: var(--r-ui-color-text-inverse);
}

/* Checkbox Card Group & Toggle Group */
.r-ui-checkbox-cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: var(--r-ui-space-2);
}
.r-ui-checkbox-card {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--r-ui-space-2);
  padding: 10px 12px;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid var(--r-ui-color-border-standard);
  background-color: var(--r-ui-color-surface-elevated);
  cursor: pointer;
  transition: all var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}
.r-ui-checkbox-card:hover { border-color: var(--r-ui-color-border-strong); }
.r-ui-checkbox-card.is-selected {
  border-color: rgba(var(--r-ui-color-accent-primary-rgb, 56, 189, 248), 0.5);
  background-color: rgba(var(--r-ui-color-accent-primary-rgb, 56, 189, 248), 0.08);
}

.r-ui-toggle-group {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-xs);
  background-color: var(--r-ui-color-surface-elevated);
  padding: 2px;
  gap: 2px;
}
.r-ui-toggle-group__item {
  height: calc(var(--r-ui-control-h-md, 34px) - 6px);
  padding: 0 10px;
  border: none;
  border-radius: 2px;
  background: transparent;
  color: var(--r-ui-color-text-secondary);
  font-size: 0.75rem;
  font-weight: 600;
  cursor: pointer;
  transition: all var(--r-ui-duration-fast) ease;
}
.r-ui-toggle-group__item:hover { color: var(--r-ui-color-text-primary); }
.r-ui-toggle-group__item.is-selected {
  background-color: var(--r-ui-color-accent-primary);
  color: var(--r-ui-color-text-inverse);
}

/* Key-Value List Editor & Form Error Summary */
.r-ui-kv-editor { display: flex; flex-direction: column; gap: 8px; }
.r-ui-kv-editor__row { display: grid; grid-template-columns: 1fr 1fr auto; gap: 6px; align-items: center; }
.r-ui-form-error-summary {
  border: 1px solid rgba(239, 68, 68, 0.38);
  background-color: rgba(239, 68, 68, 0.08);
  border-radius: var(--r-ui-radius-sm);
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.r-ui-form-error-summary__list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  list-style: none;
}
.r-ui-form-error-summary__link {
  background: transparent;
  border: none;
  padding: 0;
  color: var(--r-ui-color-error);
  font-size: 0.75rem;
  text-align: left;
  cursor: pointer;
  text-decoration: underline;
}

/* Tooltip */
.r-ui-tooltip-wrap { position: relative; display: inline-flex; }
.r-ui-tooltip {
  position: absolute;
  bottom: calc(100% + 6px);
  left: 50%;
  transform: translateX(-50%) translateY(2px);
  padding: 4px 8px;
  border-radius: var(--r-ui-radius-xs);
  background-color: var(--r-ui-color-surface-overlay);
  border: 1px solid var(--r-ui-color-border-strong);
  color: var(--r-ui-color-text-primary);
  font-size: 0.6875rem;
  white-space: nowrap;
  box-shadow: var(--r-ui-shadow-md);
  opacity: 0;
  pointer-events: none;
  z-index: var(--r-ui-z-popover, 60);
  transition: opacity var(--r-ui-duration-fast) ease, transform var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}
.r-ui-tooltip--bottom { bottom: auto; top: calc(100% + 6px); }
.r-ui-tooltip-wrap:hover .r-ui-tooltip,
.r-ui-tooltip-wrap:focus-within .r-ui-tooltip {
  opacity: 1;
  transform: translateX(-50%) translateY(0);
}

/* Dropdown Menu Divider & Shortcut */
.r-ui-dropdown-divider {
  height: 1px;
  background-color: var(--r-ui-color-border-subtle);
  margin: 4px 0;
}
.r-ui-dropdown-item--destructive { color: var(--r-ui-color-error); }
.r-ui-dropdown-item--destructive:hover { background-color: var(--r-ui-color-error-bg); color: var(--r-ui-color-error); }
.r-ui-dropdown-shortcut {
  margin-left: auto;
  font-family: var(--r-ui-font-family-mono);
  font-size: 0.625rem;
  color: var(--r-ui-color-text-muted);
}

/* Hierarchical TreeView */
.r-ui-tree { display: flex; flex-direction: column; gap: 2px; }
.r-ui-tree-node {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  padding: 4px 8px;
  border-radius: var(--r-ui-radius-xs);
  border: 1px solid transparent;
  font-size: 0.8125rem;
  color: var(--r-ui-color-text-secondary);
  cursor: pointer;
  background: transparent;
  width: 100%;
  text-align: left;
}
.r-ui-tree-node:hover { background-color: var(--r-ui-color-surface-elevated); color: var(--r-ui-color-text-primary); }
.r-ui-tree-node.is-selected {
  border-color: rgba(var(--r-ui-color-accent-primary-rgb, 56, 189, 248), 0.35);
  background-color: rgba(var(--r-ui-color-accent-primary-rgb, 56, 189, 248), 0.08);
  color: var(--r-ui-color-text-primary);
  font-weight: 600;
}
.r-ui-tree-children {
  padding-left: 16px;
  margin-left: 8px;
  border-left: 1px solid var(--r-ui-color-border-subtle);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

/* Spinner */
.r-ui-spinner {
  display: inline-block;
  width: 16px;
  height: 16px;
  border: 2px solid var(--r-ui-color-border-strong);
  border-top-color: var(--r-ui-color-accent-primary);
  border-radius: 50%;
  animation: r-ui-spin 0.7s linear infinite;
}
@keyframes r-ui-spin { to { transform: rotate(360deg); } }
```

---

## 22. Extended Component Suite (Badge, Avatar, Tabs, Accordion, StatCard, Sparkline, Timeline, Stepper, Drawer, JSON Viewer)

Eleven primitives that fill the gaps between the 9 pillars: identity, navigation, telemetry, and read-only inspection. All of them accept `unstyled?: boolean`, derive every colour from the theme tokens, and never introduce a raw native control.

### 22.1 Badge

```css
.r-ui-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 20px;
  padding: 1px 8px;
  border-radius: var(--r-ui-radius-full);
  border: 1px solid var(--r-ui-color-border-standard);
  background-color: var(--r-ui-color-surface-elevated);
  color: var(--r-ui-color-text-secondary);
  font-size: var(--r-ui-font-caption);
  font-weight: 600;
  letter-spacing: var(--r-ui-tracking-wide);
  line-height: 1;
  white-space: nowrap;
}
.r-ui-badge--accent {
  color: var(--r-ui-color-accent-primary);
  border-color: rgba(var(--r-ui-color-accent-primary-rgb), 0.35);
  background-color: rgba(var(--r-ui-color-accent-primary-rgb), 0.08);
}
.r-ui-badge--info   { color: var(--r-ui-color-info);    border-color: rgba(14, 165, 233, 0.35);  background-color: rgba(14, 165, 233, 0.1); }
.r-ui-badge--success{ color: var(--r-ui-color-success); border-color: rgba(16, 185, 129, 0.35);  background-color: rgba(16, 185, 129, 0.1); }
.r-ui-badge--warning{ color: var(--r-ui-color-warning); border-color: rgba(245, 158, 11, 0.35);  background-color: rgba(245, 158, 11, 0.1); }
.r-ui-badge--error  { color: var(--r-ui-color-error);   border-color: rgba(239, 68, 68, 0.35);   background-color: rgba(239, 68, 68, 0.1); }

.r-ui-badge-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--r-ui-radius-full);
  background-color: currentColor;
  animation: r-ui-badge-pulse 2s var(--r-ui-ease-spring-gentle) infinite;
}
@keyframes r-ui-badge-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}
@media (prefers-reduced-motion: reduce) {
  .r-ui-badge-dot { animation: none; }
}
```

Dot only on live status (`pulse`), never on static labels. Semantic intents use the shared feedback tokens, so a dark theme flip needs no extra rule.

### 22.2 Avatar and Avatar Group

```css
.r-ui-avatar {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  border-radius: var(--r-ui-radius-full);
  background-color: var(--r-ui-color-surface-overlay);
  color: var(--r-ui-color-text-primary);
  font-weight: 600;
  letter-spacing: 0.02em;
  user-select: none;
}
.r-ui-avatar__img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  border-radius: inherit;
  display: block;
}
.r-ui-avatar__status {
  position: absolute;
  right: -1px;
  bottom: -1px;
  width: 30%;
  height: 30%;
  min-width: 8px;
  min-height: 8px;
  border-radius: var(--r-ui-radius-full);
  border: 2px solid var(--r-ui-color-canvas);
}
.r-ui-avatar__status--online  { background-color: var(--r-ui-color-success); }
.r-ui-avatar__status--away    { background-color: var(--r-ui-color-warning); }
.r-ui-avatar__status--busy    { background-color: var(--r-ui-color-error); }
.r-ui-avatar__status--offline { background-color: var(--r-ui-color-text-muted); }

.r-ui-avatar-group { display: inline-flex; align-items: center; }
.r-ui-avatar-group > * + * { margin-left: -8px; }
.r-ui-avatar-group .r-ui-avatar { box-shadow: 0 0 0 2px var(--r-ui-color-canvas); }
.r-ui-avatar__more {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--r-ui-radius-full);
  background-color: var(--r-ui-color-surface-elevated);
  border: 1px solid var(--r-ui-color-border-standard);
  color: var(--r-ui-color-text-secondary);
  font-weight: 600;
  box-shadow: 0 0 0 2px var(--r-ui-color-canvas);
}
```

Initials fall back from the name, the image is decorative (`alt=""`) because the wrapper carries `aria-label`. Keep the ring colour matched to the canvas so stacked avatars stay separated on every theme.

### 22.3 Tabs (line and pill)

```css
.r-ui-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  border-bottom: 1px solid var(--r-ui-color-border-subtle);
}
.r-ui-tabs--pill {
  width: fit-content;
  padding: 3px;
  gap: 2px;
  border: 1px solid var(--r-ui-color-border-subtle);
  border-radius: var(--r-ui-radius-md);
  background-color: var(--r-ui-color-surface-elevated);
}
.r-ui-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 12px;
  border: 1px solid transparent;
  border-radius: var(--r-ui-radius-sm);
  background-color: transparent;
  color: var(--r-ui-color-text-secondary);
  font: inherit;
  font-size: var(--r-ui-font-small);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: color var(--r-ui-duration-fast) var(--r-ui-ease-smooth),
              background-color var(--r-ui-duration-fast) var(--r-ui-ease-smooth);
}
.r-ui-tab:hover { color: var(--r-ui-color-text-primary); background-color: var(--r-ui-color-surface-elevated); }
.r-ui-tab:focus-visible { outline: var(--r-ui-focus-outline); outline-offset: -1px; }
.r-ui-tab:disabled { opacity: 0.45; cursor: not-allowed; }

.r-ui-tabs--line .r-ui-tab {
  margin-bottom: -1px;
  border: none;
  border-bottom: 1px solid transparent;
  border-radius: 0;
}
.r-ui-tabs--line .r-ui-tab.is-active {
  color: var(--r-ui-color-text-primary);
  border-bottom-color: var(--r-ui-color-accent-primary);
}

.r-ui-tabs--pill .r-ui-tab.is-active {
  background-color: var(--r-ui-color-surface);
  border-color: var(--r-ui-color-border-standard);
  color: var(--r-ui-color-text-primary);
  box-shadow: var(--r-ui-shadow-xs);
}

.r-ui-tab__badge {
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--r-ui-radius-full);
  background-color: rgba(var(--r-ui-color-accent-primary-rgb), 0.12);
  color: var(--r-ui-color-accent-primary);
  font-size: var(--r-ui-font-nano);
  font-weight: 700;
}
```

Roving tabindex: only the selected tab is in the tab order, `ArrowLeft` and `ArrowRight` move selection and focus. Panels live outside the component and connect through `aria-controls` plus the `idBase` convention.

### 22.4 Accordion

```css
.r-ui-accordion {
  overflow: hidden;
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-md);
  background-color: var(--r-ui-color-surface);
}
.r-ui-accordion__item + .r-ui-accordion__item { border-top: 1px solid var(--r-ui-color-border-subtle); }
.r-ui-accordion__heading { margin: 0; font: inherit; }
.r-ui-accordion__trigger {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border: none;
  background-color: transparent;
  color: var(--r-ui-color-text-primary);
  font: inherit;
  font-size: var(--r-ui-font-small);
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}
.r-ui-accordion__trigger:hover { background-color: var(--r-ui-color-surface-elevated); }
.r-ui-accordion__trigger:focus-visible { outline: var(--r-ui-focus-outline); outline-offset: -2px; }
.r-ui-accordion__chevron {
  color: var(--r-ui-color-text-tertiary);
  transition: transform var(--r-ui-duration-fast) var(--r-ui-ease-spring);
}
.r-ui-accordion__item.is-open .r-ui-accordion__chevron { transform: rotate(180deg); }
.r-ui-accordion__panel {
  padding: 0 16px 14px;
  color: var(--r-ui-color-text-secondary);
  font-size: var(--r-ui-font-small);
  line-height: var(--r-ui-leading-normal);
}
```

Single-open is the default; `allowMultiple` opts into independent panels. Never animate height with a guessed pixel value, mount and unmount the region instead.

### 22.5 StatCard

```css
.r-ui-stat-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: var(--r-ui-space-4);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-md);
  background-color: var(--r-ui-color-surface);
}
.r-ui-stat-card__label {
  font-size: var(--r-ui-font-caption);
  font-weight: 700;
  letter-spacing: var(--r-ui-tracking-wide);
  text-transform: uppercase;
  color: var(--r-ui-color-text-tertiary);
}
.r-ui-stat-card__value {
  font-size: 1.75rem;
  line-height: 1.1;
  font-weight: 700;
  letter-spacing: var(--r-ui-tracking-title);
  color: var(--r-ui-color-text-primary);
  font-variant-numeric: tabular-nums;
}
.r-ui-stat-card__meta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--r-ui-font-caption);
}
.r-ui-stat-card__delta {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-weight: 700;
  color: var(--r-ui-color-text-secondary);
  font-variant-numeric: tabular-nums;
}
.r-ui-stat-card__delta.is-positive { color: var(--r-ui-color-success); }
.r-ui-stat-card__delta.is-negative { color: var(--r-ui-color-error); }
.r-ui-stat-card__hint { color: var(--r-ui-color-text-tertiary); }
```

The delta sign is rendered by the component, so screen readers hear "plus 12 percent" instead of an isolated glyph. Always pair a delta with the comparison window in `hint`.

### 22.6 Sparkline

```css
.r-ui-sparkline { display: block; overflow: visible; }
.r-ui-sparkline__line {
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
  vector-effect: non-scaling-stroke;
}
.r-ui-sparkline__area { fill: currentColor; opacity: 0.12; }
.r-ui-sparkline--accent  { color: var(--r-ui-color-accent-primary); }
.r-ui-sparkline--success { color: var(--r-ui-color-success); }
.r-ui-sparkline--warning { color: var(--r-ui-color-warning); }
.r-ui-sparkline--error   { color: var(--r-ui-color-error); }
```

Pure geometry, no chart library. `preserveAspectRatio="none"` lets the trend stretch inside a stat card. The sparkline is decorative context: keep the exact number in the surrounding `StatCard` or table cell and give the SVG a `label`.

### 22.7 Timeline

```css
.r-ui-timeline { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; }
.r-ui-timeline__item { position: relative; display: flex; gap: 12px; padding-bottom: 18px; }
.r-ui-timeline__item::before {
  content: '';
  position: absolute;
  left: 5px;
  top: 14px;
  bottom: 0;
  width: 1px;
  background-color: var(--r-ui-color-border-subtle);
}
.r-ui-timeline__item.is-last::before { display: none; }
.r-ui-timeline__dot {
  width: 11px;
  height: 11px;
  margin-top: 3px;
  flex-shrink: 0;
  border-radius: var(--r-ui-radius-full);
  border: 1px solid var(--r-ui-color-border-strong);
  background-color: var(--r-ui-color-surface);
  z-index: 1;
}
.r-ui-timeline__item--info    .r-ui-timeline__dot { border-color: var(--r-ui-color-info); }
.r-ui-timeline__item--success .r-ui-timeline__dot { border-color: var(--r-ui-color-success); }
.r-ui-timeline__item--warning .r-ui-timeline__dot { border-color: var(--r-ui-color-warning); }
.r-ui-timeline__item--error   .r-ui-timeline__dot { border-color: var(--r-ui-color-error); }
.r-ui-timeline__body { min-width: 0; }
.r-ui-timeline__head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.r-ui-timeline__title { font-size: var(--r-ui-font-small); font-weight: 600; color: var(--r-ui-color-text-primary); }
.r-ui-timeline__time {
  font-size: var(--r-ui-font-nano);
  color: var(--r-ui-color-text-tertiary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.r-ui-timeline__desc { margin-top: 2px; font-size: var(--r-ui-font-caption); color: var(--r-ui-color-text-secondary); }
```

An ordered list, newest first. The connector is a pseudo-element so no wrapper markup is needed; the last item drops it.

### 22.8 Stepper

```css
.r-ui-stepper { margin: 0; padding: 0; list-style: none; display: flex; gap: 8px; }
.r-ui-stepper--vertical { flex-direction: column; }
.r-ui-step { display: flex; flex-direction: column; gap: 4px; flex: 1; min-width: 0; }
.r-ui-step__trigger {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0;
  border: none;
  background-color: transparent;
  color: var(--r-ui-color-text-secondary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.r-ui-step__trigger:disabled { cursor: default; }
.r-ui-step__trigger:focus-visible { outline: var(--r-ui-focus-outline); outline-offset: 2px; border-radius: var(--r-ui-radius-sm); }
.r-ui-step__index {
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-full);
  background-color: var(--r-ui-color-surface);
  font-size: var(--r-ui-font-caption);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.r-ui-step.is-current .r-ui-step__index {
  border-color: rgba(var(--r-ui-color-accent-primary-rgb), 0.5);
  background-color: rgba(var(--r-ui-color-accent-primary-rgb), 0.12);
  color: var(--r-ui-color-accent-primary);
}
.r-ui-step.is-done .r-ui-step__index {
  border-color: var(--r-ui-color-accent-primary);
  background-color: var(--r-ui-color-accent-primary);
  color: var(--r-ui-color-text-inverse);
}
.r-ui-step__label { font-size: var(--r-ui-font-small); font-weight: 600; color: var(--r-ui-color-text-primary); }
.r-ui-step.is-upcoming .r-ui-step__label { color: var(--r-ui-color-text-secondary); font-weight: 500; }
.r-ui-step__desc { margin-left: 32px; font-size: var(--r-ui-font-caption); color: var(--r-ui-color-text-tertiary); }
```

`aria-current="step"` marks the active step. A step is only clickable when the consumer passes `onStepClick`, so a wizard cannot skip ahead by accident.

### 22.9 Drawer

```css
.r-ui-drawer {
  position: fixed;
  top: 0;
  bottom: 0;
  display: flex;
  flex-direction: column;
  max-width: 92vw;
  background-color: var(--r-ui-color-surface);
  border: 1px solid var(--r-ui-color-border-standard);
  box-shadow: var(--r-ui-shadow-lg);
  z-index: var(--r-ui-z-dialog);
}
.r-ui-drawer--right {
  right: 0;
  border-right: none;
  border-radius: var(--r-ui-radius-lg) 0 0 var(--r-ui-radius-lg);
  animation: r-ui-drawer-right var(--r-ui-duration-normal) var(--r-ui-ease-spring);
}
.r-ui-drawer--left {
  left: 0;
  border-left: none;
  border-radius: 0 var(--r-ui-radius-lg) var(--r-ui-radius-lg) 0;
  animation: r-ui-drawer-left var(--r-ui-duration-normal) var(--r-ui-ease-spring);
}
@keyframes r-ui-drawer-right { from { transform: translateX(24px); opacity: 0; } to { transform: translateX(0); opacity: 1; } }
@keyframes r-ui-drawer-left  { from { transform: translateX(-24px); opacity: 0; } to { transform: translateX(0); opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .r-ui-drawer { animation: none; }
}
.r-ui-drawer__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--r-ui-color-border-subtle);
}
.r-ui-drawer__title { margin: 0; font-size: 1rem; font-weight: 600; color: var(--r-ui-color-text-primary); }
.r-ui-drawer__close {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid transparent;
  border-radius: var(--r-ui-radius-sm);
  background-color: transparent;
  color: var(--r-ui-color-text-secondary);
  cursor: pointer;
}
.r-ui-drawer__close:hover { background-color: var(--r-ui-color-surface-elevated); color: var(--r-ui-color-text-primary); }
.r-ui-drawer__close:focus-visible { outline: var(--r-ui-focus-outline); outline-offset: 1px; }
.r-ui-drawer__body { flex: 1; min-height: 0; overflow-y: auto; padding: 16px; }
.r-ui-drawer__footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--r-ui-color-border-subtle);
}
```

The drawer renders inside the shared overlay backdrop, moves focus to the close button on open, closes on `Escape`, and returns focus to the trigger. It is for inspection and short tasks, never for the create or edit form (Law 13).

### 22.10 JSON Viewer

```css
.r-ui-json {
  max-height: 360px;
  overflow: auto;
  padding: 10px 12px;
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-md);
  background-color: var(--r-ui-color-surface);
  color: var(--r-ui-color-text-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--r-ui-font-caption);
  line-height: 1.6;
}
.r-ui-json__row { display: flex; align-items: baseline; gap: 6px; }
.r-ui-json__toggle {
  width: 14px;
  height: 14px;
  padding: 0;
  border: none;
  background-color: transparent;
  color: var(--r-ui-color-text-tertiary);
  font-size: 10px;
  cursor: pointer;
}
.r-ui-json__key { color: var(--r-ui-color-accent-primary); }
.r-ui-json__colon { color: var(--r-ui-color-text-muted); }
.r-ui-json__value { color: var(--r-ui-color-text-primary); }
.r-ui-json__value--string { color: var(--r-ui-color-text-primary); }
.r-ui-json__value--number { color: var(--r-ui-color-text-primary); font-variant-numeric: tabular-nums; }
.r-ui-json__value--boolean { color: var(--r-ui-color-text-primary); font-weight: 600; }
.r-ui-json__value--null,
.r-ui-json__value--undefined { color: var(--r-ui-color-text-tertiary); font-style: italic; }
.r-ui-json__brace { color: var(--r-ui-color-text-muted); }
.r-ui-json__count { margin-left: 6px; font-size: var(--r-ui-font-nano); color: var(--r-ui-color-text-tertiary); }
.r-ui-json__children {
  margin-left: 14px;
  padding-left: 8px;
  border-left: 1px solid var(--r-ui-color-border-subtle);
}
```

Values stay on primary text on purpose: semantic red, green, and amber fail 4.5:1 on a light canvas. Depth is collapsed to `initialDepth`, and every branch is a real button with `aria-expanded`.

### 22.11 Extended Suite Compliance Notes

1. **Token only**: no component here declares a raw hex. Status colours reuse the semantic tokens; tints derive from `--r-ui-color-accent-primary-rgb`.
2. **State completeness**: hover, focus-visible, active, disabled, loading (`Skeleton`/`Spinner` around the surface), and empty (`EmptyState`) are all reachable.
3. **Motion**: springs at 180 to 260ms, and every animation is disabled under `prefers-reduced-motion`.
4. **Reduced chrome**: one 1px perimeter, no thick left border, no glow, no oversized buttons (Law 11 and Law 12).
5. **Exports**: `Badge`, `Avatar`, `AvatarGroup`, `Tabs`, `Accordion`, `StatCard`, `Sparkline`, `Timeline`, `Stepper`, `Drawer`, `JsonViewer` ship in `r-ui-compound-components.tsx` with `unstyled` support.

---

## 23. Data Visualization & Command Surface (AreaChart, BarChart, DonutChart, Gauge, CommandPalette)

Pillar 4 and Pillar 7 without a charting library. Every mark is inline SVG, every colour is `currentColor`, and strokes use `vector-effect: non-scaling-stroke` so the marks stay crisp at any width.

### 23.1 Chart Shell

```css
.r-ui-chart {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  color: var(--r-ui-color-accent-primary);
}
.r-ui-chart__canvas { width: 100%; height: auto; display: block; }
.r-ui-chart__grid {
  stroke: var(--r-ui-color-border-subtle);
  stroke-width: 1;
  vector-effect: non-scaling-stroke;
}
.r-ui-chart__line {
  stroke: currentColor;
  stroke-width: 1.75;
  stroke-linecap: round;
  stroke-linejoin: round;
  vector-effect: non-scaling-stroke;
}
.r-ui-chart__area { fill: currentColor; opacity: 0.14; }
.r-ui-chart__bar { fill: currentColor; }
.r-ui-chart__track {
  stroke: var(--r-ui-color-surface-pressed);
  vector-effect: non-scaling-stroke;
}
.r-ui-chart__axis {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: var(--r-ui-font-nano);
  color: var(--r-ui-color-text-tertiary);
}
.r-ui-chart__legend {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: var(--r-ui-font-caption);
  color: var(--r-ui-color-text-secondary);
}
.r-ui-chart__legend li { display: inline-flex; align-items: center; gap: 6px; }
.r-ui-chart__swatch { width: 8px; height: 8px; border-radius: 2px; background: currentColor; }

/* Tone map: one rule per semantic mark, zero hardcoded hex */
.r-ui-chart__series--accent,
.r-ui-chart__bar--accent,
.r-ui-chart__swatch--accent { color: var(--r-ui-color-accent-primary); }
.r-ui-chart__series--success,
.r-ui-chart__bar--success,
.r-ui-chart__swatch--success { color: var(--r-ui-color-success); }
.r-ui-chart__series--warning,
.r-ui-chart__bar--warning,
.r-ui-chart__swatch--warning { color: var(--r-ui-color-warning); }
.r-ui-chart__series--error,
.r-ui-chart__bar--error,
.r-ui-chart__swatch--error { color: var(--r-ui-color-error); }
.r-ui-chart__series--muted,
.r-ui-chart__bar--muted,
.r-ui-chart__swatch--muted { color: var(--r-ui-color-text-tertiary); }
```

`AreaChart`, `BarChart`, and `DonutChart` render a `<figure>` with a real `<figcaption>` axis or legend, so reading order stays meaningful. Give each chart a `label` that names the metric, not the shape.

### 23.2 Donut and Gauge

```css
.r-ui-chart__segment { vector-effect: non-scaling-stroke; }
.r-ui-chart__segment--accent { stroke: var(--r-ui-color-accent-primary); }
.r-ui-chart__segment--success { stroke: var(--r-ui-color-success); }
.r-ui-chart__segment--warning { stroke: var(--r-ui-color-warning); }
.r-ui-chart__segment--error { stroke: var(--r-ui-color-error); }
.r-ui-chart__segment--muted { stroke: var(--r-ui-color-text-tertiary); }

.r-ui-chart__center-value {
  fill: var(--r-ui-color-text-primary);
  font-size: 20px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.r-ui-chart__center-label {
  fill: var(--r-ui-color-text-tertiary);
  font-size: 10px;
  letter-spacing: var(--r-ui-tracking-wide);
  text-transform: uppercase;
}

.r-ui-chart__gauge--accent { stroke: var(--r-ui-color-accent-primary); }
.r-ui-chart__gauge--success { stroke: var(--r-ui-color-success); }
.r-ui-chart__gauge--warning { stroke: var(--r-ui-color-warning); }
.r-ui-chart__gauge--error { stroke: var(--r-ui-color-error); }
.r-ui-chart__gauge--muted { stroke: var(--r-ui-color-text-tertiary); }
.r-ui-chart__gauge-caption {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
}
.r-ui-chart__gauge-value {
  font-size: 1.25rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--r-ui-color-text-primary);
}
.r-ui-chart__gauge-label {
  font-size: var(--r-ui-font-caption);
  color: var(--r-ui-color-text-tertiary);
}
```

The gauge is a semicircle: `stroke-dasharray` carries the ratio against half the circumference, so the arc and the numeric value always agree. Keep the label outside the arc; a value printed inside a thin semicircle crowds at 320px.

### 23.3 Command Palette

```css
.r-ui-command {
  align-self: flex-start;
  margin-top: 12vh;
  width: min(560px, 92vw);
  max-height: 62vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--r-ui-color-surface);
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-md);
  box-shadow: var(--r-ui-shadow-lg);
}
.r-ui-command__input {
  height: 48px;
  padding: 0 16px;
  border: none;
  border-bottom: 1px solid var(--r-ui-color-border-subtle);
  background: transparent;
  color: var(--r-ui-color-text-primary);
  font: inherit;
  font-size: var(--r-ui-font-small);
  outline: none;
}
.r-ui-command__input::placeholder { color: var(--r-ui-color-text-tertiary); }
.r-ui-command__input:focus-visible { box-shadow: inset 0 0 0 1px var(--r-ui-color-accent-primary); }
.r-ui-command__list {
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.r-ui-command__item {
  display: flex;
  align-items: baseline;
  gap: 10px;
  padding: 9px 10px;
  border-radius: var(--r-ui-radius-sm);
  cursor: pointer;
  color: var(--r-ui-color-text-secondary);
}
.r-ui-command__item[aria-selected='true'] {
  background: rgba(var(--r-ui-color-accent-primary-rgb), 0.12);
  color: var(--r-ui-color-text-primary);
}
.r-ui-command__item.is-disabled { opacity: 0.45; cursor: not-allowed; }
.r-ui-command__label {
  font-size: var(--r-ui-font-small);
  font-weight: 600;
  color: var(--r-ui-color-text-primary);
}
.r-ui-command__desc { font-size: var(--r-ui-font-caption); color: var(--r-ui-color-text-tertiary); }
.r-ui-command__group {
  margin-left: auto;
  font-size: var(--r-ui-font-nano);
  letter-spacing: var(--r-ui-tracking-wide);
  text-transform: uppercase;
  color: var(--r-ui-color-text-tertiary);
}
.r-ui-command__shortcut {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--r-ui-font-nano);
  padding: 1px 5px;
  border: 1px solid var(--r-ui-color-border-standard);
  border-radius: var(--r-ui-radius-xs);
  color: var(--r-ui-color-text-tertiary);
}
.r-ui-command__empty {
  padding: 20px 12px;
  text-align: center;
  font-size: var(--r-ui-font-small);
  color: var(--r-ui-color-text-tertiary);
}
```

The palette opens on `Ctrl+K` or `Cmd+K`, focuses the search input, filters on label, description, and group, and handles `ArrowUp`, `ArrowDown`, `Home`, `End`, `Enter`, and `Escape`. Selection is announced through `aria-activedescendant`, and the trigger takes focus back on close.

### 23.4 Usage

```tsx
<AreaChart
  label="Requests per minute, last 7 days"
  labels={['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']}
  series={[
    { label: 'Requests', values: [120, 180, 150, 220, 260, 210, 240] },
    { label: 'Errors', values: [4, 6, 3, 8, 5, 3, 4], tone: 'error' },
  ]}
/>

<Gauge value={72} label="Quota used" tone="success" />

<CommandPalette
  isOpen={open}
  onClose={() => setOpen(false)}
  items={commands}
  placeholder="Jump to a page or run a command..."
/>
```

### 23.5 Visualization Compliance Notes

1. **No chart library**: five exports, zero dependencies, no bundle-heavy renderer.
2. **Token colour only**: tones map to accent, success, warning, error, and muted tokens, so canvas and accent changes recolour every mark.
3. **Accessible by default**: `role="img"` with a metric label, plus a real caption for the axis or legend.
4. **Reduced motion**: charts are static, so there is no entry animation to disable.
5. **Light and dark parity**: strokes and tracks are theme tokens, so no line disappears on a light canvas.

---

## 24. Contract Types Reference (`r-ui-contract-types.ts`)

Every exported type from the contract module, grouped by concern. These are the shared prop/value shapes the compound components consume; import them from `r-ui/types` (or the contract file) instead of redefining them locally.

- **Core variant axes**: `RUiVariant` (primary/secondary/ghost/destructive/outline), `RUiSize` (xs–lg), `RUiControlSize` (sm/md/lg form-control heights), `RUiIntent` (default/info/success/warning/error), `RUiValidationState` (default/error/warning/success), `RUiState` (idle/loading/disabled), `RUiComponentContract` (the shared `unstyled`/`className` base contract).
- **Theming**: `RUiCanvasTheme` (12 canvas ids), `RUiColorAccent` (12 accent ids).
- **Feedback**: `RUiToastItem` / `RUiToastProps` (toast payload + stack props), `RUiAlertPosition` (inline vs above-form), `RUiAlertProps` (Alert props extending HTML attributes without the DOM `onCopy` clash).
- **Selection & forms**: `RUiSelectOption` (value/label/description/badge/disabled), `RUiInputWithSelectValue` (text + selected pair), `RUiFormFieldBaseProps` (label/hint/error/required/controlSize base), `RUiFormErrorItem` (fieldId/label/message for `FormErrorSummary`), `RUiKeyValuePair` (env/key-value rows).
- **Dates**: `RUiDateRangeValue` (start/end/preset), `RUiDatePreset` (labelled `getRange` factory), `RUiDateTimeValue` (date + HH:mm time).
- **Files**: `RUiDropzoneFile` (id/name/size/type/status).
- **Data display**: `RUiTableColumn` (key/header/sortable/numeric/render), `RUiTreeNode` (id/label/badge/children), `RUiBreadcrumbItem` (id/label/href/onClick), `RUiDropdownItem` (id/label/shortcut/destructive/onSelect), `RUiColorSwatchOption` (value/label).

