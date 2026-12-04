import { useNavigate } from "@tanstack/react-router";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { MINT_RE } from "@/lib/mint";

/** Paste a wallet address, go to /w/:address. Address-only: nothing is signed and nothing is stored. */
export function AddressForm({ initial = "" }: { initial?: string }) {
  const id = useId();
  const navigate = useNavigate();
  const [value, setValue] = useState(initial);
  const [touched, setTouched] = useState(false);
  const address = value.trim();
  const invalid = touched && !MINT_RE.test(address);
  return (
    <form
      aria-label="Wallet lookup"
      onSubmit={(e) => {
        e.preventDefault();
        setTouched(true);
        if (MINT_RE.test(address)) void navigate({ to: "/w/$address", params: { address } });
      }}
    >
      <label htmlFor={id} className="text-sm font-bold">
        paste a solana wallet address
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
          placeholder="your wallet address"
          className="h-14 w-full rounded-md border-2 border-border bg-surface px-4 font-mono text-sm placeholder:text-muted"
        />
        <Button type="submit" size="lg" className="h-14 sm:px-8">
          check my wallet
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
