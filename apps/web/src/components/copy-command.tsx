import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";

export function CopyCommand({ command, label }: { command: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard blocked (permissions / insecure context): the command stays selectable on screen.
      setCopied(false);
    }
  };
  return (
    <figure aria-label={label} className="flex items-start gap-2 rounded-md border bg-surface-2 p-3">
      <code className="min-w-0 flex-1 font-mono text-xs break-all">{command}</code>
      <Button
        variant="ghost"
        size="icon-sm"
        className="min-h-11 min-w-11"
        onClick={copy}
        aria-label={copied ? "Copied" : `Copy ${label}`}
      >
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      </Button>
      <span className="sr-only" aria-live="polite">
        {copied ? "Copied to clipboard" : ""}
      </span>
    </figure>
  );
}
