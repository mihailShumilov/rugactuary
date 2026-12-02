#!/usr/bin/env -S npx tsx
import { buildProgram } from "./program";

await buildProgram().parseAsync(process.argv);
