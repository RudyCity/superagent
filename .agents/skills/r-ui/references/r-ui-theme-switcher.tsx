/**
 * r-ui Interactive Theme Switcher & Accent Picker (v4.7.7)
 * 12 canvas themes x 12 accents = 144 validated pairings.
 * Law 9 compliant: no native <select>, the theme menu is a custom listbox.
 * Principles: Zero-Neon, Anti-Flicker Smooth Transition, Keyboard Complete.
 */

import React, { useEffect, useRef, useState } from 'react';
import { RUiCanvasTheme, RUiColorAccent } from './r-ui-contract-types';
import { RUiIcon } from './r-ui-icons';

type ThemeOption = { id: RUiCanvasTheme; label: string; kind: 'dark' | 'light' };

const CANVAS_THEMES: ThemeOption[] = [
  { id: 'dark-nebula', label: 'Dark Nebula', kind: 'dark' },
  { id: 'slate-obsidian', label: 'Slate Obsidian', kind: 'dark' },
  { id: 'midnight-navy', label: 'Midnight Navy', kind: 'dark' },
  { id: 'forest-moss', label: 'Forest Moss', kind: 'dark' },
  { id: 'carbon-mono', label: 'Carbon Mono', kind: 'dark' },
  { id: 'high-contrast', label: 'High Contrast', kind: 'dark' },
  { id: 'clean-light', label: 'Clean Light', kind: 'light' },
  { id: 'glass-frosted', label: 'Glass Frosted', kind: 'light' },
  { id: 'porcelain', label: 'Porcelain', kind: 'light' },
  { id: 'warm-sepia', label: 'Warm Sepia', kind: 'light' },
  { id: 'sand-dune', label: 'Sand Dune', kind: 'light' },
  { id: 'high-contrast-light', label: 'High Contrast Light', kind: 'light' },
];

const ACCENT_COLORS: { id: RUiColorAccent; label: string; hex: string }[] = [
  { id: 'cyan', label: 'Precision Cyan', hex: '#38bdf8' },
  { id: 'emerald', label: 'Calibrated Emerald', hex: '#10b981' },
  { id: 'violet', label: 'Royal Violet', hex: '#c084fc' },
  { id: 'crimson', label: 'Ruby Crimson', hex: '#fb7185' },
  { id: 'amber', label: 'Solar Amber', hex: '#f59e0b' },
  { id: 'monochrome', label: 'Titanium Slate', hex: '#94a3b8' },
  { id: 'frost', label: 'Nordic Teal', hex: '#2dd4bf' },
  { id: 'coral', label: 'Sunset Coral', hex: '#fda4af' },
  { id: 'indigo', label: 'Deep Indigo', hex: '#818cf8' },
  { id: 'plum', label: 'Mulberry Plum', hex: '#e879f9' },
  { id: 'copper', label: 'Brushed Copper', hex: '#d18753' },
  { id: 'olive', label: 'Field Olive', hex: '#a7bf42' },
];

const STORAGE_THEME = 'r-ui-theme';
const STORAGE_ACCENT = 'r-ui-accent';

function readInitialTheme(): RUiCanvasTheme {
  if (typeof document === 'undefined') return 'dark-nebula';
  const stored = localStorage.getItem(STORAGE_THEME) as RUiCanvasTheme | null;
  const attr = document.documentElement.getAttribute('data-r-ui-theme') as RUiCanvasTheme | null;
  return stored || attr || 'dark-nebula';
}

function readInitialAccent(): RUiColorAccent {
  if (typeof document === 'undefined') return 'cyan';
  const stored = localStorage.getItem(STORAGE_ACCENT) as RUiColorAccent | null;
  const attr = document.documentElement.getAttribute('data-r-ui-accent') as RUiColorAccent | null;
  return stored || attr || 'cyan';
}

export function RUiThemeSwitcher({ className = '' }: { className?: string }) {
  const [theme, setTheme] = useState<RUiCanvasTheme>('dark-nebula');
  const [accent, setAccent] = useState<RUiColorAccent>('cyan');
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const optionRefs = useRef<(HTMLDivElement | null)[]>([]);

  useEffect(() => {
    const nextTheme = readInitialTheme();
    const nextAccent = readInitialAccent();
    setTheme(nextTheme);
    setAccent(nextAccent);
    applyTheme(nextTheme, nextAccent);
    setActiveIndex(Math.max(0, CANVAS_THEMES.findIndex((t) => t.id === nextTheme)));
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setIsOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) optionRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [isOpen, activeIndex]);

  const applyTheme = (nextTheme: RUiCanvasTheme, nextAccent: RUiColorAccent) => {
    document.documentElement.style.transition =
      'background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease';
    document.documentElement.setAttribute('data-r-ui-theme', nextTheme);
    document.documentElement.setAttribute('data-r-ui-accent', nextAccent);
    localStorage.setItem(STORAGE_THEME, nextTheme);
    localStorage.setItem(STORAGE_ACCENT, nextAccent);
    window.setTimeout(() => {
      document.documentElement.style.transition = '';
    }, 250);
  };

  const commitTheme = (nextTheme: RUiCanvasTheme) => {
    setTheme(nextTheme);
    setActiveIndex(CANVAS_THEMES.findIndex((t) => t.id === nextTheme));
    applyTheme(nextTheme, accent);
    setIsOpen(false);
    triggerRef.current?.focus();
  };

  const commitAccent = (nextAccent: RUiColorAccent) => {
    setAccent(nextAccent);
    applyTheme(theme, nextAccent);
  };

  const onTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!isOpen) {
      if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        setIsOpen(true);
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setIsOpen(false);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((index) => (index + delta + CANVAS_THEMES.length) % CANVAS_THEMES.length);
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      setActiveIndex(event.key === 'Home' ? 0 : CANVAS_THEMES.length - 1);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      commitTheme(CANVAS_THEMES[activeIndex].id);
    }
  };

  const currentTheme = CANVAS_THEMES.find((t) => t.id === theme) ?? CANVAS_THEMES[0];
  const currentAccent = ACCENT_COLORS.find((c) => c.id === accent) ?? ACCENT_COLORS[0];

  return (
    <div
      ref={rootRef}
      className={`r-ui-theme-switcher ${className}`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 'var(--r-ui-space-3)',
        padding: 'var(--r-ui-space-2) var(--r-ui-space-3)',
        backgroundColor: 'var(--r-ui-color-surface-elevated)',
        border: '1px solid var(--r-ui-color-border-standard)',
        borderRadius: 'var(--r-ui-radius-md)',
      }}
    >
      {/* Canvas theme listbox (Law 9: no native select) */}
      <div style={{ position: 'relative' }}>
        <button
          ref={triggerRef}
          type="button"
          aria-haspopup="listbox"
          aria-expanded={isOpen}
          aria-activedescendant={isOpen ? `theme-option-${CANVAS_THEMES[activeIndex].id}` : undefined}
          aria-label={`Canvas theme, ${currentTheme.label}. Press ArrowDown to open.`}
          onClick={() => setIsOpen((open) => !open)}
          onKeyDown={onTriggerKeyDown}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            minHeight: '34px',
            padding: '0 10px',
            fontSize: 'var(--r-ui-font-small)',
            fontFamily: 'inherit',
            color: 'var(--r-ui-color-text-primary)',
            background: 'transparent',
            border: '1px solid var(--r-ui-color-border-subtle)',
            borderRadius: 'var(--r-ui-radius-sm)',
            cursor: 'pointer',
            lineHeight: 1,
          }}
        >
          <span
            aria-hidden="true"
            style={{
              width: '8px',
              height: '8px',
              borderRadius: 'var(--r-ui-radius-full)',
              backgroundColor: 'var(--r-ui-color-accent-primary)',
              boxShadow: '0 0 0 1px var(--r-ui-color-border-standard)',
            }}
          />
          <span>{currentTheme.label}</span>
          <span aria-hidden="true" style={{ display: 'inline-flex', color: 'var(--r-ui-color-text-muted)' }}>
            <RUiIcon name="chevron-down" size={12} />
          </span>
        </button>

        {isOpen && (
          <div
            role="listbox"
            aria-label="Canvas themes"
            tabIndex={-1}
            style={{
              position: 'absolute',
              top: 'calc(100% + 6px)',
              left: 0,
              zIndex: 60,
              width: '224px',
              maxHeight: '300px',
              overflowY: 'auto',
              padding: '4px',
              backgroundColor: 'var(--r-ui-color-surface-overlay)',
              border: '1px solid var(--r-ui-color-border-standard)',
              borderRadius: 'var(--r-ui-radius-md)',
              boxShadow: 'var(--r-ui-shadow-md)',
            }}
          >
            {CANVAS_THEMES.map((option, index) => {
              const selected = option.id === theme;
              const active = index === activeIndex;
              return (
                <div
                  key={option.id}
                  ref={(node) => {
                    optionRefs.current[index] = node;
                  }}
                  id={`theme-option-${option.id}`}
                  role="option"
                  aria-selected={selected}
                  onPointerEnter={() => setActiveIndex(index)}
                  onClick={() => commitTheme(option.id)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    padding: '6px 8px',
                    borderRadius: 'var(--r-ui-radius-xs)',
                    fontSize: 'var(--r-ui-font-small)',
                    color: 'var(--r-ui-color-text-primary)',
                    backgroundColor: active
                      ? 'rgba(var(--r-ui-color-accent-primary-rgb), 0.12)'
                      : 'transparent',
                    cursor: 'pointer',
                  }}
                >
                  <span>{option.label}</span>
                  <span style={{ fontSize: 'var(--r-ui-font-nano)', color: 'var(--r-ui-color-text-tertiary)' }}>
                    {option.kind === 'dark' ? 'Dark' : 'Light'}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Accent swatches */}
      <div
        style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', maxWidth: '320px' }}
        role="radiogroup"
        aria-label={`Accent colour, ${currentAccent.label} selected`}
      >
        {ACCENT_COLORS.map((color) => {
          const checked = accent === color.id;
          return (
            <button
              key={color.id}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-label={color.label}
              title={color.label}
              onClick={() => commitAccent(color.id)}
              style={{
                width: '18px',
                height: '18px',
                borderRadius: 'var(--r-ui-radius-full)',
                backgroundColor: color.hex,
                border: checked
                  ? '2px solid var(--r-ui-color-text-primary)'
                  : '1px solid var(--r-ui-color-border-standard)',
                cursor: 'pointer',
                padding: 0,
                outline: 'none',
                transform: checked ? 'scale(1.15)' : 'scale(1)',
                transition: 'transform 0.15s ease, border 0.15s ease',
              }}
              onFocus={(event) => {
                event.currentTarget.style.boxShadow = 'var(--r-ui-focus-ring-double)';
              }}
              onBlur={(event) => {
                event.currentTarget.style.boxShadow = 'none';
              }}
            />
          );
        })}
      </div>
    </div>
  );
}
