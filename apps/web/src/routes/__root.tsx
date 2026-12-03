import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, Link, Outlet } from "@tanstack/react-router";
import { ThemeToggle } from "@/components/theme-toggle";

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: RootLayout,
});

function RootLayout() {
  return (
    <div className="flex min-h-dvh flex-col">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:p-4">
        Skip to content
      </a>
      <header>
        <div className="mx-auto flex h-16 max-w-content items-center justify-between px-4 md:px-6">
          <Link
            to="/"
            className="flex items-center gap-2 rounded-full border-2 border-border bg-surface px-3 py-1 text-sm font-extrabold tracking-tight shadow-sticker-ink"
          >
            <span aria-hidden className="holo-fill inline-block size-3 rounded-full border-2 border-border" />
            rug actuary
          </Link>
          <ThemeToggle />
        </div>
      </header>
      <main id="main" className="flex-1">
        <Outlet />
      </main>
      <footer className="border-t-2 border-border bg-surface">
        <div className="mx-auto flex max-w-content flex-col gap-2 px-4 py-6 text-xs text-muted md:flex-row md:justify-between md:px-6">
          <p>
            Data provided by{" "}
            <a className="underline underline-offset-2 hover:text-text" href="https://www.coingecko.com/en/api">
              CoinGecko
            </a>
            . On-chain data provided by GeckoTerminal.
          </p>
          <p>Not financial advice.</p>
        </div>
      </footer>
    </div>
  );
}
