import { createFileRoute, redirect } from "@tanstack/react-router";

/** Old shareable path /w/<address>: the wallet view now keeps the address in the URL hash (never sent to a server). */
export const Route = createFileRoute("/w/$")({
  beforeLoad: ({ params }) => {
    const address = params._splat ?? "";
    throw redirect({ to: "/wallet", ...(address ? { hash: address } : {}), replace: true });
  },
});
