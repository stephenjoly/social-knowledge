import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Copy } from "lucide-react";
import {
  copyFormats,
  formatCapture,
  unavailable,
  type CaptureNote,
  type CopyFormat,
  type Filing,
} from "./capture-copy";

const formats = Object.keys(copyFormats) as CopyFormat[];

export function CaptureCopyMenu({
  capture,
  filing,
}: {
  capture: CaptureNote;
  filing: Filing;
}) {
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const menuId = useId();
  const [menu, setMenu] = useState<"hover" | "selected" | null>(null);
  const [manual, setManual] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const focusOnOpen = useRef(false);
  const writeSequence = useRef(0);
  const items = () =>
    Array.from(
      root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ??
        [],
    );
  function dismiss() {
    setMenu(null);
    setManual(null);
    trigger.current?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    if (menu && focusOnOpen.current) {
      items()[0]?.focus({ preventScroll: true });
      focusOnOpen.current = false;
    }
    if (manual !== null) {
      field.current?.focus({ preventScroll: true });
      field.current?.select();
    }
  }, [menu, manual]);
  useEffect(() => {
    if (!menu && manual === null) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) {
        setMenu(null);
        setManual(null);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [menu, manual]);
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(""), 2400);
    return () => window.clearTimeout(timer);
  }, [status]);
  async function copy(format: CopyFormat) {
    if (unavailable(capture, format)) return;
    const sequence = ++writeSequence.current;
    const text = formatCapture(capture, filing, format);
    dismiss();
    setStatus("");
    try {
      await navigator.clipboard.writeText(text);
      if (sequence === writeSequence.current)
        setStatus(copyFormats[format] + " copied");
    } catch {
      if (sequence === writeSequence.current) setManual(text);
    }
  }
  function open() {
    setStatus("");
    focusOnOpen.current = true;
    setMenu("selected");
  }
  return (
    <div
      className="nv-copy"
      ref={root}
      onPointerEnter={(e) => {
        if (e.pointerType === "mouse" && !menu && manual === null) {
          setStatus("");
          setMenu("hover");
        }
      }}
      onPointerLeave={() => {
        if (menu === "hover") setMenu(null);
      }}
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) {
          setMenu(null);
          setManual(null);
        }
      }}
    >
      <button
        type="button"
        className="ui-btn ui-btn-default nv-copy-trigger"
        aria-label="Copy"
        title="Copy"
        ref={trigger}
        aria-haspopup="menu"
        aria-expanded={Boolean(menu)}
        aria-controls={menu ? menuId : undefined}
        onClick={() =>
          menu === "selected" || manual !== null ? dismiss() : open()
        }
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            open();
          }
        }}
      >
        <Copy aria-hidden="true" size={16} />
      </button>
      {menu && (
        <div
          role="menu"
          id={menuId}
          aria-label="Copy format"
          className="nv-copy-panel"
          onKeyDown={(e) => {
            e.stopPropagation();
            const options = items();
            const index = options.indexOf(
              document.activeElement as HTMLButtonElement,
            );
            const next = {
              ArrowDown: index + 1,
              ArrowUp: index - 1,
              Home: 0,
              End: options.length - 1,
            }[e.key];
            if (next !== undefined) {
              e.preventDefault();
              options[(next + options.length) % options.length]?.focus({
                preventScroll: true,
              });
            } else if (e.key === "Escape") {
              e.preventDefault();
              dismiss();
            }
          }}
        >
          {formats.map((format) => {
            const reason = unavailable(capture, format);
            return (
              <button
                key={format}
                role="menuitem"
                type="button"
                tabIndex={-1}
                aria-disabled={Boolean(reason)}
                onClick={() => void copy(format)}
              >
                {copyFormats[format]}
                {reason && <small>{reason}</small>}
              </button>
            );
          })}
        </div>
      )}
      {manual !== null && (
        <div className="nv-copy-panel nv-copy-manual">
          <label>
            Clipboard unavailable. Copy this text manually.
            <textarea ref={field} value={manual} readOnly />
          </label>
          <button
            type="button"
            className="ui-btn ui-btn-default"
            onClick={dismiss}
          >
            Done
          </button>
        </div>
      )}
      <span role="status" className="nv-copy-status">
        {status}
      </span>
    </div>
  );
}
