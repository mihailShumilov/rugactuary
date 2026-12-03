import { z } from "zod";

// The strict CSP (public/_headers) has no 'unsafe-eval'. Zod 4 otherwise probes `new Function` to JIT-compile
// object parsers, which the browser reports as a CSP violation. Imported first in main.tsx, before any parse.
z.config({ jitless: true });
