/**
 * r-ui Core Icon Set (v4.7.7)
 * 38 bespoke glyphs on the 24x24 optical grid, 1.5px stroke, currentColor only.
 * No third-party icon package, no sprite sheet, no runtime fetch: import the
 * single icon a surface needs and let the theme carry the colour.
 *
 * Usage:
 *   <RUiIcon name="check" size={16} />
 *   <RUiIcon name="trash" label="Delete row" />
 */

import React from 'react';

const strokeProps = {
  fill: 'none',
  stroke: 'currentColor',
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

export const RUI_ICON_PATHS = {
  'chevron-down': <path d="M6 9l6 6 6-6" />,
  'chevron-up': <path d="M6 15l6-6 6 6" />,
  'chevron-right': <path d="M9 6l6 6-6 6" />,
  'chevron-left': <path d="M15 6l-6 6 6 6" />,
  check: <path d="M5 13l4 4L19 7" />,
  x: <path d="M6 6l12 12M18 6L6 18" />,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  'arrow-right': <path d="M5 12h14M13 6l6 6-6 6" />,
  'arrow-left': <path d="M19 12H5M11 6l-6 6 6 6" />,
  'arrow-up': <path d="M12 19V5M6 11l6-6 6 6" />,
  'arrow-down': <path d="M12 5v14M6 13l6 6 6-6" />,
  dot: <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />,
  'more-horizontal': (
    <>
      <circle cx="5" cy="12" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="19" cy="12" r="1.25" fill="currentColor" stroke="none" />
    </>
  ),
  'more-vertical': (
    <>
      <circle cx="12" cy="5" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="12" cy="19" r="1.25" fill="currentColor" stroke="none" />
    </>
  ),
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  filter: <path d="M4 6h16M7 12h10M10 18h4" />,
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-4.5-4.5" />
    </>
  ),
  calendar: (
    <>
      <rect x="4" y="5" width="16" height="16" rx="2" />
      <path d="M8 3v4M16 3v4M4 11h16" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  download: <path d="M12 4v10M8 10l4 4 4-4M5 19h14" />,
  upload: <path d="M12 20V10M8 14l4-4 4 4M5 5h14" />,
  trash: <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6" />,
  pencil: <path d="M4 20l4-1L19 8l-3-3L5 16l-1 4z" />,
  eye: (
    <>
      <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V8a4 4 0 018 0v3" />
    </>
  ),
  bell: (
    <>
      <path d="M18 9a6 6 0 10-12 0c0 6-3 7-3 7h18s-3-1-3-7" />
      <path d="M10 20a2 2 0 004 0" />
    </>
  ),
  user: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0116 0" />
    </>
  ),
  settings: (
    <>
      <path d="M4 8h8M16 8h4M4 16h4M12 16h8" />
      <circle cx="14" cy="8" r="2" />
      <circle cx="10" cy="16" r="2" />
    </>
  ),
  refresh: <path d="M20 12a8 8 0 11-2.3-5.7M20 4v6h-6" />,
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V5a2 2 0 012-2h10" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v6M12 7h.01" />
    </>
  ),
  alert: <path d="M12 3l9 16H3l9-16zM12 9v5M12 17h.01" />,
  'check-circle': (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M8 12l3 3 5-6" />
    </>
  ),
  'x-circle': (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9 9l6 6M15 9l-6 6" />
    </>
  ),
  'external-link': <path d="M14 4h6v6M20 4l-9 9M18 14v6H4V4h6" />,
  'panel-left': (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
    </>
  ),
  'panel-right': (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M15 4v16" />
    </>
  ),
} as const;

export type RUiIconName = keyof typeof RUI_ICON_PATHS;

export const RUI_ICON_NAMES = Object.keys(RUI_ICON_PATHS) as RUiIconName[];

export function RUiIcon({
  name,
  size = 16,
  strokeWidth = 1.5,
  className = '',
  label,
}: {
  name: RUiIconName;
  size?: number;
  strokeWidth?: number;
  className?: string;
  label?: string;
}) {
  const tier = size <= 14 ? 'micro' : size <= 16 ? 'sm' : size <= 20 ? 'md' : size <= 24 ? 'lg' : 'xl';
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      strokeWidth={strokeWidth}
      className={`r-ui-icon r-ui-icon--${tier} ${className}`.trim()}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
      {...strokeProps}
    >
      {label && <title>{label}</title>}
      {RUI_ICON_PATHS[name]}
    </svg>
  );
}
