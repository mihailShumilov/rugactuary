import { useNavigate } from "@tanstack/react-router";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { MINT_RE } from "@/lib/mint";

/** Paste a mint, go to /t/:mint. Validates the base58 shape before navigating. */
export function MintSearch() {
  const id = useId();
  const navigate = useNavigate();
  const [value, setValue] = useState("");
  const [touched, setTouched] = useState(false);
  const mint = value.trim();
  const invalid = touched && !MINT_RE.test(mint);
  return (
    <form
      aria-label="Token search"
      onSubmit={(e) => {
        e.preventDefault();
        setTouched(true);
        if (MINT_RE.test(mint)) void navigate({ to: "/t/$mint", params: { mint } });
      }}
    >
      <label htmlFor={id} className="text-sm font-bold">
        paste a solana token address
      </label>
      <div className="mt-2 flex flex-col gap-3 sm:flex-row">
        <input
          id={id}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={invalid}
          aria-describedby={invalid ? `${id}-err` : undefined}
          placeholder="So11…1112"
          className="h-14 w-full rounded-md border-2 border-border bg-surface px-4 font-mono text-sm placeholder:text-muted"
        />
        <Button type="submit" size="lg" className="h-14 sm:px-8">
          check the odds
        </Button>
      </div>
      {invalid ? (
        <p id={`${id}-err`} role="alert" className="mt-2 text-sm font-bold text-risk-high">
          that doesn't look like a solana address (32 to 44 base58 characters).
        </p>
      ) : null}
    </form>
  );
}
