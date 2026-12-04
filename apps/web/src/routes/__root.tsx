import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, Link, Outlet } from "@tanstack/react-router";
import { Attribution } from "@/components/attribution";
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
          <nav aria-label="Main" className="flex items-center gap-3 sm:gap-5">
            <Link to="/wallet" className="text-sm text-muted hover:text-text [&.active]:font-bold [&.active]:text-text">
              Wallet
            </Link>
            <Link
              to="/track-record"
              className="text-sm text-muted hover:text-text [&.active]:font-bold [&.active]:text-text"
            >
              Track record
            </Link>
            <Link to="/status" className="text-sm text-muted hover:text-text [&.active]:font-bold [&.active]:text-text">
              Status
            </Link>
            <ThemeToggle />
          </nav>
        </div>
      </header>
      <main id="main" className="flex-1">
        <Outlet />
      </main>
      <footer className="border-t-2 border-border bg-surface">
        <div className="mx-auto max-w-content px-4 py-6 md:px-6">
          <Attribution />
        </div>
      </footer>
    </div>
  );
}
