// Commits the tests one sync script added, as one commit that says what came in:
//
//   sync babel: add 3 tests (2 js/fail, 1 ts/pass)
//
//   js/fail/c866b1a7aa46481a.js <- packages/babel-parser/test/fixtures/.../input.js
//   ...
//
// Usage: bun commit-sync.ts <test262|typescript|babel>

import { $ } from "bun";
import { basename, dirname } from "node:path";

const SUITES = ["js", "jsx", "ts"];

const source = Bun.argv[2];
const history = `${source}-sync.md`;
if (!source || !(await Bun.file(history).exists())) {
  console.error("usage: bun commit-sync.ts <test262|typescript|babel>");
  process.exit(1);
}

const paths = [...SUITES, history];
await $`git add -- ${paths}`;

const added = (await $`git diff --cached --name-only --diff-filter=A -- ${SUITES}`.text())
  .split("\n")
  .filter(Boolean);

if (!added.length) {
  await $`git reset -q -- ${paths}`;
  console.log(`[${source}] Nothing to commit.`);
  process.exit(0);
}

// The history lines this sync added link each new test to its upstream file.
const upstream = new Map<string, string>();
const historyDiff = await $`git diff --cached -U0 -- ${history}`.text();
for (const [, name, path] of historyDiff.matchAll(
  /^\+- \[(.+?)\]\(https:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[^/]+\/(.+)\)$/gm
)) {
  upstream.set(basename(name), path);
}

const counts = new Map<string, number>();
for (const file of added) counts.set(dirname(file), (counts.get(dirname(file)) ?? 0) + 1);
const breakdown = [...counts]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([dir, n]) => `${n} ${dir}`)
  .join(", ");

const subject = `sync ${source}: add ${added.length} test${added.length === 1 ? "" : "s"} (${breakdown})`;
const body = added
  .map((file) => {
    const from = upstream.get(basename(file));
    return from ? `${file} <- ${from}` : file;
  })
  .join("\n");

await $`git commit -q -m ${subject} -m ${body} -- ${paths}`;
console.log(`[${source}] Committed: ${subject}`);
