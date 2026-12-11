/**
 * r-ui Compound Components Boilerplate (Project-Adaptive Edition v4.7.7)
 * Supports Headless / Unstyled Mode (unstyled?: boolean) and 100% Componentized Forms (Law 9)
 * Zero native <select>, date, time, checkbox, radio, slider, or file widgets.
 * The extended suite adds Badge, Avatar, AvatarGroup, Tabs, Accordion,
 * StatCard, Sparkline, Timeline, Stepper, Drawer, and JsonViewer.
 * The visualization layer adds AreaChart, BarChart, DonutChart, Gauge, and
 * CommandPalette.
 */

import React, { createContext, useContext, useState, useCallback, useRef, useEffect, useId } from 'react';
import {
  RUiComponentContract,
  buildRUiClasses,
  RUiToastItem,
  RUiAlertProps,
  RUiAlertPosition,
  RUiIntent,
  RUiSelectOption,
  RUiDateRangeValue,
  RUiDatePreset,
  RUiDateTimeValue,
  RUiInputWithSelectValue,
  RUiColorSwatchOption,
  RUiKeyValuePair,
  RUiFormErrorItem,
  RUiTreeNode,
  RUiBreadcrumbItem,
  RUiDropdownItem,
  RUiTableColumn,
  RUiControlSize,
  RUiDropzoneFile
} from './r-ui-contract-types';
import { RUiIcon } from './r-ui-icons';

function FieldEnvelope({
  id,
  label,
  required,
  hint,
  error,
  unstyled = false,
  className = '',
  children
}: {
  id?: string;
  label?: string;
  required?: boolean;
  hint?: string;
  error?: string;
  unstyled?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  if (!label && !hint && !error && !className) return <>{children}</>;
  return (
    <div className={unstyled ? className : `r-ui-field-group ${error ? 'is-error' : ''} ${className}`}>
      {label && (
        <label htmlFor={id} className={unstyled ? '' : 'r-ui-field-label'}>
          <span>{label}{required && <span className={unstyled ? '' : 'r-ui-field-required'}>*</span>}</span>
        </label>
      )}
      {children}
      {error && <span role="alert" className={unstyled ? '' : 'r-ui-field-error'}>{error}</span>}
      {!error && hint && <span className={unstyled ? '' : 'r-ui-field-hint'}>{hint}</span>}
    </div>
  );
}

/* ==========================================================================
   1. COMPOUND COMPONENT: CARD (ADAPTIVE & UNSTYLED-CAPABLE)
   ========================================================================== */
interface CardContextValue {
  variant: string;
  unstyled: boolean;
}
const CardContext = createContext<CardContextValue>({ variant: 'default', unstyled: false });

export interface CardProps extends React.HTMLAttributes<HTMLDivElement>, RUiComponentContract {
  /** Disable default styling for 100% customization freedom with Tailwind / custom CSS */
  unstyled?: boolean;
}

export function Card({
  variant = 'primary',
  size = 'md',
  unstyled = false,
  className = '',
  children,
  ...props
}: CardProps) {
  const finalClass = unstyled
    ? className
    : buildRUiClasses('r-ui-card', { variant, size, custom: className });

  return (
    <CardContext.Provider value={{ variant, unstyled }}>
      <div className={finalClass} {...props}>
        {children}
      </div>
    </CardContext.Provider>
  );
}

Card.Header = function CardHeader({ className = '', children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  const { unstyled } = useContext(CardContext);
  return <div className={unstyled ? className : `r-ui-card__header ${className}`} {...props}>{children}</div>;
};

Card.Title = function CardTitle({ className = '', children, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  const { unstyled } = useContext(CardContext);
  return <h3 className={unstyled ? className : `r-ui-card__title ${className}`} {...props}>{children}</h3>;
};

Card.Body = function CardBody({ className = '', children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  const { unstyled } = useContext(CardContext);
  return <div className={unstyled ? className : `r-ui-card__body ${className}`} {...props}>{children}</div>;
};

Card.Footer = function CardFooter({ className = '', children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  const { unstyled } = useContext(CardContext);
  return <div className={unstyled ? className : `r-ui-card__footer ${className}`} {...props}>{children}</div>;
};

/* ==========================================================================
   2. COMPOUND COMPONENT: FIELD GROUP (ACCESSIBLE FORM FIELD)
   ========================================================================== */
interface FieldGroupContextValue {
  id: string;
  hasError: boolean;
  unstyled: boolean;
}
const FieldGroupContext = createContext<FieldGroupContextValue>({ id: '', hasError: false, unstyled: false });

export interface FieldGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  id: string;
  intent?: 'default' | 'error';
  unstyled?: boolean;
}

export function FieldGroup({
  id,
  intent = 'default',
  unstyled = false,
  className = '',
  children,
  ...props
}: FieldGroupProps) {
  const hasError = intent === 'error';
  const finalClass = unstyled
    ? className
    : `r-ui-field-group ${hasError ? 'is-error' : ''} ${className}`;

  return (
    <FieldGroupContext.Provider value={{ id, hasError, unstyled }}>
      <div className={finalClass} {...props}>
        {children}
      </div>
    </FieldGroupContext.Provider>
  );
}

FieldGroup.Label = function FieldLabel({ className = '', children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) {
  const { id, unstyled } = useContext(FieldGroupContext);
  return (
    <label htmlFor={id} className={unstyled ? className : `r-ui-field-label ${className}`} {...props}>
      {children}
    </label>
  );
};

FieldGroup.Input = function FieldInput({ className = '', ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  const { id, hasError, unstyled } = useContext(FieldGroupContext);
  return (
    <input
      id={id}
      aria-invalid={hasError ? 'true' : 'false'}
      className={unstyled ? className : `r-ui-input ${className}`}
      {...props}
    />
  );
};

FieldGroup.Hint = function FieldHint({ className = '', children, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  const { unstyled } = useContext(FieldGroupContext);
  return <p className={unstyled ? className : `r-ui-field-hint ${className}`} {...props}>{children}</p>;
};

FieldGroup.Error = function FieldError({ className = '', children, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  const { hasError, unstyled } = useContext(FieldGroupContext);
  if (!hasError) return null;
  return (
    <p role="alert" className={unstyled ? className : `r-ui-field-error ${className}`} {...props}>
      {children}
    </p>
  );
};

/* ==========================================================================
   3. COMPOUND COMPONENT: ADAPTIVE MODAL / BOTTOM SHEET
   ========================================================================== */
interface ModalContextValue {
  isOpen: boolean;
  onClose: () => void;
  unstyled: boolean;
}
const ModalContext = createContext<ModalContextValue>({ isOpen: false, onClose: () => {}, unstyled: false });

export interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  unstyled?: boolean;
  className?: string;
  children: React.ReactNode;
}

export function Modal({ isOpen, onClose, unstyled = false, className = '', children }: ModalProps) {
  const surfaceRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const previous = document.activeElement as HTMLElement | null;
    const focusables = () =>
      Array.from(
        surfaceRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ) || [],
      ).filter((el) => el.getClientRects().length > 0);
    (focusables()[0] || surfaceRef.current)?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const list = focusables();
      if (!list.length) {
        event.preventDefault();
        return;
      }
      const first = list[0];
      const last = list[list.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previous?.focus();
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <ModalContext.Provider value={{ isOpen, onClose, unstyled }}>
      <div
        className={unstyled ? 'fixed inset-0 z-50 flex items-center justify-center' : 'r-ui-overlay-backdrop'}
        onClick={onClose}
        role="presentation"
      >
        <div
          ref={surfaceRef}
          tabIndex={-1}
          className={unstyled ? className : 'r-ui-modal-surface'}
          onClick={(e) => e.stopPropagation()}
          role="dialog"
          aria-modal="true"
        >
          {children}
        </div>
      </div>
    </ModalContext.Provider>
  );
}

Modal.Header = function ModalHeader({ className = '', children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  const { unstyled } = useContext(ModalContext);
  return <div className={unstyled ? className : `r-ui-modal__header ${className}`} {...props}>{children}</div>;
};

Modal.Title = function ModalTitle({ className = '', children, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  const { unstyled } = useContext(ModalContext);
  return <h2 className={unstyled ? className : `r-ui-modal__title ${className}`} {...props}>{children}</h2>;
};

Modal.Body = function ModalBody({ className = '', children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  const { unstyled } = useContext(ModalContext);
  return <div className={unstyled ? className : `r-ui-modal__body ${className}`} {...props}>{children}</div>;
};

Modal.Footer = function ModalFooter({ className = '', children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  const { unstyled } = useContext(ModalContext);
  return <div className={unstyled ? className : `r-ui-modal__footer ${className}`} {...props}>{children}</div>;
};

Modal.Close = function ModalClose({ className = '', children = 'Close', ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  const { onClose, unstyled } = useContext(ModalContext);
  return (
    <button
      type="button"
      onClick={onClose}
      className={unstyled ? className : `r-ui-btn r-ui-btn--ghost ${className}`}
      {...props}
    >
      {children}
    </button>
  );
};

/* ==========================================================================
   4. COMPOUND COMPONENT: CUSTOM ACCESSIBLE SELECT (BANS RAW NATIVE <select>)
   ========================================================================== */
interface SelectContextValue {
  value: string;
  onChange: (val: string) => void;
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
  unstyled: boolean;
  activeValue: string;
  setActiveValue: (val: string) => void;
  optionValues: string[];
  registerOption: (val: string, register: boolean) => void;
  baseId: string;
  id: string;
  label?: string;
}
const SelectContext = createContext<SelectContextValue>({
  value: '',
  onChange: () => {},
  isOpen: false,
  setIsOpen: () => {},
  unstyled: false,
  activeValue: '',
  setActiveValue: () => {},
  optionValues: [],
  registerOption: () => {},
  baseId: 'r-ui-select',
  id: '',
  label: undefined
});

export interface SelectProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  label?: string;
  required?: boolean;
  hint?: string;
  error?: string;
  unstyled?: boolean;
  className?: string;
  children: React.ReactNode;
}

export function Select({
  id,
  value,
  onChange,
  label,
  required,
  hint,
  error,
  unstyled = false,
  className = '',
  children
}: SelectProps) {
  const [isOpen, setIsOpen] = useState(false);
  const resolvedId = id ?? useId().replace(/:/g, '');
  const [activeValue, setActiveValue] = useState(value);
  const [optionValues, setOptionValues] = useState<string[]>([]);
  const baseId = useId().replace(/:/g, '');

  useEffect(() => {
    if (isOpen) setActiveValue(value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const registerOption = useCallback((optValue: string, register: boolean) => {
    setOptionValues((prev) =>
      register ? (prev.includes(optValue) ? prev : [...prev, optValue]) : prev.filter((v) => v !== optValue),
    );
  }, []);

  return (
    <FieldEnvelope id={resolvedId} label={label} required={required} hint={hint} error={error} unstyled={unstyled} className={className}>
      <SelectContext.Provider value={{ value, onChange, isOpen, setIsOpen, unstyled, activeValue, setActiveValue, optionValues, registerOption, baseId, id: resolvedId, label }}>
        <div
          className={unstyled ? className : `r-ui-custom-select ${isOpen ? 'is-open' : ''}`}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) {
              setIsOpen(false);
            }
          }}
        >
          {children}
        </div>
      </SelectContext.Provider>
    </FieldEnvelope>
  );
}

Select.Trigger = function SelectTrigger({
  placeholder = 'Select option...',
  className = '',
  children
}: {
  placeholder?: string;
  className?: string;
  children?: React.ReactNode;
}) {
  const { value, onChange, isOpen, setIsOpen, unstyled, activeValue, setActiveValue, optionValues, baseId, id: triggerId, label: selectLabel } = useContext(SelectContext);
  const displayText = typeof children === 'string' || typeof children === 'number' ? String(children) : (value || placeholder);
  const triggerAriaLabel = selectLabel ? `${selectLabel}: ${displayText}` : displayText;

  return (
    <button
      id={triggerId}
      type="button"
      role="combobox"
      aria-expanded={isOpen}
      aria-haspopup="listbox"
      aria-label={triggerAriaLabel}
      aria-activedescendant={isOpen && activeValue ? `${baseId}-opt-${activeValue}` : undefined}
      className={unstyled ? className : `r-ui-select-trigger ${className}`}
      onClick={() => setIsOpen(!isOpen)}
      onKeyDown={(e) => {
        const move = (delta: number) => {
          if (!optionValues.length) return;
          const idx = optionValues.indexOf(activeValue);
          const next = idx < 0
            ? (delta > 0 ? 0 : optionValues.length - 1)
            : Math.min(optionValues.length - 1, Math.max(0, idx + delta));
          setActiveValue(optionValues[next]);
        };
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          if (!isOpen) {
            setActiveValue(value);
            setIsOpen(true);
          } else {
            move(e.key === 'ArrowDown' ? 1 : -1);
          }
        } else if (e.key === 'Home' && isOpen) {
          e.preventDefault();
          if (optionValues[0]) setActiveValue(optionValues[0]);
        } else if (e.key === 'End' && isOpen) {
          e.preventDefault();
          if (optionValues.length) setActiveValue(optionValues[optionValues.length - 1]);
        } else if ((e.key === 'Enter' || e.key === ' ') && isOpen) {
          e.preventDefault();
          onChange(activeValue);
          setIsOpen(false);
        } else if (e.key === 'Escape' && isOpen) {
          e.preventDefault();
          setIsOpen(false);
        }
      }}
    >
      <span>{children || value || placeholder}</span>
      <svg
        className={unstyled ? '' : 'r-ui-select-chevron'}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
      >
        <polyline points="6 9 12 15 18 9" />
      </svg>
    </button>
  );
};

Select.Content = function SelectContent({
  className = '',
  children
}: {
  className?: string;
  children: React.ReactNode;
}) {
  const { isOpen, unstyled } = useContext(SelectContext);
  if (!isOpen) return null;

  return (
    <div
      role="listbox"
      className={unstyled ? className : `r-ui-select-popover ${className}`}
    >
      {children}
    </div>
  );
};

Select.Option = function SelectOption({
  value: optValue,
  className = '',
  children
}: {
  value: string;
  className?: string;
  children: React.ReactNode;
}) {
  const { value, onChange, setIsOpen, unstyled, activeValue, setActiveValue, registerOption, baseId } = useContext(SelectContext);
  const isSelected = value === optValue;

  useEffect(() => {
    registerOption(optValue, true);
    return () => registerOption(optValue, false);
  }, [optValue, registerOption]);

  const selectOption = () => {
    onChange(optValue);
    setIsOpen(false);
  };

  return (
    <div
      id={`${baseId}-opt-${optValue}`}
      role="option"
      aria-selected={isSelected}
      className={
        unstyled
          ? className
          : `r-ui-select-option ${isSelected ? 'is-selected' : ''} ${optValue === activeValue ? 'is-active' : ''} ${className}`
      }
      onPointerEnter={() => setActiveValue(optValue)}
      onClick={selectOption}
    >
      <span>{children}</span>
      {isSelected && <RUiIcon name="check" size={14} />}
    </div>
  );
};

/* ==========================================================================
   5. UTILITY & MICRO-ACTION: TACTILE COPY BUTTON
   ========================================================================== */
export interface CopyButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onCopy'> {
  text: string;
  onCopy?: (copiedText: string) => void;
  copiedDuration?: number;
  label?: string;
  copiedLabel?: string;
  showLabel?: boolean;
  unstyled?: boolean;
}

export function CopyButton({
  text,
  onCopy,
  copiedDuration = 2000,
  label = 'Copy',
  copiedLabel = 'Copied!',
  showLabel = false,
  unstyled = false,
  className = '',
  ...props
}: CopyButtonProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setCopied(true);
      if (onCopy) onCopy(text);
      setTimeout(() => setCopied(false), copiedDuration);
    } catch (err) {
      console.error('Failed to copy text:', err);
    }
  }, [text, onCopy, copiedDuration]);

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={copied ? copiedLabel : `${label}: ${text}`}
      title={copied ? copiedLabel : label}
      className={
        unstyled
          ? className
          : `r-ui-copy-btn ${copied ? 'is-copied' : ''} ${className}`
      }
      {...props}
    >
      {copied ? (
        <svg className="r-ui-icon-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" width="14" height="14">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      ) : (
        <svg className="r-ui-icon-copy" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" width="14" height="14">
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </svg>
      )}
      {showLabel && <span className="r-ui-copy-btn__label">{copied ? copiedLabel : label}</span>}
    </button>
  );
}

/* ==========================================================================
   6. COMPOUND COMPONENT: TOAST NOTIFICATIONS WITH ACTIONABLE COPY
   ========================================================================== */
interface ToastContextValue {
  toasts: RUiToastItem[];
  addToast: (toast: Omit<RUiToastItem, 'id'> & { id?: string }) => string;
  removeToast: (id: string) => void;
  clearToasts: () => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function useToast() {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return context;
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<RUiToastItem[]>([]);

  const removeToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const clearToasts = useCallback(() => {
    setToasts([]);
  }, []);

  const addToast = useCallback(
    (toast: Omit<RUiToastItem, 'id'> & { id?: string }) => {
      const id = toast.id || `toast-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`;
      const newToast: RUiToastItem = {
        id,
        duration: 4000,
        copyable: true,
        ...toast
      };

      setToasts((prev) => [...prev, newToast]);

      if (newToast.duration && newToast.duration > 0) {
        setTimeout(() => {
          removeToast(id);
        }, newToast.duration);
      }

      return id;
    },
    [removeToast]
  );

  return (
    <ToastContext.Provider value={{ toasts, addToast, removeToast, clearToasts }}>
      {children}
      <ToastStack toasts={toasts} onDismiss={removeToast} />
    </ToastContext.Provider>
  );
}

export function ToastStack({
  toasts,
  onDismiss,
  unstyled = false,
  className = ''
}: {
  toasts: RUiToastItem[];
  onDismiss: (id: string) => void;
  unstyled?: boolean;
  className?: string;
}) {
  if (toasts.length === 0) return null;

  return (
    <aside
      aria-label="Notification toasts"
      aria-live="polite"
      className={unstyled ? className : `r-ui-toast-container ${className}`}
    >
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onDismiss={() => onDismiss(toast.id)} unstyled={unstyled} />
      ))}
    </aside>
  );
}

export function ToastItem({
  toast,
  onDismiss,
  unstyled = false,
  className = ''
}: {
  toast: RUiToastItem;
  onDismiss: () => void;
  unstyled?: boolean;
  className?: string;
}) {
  const intent = toast.intent || 'default';
  const copyTarget = toast.copyText || toast.message;

  return (
    <div
      role={intent === 'error' ? 'alert' : 'status'}
      className={
        unstyled
          ? className
          : `r-ui-toast r-ui-toast--${intent} ${className}`
      }
    >
      {/* Intent Status Icon */}
      <div className="r-ui-toast__icon" aria-hidden="true">
        {intent === 'success' && (
          <svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" fill="none" strokeWidth="2.5">
            <polyline points="20 6 9 17 4 12" />
          </svg>
        )}
        {intent === 'error' && (
          <svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" fill="none" strokeWidth="2.5">
            <circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" />
          </svg>
        )}
        {intent === 'warning' && (
          <svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" fill="none" strokeWidth="2.5">
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
        )}
        {(intent === 'info' || intent === 'default') && (
          <svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" fill="none" strokeWidth="2.5">
            <circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" />
          </svg>
        )}
      </div>

      {/* Content */}
      <div className="r-ui-toast__content">
        {toast.title && <div className="r-ui-toast__title">{toast.title}</div>}
        <div className="r-ui-toast__message">{toast.message}</div>
      </div>

      {/* Action Area */}
      <div className="r-ui-toast__actions">
        {toast.copyable !== false && (
          <CopyButton
            text={copyTarget}
            onCopy={toast.onCopy}
            className="r-ui-toast__copy-btn"
            title="Copy notification text"
          />
        )}
        {toast.action && (
          <button
            type="button"
            onClick={toast.action.onClick}
            className="r-ui-toast__action-btn"
          >
            {toast.action.label}
          </button>
        )}
        <button
          type="button"
          onClick={onDismiss}
          className="r-ui-toast__close-btn"
          aria-label="Dismiss notification"
        >
          <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" fill="none" strokeWidth="2.5">
            <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>
    </div>
  );
}



/* ==========================================================================
   7. COMPOUND COMPONENT: IN-PAGE NOTIFICATION / ALERT (ABOVE-FORM COMPLIANT)
   ========================================================================== */
interface AlertContextValue {
  intent: RUiIntent;
  unstyled: boolean;
  position: RUiAlertPosition;
}

const AlertContext = createContext<AlertContextValue>({
  intent: 'default',
  unstyled: false,
  position: 'inline'
});

export function Alert({
  intent = 'default',
  position = 'inline',
  copyable = false,
  copyText = '',
  onCopy,
  dismissible = false,
  onDismiss,
  unstyled = false,
  className = '',
  children,
  ...props
}: RUiAlertProps) {
  const [dismissed, setDismissed] = useState(false);

  if (dismissed) return null;

  const handleDismiss = () => {
    setDismissed(true);
    if (onDismiss) onDismiss();
  };

  const isAboveForm = position === 'above-form';
  const finalClass = unstyled
    ? className
    : `r-ui-alert r-ui-alert--${intent} ${isAboveForm ? 'r-ui-alert--above-form' : ''} ${className}`;

  return (
    <AlertContext.Provider value={{ intent, unstyled, position }}>
      <div
        role={intent === 'error' ? 'alert' : 'status'}
        aria-live={intent === 'error' ? 'assertive' : 'polite'}
        className={finalClass}
        {...props}
      >
        <div className="r-ui-alert__inner">
          <div className="r-ui-alert__body">{children}</div>
          <div className="r-ui-alert__actions">
            {copyable && (
              <CopyButton
                text={copyText}
                onCopy={onCopy}
                className="r-ui-alert__copy-btn"
                title="Copy notification payload"
              />
            )}
            {dismissible && (
              <button
                type="button"
                onClick={handleDismiss}
                className="r-ui-alert__close-btn"
                aria-label="Dismiss alert"
              >
                <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" fill="none" strokeWidth="2.5">
                  <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </div>
    </AlertContext.Provider>
  );
}

Alert.Title = function AlertTitle({ className = '', children, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  const { unstyled } = useContext(AlertContext);
  return <h4 className={unstyled ? className : `r-ui-alert__title ${className}`} {...props}>{children}</h4>;
};

Alert.Description = function AlertDescription({ className = '', children, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  const { unstyled } = useContext(AlertContext);
  return <p className={unstyled ? className : `r-ui-alert__description ${className}`} {...props}>{children}</p>;
};

/* ==========================================================================
   8. UNIFIED FORM ARCHITECTURE & COMPONENTIZED CONTROLS (LAW 9)
   ========================================================================== */
export function Form({
  unstyled = false,
  className = '',
  children,
  ...props
}: React.FormHTMLAttributes<HTMLFormElement> & { unstyled?: boolean }) {
  return (
    <form className={unstyled ? className : `r-ui-form ${className}`} {...props}>
      {children}
    </form>
  );
}

export function FormSection({
  title,
  description,
  unstyled = false,
  className = '',
  children
}: {
  title?: string;
  description?: string;
  unstyled?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={unstyled ? className : `r-ui-form-section ${className}`}>
      {title && <h4 className={unstyled ? '' : 'r-ui-text-section-title'}>{title}</h4>}
      {description && <p className={unstyled ? '' : 'r-ui-field-hint'}>{description}</p>}
      {children}
    </section>
  );
}

export function FormGrid({
  unstyled = false,
  className = '',
  children
}: {
  unstyled?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return <div className={unstyled ? className : `r-ui-form-grid ${className}`}>{children}</div>;
}

export function FormActions({
  unstyled = false,
  className = '',
  children
}: {
  unstyled?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return <div className={unstyled ? className : `r-ui-form-actions ${className}`}>{children}</div>;
}

/* 8.1 Textarea with Live Character Counter */
export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: string;
  hint?: string;
  error?: string;
  maxLength?: number;
  unstyled?: boolean;
}

export function Textarea({
  id,
  label,
  hint,
  error,
  maxLength,
  value,
  defaultValue,
  onChange,
  unstyled = false,
  className = '',
  ...props
}: TextareaProps) {
  const [internalVal, setInternalVal] = useState(String(defaultValue ?? ''));
  const currentVal = value !== undefined ? String(value) : internalVal;

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    if (value === undefined) setInternalVal(e.target.value);
    onChange?.(e);
  };

  return (
    <div className={unstyled ? className : `r-ui-field-group ${error ? 'is-error' : ''} ${className}`}>
      {label && <label htmlFor={id} className={unstyled ? '' : 'r-ui-field-label'}>{label}</label>}
      <textarea
        id={id}
        value={currentVal}
        maxLength={maxLength}
        onChange={handleChange}
        aria-invalid={error ? 'true' : 'false'}
        className={unstyled ? '' : `r-ui-textarea ${error ? 'is-error' : ''}`}
        {...props}
      />
      <div className={unstyled ? '' : 'r-ui-textarea-meta'}>
        <span>{error ? <span className={unstyled ? '' : 'r-ui-field-error'}>{error}</span> : hint}</span>
        {maxLength !== undefined && (
          <span className={unstyled ? '' : 'r-ui-textarea-counter'}>
            {currentVal.length} / {maxLength}
          </span>
        )}
      </div>
    </div>
  );
}



/* 8.2 Precision Number Stepper */
export interface NumberStepperProps {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  label?: string;
  unstyled?: boolean;
  className?: string;
}

export function NumberStepper({
  value,
  onChange,
  min = 0,
  max = 999999,
  step = 1,
  label,
  unstyled = false,
  className = ''
}: NumberStepperProps) {
  const clamp = (n: number) => Math.min(max, Math.max(min, n));

  return (
    <div className={unstyled ? className : `r-ui-field-group ${className}`}>
      {label && <span className={unstyled ? '' : 'r-ui-field-label'}>{label}</span>}
      <div className={unstyled ? '' : 'r-ui-number-stepper'}>
        <button
          type="button"
          className={unstyled ? '' : 'r-ui-number-stepper__btn'}
          onClick={() => onChange(clamp(value - step))}
          disabled={value <= min}
          aria-label="Decrease value"
        >
          −
        </button>
        <input
          type="text"
          inputMode="numeric"
          value={value}
          onChange={(e) => {
            const parsed = Number(e.target.value);
            if (!Number.isNaN(parsed)) onChange(clamp(parsed));
          }}
          className={unstyled ? '' : 'r-ui-number-stepper__input'}
          aria-label={label || 'Numeric value'}
        />
        <button
          type="button"
          className={unstyled ? '' : 'r-ui-number-stepper__btn'}
          onClick={() => onChange(clamp(value + step))}
          disabled={value >= max}
          aria-label="Increase value"
        >
          +
        </button>
      </div>
    </div>
  );
}



/* 8.3 Searchable MultiSelect with Removable Chips */
export interface MultiSelectProps {
  id?: string;
  options: RUiSelectOption[];
  selectedValues: string[];
  onChange: (values: string[]) => void;
  placeholder?: string;
  label?: string;
  required?: boolean;
  hint?: string;
  error?: string;
  searchable?: boolean;
  unstyled?: boolean;
  className?: string;
}

export function MultiSelect({
  id,
  options,
  selectedValues,
  onChange,
  placeholder = 'Select options...',
  label,
  required,
  hint,
  error,
  searchable = true,
  unstyled = false,
  className = ''
}: MultiSelectProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listboxId = useId();
  const resolvedId = id ?? useId().replace(/:/g, '');

  const toggle = (val: string) => {
    onChange(
      selectedValues.includes(val)
        ? selectedValues.filter((v) => v !== val)
        : [...selectedValues, val]
    );
  };

  const filtered = options.filter((o) =>
    o.label.toLowerCase().includes(query.trim().toLowerCase())
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [query, isOpen]);

  useEffect(() => {
    if (isOpen && searchable) searchInputRef.current?.focus();
  }, [isOpen, searchable]);

  const closeMultiSelect = () => {
    setIsOpen(false);
    setQuery('');
    triggerRef.current?.focus();
  };

  const onListKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((i) =>
        e.key === 'ArrowDown'
          ? Math.min(filtered.length - 1, i + 1)
          : Math.max(0, i - 1),
      );
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIndex(Math.max(0, filtered.length - 1));
    } else if ((e.key === 'Enter' || e.key === ' ') && filtered[activeIndex]) {
      e.preventDefault();
      if (!filtered[activeIndex].disabled) toggle(filtered[activeIndex].value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeMultiSelect();
    }
  };

  const selectedLabelsText = selectedValues
    .map((val) => options.find((o) => o.value === val)?.label || val)
    .join(', ');
  const triggerLabelText = selectedLabelsText || placeholder;

  return (
    <FieldEnvelope id={resolvedId} label={label} required={required} hint={hint} error={error} unstyled={unstyled} className={className}>
    <div
      className={unstyled ? className : `r-ui-multi-select ${isOpen ? 'is-open' : ''}`}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsOpen(false);
      }}
    >
      <button
        ref={triggerRef}
        id={resolvedId}
        type="button"
        role="combobox"
        aria-expanded={isOpen}
        aria-haspopup="listbox"
        aria-label={label ? `${label}: ${triggerLabelText}` : triggerLabelText}
        aria-controls={listboxId}
        aria-activedescendant={isOpen && searchable === false && filtered[activeIndex] ? `${listboxId}-opt-${filtered[activeIndex].value}` : undefined}
        className={unstyled ? '' : 'r-ui-multi-trigger'}
        onClick={() => setIsOpen((p) => !p)}
        onKeyDown={onListKeyDown}
      >
        {selectedValues.length === 0 ? (
          <span className={unstyled ? '' : 'r-ui-field-hint'}>{placeholder}</span>
        ) : (
          selectedValues.map((val) => {
            const opt = options.find((o) => o.value === val);
            return (
              <span key={val} className={unstyled ? '' : 'r-ui-chip'}>
                <span>{opt ? opt.label : val}</span>
                <span
                  role="button"
                  tabIndex={0}
                  aria-label={`Remove ${opt ? opt.label : val}`}
                  className={unstyled ? '' : 'r-ui-chip__close'}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggle(val);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      e.stopPropagation();
                      toggle(val);
                    }
                  }}
                ><RUiIcon name="x" size={12} /></span>
              </span>
            );
          })
        )}
      </button>
      {isOpen && (
        <div id={listboxId} className={unstyled ? '' : 'r-ui-select-popover'} style={unstyled ? undefined : { display: 'flex' }} role="listbox" aria-multiselectable="true">
          {searchable && (
            <input
              ref={searchInputRef}
              type="text"
              role="combobox"
              aria-expanded={isOpen}
              aria-controls={listboxId}
              aria-autocomplete="list"
              aria-activedescendant={filtered[activeIndex] ? `${listboxId}-opt-${filtered[activeIndex].value}` : undefined}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onListKeyDown}
              placeholder="Filter options..."
              className={unstyled ? '' : 'r-ui-input r-ui-input--sm'}
            />
          )}
          {filtered.map((opt, index) => {
            const active = selectedValues.includes(opt.value);
            return (
              <div
                key={opt.value}
                id={`${listboxId}-opt-${opt.value}`}
                role="option"
                aria-selected={active}
                aria-disabled={opt.disabled || undefined}
                className={unstyled ? '' : `r-ui-select-option ${active ? 'is-selected' : ''} ${index === activeIndex ? 'is-active' : ''}`}
                onPointerEnter={() => setActiveIndex(index)}
                onClick={() => !opt.disabled && toggle(opt.value)}
              >
                <span>{opt.label}</span>
                {active && <RUiIcon name="check" size={14} />}
              </div>
            );
          })}
        </div>
      )}
    </div>
    </FieldEnvelope>
  );
}

/* 8.4 Custom DatePicker & DateRangePicker (Bans native <input type="date">) */
function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function buildCalendarDays(year: number, month: number) {
  const firstDay = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const prevMonthDays = new Date(year, month, 0).getDate();
  const cells: Array<{ iso: string; day: number; outside: boolean }> = [];

  for (let i = firstDay - 1; i >= 0; i--) {
    const d = new Date(year, month - 1, prevMonthDays - i);
    cells.push({ iso: toIsoDate(d), day: d.getDate(), outside: true });
  }
  for (let i = 1; i <= daysInMonth; i++) {
    const d = new Date(year, month, i);
    cells.push({ iso: toIsoDate(d), day: i, outside: false });
  }
  while (cells.length < 42) {
    const nextIdx = cells.length - (firstDay + daysInMonth) + 1;
    const d = new Date(year, month + 1, nextIdx);
    cells.push({ iso: toIsoDate(d), day: d.getDate(), outside: true });
  }
  return cells;
}

export interface DatePickerProps {
  value: string | null;
  onChange: (isoDate: string | null) => void;
  placeholder?: string;
  label?: string;
  required?: boolean;
  hint?: string;
  error?: string;
  minDate?: string;
  maxDate?: string;
  size?: RUiControlSize;
  unstyled?: boolean;
  className?: string;
}

export function DatePicker({
  value,
  onChange,
  placeholder = 'Select date...',
  label,
  required,
  hint,
  error,
  minDate,
  maxDate,
  unstyled = false,
  className = ''
}: DatePickerProps) {
  const initial = value ? new Date(`${value}T00:00:00`) : new Date();
  const [isOpen, setIsOpen] = useState(false);
  const [viewYear, setViewYear] = useState(initial.getFullYear());
  const [viewMonth, setViewMonth] = useState(initial.getMonth());
  const todayIso = toIsoDate(new Date());
  const cells = buildCalendarDays(viewYear, viewMonth);
  const monthLabel = new Date(viewYear, viewMonth, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' });

  const shiftMonth = (delta: number) => {
    const d = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(d.getFullYear());
    setViewMonth(d.getMonth());
  };

  return (
    <FieldEnvelope label={label} required={required} hint={hint} error={error} unstyled={unstyled} className={className}>
    <div
      className={unstyled ? className : `r-ui-date-picker ${isOpen ? 'is-open' : ''}`}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsOpen(false);
      }}
    >
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        className={unstyled ? '' : 'r-ui-date-trigger'}
        onClick={() => setIsOpen((p) => !p)}
      >
        <span className={unstyled ? '' : 'r-ui-date-trigger__value'}>
          <RUiIcon name="calendar" size={14} />
          <span>{value || placeholder}</span>
        </span>
        <span aria-hidden="true"><RUiIcon name="chevron-down" size={14} /></span>
      </button>

      {isOpen && (
        <div role="dialog" aria-label="Choose date" className={unstyled ? '' : 'r-ui-date-popover'}>
          <div className={unstyled ? '' : 'r-ui-calendar-header'}>
            <button type="button" className={unstyled ? '' : 'r-ui-calendar-nav-btn'} onClick={() => shiftMonth(-1)} aria-label="Previous month"><RUiIcon name="chevron-left" size={16} /></button>
            <span className={unstyled ? '' : 'r-ui-calendar-title'}>{monthLabel}</span>
            <button type="button" className={unstyled ? '' : 'r-ui-calendar-nav-btn'} onClick={() => shiftMonth(1)} aria-label="Next month"><RUiIcon name="chevron-right" size={16} /></button>
          </div>
          <div className={unstyled ? '' : 'r-ui-calendar-grid'}>
            {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((w) => (
              <span key={w} className={unstyled ? '' : 'r-ui-calendar-weekday'}>{w}</span>
            ))}
            {cells.map((c) => {
              const disabled = Boolean((minDate && c.iso < minDate) || (maxDate && c.iso > maxDate));
              const selected = value === c.iso;
              const isToday = c.iso === todayIso;
              return (
                <button
                  key={c.iso}
                  type="button"
                  disabled={disabled}
                  aria-label={c.iso}
                  aria-pressed={selected}
                  onClick={() => {
                    onChange(c.iso);
                    setIsOpen(false);
                  }}
                  className={
                    unstyled
                      ? ''
                      : `r-ui-calendar-day ${c.outside ? 'is-outside' : ''} ${isToday ? 'is-today' : ''} ${selected ? 'is-selected' : ''}`
                  }
                >
                  {c.day}
                </button>
              );
            })}
          </div>
          <div className={unstyled ? '' : 'r-ui-date-footer'}>
            <button type="button" className={unstyled ? '' : 'r-ui-btn r-ui-btn--ghost r-ui-btn--xs'} onClick={() => { onChange(null); setIsOpen(false); }}>Clear</button>
            <button type="button" className={unstyled ? '' : 'r-ui-btn r-ui-btn--secondary r-ui-btn--xs'} onClick={() => { onChange(todayIso); setIsOpen(false); }}>Today</button>
          </div>
        </div>
      )}
    </div>
    </FieldEnvelope>
  );
}

export interface DateRangePickerProps {
  value: RUiDateRangeValue;
  onChange: (range: RUiDateRangeValue) => void;
  presets?: RUiDatePreset[];
  placeholder?: string;
  label?: string;
  required?: boolean;
  hint?: string;
  error?: string;
  unstyled?: boolean;
  className?: string;
}

export function DateRangePicker({
  value,
  onChange,
  presets,
  placeholder = 'Select date range...',
  label,
  required,
  hint,
  error,
  unstyled = false,
  className = ''
}: DateRangePickerProps) {
  const now = new Date();
  const [isOpen, setIsOpen] = useState(false);
  const [viewYear, setViewYear] = useState(now.getFullYear());
  const [viewMonth, setViewMonth] = useState(now.getMonth());
  const [hoverIso, setHoverIso] = useState<string | null>(null);
  const cells = buildCalendarDays(viewYear, viewMonth);
  const monthLabel = new Date(viewYear, viewMonth, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' });

  const defaultPresets: RUiDatePreset[] = presets || [
    {
      id: 'today',
      label: 'Today',
      getRange: () => { const t = toIsoDate(new Date()); return { start: t, end: t }; }
    },
    {
      id: '7d',
      label: 'Last 7D',
      getRange: () => {
        const end = new Date();
        const start = new Date();
        start.setDate(end.getDate() - 6);
        return { start: toIsoDate(start), end: toIsoDate(end) };
      }
    },
    {
      id: '30d',
      label: 'Last 30D',
      getRange: () => {
        const end = new Date();
        const start = new Date();
        start.setDate(end.getDate() - 29);
        return { start: toIsoDate(start), end: toIsoDate(end) };
      }
    }
  ];

  const handleDayClick = (iso: string) => {
    if (!value.start || (value.start && value.end)) {
      onChange({ start: iso, end: null, preset: 'custom' });
    } else if (iso < value.start) {
      onChange({ start: iso, end: value.start, preset: 'custom' });
    } else {
      onChange({ start: value.start, end: iso, preset: 'custom' });
    }
  };

  const shiftMonth = (delta: number) => {
    const d = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(d.getFullYear());
    setViewMonth(d.getMonth());
  };

  const displayRange = value.start && value.end
    ? `${value.start} – ${value.end}`
    : value.start
      ? `${value.start} – ...`
      : placeholder;

  return (
    <FieldEnvelope label={label} required={required} hint={hint} error={error} unstyled={unstyled} className={className}>
    <div
      className={unstyled ? className : `r-ui-date-range-picker ${isOpen ? 'is-open' : ''}`}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsOpen(false);
      }}
    >
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        className={unstyled ? '' : 'r-ui-date-trigger'}
        onClick={() => setIsOpen((p) => !p)}
      >
        <span className={unstyled ? '' : 'r-ui-date-trigger__value'}>
          <RUiIcon name="calendar" size={14} />
          <span>{displayRange}</span>
        </span>
        <span aria-hidden="true"><RUiIcon name="chevron-down" size={14} /></span>
      </button>

      {isOpen && (
        <div role="dialog" aria-label="Choose date range" className={unstyled ? '' : 'r-ui-date-popover'}>
          <div className={unstyled ? '' : 'r-ui-date-presets'}>
            {defaultPresets.map((p) => (
              <button
                key={p.id}
                type="button"
                className={unstyled ? '' : `r-ui-date-preset-btn ${value.preset === p.id ? 'is-active' : ''}`}
                onClick={() => {
                  const r = p.getRange();
                  onChange({ start: r.start, end: r.end, preset: p.id });
                  setIsOpen(false);
                }}
              >
                {p.label}
              </button>
            ))}
          </div>

          <div className={unstyled ? '' : 'r-ui-calendar-header'}>
            <button type="button" className={unstyled ? '' : 'r-ui-calendar-nav-btn'} onClick={() => shiftMonth(-1)} aria-label="Previous month"><RUiIcon name="chevron-left" size={16} /></button>
            <span className={unstyled ? '' : 'r-ui-calendar-title'}>{monthLabel}</span>
            <button type="button" className={unstyled ? '' : 'r-ui-calendar-nav-btn'} onClick={() => shiftMonth(1)} aria-label="Next month"><RUiIcon name="chevron-right" size={16} /></button>
          </div>

          <div className={unstyled ? '' : 'r-ui-calendar-grid'}>
            {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((w) => (
              <span key={w} className={unstyled ? '' : 'r-ui-calendar-weekday'}>{w}</span>
            ))}
            {cells.map((c) => {
              const rangeEnd = value.end || hoverIso;
              const isStart = value.start === c.iso;
              const isEnd = value.end === c.iso;
              const inRange = Boolean(value.start && rangeEnd && c.iso > value.start && c.iso < rangeEnd);
              return (
                <button
                  key={c.iso}
                  type="button"
                  onMouseEnter={() => setHoverIso(c.iso)}
                  onMouseLeave={() => setHoverIso(null)}
                  onClick={() => handleDayClick(c.iso)}
                  className={
                    unstyled
                      ? ''
                      : `r-ui-calendar-day ${c.outside ? 'is-outside' : ''} ${inRange ? 'is-in-range' : ''} ${isStart ? 'is-range-start' : ''} ${isEnd ? 'is-range-end' : ''}`
                  }
                >
                  {c.day}
                </button>
              );
            })}
          </div>

          <div className={unstyled ? '' : 'r-ui-date-footer'}>
            <button type="button" className={unstyled ? '' : 'r-ui-btn r-ui-btn--ghost r-ui-btn--xs'} onClick={() => onChange({ start: null, end: null })}>Reset</button>
            <button type="button" className={unstyled ? '' : 'r-ui-btn r-ui-btn--primary r-ui-btn--xs'} onClick={() => setIsOpen(false)}>Apply</button>
          </div>
        </div>
      )}
    </div>
    </FieldEnvelope>
  );
}

/* 8.5 RadioCardGroup (1px Uniform Perimeter, Zero Thick Left Border) */
export function RadioCardGroup({
  options,
  value,
  onChange,
  unstyled = false,
  className = ''
}: {
  options: RUiSelectOption[];
  value: string;
  onChange: (value: string) => void;
  unstyled?: boolean;
  className?: string;
}) {
  return (
    <div role="radiogroup" className={unstyled ? className : `r-ui-radio-cards ${className}`}>
      {options.map((opt) => {
        const selected = value === opt.value;
        return (
          <div
            key={opt.value}
            role="radio"
            aria-checked={selected}
            tabIndex={0}
            onClick={() => !opt.disabled && onChange(opt.value)}
            onKeyDown={(e) => {
              if ((e.key === 'Enter' || e.key === ' ') && !opt.disabled) {
                e.preventDefault();
                onChange(opt.value);
              }
            }}
            className={unstyled ? '' : `r-ui-radio-card ${selected ? 'is-selected' : ''}`}
          >
            <div>
              <div style={{ fontWeight: 600, fontSize: '0.8125rem' }}>{opt.label}</div>
              {opt.description && <div className={unstyled ? '' : 'r-ui-field-hint'}>{opt.description}</div>}
            </div>
            <span className={unstyled ? '' : `r-ui-radio ${selected ? 'is-checked' : ''}`}>
              <span className={unstyled ? '' : 'r-ui-radio__circle'} />
            </span>
          </div>
        );
      })}
    </div>
  );
}

/* 8.6 Accessible File Dropzone */
export function Dropzone({
  files = [],
  accept,
  onFilesAdded,
  onRemoveFile,
  unstyled = false,
  className = ''
}: {
  files?: RUiDropzoneFile[];
  accept?: string;
  onFilesAdded: (files: FileList) => void;
  onRemoveFile?: (id: string) => void;
  unstyled?: boolean;
  className?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);

  return (
    <div className={className}>
      <div
        role="button"
        tabIndex={0}
        onClick={() => inputRef.current?.click()}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inputRef.current?.click(); } }}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          if (e.dataTransfer.files.length) onFilesAdded(e.dataTransfer.files);
        }}
        className={unstyled ? '' : `r-ui-dropzone ${dragOver ? 'is-dragover' : ''}`}
      >
        <input
          ref={inputRef}
          type="file"
          accept={accept}
          multiple
          hidden
          onChange={(e) => e.target.files && onFilesAdded(e.target.files)}
        />
        <span style={{ fontWeight: 600, fontSize: '0.8125rem' }}>Drop files here or click to browse</span>
        {accept && <span className={unstyled ? '' : 'r-ui-field-hint'}>Accepted formats: {accept}</span>}
      </div>
      {files.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '8px' }}>
          {files.map((f) => (
            <div key={f.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.75rem' }}>
              <span>{f.name} ({Math.max(1, Math.round(f.size / 1024))} KB)</span>
              {onRemoveFile && (
                <button type="button" className={unstyled ? '' : 'r-ui-btn r-ui-btn--ghost r-ui-btn--xs'} onClick={() => onRemoveFile(f.id)}>
                  Remove
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* 8.7 Integrated TextField & PasswordField (Label + Addons + Clear/Eye + Hint + Error) */
export interface TextFieldProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'size' | 'prefix'> {
  id: string;
  label?: string;
  required?: boolean;
  hint?: string;
  error?: string;
  successMessage?: string;
  prefix?: React.ReactNode;
  suffix?: React.ReactNode;
  clearable?: boolean;
  onClear?: () => void;
  controlSize?: RUiControlSize;
  unstyled?: boolean;
}

export function TextField({
  id,
  label,
  required,
  hint,
  error,
  successMessage,
  prefix,
  suffix,
  clearable = false,
  onClear,
  controlSize = 'md',
  unstyled = false,
  className = '',
  value,
  ...props
}: TextFieldProps) {
  const sizeClass = controlSize === 'sm' ? 'r-ui-input--sm' : controlSize === 'lg' ? 'r-ui-input--lg' : '';
  // Wrapper shape must not depend on the current value: flipping branches
  // remounts the <input> mid-typing and drops focus after the first char.
  const hasAddons = Boolean(prefix || suffix || clearable);

  return (
    <div className={unstyled ? className : `r-ui-field-group ${error ? 'is-error' : ''} ${className}`}>
      {label && (
        <label htmlFor={id} className={unstyled ? '' : 'r-ui-field-label'}>
          <span>{label}{required && <span className={unstyled ? '' : 'r-ui-field-required'}>*</span>}</span>
        </label>
      )}
      {hasAddons ? (
        <div className={unstyled ? '' : `r-ui-input-group ${error ? 'is-error' : successMessage ? 'is-success' : ''}`}>
          {prefix && <span className={unstyled ? '' : 'r-ui-input-group__addon'}>{prefix}</span>}
          <input
            id={id}
            value={value}
            aria-invalid={error ? 'true' : 'false'}
            className={unstyled ? '' : `r-ui-input ${sizeClass}`}
            {...props}
          />
          {clearable && value && onClear && (
            <button type="button" onClick={onClear} className={unstyled ? '' : 'r-ui-btn r-ui-btn--ghost r-ui-btn--xs'} aria-label="Clear input"><RUiIcon name="x" size={14} /></button>
          )}
          {suffix && <span className={unstyled ? '' : 'r-ui-input-group__addon'}>{suffix}</span>}
        </div>
      ) : (
        <input
          id={id}
          value={value}
          aria-invalid={error ? 'true' : 'false'}
          className={unstyled ? '' : `r-ui-input ${sizeClass} ${error ? 'is-error' : successMessage ? 'is-success' : ''}`}
          {...props}
        />
      )}
      {error && <span role="alert" className={unstyled ? '' : 'r-ui-field-error'}>{error}</span>}
      {!error && successMessage && <span className={unstyled ? '' : 'r-ui-field-success'}>{successMessage}</span>}
      {!error && !successMessage && hint && <span className={unstyled ? '' : 'r-ui-field-hint'}>{hint}</span>}
    </div>
  );
}

export function PasswordField(props: Omit<TextFieldProps, 'type' | 'suffix'>) {
  const [visible, setVisible] = useState(false);
  return (
    <TextField
      {...props}
      type={visible ? 'text' : 'password'}
      suffix={
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          className={props.unstyled ? '' : 'r-ui-btn r-ui-btn--ghost r-ui-btn--xs'}
          aria-label={visible ? 'Hide secret' : 'Show secret'}
        >
          {visible ? 'Hide' : 'Show'}
        </button>
      }
    />
  );
}

/* 8.8 InputWithSelect Combo (Unified 1px Input + Custom Select on Left or Right) */
export interface InputWithSelectProps {
  id: string;
  label?: string;
  hint?: string;
  error?: string;
  required?: boolean;
  value: RUiInputWithSelectValue;
  onChange: (val: RUiInputWithSelectValue) => void;
  options: RUiSelectOption[];
  selectPosition?: 'left' | 'right';
  placeholder?: string;
  inputType?: 'text' | 'number' | 'tel' | 'url';
  unstyled?: boolean;
  className?: string;
}

export function InputWithSelect({
  id,
  label,
  hint,
  error,
  required,
  value,
  onChange,
  options,
  selectPosition = 'right',
  placeholder = '',
  inputType = 'text',
  unstyled = false,
  className = ''
}: InputWithSelectProps) {
  const [open, setOpen] = useState(false);
  const [activeValue, setActiveValue] = useState(value.selected);
  const listboxId = useId();
  const currentOpt = options.find((o) => o.value === value.selected);

  useEffect(() => {
    if (open) setActiveValue(value.selected);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const onTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    const move = (delta: number) => {
      const values = options.filter((o) => !o.disabled).map((o) => o.value);
      if (!values.length) return;
      const idx = values.indexOf(activeValue);
      const next = idx < 0
        ? (delta > 0 ? 0 : values.length - 1)
        : Math.min(values.length - 1, Math.max(0, idx + delta));
      setActiveValue(values[next]);
    };
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        setActiveValue(value.selected);
        setOpen(true);
      } else {
        move(e.key === 'ArrowDown' ? 1 : -1);
      }
    } else if (e.key === 'Home' && open) {
      e.preventDefault();
      const first = options.find((o) => !o.disabled);
      if (first) setActiveValue(first.value);
    } else if (e.key === 'End' && open) {
      e.preventDefault();
      const enabled = options.filter((o) => !o.disabled);
      if (enabled.length) setActiveValue(enabled[enabled.length - 1].value);
    } else if ((e.key === 'Enter' || e.key === ' ') && open) {
      e.preventDefault();
      onChange({ ...value, selected: activeValue });
      setOpen(false);
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      setOpen(false);
    }
  };

  const selectEl = (
    <div
      className={unstyled ? '' : `r-ui-custom-select ${open ? 'is-open' : ''}`}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setOpen(false);
      }}
    >
      <button
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={listboxId}
        aria-activedescendant={open && activeValue ? `${listboxId}-opt-${activeValue}` : undefined}
        aria-label={label ? `${label}: ${currentOpt ? currentOpt.label : value.selected}` : (currentOpt ? currentOpt.label : value.selected)}
        className={unstyled ? '' : 'r-ui-select-trigger'}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={onTriggerKeyDown}
      >
        <span>{currentOpt ? currentOpt.label : value.selected}</span>
        <span aria-hidden="true"><RUiIcon name="chevron-down" size={14} /></span>
      </button>
      {open && (
        <div id={listboxId} role="listbox" className={unstyled ? '' : 'r-ui-select-popover'} style={unstyled ? undefined : { display: 'flex', minWidth: '120px' }}>
          {options.map((opt) => (
            <div
              key={opt.value}
              id={`${listboxId}-opt-${opt.value}`}
              role="option"
              aria-selected={opt.value === value.selected}
              aria-disabled={opt.disabled || undefined}
              className={unstyled ? '' : `r-ui-select-option ${opt.value === value.selected ? 'is-selected' : ''} ${opt.value === activeValue ? 'is-active' : ''}`}
              onPointerEnter={() => setActiveValue(opt.value)}
              onClick={() => {
                if (opt.disabled) return;
                onChange({ ...value, selected: opt.value });
                setOpen(false);
              }}
            >
              <span>{opt.label}</span>
              {opt.value === value.selected && <RUiIcon name="check" size={14} />}
            </div>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <div className={unstyled ? className : `r-ui-field-group ${error ? 'is-error' : ''} ${className}`}>
      {label && (
        <label htmlFor={id} className={unstyled ? '' : 'r-ui-field-label'}>
          <span>{label}{required && <span className={unstyled ? '' : 'r-ui-field-required'}>*</span>}</span>
        </label>
      )}
      <div className={unstyled ? '' : `r-ui-input-select-combo r-ui-input-select-combo--${selectPosition} ${error ? 'is-error' : ''}`}>
        {selectPosition === 'left' && selectEl}
        <input
          id={id}
          type={inputType}
          value={value.text}
          placeholder={placeholder}
          onChange={(e) => onChange({ ...value, text: e.target.value })}
          aria-invalid={error ? 'true' : 'false'}
          className={unstyled ? '' : 'r-ui-input'}
        />
        {selectPosition === 'right' && selectEl}
      </div>
      {error && <span role="alert" className={unstyled ? '' : 'r-ui-field-error'}>{error}</span>}
      {!error && hint && <span className={unstyled ? '' : 'r-ui-field-hint'}>{hint}</span>}
    </div>
  );
}

/* 8.9 SearchableSelect & SelectField (Label + Search Filter + Keyboard Support) */
export function SearchableSelect({
  id,
  label,
  hint,
  error,
  required,
  options,
  value,
  onChange,
  placeholder = 'Select option...',
  searchPlaceholder = 'Search...',
  unstyled = false,
  className = ''
}: {
  id?: string;
  label?: string;
  hint?: string;
  error?: string;
  required?: boolean;
  options: RUiSelectOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  unstyled?: boolean;
  className?: string;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listboxId = useId();
  const resolvedId = id ?? useId().replace(/:/g, '');
  const active = options.find((o) => o.value === value);
  const filtered = options.filter((o) => o.label.toLowerCase().includes(query.trim().toLowerCase()));

  useEffect(() => {
    setActiveIndex(0);
  }, [query, isOpen]);

  useEffect(() => {
    if (isOpen) searchInputRef.current?.focus();
  }, [isOpen]);

  const selectSearchableOption = (opt: RUiSelectOption) => {
    if (opt.disabled) return;
    onChange(opt.value);
    setIsOpen(false);
    setQuery('');
  };

  return (
    <div className={unstyled ? className : `r-ui-field-group ${error ? 'is-error' : ''} ${className}`}>
      {label && (
        <label htmlFor={resolvedId} className={unstyled ? '' : 'r-ui-field-label'}>
          <span>{label}{required && <span className={unstyled ? '' : 'r-ui-field-required'}>*</span>}</span>
        </label>
      )}
      <div
        className={unstyled ? '' : `r-ui-custom-select ${isOpen ? 'is-open' : ''}`}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsOpen(false);
        }}
      >
        <button
          id={resolvedId}
          type="button"
          role="combobox"
          aria-expanded={isOpen}
          aria-haspopup="listbox"
          aria-label={label ? `${label}: ${active ? active.label : placeholder}` : (active ? active.label : placeholder)}
          className={unstyled ? '' : 'r-ui-select-trigger'}
          onClick={() => setIsOpen((o) => !o)}
        >
          <span>{active ? active.label : placeholder}</span>
          <span aria-hidden="true"><RUiIcon name="chevron-down" size={14} /></span>
        </button>
        {isOpen && (
          <div id={listboxId} role="listbox" className={unstyled ? '' : 'r-ui-select-popover'} style={unstyled ? undefined : { display: 'flex' }}>
            <div className={unstyled ? '' : 'r-ui-select-search'}>
              <input
                ref={searchInputRef}
                type="text"
                role="combobox"
                aria-expanded={isOpen}
                aria-controls={listboxId}
                aria-autocomplete="list"
                aria-activedescendant={filtered[activeIndex] ? `${listboxId}-opt-${filtered[activeIndex].value}` : undefined}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActiveIndex((i) => Math.min(filtered.length - 1, i + 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActiveIndex((i) => Math.max(0, i - 1));
                  } else if (e.key === 'Home') {
                    e.preventDefault();
                    setActiveIndex(0);
                  } else if (e.key === 'End') {
                    e.preventDefault();
                    setActiveIndex(Math.max(0, filtered.length - 1));
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    if (filtered[activeIndex]) selectSearchableOption(filtered[activeIndex]);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setIsOpen(false);
                    setQuery('');
                  }
                }}
                placeholder={searchPlaceholder}
                className={unstyled ? '' : 'r-ui-input r-ui-input--sm'}
              />
            </div>
            {filtered.length === 0 ? (
              <div className={unstyled ? '' : 'r-ui-field-hint'} style={{ padding: '6px 10px' }}>No matching options</div>
            ) : (
              filtered.map((opt, index) => {
                const selected = opt.value === value;
                const isActiveOption = index === activeIndex;
                return (
                  <div
                    key={opt.value}
                    id={`${listboxId}-opt-${opt.value}`}
                    role="option"
                    aria-selected={isActiveOption}
                    aria-disabled={opt.disabled || undefined}
                    className={unstyled ? '' : `r-ui-select-option ${selected ? 'is-selected' : ''} ${isActiveOption ? 'is-active' : ''}`}
                    onPointerEnter={() => setActiveIndex(index)}
                    onClick={() => selectSearchableOption(opt)}
                  >
                    <span>{opt.label}</span>
                    {selected && <RUiIcon name="check" size={14} />}
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
      {error && <span role="alert" className={unstyled ? '' : 'r-ui-field-error'}>{error}</span>}
      {!error && hint && <span className={unstyled ? '' : 'r-ui-field-hint'}>{hint}</span>}
    </div>
  );
}

/* 8.10 TimePicker & DateTimePicker (Bans native <input type="time|datetime-local">) */
export function TimePicker({
  value,
  onChange,
  hours = ['00', '04', '08', '09', '12', '14', '16', '18', '20', '22'],
  minutes = ['00', '15', '30', '45'],
  unstyled = false,
  className = ''
}: {
  value: string;
  onChange: (hhmm: string) => void;
  hours?: string[];
  minutes?: string[];
  unstyled?: boolean;
  className?: string;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [curH = '09', curM = '00'] = (value || '09:00').split(':');

  return (
    <div
      className={unstyled ? className : `r-ui-time-picker ${isOpen ? 'is-open' : ''} ${className}`}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsOpen(false);
      }}
    >
      <button type="button" aria-haspopup="dialog" aria-expanded={isOpen} className={unstyled ? '' : 'r-ui-date-trigger'} onClick={() => setIsOpen((o) => !o)}>
        <span className={unstyled ? '' : 'r-ui-date-trigger__value'}>{value || 'Select time...'}</span>
        <span aria-hidden="true"><RUiIcon name="chevron-down" size={14} /></span>
      </button>
      {isOpen && (
        <div role="dialog" aria-label="Choose time" className={unstyled ? '' : 'r-ui-date-popover'} style={unstyled ? undefined : { minWidth: '200px' }}>
          <div className={unstyled ? '' : 'r-ui-time-columns'}>
            <div className={unstyled ? '' : 'r-ui-time-col'}>
              {hours.map((h) => (
                <button key={h} type="button" className={unstyled ? '' : `r-ui-time-cell ${curH === h ? 'is-selected' : ''}`} onClick={() => onChange(`${h}:${curM}`)}>{h}h</button>
              ))}
            </div>
            <div className={unstyled ? '' : 'r-ui-time-col'}>
              {minutes.map((m) => (
                <button key={m} type="button" className={unstyled ? '' : `r-ui-time-cell ${curM === m ? 'is-selected' : ''}`} onClick={() => onChange(`${curH}:${m}`)}>{m}m</button>
              ))}
            </div>
          </div>
          <div className={unstyled ? '' : 'r-ui-date-footer'}>
            <button type="button" className={unstyled ? '' : 'r-ui-btn r-ui-btn--ghost r-ui-btn--xs'} onClick={() => setIsOpen(false)}>Done</button>
          </div>
        </div>
      )}
    </div>
  );
}

export function DateTimePicker({
  label,
  hint,
  error,
  value,
  onChange,
  unstyled = false,
  className = ''
}: {
  label?: string;
  hint?: string;
  error?: string;
  value: RUiDateTimeValue;
  onChange: (val: RUiDateTimeValue) => void;
  unstyled?: boolean;
  className?: string;
}) {
  return (
    <div className={unstyled ? className : `r-ui-field-group ${error ? 'is-error' : ''} ${className}`}>
      {label && <span className={unstyled ? '' : 'r-ui-field-label'}>{label}</span>}
      <div className={unstyled ? '' : 'r-ui-form-grid'}>
        <DatePicker value={value.date} onChange={(date) => onChange({ ...value, date })} unstyled={unstyled} />
        <TimePicker value={value.time} onChange={(time) => onChange({ ...value, time })} unstyled={unstyled} />
      </div>
      {error && <span role="alert" className={unstyled ? '' : 'r-ui-field-error'}>{error}</span>}
      {!error && hint && <span className={unstyled ? '' : 'r-ui-field-hint'}>{hint}</span>}
    </div>
  );
}

/* 8.11 TagInput, SwitchField, CheckboxGroup, SliderField, ColorSwatchPicker, OtpInput */
export function TagInput({
  label,
  tags,
  onChange,
  placeholder = 'Add tag & press Enter...',
  unstyled = false,
  className = ''
}: {
  label?: string;
  tags: string[];
  onChange: (tags: string[]) => void;
  placeholder?: string;
  unstyled?: boolean;
  className?: string;
}) {
  const [draft, setDraft] = useState('');
  const addTag = (raw: string) => {
    const clean = raw.trim();
    if (clean && !tags.includes(clean)) onChange([...tags, clean]);
    setDraft('');
  };

  return (
    <div className={unstyled ? className : `r-ui-field-group ${className}`}>
      {label && <span className={unstyled ? '' : 'r-ui-field-label'}>{label}</span>}
      <div className={unstyled ? '' : 'r-ui-tag-input'}>
        {tags.map((t) => (
          <span key={t} className={unstyled ? '' : 'r-ui-chip'}>
            <span>{t}</span>
            <span
              role="button"
              tabIndex={0}
              aria-label={`Remove tag ${t}`}
              className={unstyled ? '' : 'r-ui-chip__close'}
              onClick={() => onChange(tags.filter((x) => x !== t))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onChange(tags.filter((x) => x !== t));
                }
              }}
            ><RUiIcon name="x" size={12} /></span>
          </span>
        ))}
        <input
          type="text"
          value={draft}
          placeholder={placeholder}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              addTag(draft);
            } else if (e.key === 'Backspace' && !draft && tags.length > 0) {
              onChange(tags.slice(0, -1));
            }
          }}
          className={unstyled ? '' : 'r-ui-tag-input__field'}
        />
      </div>
    </div>
  );
}



export function SwitchField({
  title,
  description,
  checked,
  onChange,
  unstyled = false,
  className = ''
}: {
  title: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  unstyled?: boolean;
  className?: string;
}) {
  return (
    <div className={unstyled ? className : `r-ui-switch-field ${className}`}>
      <div className={unstyled ? '' : 'r-ui-switch-field__meta'}>
        <span className={unstyled ? '' : 'r-ui-switch-field__title'}>{title}</span>
        {description && <span className={unstyled ? '' : 'r-ui-field-hint'}>{description}</span>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={title}
        onClick={() => onChange(!checked)}
        className={unstyled ? '' : `r-ui-switch ${checked ? 'is-active' : ''}`}
      >
        <span className={unstyled ? '' : 'r-ui-switch__thumb'} />
      </button>
    </div>
  );
}

export function CheckboxGroup({
  label,
  options,
  selectedValues,
  onChange,
  direction = 'horizontal',
  unstyled = false,
  className = ''
}: {
  label?: string;
  options: RUiSelectOption[];
  selectedValues: string[];
  onChange: (values: string[]) => void;
  direction?: 'horizontal' | 'vertical';
  unstyled?: boolean;
  className?: string;
}) {
  const toggle = (v: string) => {
    onChange(selectedValues.includes(v) ? selectedValues.filter((x) => x !== v) : [...selectedValues, v]);
  };
  const baseId = useId().replace(/:/g, '');
  return (
    <div className={unstyled ? className : `r-ui-field-group ${className}`}>
      {label && <span className={unstyled ? '' : 'r-ui-field-label'}>{label}</span>}
      <div className={unstyled ? '' : `r-ui-checkbox-group ${direction === 'vertical' ? 'r-ui-checkbox-group--vertical' : ''}`}>
        {options.map((opt) => {
          const checked = selectedValues.includes(opt.value);
          return (
            <label
              key={opt.value}
              htmlFor={`${baseId}-${opt.value}`}
              className={unstyled ? '' : `r-ui-checkbox ${checked ? 'is-checked' : ''}`}
            >
              <input
                id={`${baseId}-${opt.value}`}
                type="checkbox"
                checked={checked}
                disabled={opt.disabled}
                onChange={() => toggle(opt.value)}
                className={unstyled ? '' : 'r-ui-checkbox__input'}
                style={unstyled ? undefined : { position: 'absolute', width: 1, height: 1, opacity: 0, margin: 0 }}
              />
              <span className={unstyled ? '' : 'r-ui-checkbox__box'}>{checked ? <RUiIcon name="check" size={12} strokeWidth={2} /> : null}</span>
              <span>{opt.label}</span>
            </label>
          );
        })}
      </div>
    </div>
  );
}



export function ColorSwatchPicker({
  label,
  swatches,
  value,
  onChange,
  unstyled = false,
  className = ''
}: {
  label?: string;
  swatches: RUiColorSwatchOption[];
  value: string;
  onChange: (val: string) => void;
  unstyled?: boolean;
  className?: string;
}) {
  return (
    <div className={unstyled ? className : `r-ui-field-group ${className}`}>
      {label && <span className={unstyled ? '' : 'r-ui-field-label'}>{label}</span>}
      <div role="radiogroup" className={unstyled ? '' : 'r-ui-color-swatch-picker'}>
        {swatches.map((sw) => {
          const active = value === sw.value;
          return (
            <button
              key={sw.value}
              type="button"
              role="radio"
              aria-checked={active}
              aria-label={sw.label}
              title={sw.label}
              onClick={() => onChange(sw.value)}
              className={unstyled ? '' : `r-ui-color-swatch-btn ${active ? 'is-selected' : ''}`}
              style={{ backgroundColor: sw.value }}
            />
          );
        })}
      </div>
    </div>
  );
}



export function OtpInput({
  label,
  length = 6,
  value,
  onChange,
  unstyled = false,
  className = ''
}: {
  label?: string;
  length?: number;
  value: string;
  onChange: (val: string) => void;
  unstyled?: boolean;
  className?: string;
}) {
  const refs = useRef<Array<HTMLInputElement | null>>([]);
  const chars = Array.from({ length }, (_, i) => value[i] || '');

  const updateAt = (idx: number, ch: string) => {
    const clean = ch.replace(/\D/g, '').slice(-1);
    const next = [...chars];
    next[idx] = clean;
    onChange(next.join(''));
    if (clean && idx < length - 1) refs.current[idx + 1]?.focus();
  };

  return (
    <div className={unstyled ? className : `r-ui-field-group ${className}`}>
      {label && <span className={unstyled ? '' : 'r-ui-field-label'}>{label}</span>}
      <div className={unstyled ? '' : 'r-ui-otp-group'}>
        {chars.map((c, idx) => (
          <input
            key={idx}
            ref={(el) => { refs.current[idx] = el; }}
            type="text"
            inputMode="numeric"
            maxLength={1}
            value={c}
            onChange={(e) => updateAt(idx, e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Backspace' && !chars[idx] && idx > 0) refs.current[idx - 1]?.focus();
            }}
            className={unstyled ? '' : 'r-ui-otp-cell'}
            aria-label={`Digit ${idx + 1}`}
          />
        ))}
      </div>
    </div>
  );
}

/* ==========================================================================
   9. EXTENDED FORM SUITE (SliderField, DualRangeSlider, Combobox, CheckboxCards, ToggleGroup, MonthPicker, CurrencyInput, KeyValueListInput, FormErrorSummary)
   ========================================================================== */
export function SliderField({
  label,
  value,
  min = 0,
  max = 100,
  step = 1,
  unit = '',
  onChange,
  hint,
  unstyled = false,
  className = ''
}: {
  label?: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  onChange: (value: number) => void;
  hint?: string;
  unstyled?: boolean;
  className?: string;
}) {
  const inputId = useId().replace(/:/g, '');

  return (
    <div className={unstyled ? className : `r-ui-slider-field ${className}`}>
      {label && (
        <label htmlFor={inputId} className={unstyled ? '' : 'r-ui-field-label'}>
          <span>{label}</span>
          <strong className={unstyled ? '' : 'r-ui-mono'}>{value}{unit}</strong>
        </label>
      )}
      <input id={inputId} type="range" min={min} max={max} step={step} value={value} aria-label={label ? undefined : 'Slider value'} onChange={(e) => onChange(Number(e.target.value))} className={unstyled ? '' : 'r-ui-slider'} />
      {hint && <span className={unstyled ? '' : 'r-ui-field-hint'}>{hint}</span>}
    </div>
  );
}

export function DualRangeSlider({
  label,
  min = 0,
  max = 100,
  step = 1,
  value,
  onChange,
  unit = '',
  unstyled = false,
  className = ''
}: {
  label?: string;
  min?: number;
  max?: number;
  step?: number;
  value: [number, number];
  onChange: (range: [number, number]) => void;
  unit?: string;
  unstyled?: boolean;
  className?: string;
}) {
  const [low, high] = value;
  const span = Math.max(1, max - min);
  const leftPct = ((low - min) / span) * 100;
  const widthPct = ((high - low) / span) * 100;

  return (
    <div className={unstyled ? className : `r-ui-slider-field ${className}`}>
      {label && (
        <div className={unstyled ? '' : 'r-ui-field-label'}>
          <span>{label}</span>
          <strong className={unstyled ? '' : 'r-ui-mono'}>{low}{unit} – {high}{unit}</strong>
        </div>
      )}
      <div className={unstyled ? '' : 'r-ui-dual-range'}>
        <div className={unstyled ? '' : 'r-ui-dual-range__track'}>
          <div className={unstyled ? '' : 'r-ui-dual-range__fill'} style={{ left: `${leftPct}%`, width: `${widthPct}%` }} />
        </div>
        <input type="range" min={min} max={max} step={step} value={low} aria-label="Minimum value" onChange={(e) => onChange([Math.min(Number(e.target.value), high - step), high])} className={unstyled ? '' : 'r-ui-dual-range__input'} />
        <input type="range" min={min} max={max} step={step} value={high} aria-label="Maximum value" onChange={(e) => onChange([low, Math.max(Number(e.target.value), low + step)])} className={unstyled ? '' : 'r-ui-dual-range__input'} />
      </div>
    </div>
  );
}

export function Combobox({
  id,
  label,
  hint,
  error,
  required,
  options,
  value,
  onChange,
  onCreateOption,
  placeholder = 'Select or type...',
  unstyled = false,
  className = ''
}: {
  id?: string;
  label?: string;
  hint?: string;
  error?: string;
  required?: boolean;
  options: RUiSelectOption[];
  value: string;
  onChange: (value: string) => void;
  onCreateOption?: (newValue: string) => void;
  placeholder?: string;
  unstyled?: boolean;
  className?: string;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listboxId = useId();
  const resolvedId = id ?? useId().replace(/:/g, '');
  const active = options.find((o) => o.value === value);
  const q = query.trim();
  const filtered = options.filter((o) => o.label.toLowerCase().includes(q.toLowerCase()));
  const canCreate = Boolean(onCreateOption && q && !options.some((o) => o.label.toLowerCase() === q.toLowerCase()));
  const totalOptions = filtered.length + (canCreate ? 1 : 0);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, isOpen]);

  useEffect(() => {
    if (isOpen) searchInputRef.current?.focus();
  }, [isOpen]);

  const createAndSelect = () => {
    onCreateOption?.(q);
    onChange(q);
    setQuery('');
    setIsOpen(false);
    triggerRef.current?.focus();
  };

  const selectActive = () => {
    if (activeIndex < filtered.length) {
      const opt = filtered[activeIndex];
      if (opt && !opt.disabled) {
        onChange(opt.value);
        setQuery('');
        setIsOpen(false);
        triggerRef.current?.focus();
      }
    } else if (canCreate) {
      createAndSelect();
    }
  };

  const onListKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((i) =>
        e.key === 'ArrowDown'
          ? Math.min(Math.max(0, totalOptions - 1), i + 1)
          : Math.max(0, i - 1),
      );
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIndex(Math.max(0, totalOptions - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      selectActive();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setIsOpen(false);
      setQuery('');
      triggerRef.current?.focus();
    }
  };

  return (
    <FieldEnvelope id={resolvedId} label={label} required={required} hint={hint} error={error} unstyled={unstyled} className={className}>
      <div className={unstyled ? '' : `r-ui-custom-select ${isOpen ? 'is-open' : ''}`} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsOpen(false); }}>
        <button ref={triggerRef} id={resolvedId} type="button" role="combobox" aria-expanded={isOpen} aria-haspopup="listbox" aria-controls={listboxId} aria-label={label ? `${label}: ${active ? active.label : (value || placeholder)}` : (active ? active.label : (value || placeholder))} className={unstyled ? '' : 'r-ui-select-trigger'} onClick={() => setIsOpen((o) => !o)} onKeyDown={(e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setIsOpen(true); } }}>
          <span>{active ? active.label : (value || placeholder)}</span>
          <span aria-hidden="true"><RUiIcon name="chevron-down" size={14} /></span>
        </button>
        {isOpen && (
          <div id={listboxId} role="listbox" className={unstyled ? '' : 'r-ui-select-popover'} style={unstyled ? undefined : { display: 'flex' }}>
            <div className={unstyled ? '' : 'r-ui-select-search'}>
              <input
                ref={searchInputRef}
                type="text"
                role="combobox"
                aria-expanded={isOpen}
                aria-controls={listboxId}
                aria-autocomplete="list"
                aria-activedescendant={
                  activeIndex < filtered.length
                    ? `${listboxId}-opt-${filtered[activeIndex].value}`
                    : canCreate
                      ? `${listboxId}-opt-create`
                      : undefined
                }
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={onListKeyDown}
                placeholder="Type to filter or create..."
                className={unstyled ? '' : 'r-ui-input r-ui-input--sm'}
              />
            </div>
            {filtered.map((opt, index) => (
              <div
                key={opt.value}
                id={`${listboxId}-opt-${opt.value}`}
                role="option"
                aria-selected={index === activeIndex}
                aria-disabled={opt.disabled || undefined}
                className={unstyled ? '' : `r-ui-select-option ${opt.value === value ? 'is-selected' : ''} ${index === activeIndex ? 'is-active' : ''}`}
                onPointerEnter={() => setActiveIndex(index)}
                onClick={() => { if (!opt.disabled) { onChange(opt.value); setQuery(''); setIsOpen(false); triggerRef.current?.focus(); } }}
              >
                <span>{opt.label}</span>
                {opt.value === value && <RUiIcon name="check" size={14} />}
              </div>
            ))}
            {canCreate && (
              <div
                id={`${listboxId}-opt-create`}
                role="option"
                aria-selected={activeIndex === filtered.length}
                className={unstyled ? '' : `r-ui-select-option ${activeIndex === filtered.length ? 'is-active' : ''}`}
                onPointerEnter={() => setActiveIndex(filtered.length)}
                onClick={createAndSelect}
              >
                <span>+ Create "{q}"</span>
              </div>
            )}
          </div>
        )}
      </div>
    </FieldEnvelope>
  );
}

export function CheckboxCardGroup({
  label,
  hint,
  error,
  options,
  selectedValues,
  onChange,
  unstyled = false,
  className = ''
}: {
  label?: string;
  hint?: string;
  error?: string;
  options: RUiSelectOption[];
  selectedValues: string[];
  onChange: (values: string[]) => void;
  unstyled?: boolean;
  className?: string;
}) {
  const toggle = (v: string) => onChange(selectedValues.includes(v) ? selectedValues.filter((x) => x !== v) : [...selectedValues, v]);
  return (
    <FieldEnvelope label={label} hint={hint} error={error} unstyled={unstyled} className={className}>
      <div className={unstyled ? '' : 'r-ui-checkbox-cards'}>
        {options.map((opt) => {
          const checked = selectedValues.includes(opt.value);
          return (
            <div key={opt.value} role="checkbox" aria-checked={checked} tabIndex={0} onClick={() => !opt.disabled && toggle(opt.value)} onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && !opt.disabled) { e.preventDefault(); toggle(opt.value); } }} className={unstyled ? '' : `r-ui-checkbox-card ${checked ? 'is-selected' : ''}`}>
              <div>
                <div style={{ fontWeight: 600, fontSize: '0.8125rem' }}>{opt.label}</div>
                {opt.description && <div className={unstyled ? '' : 'r-ui-field-hint'}>{opt.description}</div>}
              </div>
              <span className={unstyled ? '' : `r-ui-checkbox ${checked ? 'is-checked' : ''}`}><span className={unstyled ? '' : 'r-ui-checkbox__box'}>{checked ? <RUiIcon name="check" size={12} strokeWidth={2} /> : null}</span></span>
            </div>
          );
        })}
      </div>
    </FieldEnvelope>
  );
}

export function ToggleGroup({ label, options, value, onChange, unstyled = false, className = '' }: { label?: string; options: RUiSelectOption[]; value: string; onChange: (val: string) => void; unstyled?: boolean; className?: string; }) {
  return (
    <FieldEnvelope label={label} unstyled={unstyled} className={className}>
      <div role="radiogroup" className={unstyled ? '' : 'r-ui-toggle-group'}>
        {options.map((opt) => (
          <button key={opt.value} type="button" role="radio" aria-checked={opt.value === value} onClick={() => !opt.disabled && onChange(opt.value)} className={unstyled ? '' : `r-ui-toggle-group__item ${opt.value === value ? 'is-selected' : ''}`}>
            {opt.label}
          </button>
        ))}
      </div>
    </FieldEnvelope>
  );
}

export function MonthPicker({ label, hint, error, value, onChange, placeholder = 'Select month...', unstyled = false, className = '' }: { label?: string; hint?: string; error?: string; value: string | null; onChange: (ym: string | null) => void; placeholder?: string; unstyled?: boolean; className?: string; }) {
  const [isOpen, setIsOpen] = useState(false);
  const [year, setYear] = useState(() => (value ? Number(value.slice(0, 4)) : new Date().getFullYear()));
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  return (
    <FieldEnvelope label={label} hint={hint} error={error} unstyled={unstyled} className={className}>
      <div className={unstyled ? '' : `r-ui-date-picker ${isOpen ? 'is-open' : ''}`} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsOpen(false); }}>
        <button type="button" aria-haspopup="dialog" aria-expanded={isOpen} className={unstyled ? '' : 'r-ui-date-trigger'} onClick={() => setIsOpen((o) => !o)}>
          <span className={unstyled ? '' : 'r-ui-date-trigger__value'}>{value || placeholder}</span>
          <span aria-hidden="true"><RUiIcon name="chevron-down" size={14} /></span>
        </button>
        {isOpen && (
          <div role="dialog" aria-label="Choose month" className={unstyled ? '' : 'r-ui-date-popover'}>
            <div className={unstyled ? '' : 'r-ui-calendar-header'}>
              <button type="button" className={unstyled ? '' : 'r-ui-calendar-nav-btn'} onClick={() => setYear((y) => y - 1)} aria-label="Previous year"><RUiIcon name="chevron-left" size={16} /></button>
              <span className={unstyled ? '' : 'r-ui-calendar-title'}>{year}</span>
              <button type="button" className={unstyled ? '' : 'r-ui-calendar-nav-btn'} onClick={() => setYear((y) => y + 1)} aria-label="Next year"><RUiIcon name="chevron-right" size={16} /></button>
            </div>
            <div className={unstyled ? '' : 'r-ui-month-grid'}>
              {months.map((m, i) => {
                const ym = `${year}-${String(i + 1).padStart(2, '0')}`;
                return (<button key={ym} type="button" className={unstyled ? '' : `r-ui-month-cell ${value === ym ? 'is-selected' : ''}`} onClick={() => { onChange(ym); setIsOpen(false); }}>{m}</button>);
              })}
            </div>
            <div className={unstyled ? '' : 'r-ui-date-footer'}>
              <button type="button" className={unstyled ? '' : 'r-ui-btn r-ui-btn--ghost r-ui-btn--xs'} onClick={() => { onChange(null); setIsOpen(false); }}>Clear</button>
            </div>
          </div>
        )}
      </div>
    </FieldEnvelope>
  );
}

export function CurrencyInput({ id, label, currency = 'USD', value, onChange, hint, error, required, unstyled = false, className = '' }: { id: string; label?: string; currency?: string; value: string; onChange: (val: string) => void; hint?: string; error?: string; required?: boolean; unstyled?: boolean; className?: string; }) {
  return <TextField id={id} label={label} required={required} hint={hint} error={error} prefix={currency} inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value.replace(/[^0-9.,]/g, ''))} unstyled={unstyled} className={className} />;
}

export function KeyValueListInput({ label, rows, onChange, keyPlaceholder = 'KEY', valuePlaceholder = 'VALUE', unstyled = false, className = '' }: { label?: string; rows: RUiKeyValuePair[]; onChange: (rows: RUiKeyValuePair[]) => void; keyPlaceholder?: string; valuePlaceholder?: string; unstyled?: boolean; className?: string; }) {
  const update = (id: string, patch: Partial<RUiKeyValuePair>) => onChange(rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const addRow = () => onChange([...rows, { id: `kv-${Date.now()}`, key: '', value: '' }]);
  const removeRow = (id: string) => onChange(rows.filter((r) => r.id !== id));

  return (
    <FieldEnvelope label={label} unstyled={unstyled} className={className}>
      <div className={unstyled ? '' : 'r-ui-kv-editor'}>
        {rows.map((r) => (
          <div key={r.id} className={unstyled ? '' : 'r-ui-kv-editor__row'}>
            <input type="text" value={r.key} placeholder={keyPlaceholder} onChange={(e) => update(r.id, { key: e.target.value })} className={unstyled ? '' : 'r-ui-input r-ui-mono'} />
            <input type={r.secret ? 'password' : 'text'} value={r.value} placeholder={valuePlaceholder} onChange={(e) => update(r.id, { value: e.target.value })} className={unstyled ? '' : 'r-ui-input r-ui-mono'} />
            <button type="button" className={unstyled ? '' : 'r-ui-btn r-ui-btn--ghost r-ui-btn--sm'} onClick={() => removeRow(r.id)} aria-label="Remove row"><RUiIcon name="x" size={14} /></button>
          </div>
        ))}
        <div><button type="button" className={unstyled ? '' : 'r-ui-btn r-ui-btn--secondary r-ui-btn--sm'} onClick={addRow}>+ Add Variable</button></div>
      </div>
    </FieldEnvelope>
  );
}

export function FormErrorSummary({ title = 'Please fix the following errors', errors, unstyled = false, className = '' }: { title?: string; errors: RUiFormErrorItem[]; unstyled?: boolean; className?: string; }) {
  if (!errors.length) return null;
  return (
    <div role="alert" className={unstyled ? className : `r-ui-form-error-summary ${className}`}>
      <div className={unstyled ? '' : 'r-ui-alert__title'}>{title} ({errors.length})</div>
      <ul className={unstyled ? '' : 'r-ui-form-error-summary__list'}>
        {errors.map((err) => (
          <li key={err.fieldId}><button type="button" className={unstyled ? '' : 'r-ui-form-error-summary__link'} onClick={() => document.getElementById(err.fieldId)?.focus()}>{err.label}: {err.message}</button></li>
        ))}
      </ul>
    </div>
  );
}

/* ==========================================================================
   10. OVERLAYS, NAVIGATION, FEEDBACK & DATA DISPLAY SUITE (Batch 2)
   ========================================================================== */
export function Tooltip({ content, placement = 'top', unstyled = false, children }: { content: string; placement?: 'top' | 'bottom'; unstyled?: boolean; children: React.ReactNode; }) {
  return (
    <span className={unstyled ? '' : 'r-ui-tooltip-wrap'}>
      {children}
      <span role="tooltip" className={unstyled ? '' : `r-ui-tooltip ${placement === 'bottom' ? 'r-ui-tooltip--bottom' : ''}`}>{content}</span>
    </span>
  );
}

export function DropdownMenu({ triggerLabel = 'Actions', items, unstyled = false, className = '' }: { triggerLabel?: React.ReactNode; items: RUiDropdownItem[]; unstyled?: boolean; className?: string; }) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const menuButtons = () =>
    Array.from(containerRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') || []);

  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const buttons = menuButtons();
      if (!buttons.length) return;
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = e.key === 'ArrowDown'
        ? buttons[Math.min(index + 1, buttons.length - 1)]
        : buttons[Math.max(index - 1, 0)];
      (next || buttons[0])?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      menuButtons()[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      const buttons = menuButtons();
      buttons[buttons.length - 1]?.focus();
    }
  };

  return (
    <div
      ref={containerRef}
      className={unstyled ? className : `r-ui-dropdown ${className}`}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOpen(false); }}
      onKeyDown={onMenuKeyDown}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-haspopup="menu"
        className={unstyled ? '' : 'r-ui-dropdown-trigger'}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
            requestAnimationFrame(() => menuButtons()[0]?.focus());
          }
        }}
      >
        <span>{triggerLabel}</span>
        <span className={unstyled ? '' : 'r-ui-dropdown-chevron'} aria-hidden="true"><RUiIcon name="chevron-down" size={12} /></span>
      </button>
      {open && (
        <div role="menu" className={unstyled ? '' : 'r-ui-dropdown-menu'}>
          {items.map((item) => (
            <React.Fragment key={item.id}>
              {item.dividerBefore && <div className={unstyled ? '' : 'r-ui-dropdown-divider'} />}
              <button type="button" role="menuitem" disabled={item.disabled} onClick={() => { item.onSelect(); setOpen(false); }} className={unstyled ? '' : `r-ui-dropdown-item ${item.destructive ? 'r-ui-dropdown-item--destructive' : ''}`}>
                <span>{item.label}</span>
                {item.shortcut && <span className={unstyled ? '' : 'r-ui-dropdown-shortcut'}>{item.shortcut}</span>}
              </button>
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
}

export function DestructiveConfirmDialog({ isOpen, onClose, onConfirm, title, description, confirmPhrase, confirmLabel = 'Confirm Delete', unstyled = false }: { isOpen: boolean; onClose: () => void; onConfirm: () => void; title: string; description: string; confirmPhrase: string; confirmLabel?: string; unstyled?: boolean; }) {
  const [typed, setTyped] = useState('');
  const canConfirm = typed === confirmPhrase;
  return (
    <Modal isOpen={isOpen} onClose={onClose} unstyled={unstyled}>
      <Modal.Header><Modal.Title>{title}</Modal.Title></Modal.Header>
      <Modal.Body>
        <div className={unstyled ? '' : 'r-ui-form'}>
          <p style={{ fontSize: '0.8125rem' }}>{description}</p>
          <TextField id="destructive-confirm-input" label={`Type "${confirmPhrase}" to confirm`} value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={confirmPhrase} unstyled={unstyled} />
        </div>
      </Modal.Body>
      <Modal.Footer>
        <button type="button" className={unstyled ? '' : 'r-ui-btn r-ui-btn--secondary'} onClick={onClose}>Cancel</button>
        <button type="button" disabled={!canConfirm} className={unstyled ? '' : 'r-ui-btn r-ui-btn--destructive'} onClick={() => { if (canConfirm) { onConfirm(); setTyped(''); onClose(); } }}>{confirmLabel}</button>
      </Modal.Footer>
    </Modal>
  );
}

export function TreeView({ nodes, selectedId, onSelect, unstyled = false, className = '' }: { nodes: RUiTreeNode[]; selectedId?: string; onSelect: (id: string) => void; unstyled?: boolean; className?: string; }) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const rootRef = useRef<HTMLDivElement | null>(null);
  const toggle = (id: string) => setExpanded((p) => ({ ...p, [id]: !p[id] }));
  const setExpandedById = (id: string, open: boolean) => setExpanded((p) => ({ ...p, [id]: open }));

  const onNodeKeyDown = (e: React.KeyboardEvent, node: RUiTreeNode) => {
    const buttons = Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('[role="treeitem"] > button') || []);
    const index = buttons.indexOf(e.currentTarget as HTMLButtonElement);
    const hasChildren = Boolean(node.children?.length);
    const isOpen = Boolean(expanded[node.id]);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      buttons[Math.min(index + 1, buttons.length - 1)]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      buttons[Math.max(index - 1, 0)]?.focus();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (hasChildren && !isOpen) {
        setExpandedById(node.id, true);
        const treeitemEl = e.currentTarget.closest('[role="treeitem"]');
        requestAnimationFrame(() => {
          treeitemEl?.querySelector<HTMLButtonElement>('[role="group"] button')?.focus();
        });
      } else buttons[index + 1]?.focus();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (hasChildren && isOpen) setExpandedById(node.id, false);
      else {
        const group = e.currentTarget.closest('[role="group"]');
        const parentEl = group?.previousElementSibling;
        ((parentEl?.tagName === 'BUTTON' ? parentEl : parentEl?.querySelector('button')) as HTMLButtonElement | null)?.focus();
      }
    } else if (e.key === 'Home') {
      e.preventDefault();
      buttons[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      buttons[buttons.length - 1]?.focus();
    }
  };

  const renderNodes = (list: RUiTreeNode[]) => (
    <div role="tree" className={unstyled ? '' : 'r-ui-tree'}>
      {list.map((node) => {
        const hasChildren = Boolean(node.children?.length);
        const isOpen = Boolean(expanded[node.id]);
        return (
          <div key={node.id} role="treeitem" aria-selected={selectedId === node.id} aria-expanded={hasChildren ? isOpen : undefined}>
            <button
              type="button"
              className={unstyled ? '' : `r-ui-tree-node ${selectedId === node.id ? 'is-selected' : ''}`}
              onClick={() => { if (hasChildren) toggle(node.id); onSelect(node.id); }}
              onKeyDown={(e) => onNodeKeyDown(e, node)}
            >
              <span>{hasChildren ? <RUiIcon name={isOpen ? 'chevron-down' : 'chevron-right'} size={12} /> : <RUiIcon name="dot" size={8} />}</span>
              <span>{node.label}</span>
              {node.badge && <span className={unstyled ? '' : 'r-ui-badge'} style={{ marginLeft: 'auto' }}>{node.badge}</span>}
            </button>
            {hasChildren && isOpen && node.children && <div role="group" className={unstyled ? '' : 'r-ui-tree-children'}>{renderNodes(node.children)}</div>}
          </div>
        );
      })}
    </div>
  );
  return <div ref={rootRef} className={className}>{renderNodes(nodes)}</div>;
}

export function Spinner({ size = 16, label = 'Loading...', unstyled = false }: { size?: number; label?: string; unstyled?: boolean }) {
  return <span role="status" aria-label={label} className={unstyled ? '' : 'r-ui-spinner'} style={{ width: size, height: size }} />;
}

export function ProgressBar({ value, max = 100, label, unstyled = false }: { value: number; max?: number; label?: string; unstyled?: boolean }) {
  const pct = Math.min(100, Math.max(0, Math.round((value / Math.max(1, max)) * 100)));
  const labelId = useId().replace(/:/g, '');
  return (
    <div className={unstyled ? '' : 'r-ui-field-group'}>
      {label && <div className={unstyled ? '' : 'r-ui-field-label'}><span id={labelId}>{label}</span><span className={unstyled ? '' : 'r-ui-mono'}>{pct}%</span></div>}
      <div role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-labelledby={label ? labelId : undefined} aria-label={label ? undefined : `Progress: ${pct}%`} className={unstyled ? '' : 'r-ui-progress-track'}>
        <div className={unstyled ? '' : 'r-ui-progress-fill'} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export function EmptyState({ title, description, action, unstyled = false }: { title: string; description?: string; action?: React.ReactNode; unstyled?: boolean }) {
  return (
    <div className={unstyled ? '' : 'r-ui-empty-state'}>
      <div className={unstyled ? '' : 'r-ui-empty-state__title'}>{title}</div>
      {description && <div className={unstyled ? '' : 'r-ui-empty-state__desc'}>{description}</div>}
      {action}
    </div>
  );
}

export function Skeleton({ width = '100%', height = 16, unstyled = false }: { width?: string | number; height?: string | number; unstyled?: boolean }) {
  return <div aria-hidden="true" className={unstyled ? '' : 'r-ui-skeleton'} style={{ width, height }} />;
}

export function Breadcrumb({ items, unstyled = false }: { items: RUiBreadcrumbItem[]; unstyled?: boolean }) {
  return (
    <nav aria-label="Breadcrumb" className={unstyled ? '' : 'r-ui-breadcrumbs'}>
      {items.map((item, idx) => (
        <React.Fragment key={item.id}>
          {idx > 0 && <span className={unstyled ? '' : 'r-ui-breadcrumb-separator'}>/</span>}
          <span className={unstyled ? '' : `r-ui-breadcrumb-item ${idx === items.length - 1 ? 'is-current' : ''}`}>
            {item.href ? <a href={item.href}>{item.label}</a> : <button type="button" onClick={item.onClick} style={{ background: 'none', border: 'none', color: 'inherit', font: 'inherit', cursor: item.onClick ? 'pointer' : 'default' }}>{item.label}</button>}
          </span>
        </React.Fragment>
      ))}
    </nav>
  );
}

export function SegmentedControl({ options, value, onChange, unstyled = false }: { options: RUiSelectOption[]; value: string; onChange: (val: string) => void; unstyled?: boolean }) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const focusRelative = (delta: number) => {
    const enabled = options.filter((option) => !option.disabled);
    if (!enabled.length) return;
    const current = Math.max(0, enabled.findIndex((option) => option.value === value));
    const next = enabled[(current + delta + enabled.length) % enabled.length];
    onChange(next.value);
    buttonRefs.current[options.findIndex((option) => option.value === next.value)]?.focus();
  };

  return (
    <div
      role="tablist"
      className={unstyled ? '' : 'r-ui-segmented-control'}
      onKeyDown={(event) => {
        if (event.key === 'ArrowRight') {
          event.preventDefault();
          focusRelative(1);
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault();
          focusRelative(-1);
        }
      }}
    >
      {options.map((opt, index) => (
        <button
          key={opt.value}
          ref={(node) => {
            buttonRefs.current[index] = node;
          }}
          type="button"
          role="tab"
          aria-selected={opt.value === value}
          tabIndex={opt.value === value ? 0 : -1}
          disabled={opt.disabled}
          onClick={() => onChange(opt.value)}
          className={unstyled ? '' : `r-ui-segmented-btn ${opt.value === value ? 'is-active' : ''}`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function FadeRail({ children, unstyled = false }: { children: React.ReactNode; unstyled?: boolean }) {
  const trackRef = useRef<HTMLDivElement>(null);
  return (
    <div className={unstyled ? '' : 'r-ui-fade-rail'}>
      <button type="button" aria-label="Scroll left" className={unstyled ? '' : 'r-ui-fade-rail__btn r-ui-fade-rail__btn--prev'} onClick={() => trackRef.current?.scrollBy({ left: -140, behavior: 'smooth' })}><RUiIcon name="chevron-left" size={16} /></button>
      <div ref={trackRef} className={unstyled ? '' : 'r-ui-fade-rail__track'}>{children}</div>
      <button type="button" aria-label="Scroll right" className={unstyled ? '' : 'r-ui-fade-rail__btn r-ui-fade-rail__btn--next'} onClick={() => trackRef.current?.scrollBy({ left: 140, behavior: 'smooth' })}><RUiIcon name="chevron-right" size={16} /></button>
    </div>
  );
}

export function DataTable<T extends { id: string }>({ columns, rows, sortKey, sortAsc = true, onSort, emptyState, unstyled = false }: { columns: RUiTableColumn<T>[]; rows: T[]; sortKey?: string; sortAsc?: boolean; onSort?: (key: string) => void; emptyState?: React.ReactNode; unstyled?: boolean; }) {
  return (
    <div className={unstyled ? '' : 'r-ui-table-container'}>
      <table className={unstyled ? '' : 'r-ui-table'}>
        <thead>
          <tr>{columns.map((col) => (
            <th
              key={col.key}
              aria-sort={col.sortable ? (sortKey === col.key ? (sortAsc ? 'ascending' : 'descending') : 'none') : undefined}
              className={unstyled ? '' : col.sortable ? 'is-sortable' : ''}
            >
              {col.sortable ? (
                <button
                  type="button"
                  className={unstyled ? '' : 'r-ui-table-sort'}
                  onClick={() => onSort?.(col.key)}
                >
                  <span>{col.header}</span>
                  {sortKey === col.key && (
                    <span aria-hidden="true">{sortAsc ? <RUiIcon name="arrow-up" size={12} /> : <RUiIcon name="arrow-down" size={12} />}</span>
                  )}
                </button>
              ) : (
                <span>{col.header}</span>
              )}
            </th>
          ))}</tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr><td colSpan={columns.length}>{emptyState || <EmptyState title="No records found" />}</td></tr>
          ) : (
            rows.map((row) => (
              <tr key={row.id}>
                {columns.map((col) => (<td key={col.key} className={unstyled ? '' : col.numeric ? 'is-number' : ''}>{col.render ? col.render(row) : String((row as Record<string, unknown>)[col.key] ?? '')}</td>))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

export function Pagination({ page, totalPages, onPageChange, summary, unstyled = false }: { page: number; totalPages: number; onPageChange: (next: number) => void; summary?: string; unstyled?: boolean; }) {
  return (
    <div className={unstyled ? '' : 'r-ui-pagination'}>
      <span>{summary || `Page ${page} of ${totalPages}`}</span>
      <div className={unstyled ? '' : 'r-ui-pagination-pages'}>
        <button type="button" disabled={page <= 1} className={unstyled ? '' : 'r-ui-page-btn'} onClick={() => onPageChange(page - 1)}>Prev</button>
        <button type="button" disabled={page >= totalPages} className={unstyled ? '' : 'r-ui-page-btn'} onClick={() => onPageChange(page + 1)}>Next</button>
      </div>
    </div>
  );
}

/* ==========================================================================
   EXTENDED COMPONENT SUITE (v4.7.7)
   Identity, navigation, telemetry, and inspection primitives. Every component
   keeps the unstyled escape hatch and the 6-state contract from Law 25.
   ========================================================================== */

export type RUiBadgeIntent = 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'error';

export function Badge({
  children,
  intent = 'neutral',
  pulse = false,
  unstyled = false,
  className = '',
}: {
  children: React.ReactNode;
  intent?: RUiBadgeIntent;
  pulse?: boolean;
  unstyled?: boolean;
  className?: string;
}) {
  return (
    <span className={unstyled ? className : `r-ui-badge r-ui-badge--${intent} ${className}`}>
      {pulse && <span className={unstyled ? '' : 'r-ui-badge-dot'} aria-hidden="true" />}
      {children}
    </span>
  );
}

export type RUiAvatarStatus = 'online' | 'away' | 'busy' | 'offline';

const rUiInitials = (name: string) =>
  name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('');

export function Avatar({
  name,
  src,
  size = 32,
  status,
  unstyled = false,
  className = '',
}: {
  name: string;
  src?: string;
  size?: number;
  status?: RUiAvatarStatus;
  unstyled?: boolean;
  className?: string;
}) {
  const label = status ? `${name}, ${status}` : name;
  return (
    <span
      className={unstyled ? className : `r-ui-avatar ${className}`}
      style={{ width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.38)) }}
      title={name}
      aria-label={label}
      role="img"
    >
      {src ? <img src={src} alt="" className={unstyled ? '' : 'r-ui-avatar__img'} /> : <span aria-hidden="true">{rUiInitials(name)}</span>}
      {status && <span className={unstyled ? '' : `r-ui-avatar__status r-ui-avatar__status--${status}`} aria-hidden="true" />}
    </span>
  );
}

export function AvatarGroup({
  people,
  max = 4,
  size = 28,
  unstyled = false,
  className = '',
}: {
  people: { name: string; src?: string; status?: RUiAvatarStatus }[];
  max?: number;
  size?: number;
  unstyled?: boolean;
  className?: string;
}) {
  const shown = people.slice(0, Math.max(1, max));
  const rest = people.length - shown.length;
  return (
    <span className={unstyled ? className : `r-ui-avatar-group ${className}`} role="group" aria-label={`${people.length} people`}>
      {shown.map((person, index) => (
        <Avatar key={`${person.name}-${index}`} name={person.name} src={person.src} status={person.status} size={size} unstyled={unstyled} />
      ))}
      {rest > 0 && (
        <span role="img" className={unstyled ? '' : 'r-ui-avatar__more'} style={{ width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.34)) }} aria-label={`${rest} more`}>
          +{rest}
        </span>
      )}
    </span>
  );
}

export interface RUiTabItem {
  id: string;
  label: React.ReactNode;
  badge?: React.ReactNode;
  disabled?: boolean;
}

export function Tabs({
  items,
  value,
  onChange,
  variant = 'line',
  idBase = 'r-ui-tab',
  ariaLabel = 'Tabs',
  unstyled = false,
  className = '',
}: {
  items: RUiTabItem[];
  value: string;
  onChange: (id: string) => void;
  variant?: 'line' | 'pill';
  idBase?: string;
  ariaLabel?: string;
  unstyled?: boolean;
  className?: string;
}) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const focusRelative = (delta: number) => {
    const enabled = items.filter((item) => !item.disabled);
    if (enabled.length === 0) return;
    const current = Math.max(0, enabled.findIndex((item) => item.id === value));
    const next = enabled[(current + delta + enabled.length) % enabled.length];
    onChange(next.id);
    buttonRefs.current[items.findIndex((item) => item.id === next.id)]?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={unstyled ? className : `r-ui-tabs r-ui-tabs--${variant} ${className}`}
      onKeyDown={(event) => {
        if (event.key === 'ArrowRight') {
          event.preventDefault();
          focusRelative(1);
        }
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          focusRelative(-1);
        }
      }}
    >
      {items.map((item, index) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            ref={(node) => {
              buttonRefs.current[index] = node;
            }}
            type="button"
            role="tab"
            id={`${idBase}-${item.id}`}
            aria-selected={selected}
            aria-controls={`${idBase}-panel-${item.id}`}
            tabIndex={selected ? 0 : -1}
            disabled={item.disabled}
            onClick={() => onChange(item.id)}
            className={unstyled ? '' : `r-ui-tab ${selected ? 'is-active' : ''}`}
          >
            <span>{item.label}</span>
            {item.badge != null && <span className={unstyled ? '' : 'r-ui-tab__badge'}>{item.badge}</span>}
          </button>
        );
      })}
    </div>
  );
}

export interface RUiAccordionItem {
  id: string;
  title: React.ReactNode;
  content: React.ReactNode;
  disabled?: boolean;
}

export function Accordion({
  items,
  allowMultiple = false,
  defaultOpenIds = [],
  unstyled = false,
  className = '',
}: {
  items: RUiAccordionItem[];
  allowMultiple?: boolean;
  defaultOpenIds?: string[];
  unstyled?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState<Record<string, boolean>>(() =>
    defaultOpenIds.reduce<Record<string, boolean>>((acc, id) => ({ ...acc, [id]: true }), {}),
  );

  const toggle = (id: string) => {
    setOpen((previous) => {
      if (allowMultiple) return { ...previous, [id]: !previous[id] };
      return previous[id] ? {} : { [id]: true };
    });
  };

  return (
    <div className={unstyled ? className : `r-ui-accordion ${className}`}>
      {items.map((item) => {
        const expanded = Boolean(open[item.id]);
        const panelId = `r-ui-accordion-panel-${item.id}`;
        return (
          <div key={item.id} className={unstyled ? '' : `r-ui-accordion__item ${expanded ? 'is-open' : ''}`}>
            <h3 className={unstyled ? '' : 'r-ui-accordion__heading'}>
              <button
                type="button"
                aria-expanded={expanded}
                aria-controls={panelId}
                disabled={item.disabled}
                onClick={() => toggle(item.id)}
                className={unstyled ? '' : 'r-ui-accordion__trigger'}
              >
                <span>{item.title}</span>
                <span className={unstyled ? '' : 'r-ui-accordion__chevron'} aria-hidden="true"><RUiIcon name="chevron-down" size={14} /></span>
              </button>
            </h3>
            {expanded && (
              <div id={panelId} role="region" className={unstyled ? '' : 'r-ui-accordion__panel'}>
                {item.content}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function StatCard({
  label,
  value,
  delta,
  deltaSuffix = '%',
  hint,
  unstyled = false,
  className = '',
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  delta?: number;
  deltaSuffix?: string;
  hint?: React.ReactNode;
  unstyled?: boolean;
  className?: string;
}) {
  const positive = typeof delta === 'number' && delta > 0;
  const negative = typeof delta === 'number' && delta < 0;
  return (
    <div className={unstyled ? className : `r-ui-stat-card ${className}`}>
      <div className={unstyled ? '' : 'r-ui-stat-card__label'}>{label}</div>
      <div className={unstyled ? '' : 'r-ui-stat-card__value'}>{value}</div>
      {(delta !== undefined || hint) && (
        <div className={unstyled ? '' : 'r-ui-stat-card__meta'}>
          {delta !== undefined && (
            <span className={unstyled ? '' : `r-ui-stat-card__delta ${positive ? 'is-positive' : ''} ${negative ? 'is-negative' : ''}`}>
              {positive ? '+' : ''}
              {delta}
              {deltaSuffix}
            </span>
          )}
          {hint && <span className={unstyled ? '' : 'r-ui-stat-card__hint'}>{hint}</span>}
        </div>
      )}
    </div>
  );
}

export function Sparkline({
  data,
  width = 120,
  height = 32,
  tone = 'accent',
  label,
  unstyled = false,
  className = '',
}: {
  data: number[];
  width?: number;
  height?: number;
  tone?: 'accent' | 'success' | 'warning' | 'error';
  label?: string;
  unstyled?: boolean;
  className?: string;
}) {
  const values = data.length > 0 ? data : [0];
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const points = values
    .map((value, index) => {
      const x = values.length === 1 ? width / 2 : (index / (values.length - 1)) * width;
      const y = height - ((value - min) / range) * (height - 2) - 1;
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(' ');
  return (
    <svg
      role="img"
      aria-label={label ?? `Trend across ${values.length} points`}
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      preserveAspectRatio="none"
      className={unstyled ? className : `r-ui-sparkline r-ui-sparkline--${tone} ${className}`}
    >
      <polygon className={unstyled ? '' : 'r-ui-sparkline__area'} points={`0,${height} ${points} ${width},${height}`} />
      <polyline className={unstyled ? '' : 'r-ui-sparkline__line'} points={points} fill="none" />
    </svg>
  );
}

export interface RUiTimelineItem {
  id: string;
  title: React.ReactNode;
  description?: React.ReactNode;
  time?: string;
  intent?: 'default' | 'info' | 'success' | 'warning' | 'error';
}

export function Timeline({ items, unstyled = false, className = '' }: { items: RUiTimelineItem[]; unstyled?: boolean; className?: string }) {
  return (
    <ol className={unstyled ? className : `r-ui-timeline ${className}`}>
      {items.map((item, index) => (
        <li
          key={item.id}
          className={unstyled ? '' : `r-ui-timeline__item r-ui-timeline__item--${item.intent ?? 'default'} ${index === items.length - 1 ? 'is-last' : ''}`}
        >
          <span aria-hidden="true" className={unstyled ? '' : 'r-ui-timeline__dot'} />
          <div className={unstyled ? '' : 'r-ui-timeline__body'}>
            <div className={unstyled ? '' : 'r-ui-timeline__head'}>
              <span className={unstyled ? '' : 'r-ui-timeline__title'}>{item.title}</span>
              {item.time && <time className={unstyled ? '' : 'r-ui-timeline__time'}>{item.time}</time>}
            </div>
            {item.description && <div className={unstyled ? '' : 'r-ui-timeline__desc'}>{item.description}</div>}
          </div>
        </li>
      ))}
    </ol>
  );
}

export interface RUiStepItem {
  id: string;
  label: React.ReactNode;
  description?: React.ReactNode;
  disabled?: boolean;
}

export function Stepper({
  steps,
  current,
  orientation = 'horizontal',
  onStepClick,
  unstyled = false,
  className = '',
}: {
  steps: RUiStepItem[];
  current: string;
  orientation?: 'horizontal' | 'vertical';
  onStepClick?: (id: string) => void;
  unstyled?: boolean;
  className?: string;
}) {
  const currentIndex = Math.max(0, steps.findIndex((step) => step.id === current));
  return (
    <ol className={unstyled ? className : `r-ui-stepper r-ui-stepper--${orientation} ${className}`}>
      {steps.map((step, index) => {
        const state = index < currentIndex ? 'done' : index === currentIndex ? 'current' : 'upcoming';
        return (
          <li key={step.id} className={unstyled ? '' : `r-ui-step is-${state}`} aria-current={state === 'current' ? 'step' : undefined}>
            <button
              type="button"
              disabled={step.disabled || !onStepClick}
              onClick={() => onStepClick?.(step.id)}
              className={unstyled ? '' : 'r-ui-step__trigger'}
            >
              <span aria-hidden="true" className={unstyled ? '' : 'r-ui-step__index'}>{state === 'done' ? <RUiIcon name="check" size={12} strokeWidth={2} /> : index + 1}</span>
              <span className={unstyled ? '' : 'r-ui-step__label'}>{step.label}</span>
            </button>
            {step.description && <div className={unstyled ? '' : 'r-ui-step__desc'}>{step.description}</div>}
          </li>
        );
      })}
    </ol>
  );
}

export function Drawer({
  isOpen,
  onClose,
  title,
  side = 'right',
  width = 380,
  children,
  footer,
  unstyled = false,
  className = '',
}: {
  isOpen: boolean;
  onClose: () => void;
  title: React.ReactNode;
  side?: 'left' | 'right';
  width?: number;
  children: React.ReactNode;
  footer?: React.ReactNode;
  unstyled?: boolean;
  className?: string;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      previousFocusRef.current = document.activeElement as HTMLElement | null;
      wasOpenRef.current = true;
      closeRef.current?.focus();
    } else if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false;
      previousFocusRef.current?.focus();
    }
  }, [isOpen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!wasOpenRef.current) return;
      if (event.key === 'Escape') {
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusables = Array.from(
        drawerRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ) || [],
      ).filter((el) => el.getClientRects().length > 0);
      if (!focusables.length) {
        event.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  if (!isOpen) return null;

  return (
    <div className={unstyled ? 'fixed inset-0' : 'r-ui-overlay-backdrop'} onClick={onClose} role="presentation">
      <aside
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === 'string' ? title : 'Drawer'}
        onClick={(event) => event.stopPropagation()}
        className={unstyled ? className : `r-ui-drawer r-ui-drawer--${side} ${className}`}
        style={{ width }}
      >
        <header className={unstyled ? '' : 'r-ui-drawer__header'}>
          <h2 className={unstyled ? '' : 'r-ui-drawer__title'}>{title}</h2>
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Close drawer" className={unstyled ? '' : 'r-ui-drawer__close'}><RUiIcon name="x" size={14} /></button>
        </header>
        <div className={unstyled ? '' : 'r-ui-drawer__body'}>{children}</div>
        {footer && <footer className={unstyled ? '' : 'r-ui-drawer__footer'}>{footer}</footer>}
      </aside>
    </div>
  );
}

function JsonBranch({
  label,
  value,
  depth,
  initialDepth,
  unstyled,
}: {
  label: string;
  value: unknown;
  depth: number;
  initialDepth: number;
  unstyled: boolean;
}) {
  const [open, setOpen] = useState(depth < initialDepth);
  const isArray = Array.isArray(value);
  const entries: Array<[string, unknown]> = isArray
    ? (value as unknown[]).map((entry, index) => [String(index), entry])
    : value !== null && typeof value === 'object'
      ? Object.entries(value as Record<string, unknown>)
      : [];
  const isBranch = isArray || (value !== null && typeof value === 'object');
  const primitive = value === null ? 'null' : typeof value === 'string' ? `"${value}"` : String(value);
  const primitiveType = value === null ? 'null' : typeof value;

  return (
    <div className={unstyled ? '' : 'r-ui-json__node'}>
      <div className={unstyled ? '' : 'r-ui-json__row'}>
        {isBranch ? (
          <button type="button" onClick={() => setOpen((state) => !state)} aria-expanded={open} aria-label={`${open ? 'Collapse' : 'Expand'} ${label}`} className={unstyled ? '' : 'r-ui-json__toggle'}>
            {open ? <RUiIcon name="chevron-down" size={12} /> : <RUiIcon name="chevron-right" size={12} />}
          </button>
        ) : (
          <span className={unstyled ? '' : 'r-ui-json__toggle'} aria-hidden="true" />
        )}
        <span className={unstyled ? '' : 'r-ui-json__key'}>{label}</span>
        <span className={unstyled ? '' : 'r-ui-json__colon'}>:</span>
        {isBranch ? (
          <span className={unstyled ? '' : 'r-ui-json__brace'}>
            {isArray ? '[' : '{'}
            {!open ? ' … ' : ''}
            {isArray ? ']' : '}'}
            <span className={unstyled ? '' : 'r-ui-json__count'}>{entries.length}</span>
          </span>
        ) : (
          <span className={unstyled ? '' : `r-ui-json__value r-ui-json__value--${primitiveType}`}>{primitive}</span>
        )}
      </div>
      {isBranch && open && entries.length > 0 && (
        <div className={unstyled ? '' : 'r-ui-json__children'}>
          {entries.map(([key, entry]) => (
            <JsonBranch key={key} label={key} value={entry} depth={depth + 1} initialDepth={initialDepth} unstyled={unstyled} />
          ))}
        </div>
      )}
    </div>
  );
}

export function JsonViewer({
  value,
  rootLabel = 'root',
  initialDepth = 1,
  unstyled = false,
  className = '',
}: {
  value: unknown;
  rootLabel?: string;
  initialDepth?: number;
  unstyled?: boolean;
  className?: string;
}) {
  return (
    <div className={unstyled ? className : `r-ui-json ${className}`} role="group" aria-label="JSON inspector">
      <JsonBranch label={rootLabel} value={value} depth={0} initialDepth={initialDepth} unstyled={unstyled} />
    </div>
  );
}

/* ==========================================================================
   DATA VISUALIZATION & COMMAND SURFACE (v4.7.7)
   Dependency-free SVG charts plus the Pillar 7 command palette. Every mark
   consumes currentColor, so the 12 canvas themes and 12 accents carry through
   without a charting library or a single hardcoded colour.
   ========================================================================== */

export type RUiChartTone = 'accent' | 'success' | 'warning' | 'error' | 'muted';

export interface RUiChartSeries {
  label: string;
  values: number[];
  tone?: RUiChartTone;
}

const rUiChartRange = (values: number[]) => {
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  return { min, max: max === min ? min + 1 : max };
};

export function AreaChart({
  series,
  labels,
  width = 560,
  height = 180,
  showGrid = true,
  label,
  unstyled = false,
  className = '',
}: {
  series: RUiChartSeries[];
  labels?: string[];
  width?: number;
  height?: number;
  showGrid?: boolean;
  label?: string;
  unstyled?: boolean;
  className?: string;
}) {
  const flat = series.flatMap((entry) => entry.values);
  const { min, max } = rUiChartRange(flat);
  const computedLabel = label ?? `Area chart: ${series
    .map((entry) => {
      const last = entry.values[entry.values.length - 1] ?? 0;
      return `${entry.label} (min ${Math.min(...entry.values, last)}, max ${Math.max(...entry.values, last)}, latest ${last})`;
    })
    .join('; ')}`;
  const pad = 10;
  const innerHeight = Math.max(1, height - pad * 2);
  const point = (value: number, index: number, count: number): [number, number] => {
    const x = count === 1 ? width / 2 : (index / (count - 1)) * width;
    const y = pad + innerHeight - ((value - min) / (max - min)) * innerHeight;
    return [Number(x.toFixed(2)), Number(y.toFixed(2))];
  };

  return (
    <figure className={unstyled ? className : `r-ui-chart ${className}`}>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={computedLabel} preserveAspectRatio="none" className={unstyled ? '' : 'r-ui-chart__canvas'}>
        {showGrid &&
          [0, 0.25, 0.5, 0.75, 1].map((ratio) => (
            <line
              key={ratio}
              x1={0}
              x2={width}
              y1={pad + innerHeight * ratio}
              y2={pad + innerHeight * ratio}
              className={unstyled ? '' : 'r-ui-chart__grid'}
            />
          ))}
        {series.map((entry) => {
          const points = entry.values.map((value, index) => point(value, index, entry.values.length));
          const line = points.map((pair) => pair.join(',')).join(' ');
          return (
            <g key={entry.label} className={unstyled ? '' : `r-ui-chart__series r-ui-chart__series--${entry.tone ?? 'accent'}`}>
              <polygon points={`0,${height} ${line} ${width},${height}`} className={unstyled ? '' : 'r-ui-chart__area'} />
              <polyline points={line} fill="none" className={unstyled ? '' : 'r-ui-chart__line'} />
            </g>
          );
        })}
      </svg>
      {labels && labels.length > 0 && (
        <figcaption className={unstyled ? '' : 'r-ui-chart__axis'}>
          {labels.map((tick) => (
            <span key={tick}>{tick}</span>
          ))}
        </figcaption>
      )}
      {series.length > 1 && (
        <ul className={unstyled ? '' : 'r-ui-chart__legend'}>
          {series.map((entry) => (
            <li key={entry.label}>
              <span aria-hidden="true" className={unstyled ? '' : `r-ui-chart__swatch r-ui-chart__swatch--${entry.tone ?? 'accent'}`} />
              {entry.label}
            </li>
          ))}
        </ul>
      )}
    </figure>
  );
}

export function BarChart({
  bars,
  width = 560,
  height = 180,
  label,
  tone = 'accent',
  unstyled = false,
  className = '',
}: {
  bars: { label: string; value: number; tone?: RUiChartTone }[];
  width?: number;
  height?: number;
  label?: string;
  tone?: RUiChartTone;
  unstyled?: boolean;
  className?: string;
}) {
  const max = Math.max(...bars.map((bar) => bar.value), 1);
  const gap = 8;
  const barWidth = bars.length > 0 ? Math.max(2, (width - gap * (bars.length - 1)) / bars.length) : width;

  const computedLabel = label ?? `Bar chart: ${bars.map((bar) => `${bar.label} ${bar.value}`).join('; ')}`;

  return (
    <figure className={unstyled ? className : `r-ui-chart ${className}`}>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={computedLabel} preserveAspectRatio="none" className={unstyled ? '' : 'r-ui-chart__canvas'}>
        {bars.map((bar, index) => {
          const barHeight = Math.max(1, (bar.value / max) * height);
          return (
            <rect
              key={bar.label}
              x={Number((index * (barWidth + gap)).toFixed(2))}
              y={Number((height - barHeight).toFixed(2))}
              width={Number(barWidth.toFixed(2))}
              height={Number(barHeight.toFixed(2))}
              rx={2}
              className={unstyled ? '' : `r-ui-chart__bar r-ui-chart__bar--${bar.tone ?? tone}`}
            />
          );
        })}
      </svg>
      <figcaption className={unstyled ? '' : 'r-ui-chart__axis'}>
        {bars.map((bar) => (
          <span key={bar.label}>{bar.label}</span>
        ))}
      </figcaption>
    </figure>
  );
}

export function DonutChart({
  segments,
  size = 168,
  thickness = 16,
  label,
  centerValue,
  centerLabel,
  unstyled = false,
  className = '',
}: {
  segments: { label: string; value: number; tone?: RUiChartTone }[];
  size?: number;
  thickness?: number;
  label?: string;
  centerValue?: React.ReactNode;
  centerLabel?: React.ReactNode;
  unstyled?: boolean;
  className?: string;
}) {
  const total = segments.reduce((sum, segment) => sum + Math.max(0, segment.value), 0) || 1;
  const radius = (size - thickness) / 2;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;

  const computedLabel = label ?? `Donut chart: ${segments
    .map((segment) => `${segment.label} ${Math.round((Math.max(0, segment.value) / total) * 100)}%`)
    .join('; ')}`;

  return (
    <figure className={unstyled ? className : `r-ui-chart ${className}`}>
      <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size} role="img" aria-label={computedLabel}>
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" strokeWidth={thickness} className={unstyled ? '' : 'r-ui-chart__track'} />
        {segments.map((segment) => {
          const length = (Math.max(0, segment.value) / total) * circumference;
          const dash = `${length} ${circumference - length}`;
          const element = (
            <circle
              key={segment.label}
              cx={size / 2}
              cy={size / 2}
              r={radius}
              fill="none"
              strokeWidth={thickness}
              strokeDasharray={dash}
              strokeDashoffset={-offset}
              transform={`rotate(-90 ${size / 2} ${size / 2})`}
              className={unstyled ? '' : `r-ui-chart__segment r-ui-chart__segment--${segment.tone ?? 'accent'}`}
            />
          );
          offset += length;
          return element;
        })}
        {(centerValue || centerLabel) && (
          <g className={unstyled ? '' : 'r-ui-chart__center'}>
            {centerValue && (
              <text x="50%" y="48%" textAnchor="middle" className={unstyled ? '' : 'r-ui-chart__center-value'}>
                {centerValue}
              </text>
            )}
            {centerLabel && (
              <text x="50%" y="62%" textAnchor="middle" className={unstyled ? '' : 'r-ui-chart__center-label'}>
                {centerLabel}
              </text>
            )}
          </g>
        )}
      </svg>
      <ul className={unstyled ? '' : 'r-ui-chart__legend'}>
        {segments.map((segment) => (
          <li key={segment.label}>
            <span aria-hidden="true" className={unstyled ? '' : `r-ui-chart__swatch r-ui-chart__swatch--${segment.tone ?? 'accent'}`} />
            {segment.label}
          </li>
        ))}
      </ul>
    </figure>
  );
}

export function Gauge({
  value,
  max = 100,
  size = 160,
  thickness = 14,
  label,
  tone = 'accent',
  unstyled = false,
  className = '',
}: {
  value: number;
  max?: number;
  size?: number;
  thickness?: number;
  label?: string;
  tone?: RUiChartTone;
  unstyled?: boolean;
  className?: string;
}) {
  const safeMax = max > 0 ? max : 100;
  const ratio = Math.min(1, Math.max(0, value / safeMax));
  const radius = (size - thickness) / 2;
  const centerX = size / 2;
  const centerY = size / 2 + radius / 4;
  const arc = Math.PI * radius;
  const path = `M ${centerX - radius} ${centerY} A ${radius} ${radius} 0 0 1 ${centerX + radius} ${centerY}`;

  return (
    <figure className={unstyled ? className : `r-ui-chart ${className}`}>
      <svg viewBox={`0 0 ${size} ${size / 2 + thickness}`} width={size} height={size / 2 + thickness} role="img" aria-label={label ?? `Gauge at ${Math.round(ratio * 100)} percent`}>
        <path d={path} fill="none" strokeWidth={thickness} strokeLinecap="round" className={unstyled ? '' : 'r-ui-chart__track'} />
        <path
          d={path}
          fill="none"
          strokeWidth={thickness}
          strokeLinecap="round"
          strokeDasharray={`${(arc * ratio).toFixed(2)} ${arc.toFixed(2)}`}
          className={unstyled ? '' : `r-ui-chart__gauge r-ui-chart__gauge--${tone}`}
        />
      </svg>
      <figcaption className={unstyled ? '' : 'r-ui-chart__gauge-caption'}>
        <span className={unstyled ? '' : 'r-ui-chart__gauge-value'}>{Math.round(ratio * 100)}%</span>
        {label && <span className={unstyled ? '' : 'r-ui-chart__gauge-label'}>{label}</span>}
      </figcaption>
    </figure>
  );
}

export interface RUiCommandItem {
  id: string;
  label: string;
  description?: string;
  group?: string;
  shortcut?: string;
  disabled?: boolean;
  onSelect: () => void;
}

export function CommandPalette({
  isOpen,
  onClose,
  items,
  placeholder = 'Search commands...',
  emptyLabel = 'No commands found',
  unstyled = false,
  className = '',
}: {
  isOpen: boolean;
  onClose: () => void;
  items: RUiCommandItem[];
  placeholder?: string;
  emptyLabel?: string;
  unstyled?: boolean;
  className?: string;
}) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true;
      previousFocusRef.current = document.activeElement as HTMLElement | null;
      setQuery('');
      setActiveIndex(0);
      inputRef.current?.focus();
    } else if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false;
      previousFocusRef.current?.focus();
    }
  }, [isOpen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && wasOpenRef.current) onCloseRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  if (!isOpen) return null;

  const needle = query.trim().toLowerCase();
  const filtered = items.filter((item) =>
    `${item.label} ${item.description ?? ''} ${item.group ?? ''}`.toLowerCase().includes(needle),
  );

  const run = (item: RUiCommandItem) => {
    if (item.disabled) return;
    item.onSelect();
    onClose();
  };

  return (
    <div className={unstyled ? 'fixed inset-0' : 'r-ui-overlay-backdrop'} onClick={onClose} role="presentation">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onClick={(event) => event.stopPropagation()}
        className={unstyled ? className : `r-ui-command ${className}`}
      >
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="r-ui-command-list"
          aria-activedescendant={filtered[activeIndex] ? `r-ui-command-${filtered[activeIndex].id}` : undefined}
          value={query}
          placeholder={placeholder}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setActiveIndex((index) => Math.min(filtered.length - 1, index + 1));
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault();
              setActiveIndex((index) => Math.max(0, index - 1));
            }
            if (event.key === 'Home') {
              event.preventDefault();
              setActiveIndex(0);
            }
            if (event.key === 'End') {
              event.preventDefault();
              setActiveIndex(Math.max(0, filtered.length - 1));
            }
            if (event.key === 'Enter' && filtered[activeIndex]) {
              event.preventDefault();
              run(filtered[activeIndex]);
            }
          }}
          className={unstyled ? '' : 'r-ui-command__input'}
        />
        <div id="r-ui-command-list" role="listbox" aria-label="Commands" className={unstyled ? '' : 'r-ui-command__list'}>
          {filtered.map((item, index) => (
            <div
              key={item.id}
              id={`r-ui-command-${item.id}`}
              role="option"
              aria-selected={index === activeIndex}
              aria-disabled={item.disabled}
              onPointerEnter={() => setActiveIndex(index)}
              onClick={() => run(item)}
              className={unstyled ? '' : `r-ui-command__item ${item.disabled ? 'is-disabled' : ''}`}
            >
              <span className={unstyled ? '' : 'r-ui-command__label'}>{item.label}</span>
              {item.description && <span className={unstyled ? '' : 'r-ui-command__desc'}>{item.description}</span>}
              {item.group && <span className={unstyled ? '' : 'r-ui-command__group'}>{item.group}</span>}
              {item.shortcut && <span className={unstyled ? '' : 'r-ui-command__shortcut'}>{item.shortcut}</span>}
            </div>
          ))}
          {filtered.length === 0 && <div className={unstyled ? '' : 'r-ui-command__empty'}>{emptyLabel}</div>}
        </div>
      </div>
    </div>
  );
}



