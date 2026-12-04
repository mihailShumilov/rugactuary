/**
 * Buttons and parameter inputs of a Blink, as any Actions client draws them from `links.actions`. Presentational and
 * wallet-free: the disabled state and the lazy wallet chunk's fallback render this without loading wallet code.
 */
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  type ActionParameter,
  fillHref,
  isRenderableParameter,
  type LinkedAction,
  validateParameters,
} from "@/lib/blink/action-client";
import { cn } from "@/lib/utils";

const supported = (a: LinkedAction) => a.type === "transaction" && (a.parameters ?? []).every(isRenderableParameter);

const BUTTON = "h-auto min-h-11 w-full whitespace-normal py-2 text-center";
const FIELD = "h-11 w-full rounded-md border-2 border-border bg-surface px-3 font-mono text-sm";

export type ActionControlsProps = {
  buttons: ReadonlyArray<LinkedAction>;
  /** Every control disabled (spec `disabled: true`, no wallet yet, or a request in flight). */
  disabled: boolean;
  /** Index of the button whose request is running (its label turns into `busyLabel`). */
  busyIndex?: number | null;
  busyLabel?: string;
  /** Called with the filled href (placeholders replaced, values URL-encoded) once the inputs validate. */
  onRun?: (index: number, href: string) => void;
};

function ParameterField({
  id,
  p,
  value,
  error,
  disabled,
  onChange,
}: {
  id: string;
  p: ActionParameter;
  value: string;
  error: string | undefined;
  disabled: boolean;
  onChange: (v: string) => void;
}) {
  const common = {
    id,
    name: p.name,
    value,
    disabled,
    required: p.required ?? false,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": error ? `${id}-err` : undefined,
  } as const;
  const base = p.label ?? p.name;
  const label = `${base}${p.required || /optional/i.test(base) ? "" : " (optional)"}`;
  return (
    <div className="flex flex-col gap-1 text-sm">
      <label htmlFor={id}>{label}</label>
      {p.type === "textarea" ? (
        <textarea
          {...common}
          rows={3}
          className={cn(FIELD, "h-auto py-2")}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : p.type === "select" || p.type === "radio" ? (
        <select {...common} className={FIELD} onChange={(e) => onChange(e.target.value)}>
          <option value="">choose…</option>
          {(p.options ?? []).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      ) : (
        <input
          {...common}
          type={p.type ?? "text"}
          inputMode={p.type === "number" ? "decimal" : undefined}
          step={p.type === "number" ? "any" : undefined}
          min={p.min}
          max={p.max}
          autoComplete="off"
          className={FIELD}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      {error ? (
        <p id={`${id}-err`} role="alert" className="text-sm font-bold text-risk-high">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function ActionControls({ buttons, disabled, busyIndex = null, busyLabel, onRun }: ActionControlsProps) {
  const uid = useId();
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const key = (i: number, name: string) => `${i}:${name}`;
  const valuesOf = (i: number, params: ReadonlyArray<ActionParameter>) =>
    Object.fromEntries(params.map((p) => [p.name, values[key(i, p.name)] ?? ""]));

  const plain = buttons.map((a, i) => ({ a, i })).filter(({ a }) => (a.parameters ?? []).length === 0);
  const forms = buttons.map((a, i) => ({ a, i })).filter(({ a }) => (a.parameters ?? []).length > 0);
  const labelOf = (a: LinkedAction, i: number) => (busyIndex === i && busyLabel ? busyLabel : a.label);
  const unsupportedNote = <span className="block text-xs font-normal">(not supported by this preview)</span>;

  return (
    <div className="space-y-4">
      {plain.length > 0 ? (
        <ul className="grid gap-2" aria-label="actions">
          {plain.map(({ a, i }) => (
            <li key={`${i}-${a.href}`}>
              <Button
                type="button"
                variant="outline"
                className={BUTTON}
                disabled={disabled || !supported(a)}
                onClick={() => onRun?.(i, fillHref(a.href, {}))}
              >
                <span>
                  {labelOf(a, i)}
                  {supported(a) ? null : unsupportedNote}
                </span>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {forms.map(({ a, i }) => {
        const params = a.parameters ?? [];
        return (
          <form
            key={`${i}-${a.href}`}
            noValidate
            aria-label={`${a.label}, custom amount`}
            className="space-y-3 rounded-md border-2 border-dashed border-border p-3"
            onSubmit={(e) => {
              e.preventDefault();
              const vals = valuesOf(i, params);
              const errs = validateParameters(params, vals);
              setErrors((prev) => {
                const next = { ...prev };
                for (const p of params) delete next[key(i, p.name)];
                for (const [name, msg] of Object.entries(errs)) next[key(i, name)] = msg;
                return next;
              });
              if (Object.keys(errs).length === 0) onRun?.(i, fillHref(a.href, vals));
            }}
          >
            {params.filter(isRenderableParameter).map((p) => (
              <ParameterField
                key={p.name}
                id={`${uid}-${i}-${p.name}`}
                p={p}
                value={values[key(i, p.name)] ?? ""}
                error={errors[key(i, p.name)]}
                disabled={disabled || !supported(a)}
                onChange={(v) => setValues((prev) => ({ ...prev, [key(i, p.name)]: v }))}
              />
            ))}
            <Button type="submit" className={BUTTON} disabled={disabled || !supported(a)}>
              <span>
                {labelOf(a, i)}
                {supported(a) ? null : unsupportedNote}
              </span>
            </Button>
          </form>
        );
      })}
    </div>
  );
}
