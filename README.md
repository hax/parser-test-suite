# parser-test-suite

Comprehensive ECMAScript parser test suite targeting [ESTree](https://github.com/estree/estree) / [TypeScript-ESTree](https://typescript-eslint.io/packages/typescript-estree/) AST. Used to test [yuku-parser](https://github.com/yuku-toolchain/yuku).

## Layout

**Over 57,000 tests**, sourced from [tc39/test262](https://github.com/tc39/test262), [microsoft/TypeScript](https://github.com/microsoft/TypeScript), and [babel](https://github.com/babel/babel) (js, jsx, ts). The suite [syncs with upstream daily](#syncing) and grows over time, so counts below are approximate orders of magnitude, not exact numbers.

| Suite | pass    | fail       | semantic       |
| ----- | ------- | ---------- | -------------- |
| `js`  | ~38,800 | ~5,000     | ~4,200         |
| `jsx` | ~90     | ~20        | a few          |
| `ts`  | ~8,600  |            | a few hundred  |

- `pass/` contains files that must parse cleanly. AST is compared against `pass/snapshots/*.snapshot.json` (ESTree for js/jsx, TypeScript-ESTree for ts).
- `fail/` contains files that must produce a parse error.
- `semantic/` contains files that parse cleanly but must fail [semantic analysis](https://github.com/yuku-toolchain/yuku/blob/main/docs/src/content/docs/parser.md#semantic-analysis), which checks the scope-dependent [early errors](https://tc39.es/ecma262/#early-error) that cannot be caught from local context alone (redeclarations, unresolved exports, private fields used outside their class, and so on), along with the checker rules yuku reports from the same pass, such as a duplicate name in an object literal, and the ambient declaration rules its syntax pass reports, such as a `declare` outside a module element.

Filenames are a 16-char content hash, unique across all suites: the first 16 hex chars of the file's SHA-256, or the next free 16-char window of it when another file already holds that name. A `.module.` segment marks the file as ESM and is parsed with `sourceType: "module"` (strict mode on), e.g. `abcd…1234.module.js`. Everything else is parsed as a script. TypeScript declaration-file tests keep their `.d.ts` extension and are parsed in declaration-file mode (`lang: "dts"`).

## Syncing

A daily job checks [tc39/test262](https://github.com/tc39/test262), [microsoft/TypeScript](https://github.com/microsoft/TypeScript), and [babel/babel](https://github.com/babel/babel) (parser fixtures) for newly added tests and commits them straight to `main`, one commit per source listing each added test and its upstream file, so new spec proposals and compiler features are covered shortly after they land upstream. See [test262-sync.md](test262-sync.md), [typescript-sync.md](typescript-sync.md), and [babel-sync.md](babel-sync.md) for the full history of what was added and when.

## Usage in yuku

[yuku/test/parser/load.ts](https://github.com/yuku-toolchain/yuku/blob/main/test/parser/load.ts) shallow-clones this repo into `test/parser/suite/` (refreshed daily), keeping only `js`, `jsx`, `ts`. [`run.ts`](https://github.com/yuku-toolchain/yuku/blob/main/test/parser/run.ts) then parses each file with yuku-parser and asserts the expected outcome (parse, error, or AST snapshot match).
