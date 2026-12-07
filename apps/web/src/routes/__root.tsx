import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, Link, Outlet } from "@tanstack/react-router";
import { Attribution } from "@/components/attribution";
import { ThemeToggle } from "@/components/theme-toggle";
import { Sticker } from "@/components/token/ui";

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: RootLayout,
  notFoundComponent: NotFound,
});

/** 44px-tall touch target without growing the 64px header: vertical padding on the link, not on the bar. */
const NAV_LINK =
  "inline-flex min-h-11 items-center whitespace-nowrap text-sm text-muted hover:text-text [&.active]:font-bold [&.active]:text-text";

function NotFound() {
  return (
    <div className="mx-auto max-w-content px-4 py-14 md:px-6 md:py-20">
      <Sticker>404</Sticker>
      <h1 className="mt-3 text-2xl font-extrabold tracking-tight">nothing here</h1>
      <p className="mt-3 max-w-xl text-base text-muted">
        This page does not exist. Try a token page, the wallet view or the track record.
      </p>
      <Link
        to="/"
        className="mt-6 inline-flex min-h-11 items-center rounded-md border-2 border-border bg-accent px-4 font-bold text-accent-contrast shadow-sticker-ink"
      >
        back to home
      </Link>
    </div>
  );
}

function RootLayout() {
  return (
    <div className="flex min-h-dvh flex-col">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:p-4">
        Skip to content
      </a>
      <header>
        <div className="mx-auto flex h-16 max-w-content items-center justify-between gap-2 px-4 md:px-6">
          <Link
            to="/"
            className="flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border-2 border-border bg-surface px-3 py-1 text-sm font-extrabold tracking-tight shadow-sticker-ink"
          >
            <span aria-hidden className="holo-fill inline-block size-3 rounded-full border-2 border-border" />
            rug actuary
          </Link>
          <nav aria-label="Main" className="flex items-center gap-2 sm:gap-5">
            <Link to="/wallet" className={NAV_LINK}>
              Wallet
            </Link>
            <Link to="/track-record" className={NAV_LINK}>
              Track record
            </Link>
            <Link to="/cohorts" className={`${NAV_LINK} max-sm:hidden`}>
              Cohorts
            </Link>
            <Link to="/method" className={`${NAV_LINK} max-sm:hidden`}>
              Method
            </Link>
            <Link to="/builders" className={`${NAV_LINK} max-sm:hidden`}>
              Builders
            </Link>
            <Link to="/status" className={`${NAV_LINK} max-sm:hidden`}>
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
          <nav aria-label="More pages" className="mb-4 flex flex-wrap gap-x-5 sm:hidden">
            <Link to="/cohorts" className={NAV_LINK}>
              Cohorts
            </Link>
            <Link to="/method" className={NAV_LINK}>
              Method
            </Link>
            <Link to="/builders" className={NAV_LINK}>
              Builders
            </Link>
            <Link to="/status" className={NAV_LINK}>
              Status
            </Link>
          </nav>
          <Attribution />
        </div>
      </footer>
    </div>
  );
}
