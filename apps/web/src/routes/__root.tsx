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
      <header className="border-b">
        <div className="mx-auto flex h-14 max-w-content items-center justify-between px-4 md:px-6">
          <Link to="/" className="flex items-center gap-2 font-mono text-sm tracking-tight">
            <span aria-hidden className="inline-block size-2 rounded-full bg-accent" />
            RUG ACTUARY
          </Link>
          <nav aria-label="Main" className="flex items-center gap-4">
            <Link to="/track-record" className="text-sm text-muted hover:text-text [&.active]:text-text">
              Track record
            </Link>
            <ThemeToggle />
          </nav>
        </div>
      </header>
      <main id="main" className="flex-1">
        <Outlet />
      </main>
      <footer className="border-t">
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
