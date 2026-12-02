// Conventional commit check for lefthook commit-msg.
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) process.exit(0);
const first = readFileSync(file, "utf8").split("\n")[0] ?? "";
const re = /^(feat|fix|chore|docs|test|refactor|perf|build|ci|style|revert)(\([\w./-]+\))?!?: .{1,100}$/;
if (!re.test(first) && !first.startsWith("Merge ")) {
  console.error(`Commit message must follow Conventional Commits, e.g. "feat(core): add sizing". Got: "${first}"`);
  process.exit(1);
}
