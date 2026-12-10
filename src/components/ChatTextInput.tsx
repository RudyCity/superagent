/**
 * ChatTextInput - Custom terminal text input component for the chat interface.
 *
 * Fixes over ink-text-input v6:
 *  1. Backspace deletes the character BEFORE the cursor (standard behaviour).
 *  2. Delete (forward-delete) deletes the character AFTER the cursor — ink-text-input
 *     erroneously treated both keys identically (both deleted char before cursor).
 *  3. Ctrl+A / Home  → move cursor to start of line.
 *  4. Ctrl+E / End   → move cursor to end of line.
 *  5. Ctrl+K         → delete from cursor to end of line.
 *  6. Ctrl+U         → delete from cursor to start of line.
 *
 * Image attachment additions:
 *  7. Auto-detects image file paths pasted into the input and converts them to
 *     attachments via onAttachImage callback.
 *  8. Ctrl+W with empty input → removes the last attachment.
 *  9. Ctrl+V (paste) triggers clipboard image check via onPasteImage callback.
 *     Terminals deliver that press as raw ^V, as a kitty-protocol CSI-u
 *     sequence (ESC[118;5u), or as an empty bracketed paste; Alt+V is also
 *     accepted as a fallback. If the clipboard holds text instead of an
 *     image, onPasteImage may resolve to that text and it is inserted.
 * 10. Bracketed-paste (ESC[200~ … ESC[201~) is normalized: markers stripped,
 *     empty paste (clipboard holds an image) triggers onPasteImage, and a
 *     paste whose whole content is an image file path attaches directly.
 */

import React, { useState, useEffect, useRef, forwardRef, useImperativeHandle } from "react";
import { Text, useInput, useStdin, useStdout } from "ink";
import chalk from "chalk";
import type { ImageAttachment } from "../utils/imageUtils.js";
import { isImageFilePath } from "../utils/imageUtils.js";
import { getPasteSplit } from "../utils/text.js";
import { logInput, logHang } from "../core/utils/unifiedLogger.js";

export interface ChatTextInputRef {
  setCursorOffset: (offset: number) => void;
}

type Props = {
  value: string;
  placeholder?: string;
  focus?: boolean;
  mask?: string;
  showCursor?: boolean;
  onChange: (value: string) => void;
  onSubmit?: (value: string) => void;
  /** Called when an image file path is detected in the input text */
  onAttachImage?: (filePath: string) => void;
  /**
   * Called when Ctrl+V is pressed — parent handles clipboard image detection.
   * May resolve to clipboard text, which is then inserted at the cursor when
   * the clipboard held no image (terminals that forward ^V instead of pasting).
   */
  onPasteImage?: () => string | void | Promise<string | null>;
  /** Called when Ctrl+W is pressed with empty input — remove last attachment */
  onRemoveLastAttachment?: () => void;
  /** Called when ESC is pressed in the main input (e.g. tunnel menu hook) */
  onEscapeKey?: () => void;
  /** Current attachments (used to decide whether Ctrl+W should remove) */
  attachmentCount?: number;
  /** Force immediate (non-debounced) parent state updates (e.g., active wizard) */
  immediate?: boolean;
  isPasted?: boolean;
  pastePrefixLength?: number;
  pasteSuffixLength?: number;
  onCursorOffsetChange?: (offset: number) => void;
};

function blinkInverse(text: string): string {
  return `\x1b[7m${text}\x1b[27m`;
}

export const ChatTextInput = forwardRef<ChatTextInputRef, Props>(function ChatTextInput({
  value: originalValue,
  placeholder = "",
  focus = true,
  mask,
  showCursor = true,
  onChange,
  onSubmit,
  onAttachImage,
  onPasteImage,
  onRemoveLastAttachment,
  onEscapeKey,
  attachmentCount = 0,
  immediate = false,
  isPasted = false,
  pastePrefixLength = 0,
  pasteSuffixLength = 0,
  onCursorOffsetChange,
}: Props, ref) {
  const [localValue, setLocalValue] = useState(originalValue || "");
  const [cursorOffset, setCursorOffset] = useState(
    (originalValue || "").length
  );

  useEffect(() => {
    onCursorOffsetChange?.(cursorOffset);
  }, [cursorOffset, onCursorOffsetChange]);

  useImperativeHandle(ref, () => ({
    setCursorOffset: (offset: number) => {
      setCursorOffset(offset);
    }
  }));

  const lastSentValueRef = useRef(originalValue || "");
  const debounceTimerRef = useRef<NodeJS.Timeout | null>(null);
  const prevFocusRef = useRef(focus);

  const debounceOnChange = (val: string, forceImmediate = false) => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }

    const shouldUpdateImmediately =
      forceImmediate ||
      immediate ||
      val === "" ||
      val.startsWith("/") ||
      val.startsWith("!") ||
      val.length - (lastSentValueRef.current || "").length > 5 ||
      val.includes("\n");

    if (shouldUpdateImmediately) {
      lastSentValueRef.current = val;
      onChange(val);
    } else {
      debounceTimerRef.current = setTimeout(() => {
        lastSentValueRef.current = val;
        onChange(val);
        debounceTimerRef.current = null;
      }, 30);
    }
  };

  const handleChange = (val: string, forceImmediate = false) => {
    setLocalValue(val);
    debounceOnChange(val, forceImmediate);
  };

  const { internal_eventEmitter } = useStdin();
  const lastRawKeyRef = useRef("");
  const { stdout } = useStdout();
  const inBracketedPasteRef = useRef(false);
  const bracketedPasteHadContentRef = useRef(false);
  const bracketedPasteBufferRef = useRef("");
  const bracketedPasteFlushedRef = useRef(false);
  const bracketedPasteStartedAtRef = useRef(0);
  const lastClipboardPasteTriggerAtRef = useRef(0);

  // Enable bracketed-paste mode while focused so terminals (Windows
  // Terminal / VS Code) wrap Ctrl+V pastes in ESC[200~ … ESC[201~ instead
  // of dropping the keypress. An empty bracketed paste is the signal that
  // the clipboard holds an image rather than text.
  useEffect(() => {
    if (!focus || !stdout) return;
    stdout.write("\x1b[?2004h");
    return () => {
      stdout.write("\x1b[?2004l");
    };
  }, [focus, stdout]);

  useEffect(() => {
    if (!internal_eventEmitter) return;
    const handleInput = (data: Buffer | string) => {
      lastRawKeyRef.current = data.toString();
    };
    internal_eventEmitter.on("input", handleInput);
    return () => {
      internal_eventEmitter.off("input", handleInput);
    };
  }, [internal_eventEmitter]);

  // Clean up debounce timer on unmount
  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  // Sync localValue with originalValue when it changes externally.
  // Keep cursorOffset within bounds and snap cursor to end when value changes externally or when gaining focus.
  useEffect(() => {
    const currentVal = originalValue || "";
    const len = currentVal.length;
    const gainedFocus = focus && !prevFocusRef.current;
    if (focus !== prevFocusRef.current) {
      logInput(`ChatTextInput focus changed: ${prevFocusRef.current} -> ${focus}`);
    }
    prevFocusRef.current = focus;

    if (currentVal !== lastSentValueRef.current) {
      setLocalValue(currentVal);
      lastSentValueRef.current = currentVal;
      if (focus && showCursor) {
        setCursorOffset(len);
      }
    } else {
      if (gainedFocus && showCursor) {
        setCursorOffset(localValue.length);
      } else if (focus && showCursor && cursorOffset > localValue.length) {
        setCursorOffset(localValue.length);
      }
    }
  }, [originalValue, focus, showCursor, localValue.length]);

  // Detect image file paths when value changes.
  // If the entire current input looks like an image path, convert it to attachment.
  useEffect(() => {
    if (!onAttachImage || !localValue.trim()) return;
    const trimmed = localValue.trim();
    if (isImageFilePath(trimmed)) {
      // Small delay to debounce rapid onChange calls
      const timer = setTimeout(() => {
        onAttachImage(trimmed);
        handleChange("", true); // Clear the input immediately
      }, 80);
      return () => clearTimeout(timer);
    }
  }, [localValue]); // eslint-disable-line react-hooks/exhaustive-deps

  // Build displayed value with cursor highlight.
  // Performance: for very long input, only render a window around cursor position
  // to avoid O(n) per-char ANSI processing on every keystroke.
  const value = mask ? mask.repeat(localValue.length) : localValue;
  let renderedValue = value;
  let renderedPlaceholder = placeholder ? chalk.grey(placeholder) : undefined;

  const { prefix, inserted, suffix } = getPasteSplit(localValue, pastePrefixLength, pasteSuffixLength);
  const isPasteActive = isPasted && inserted.length > 500;

  if (isPasteActive) {
    const lineCount = inserted.split("\n").length;
    const placeholderText = `[Pasted Text: ${inserted.length} chars, ${lineCount} lines] `;
    
    let renderedPrefix = "";
    let renderedSuffix = "";
    let renderedPlaceholderPart = chalk.yellow.bold(placeholderText);

    if (showCursor && focus) {
      if (cursorOffset <= prefix.length) {
        if (cursorOffset < prefix.length) {
          renderedPrefix = prefix.slice(0, cursorOffset) + blinkInverse(prefix[cursorOffset]) + prefix.slice(cursorOffset + 1);
        } else {
          renderedPrefix = prefix;
        }
        if (cursorOffset === prefix.length) {
          renderedPlaceholderPart = chalk.yellow.bold(blinkInverse(placeholderText[0]) + placeholderText.slice(1));
        }
        renderedSuffix = suffix;
      } else if (cursorOffset >= prefix.length + inserted.length) {
        renderedPrefix = prefix;
        const suffixCursor = cursorOffset - prefix.length - inserted.length;
        if (suffixCursor < suffix.length) {
          renderedSuffix = suffix.slice(0, suffixCursor) + blinkInverse(suffix[suffixCursor]) + suffix.slice(suffixCursor + 1);
        } else {
          renderedSuffix = suffix;
          if (suffixCursor === suffix.length) {
            renderedSuffix += blinkInverse(" ");
          }
        }
      } else {
        renderedPrefix = prefix;
        renderedPlaceholderPart = chalk.yellow.bold(placeholderText.slice(0, -1) + blinkInverse(placeholderText[placeholderText.length - 1]));
        renderedSuffix = suffix;
      }
    } else {
      renderedPrefix = prefix;
      renderedSuffix = suffix;
    }
    renderedValue = renderedPrefix + renderedPlaceholderPart + renderedSuffix + chalk.dim(" (Press Enter to send, Esc to clear)");
  } else if (showCursor && focus) {
    renderedPlaceholder =
      placeholder.length > 0
        ? blinkInverse(placeholder[0]) + chalk.grey(placeholder.slice(1))
        : blinkInverse(" ");

    const DISPLAY_WINDOW = 500; // max chars to render with per-char cursor blink
    if (value.length > DISPLAY_WINDOW * 2) {
      // Truncated display: show window around cursor
      const windowStart = Math.max(0, Math.min(cursorOffset - Math.floor(DISPLAY_WINDOW / 2), value.length - DISPLAY_WINDOW));
      const windowEnd = Math.min(value.length, windowStart + DISPLAY_WINDOW);
      const before = value.slice(0, windowStart);
      const visible = value.slice(windowStart, windowEnd);
      const after = value.slice(windowEnd);
      let result = "";
      if (before.length > 0) result += chalk.grey(`⋯${before.length}⋯`);
      const localCursor = cursorOffset - windowStart;
      if (localCursor < visible.length) {
        const charAtCursor = visible[localCursor];
        if (charAtCursor === "\n") {
          result += visible.slice(0, localCursor) + blinkInverse("↵") + "\n" + visible.slice(localCursor + 1);
        } else {
          result += visible.slice(0, localCursor) + blinkInverse(charAtCursor) + visible.slice(localCursor + 1);
        }
      } else {
        result += visible;
      }
      if (after.length > 0) result += chalk.grey(`⋯${after.length}⋯`);
      if (cursorOffset === value.length) {
        result += blinkInverse(" ");
      }
      renderedValue = result;
    } else {
      if (value.length > 0) {
        if (cursorOffset < value.length) {
          const charAtCursor = value[cursorOffset];
          if (charAtCursor === "\n") {
            renderedValue = value.slice(0, cursorOffset) + blinkInverse("↵") + "\n" + value.slice(cursorOffset + 1);
          } else {
            renderedValue = value.slice(0, cursorOffset) + blinkInverse(charAtCursor) + value.slice(cursorOffset + 1);
          }
        } else {
          renderedValue = value;
          if (cursorOffset === value.length) {
            renderedValue += blinkInverse(" ");
          }
        }
      } else {
        renderedValue = blinkInverse(" ");
      }
    }
  }

  useInput(
    (input, key) => {
      const keyStart = performance.now();
      const checkKeyLatency = (action: string) => {
        const durationMs = performance.now() - keyStart;
        if (durationMs > 30) {
          logHang("ChatTextInput slow keystroke handling", {
            action,
            durationMs: Number(durationMs.toFixed(2)),
            key: input || (key.return ? "enter" : key.backspace ? "backspace" : key.escape ? "escape" : "nav"),
            inputLength: localValue.length,
            cursorOffset
          });
        }
      };

      // ── Clipboard paste trigger (Ctrl+V in every delivery form) ───────────
      // Throttled so key repeat and terminals that deliver both ^V and an
      // empty bracketed paste for one press cannot attach the image twice.
      // The parent may resolve to clipboard text when no image is present;
      // that text is inserted at the cursor like a normal paste.
      const triggerClipboardPaste = (action: string) => {
        const now = Date.now();
        if (now - lastClipboardPasteTriggerAtRef.current < 600) return;
        lastClipboardPasteTriggerAtRef.current = now;
        const insertPastedText = (text: string) => {
          const sanitized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
          const nextValue =
            localValue.slice(0, cursorOffset) + sanitized + localValue.slice(cursorOffset);
          setCursorOffset(cursorOffset + sanitized.length);
          handleChange(nextValue);
        };
        const result = onPasteImage?.();
        if (typeof result === "string" && result.length > 0) {
          insertPastedText(result);
        } else if (result && typeof (result as Promise<string | null>).then === "function") {
          (result as Promise<string | null>)
            .then((text) => {
              if (typeof text !== "string" || text.length === 0) return;
              insertPastedText(text);
            })
            .catch(() => {});
        }
        checkKeyLatency(action);
      };

      // Kitty-protocol terminals send Ctrl+V as ESC[118;5u (Ink forwards it as
      // the literal text "[118;5u"). Intercept before it can be inserted.
      if (
        input &&
        (/^(?:\x1b)?\[118;\d+u$/.test(input) || /^\x1b\[118;\d+u$/.test(lastRawKeyRef.current))
      ) {
        triggerClipboardPaste("csiu_ctrl_v_paste_image");
        return;
      }

      // ── Bracketed-paste normalization ─────────────────────────────────────
      // Terminals wrap Ctrl+V pastes in ESC[200~ … ESC[201~. Ink does not
      // recognize the markers: the chunk arrives as "[200~<text>\x1b[201~"
      // (leading ESC stripped) or with full ESC sequences, possibly split
      // across chunks. Strip markers and feed cleaned text to the normal
      // insertion path below. An empty paste means the clipboard holds an
      // image (no text), so trigger the clipboard-image check instead.
      // Short pastes are buffered until the end marker so a paste whose whole
      // content is an image file path attaches instead of inserting the path
      // (copying a file in Explorer pastes its path). Long pastes flush and
      // stream like before.
      if (input) {
        const hasPasteStart = /(?:\x1b)?\[200~/.test(input);
        const hasPasteEnd = /(?:\x1b)?\[201~/.test(input);
        if (hasPasteStart || hasPasteEnd || inBracketedPasteRef.current) {
          if (hasPasteStart) {
            inBracketedPasteRef.current = true;
            bracketedPasteHadContentRef.current = false;
            bracketedPasteBufferRef.current = "";
            bracketedPasteFlushedRef.current = false;
            bracketedPasteStartedAtRef.current = Date.now();
          }
          const cleanedInput = input
            .replace(/(?:\x1b)?\[200~/g, "")
            .replace(/(?:\x1b)?\[201~/g, "");
          if (cleanedInput.length > 0) {
            bracketedPasteHadContentRef.current = true;
          }
          const pasteAbandoned =
            !hasPasteEnd &&
            !hasPasteStart &&
            !bracketedPasteFlushedRef.current &&
            bracketedPasteBufferRef.current.length > 0 &&
            Date.now() - bracketedPasteStartedAtRef.current > 2000;
          if (pasteAbandoned) {
            // End marker never arrived: flush the buffer plus this chunk as
            // normal input instead of swallowing further typing.
            inBracketedPasteRef.current = false;
            input = bracketedPasteBufferRef.current + cleanedInput;
            bracketedPasteBufferRef.current = "";
            bracketedPasteFlushedRef.current = false;
          } else if (!bracketedPasteFlushedRef.current) {
            bracketedPasteBufferRef.current += cleanedInput;
            if (hasPasteEnd) {
              inBracketedPasteRef.current = false;
              const buffered = bracketedPasteBufferRef.current;
              bracketedPasteBufferRef.current = "";
              bracketedPasteFlushedRef.current = false;
              if (buffered.length === 0 && !bracketedPasteHadContentRef.current) {
                triggerClipboardPaste("bracketed_paste_image");
                return;
              }
              const trimmed = buffered.trim();
              if (onAttachImage && isImageFilePath(trimmed)) {
                onAttachImage(trimmed);
                checkKeyLatency("bracketed_paste_image_path");
                return;
              }
              if (buffered.length === 0) {
                return;
              }
              input = buffered;
            } else if (bracketedPasteBufferRef.current.length > 1000) {
              bracketedPasteFlushedRef.current = true;
              input = bracketedPasteBufferRef.current;
              bracketedPasteBufferRef.current = "";
            } else {
              return;
            }
          } else {
            if (hasPasteEnd) {
              inBracketedPasteRef.current = false;
            }
            if (cleanedInput.length === 0) {
              return;
            }
            input = cleanedInput;
          }
        }
      }

      const isInternalCtrl = key.ctrl && (
        input === "v" ||
        input === "w" ||
        input === "a" ||
        input === "e" ||
        input === "k" ||
        input === "u"
      );

      // Let parent handle these keys — do not consume them here.
      if (
        key.upArrow ||
        key.downArrow ||
        (key.ctrl && !isInternalCtrl) ||
        key.tab ||
        (key.shift && key.tab)
      ) {
        if (debounceTimerRef.current) {
          clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
          lastSentValueRef.current = localValue;
          onChange(localValue);
        }
        return;
      }

      // ── ESC: discard pending debounce before it can restore a cleared draft.
      // The parent hook owns wizard navigation and agent interruption.
      if (key.escape || input === "\x1b") {
        if (debounceTimerRef.current) {
          clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        if (!immediate) {
          // Parent value can already be empty while local edits are pending.
          // Reset both states synchronously so ESC still clears that draft.
          lastSentValueRef.current = "";
          setLocalValue("");
          setCursorOffset(0);
          onChange("");
        }
        onEscapeKey?.();
        checkKeyLatency("escape_pressed");
        return;
      }

      // ── Strip SGR mouse escape sequences that leak from terminal clicks ──
      if (input && (input.startsWith("[<") || input.startsWith("\x1b[<") || input.startsWith("\u001b[<"))) {
        return;
      }

      if (key.return) {
        logInput("ChatTextInput Enter pressed", {
          length: localValue.length,
          preview: localValue.slice(0, 80)
        });
        if (debounceTimerRef.current) {
          clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        lastSentValueRef.current = localValue;
        onChange(localValue);
        onSubmit?.(localValue);
        checkKeyLatency("return_submitted");
        return;
      }

      // ── Ctrl+V / Alt+V — trigger clipboard image detection ─────────────────
      // Raw ^V reaches the app only on terminals that forward the keypress
      // instead of pasting; bracketed-paste and CSI-u forms are handled above.
      // Alt+V is the fallback for terminals that swallow Ctrl+V entirely
      // (it previously typed a stray "v").
      if ((key.ctrl && input === "v") || (key.meta && input === "v")) {
        triggerClipboardPaste("ctrl_v_paste_image");
        return;
      }

      // ── Ctrl+W — remove last attachment when input is empty ─────────────────
      if (key.ctrl && input === "w") {
        if (localValue === "" && attachmentCount > 0) {
          onRemoveLastAttachment?.();
          return;
        }
        // Otherwise fall through to default Ctrl+W word-delete (handled below)
        if (localValue !== "") {
          // Delete word before cursor
          let pos = cursorOffset;
          while (pos > 0 && localValue[pos - 1] === " ") pos--;
          while (pos > 0 && localValue[pos - 1] !== " ") pos--;
          const nextValue =
            localValue.slice(0, pos) + localValue.slice(cursorOffset);
          setCursorOffset(pos);
          if (nextValue !== localValue) handleChange(nextValue);
          return;
        }
        return;
      }

      let nextCursorOffset = cursorOffset;
      let nextValue = localValue;

      const isBackspace =
        key.backspace ||
        (key.delete &&
          (/^[\x7f]+$/.test(lastRawKeyRef.current) ||
            /^(\x1b\x7f)+$/.test(lastRawKeyRef.current) ||
            /^\x08+$/.test(lastRawKeyRef.current)));
      const isDelete = key.delete && !isBackspace;

      const pasteStart = pastePrefixLength;
      const pasteEnd = pastePrefixLength + inserted.length;

      if (key.leftArrow) {
        if (showCursor) {
          if (isPasteActive && cursorOffset === pasteEnd) {
            nextCursorOffset = pasteStart;
          } else if (isPasteActive && cursorOffset > pasteStart && cursorOffset < pasteEnd) {
            nextCursorOffset = pasteStart;
          } else {
            nextCursorOffset = Math.max(0, cursorOffset - 1);
          }
        }
      } else if (key.rightArrow) {
        if (showCursor) {
          if (isPasteActive && cursorOffset === pasteStart) {
            nextCursorOffset = pasteEnd;
          } else if (isPasteActive && cursorOffset > pasteStart && cursorOffset < pasteEnd) {
            nextCursorOffset = pasteEnd;
          } else {
            nextCursorOffset = Math.min(localValue.length, cursorOffset + 1);
          }
        }
      } else if (isBackspace) {
        // ── Backspace: delete character BEFORE cursor ──────────────────────
        if (cursorOffset > 0) {
          nextValue =
            localValue.slice(0, cursorOffset - 1) +
            localValue.slice(cursorOffset);
          nextCursorOffset = cursorOffset - 1;
        }
      } else if (isDelete) {
        // ── Delete (forward): delete character AFTER cursor ────────────────
        if (cursorOffset < localValue.length) {
          nextValue =
            localValue.slice(0, cursorOffset) +
            localValue.slice(cursorOffset + 1);
          // cursor stays in place
        }
      } else if (key.ctrl && input === "a") {
        // Ctrl+A — move to start
        nextCursorOffset = 0;
      } else if (key.ctrl && input === "e") {
        // Ctrl+E — move to end
        nextCursorOffset = localValue.length;
      } else if (
        /^\x1b(?:\[H|OH)$/.test(lastRawKeyRef.current)
      ) {
        // Home key (raw escape seq) — move to start
        nextCursorOffset = 0;
      } else if (
        /^\x1b(?:\[F|OF)$/.test(lastRawKeyRef.current)
      ) {
        // End key (raw escape seq) — move to end
        nextCursorOffset = localValue.length;
      } else if (key.ctrl && input === "k") {
        // Ctrl+K — delete to end of line
        nextValue = localValue.slice(0, cursorOffset);
      } else if (key.ctrl && input === "u") {
        // Ctrl+U — delete to start of line
        nextValue = localValue.slice(cursorOffset);
        nextCursorOffset = 0;
      } else if (input) {
        // Git Bash may deliver combined \x7f bytes from held-down
        // backspace repeat. Ink's parseKeypress doesn't match them,
        // leaving raw bytes as input instead of setting key.delete.
        if (
          /^[\x7f\x08]+$/.test(input) ||
          /^(\x1b\x7f)+$/.test(input)
        ) {
          // Treat each control byte as one backspace deletion
          const deleteCount = [...input].filter(
            (c) => c === "\x7f" || c === "\x08"
          ).length;
          if (cursorOffset >= deleteCount) {
            nextValue =
              localValue.slice(0, cursorOffset - deleteCount) +
              localValue.slice(cursorOffset);
            nextCursorOffset = cursorOffset - deleteCount;
          } else {
            nextValue = localValue.slice(cursorOffset);
            nextCursorOffset = 0;
          }
        } else {
          // Regular character insertion at cursor position.
          // Normalize CRLF / CR from terminal paste to standard LF
          const sanitizedInput = input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
          nextValue =
            localValue.slice(0, cursorOffset) +
            sanitizedInput +
            localValue.slice(cursorOffset);
          nextCursorOffset = cursorOffset + sanitizedInput.length;
        }
      }

      // Clamp cursor.
      nextCursorOffset = Math.max(
        0,
        Math.min(nextCursorOffset, nextValue.length)
      );

      setCursorOffset(nextCursorOffset);

      if (nextValue !== localValue) {
        handleChange(nextValue);
      }
      checkKeyLatency("input_processed");
    },
    { isActive: focus }
  );

  return (
    <Text>
      {placeholder
        ? value.length > 0
          ? renderedValue
          : renderedPlaceholder
        : renderedValue}
    </Text>
  );
});

export default ChatTextInput;
