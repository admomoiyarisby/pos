import * as React from "react";
import { CalendarDays } from "lucide-react";

import { Input } from "#/components/ui/input";
import { cn, parseDateOnlyInput } from "#/lib/utils";

/** The id-ID day/month/year order the browser locale shows in the date fields. */
function formatDateInputValue(iso: string): string {
  const [year, month, day] = iso.split("-");
  return `${day}/${month}/${year}`;
}

/**
 * Read a hand-typed date as a canonical `YYYY-MM-DD` day.
 *
 * Accepts the displayed `DD/MM/YYYY` (1 or 2 digits, `/` or `-`), the canonical
 * form pasted from elsewhere, and digits-only `DDMMYYYY` for numeric keypads
 * (which have no `/` key). A partial or impossible date returns null so the
 * caller can keep the raw text in the field until the user is done typing —
 * committing on every keystroke would erase half-typed values.
 */
export function parseTypedDateInput(raw: string): string | null {
  const text = raw.trim();
  if (parseDateOnlyInput(text)) return text;
  const match = /^(\d{1,2})\s*[/-]\s*(\d{1,2})\s*[/-]\s*(\d{4})$/.exec(text);
  if (match) {
    const iso =
      match[3] +
      "-" +
      String(Number(match[2])).padStart(2, "0") +
      "-" +
      String(Number(match[1])).padStart(2, "0");
    return parseDateOnlyInput(iso) ? iso : null;
  }
  const digits = text.replace(/\D/g, "");
  const compact = /^(\d{7,8})$/.exec(digits);
  if (!compact) return null;
  // 7 digits = single-digit day, 8 digits = zero-padded day.
  const day = digits.slice(0, compact[1].length === 7 ? 1 : 2);
  const month = digits.slice(day.length, day.length + 2);
  const year = digits.slice(day.length + 2);
  const iso = `${year}-${month}-${String(Number(day)).padStart(2, "0")}`;
  return parseDateOnlyInput(iso) ? iso : null;
}

/** ISO days sort lexicographically, so a string compare is a date compare. */
function clampDay(iso: string, min?: string, max?: string): string {
  if (min && iso < min) return min;
  if (max && iso > max) return max;
  return iso;
}

export interface DateInputProps extends Omit<
  React.ComponentProps<"input">,
  "type" | "value" | "onChange" | "defaultValue" | "min" | "max" | "name"
> {
  /** Canonical `YYYY-MM-DD` value; empty string renders an empty field. */
  value?: string;
  /** Called with `YYYY-MM-DD` (or `""` when cleared) for a complete edit. */
  onChange: (iso: string) => void;
  /** Inclusive day bounds, in canonical `YYYY-MM-DD` form. */
  min?: string;
  max?: string;
  /** Form field name. Submits the canonical ISO day, not the displayed text. */
  name?: string;
  /** Accessible label for the calendar button. */
  calendarLabel?: string;
  /** Layout classes for the outer wrapper (e.g. `flex-1` in a flex row). */
  wrapperClassName?: string;
}

/**
 * A date field the user can type into directly.
 *
 * `<input type="date">` forces the platform calendar widget: in the reporting
 * browser the segments cannot be typed over, so changing a date takes a popup
 * and several clicks. This field is a plain text input, so `06/11/2026` can be
 * typed or pasted in one go. The calendar is still available through the icon
 * button, which opens a native picker for the same value.
 */
export function DateInput({
  value = "",
  onChange,
  min,
  max,
  name,
  calendarLabel = "Buka kalender",
  className,
  wrapperClassName,
  onBlur,
  onKeyDown,
  ...rest
}: DateInputProps) {
  const [draft, setDraft] = React.useState<string | null>(null);
  const pickerRef = React.useRef<HTMLInputElement>(null);

  const commit = function (iso: string) {
    setDraft(null);
    onChange(iso);
  };

  return (
    <div className={cn("relative", wrapperClassName)}>
      <Input
        {...rest}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        placeholder="DD/MM/YYYY"
        value={draft ?? (value ? formatDateInputValue(value) : "")}
        onChange={(event) => {
          const raw = event.target.value;
          setDraft(raw);
          if (raw === "") {
            onChange("");
            return;
          }
          const iso = parseTypedDateInput(raw);
          if (iso) onChange(clampDay(iso, min, max));
        }}
        onBlur={(event) => {
          // Drop the draft so an incomplete attempt snaps back to the
          // committed date and a complete one is shown in canonical order.
          setDraft(null);
          onBlur?.(event);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          onKeyDown?.(event);
        }}
        className={cn("pr-9", className)}
      />
      <button
        type="button"
        aria-label={calendarLabel}
        title={calendarLabel}
        onClick={function () {
          const picker = pickerRef.current;
          if (!picker) return;
          try {
            const show = picker.showPicker?.bind(picker);
            if (show) {
              show();
              return;
            }
          } catch {
            // Browsers that reject showPicker() on an offscreen input still
            // accept a plain click as user activation.
          }
          picker.click();
        }}
        className="absolute right-0.5 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <CalendarDays className="h-4 w-4" />
      </button>
      <input
        ref={pickerRef}
        type="date"
        value={value}
        min={min}
        max={max}
        onChange={(event) => commit(clampDay(event.target.value, min, max))}
        aria-hidden="true"
        tabIndex={-1}
        // Real layout size (not sr-only) so showPicker() is allowed to render
        // the native popup; pointer-events stay on the icon button above it.
        className="pointer-events-none absolute right-0 top-1/2 h-9 w-9 -translate-y-1/2 opacity-0"
      />
      {name && <input type="hidden" name={name} value={value} />}
    </div>
  );
}

export default DateInput;
