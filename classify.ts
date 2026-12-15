import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseSync, type ErrorLabel, type OxcError, type ParserOptions, type Program } from "oxc-parser"

export type SourceLang = NonNullable<ParserOptions["lang"]>
export type Folder = "pass" | "fail" | "semantic" | "skip"

export interface Classification {
  folder: Folder
  asModule: boolean
}

type SourceType = "script" | "module"

interface ParseOutcome {
  errors: OxcError[]
  program: Program
}

type Parse = (sourceType: SourceType, showSemanticErrors: boolean) => ParseOutcome

interface Verdict {
  folder: "pass" | "fail" | "semantic"
  mode: SourceType
  triggers: OxcError[]
}

// oxc reports these at parse time but yuku defers them to semantic analysis
const SEMANTIC_ERROR_MESSAGES = [
  "A module cannot have multiple default exports.",
  "Unexpected new.target expression",
  "Unexpected import.meta expression",
  "Private fields cannot be accessed on super",
  "Statements are not allowed in ambient contexts.",
  "A 'default' clause cannot appear more than once in a 'switch' statement.",
]

// oxc rejects these in both modes but yuku only errors in module code
const FORCE_FAIL_MODULE_MESSAGES = ["Cannot use `await` as an identifier in an async context"]

// these errors only exist under strict mode so the test must be a module
const STRICT_ONLY_MESSAGES = ["octal literals and octal escape sequences are deprecated"]

const REDECLARATION_MESSAGE = "already been declared"

const errorText = (error: OxcError) =>
  `${error.message}\n${error.helpMessage ?? ""}\n${error.codeframe ?? ""}`

const anyMatch = (errors: OxcError[], messages: string[]) =>
  errors.some((error) => messages.some((message) => errorText(error).includes(message)))

const allMatch = (errors: OxcError[], messages: string[]) =>
  errors.length > 0 && errors.every((error) => messages.some((message) => errorText(error).includes(message)))

// duplicate class members are a TypeScript checker rule that yuku never
// reports, unlike duplicate private names and constructors which are
// ECMAScript early errors, so only plain member keys filter
const FILTERED_MEMBER_TYPES = new Set([
  "PropertyDefinition",
  "MethodDefinition",
  "AccessorProperty",
  "TSAbstractPropertyDefinition",
  "TSAbstractMethodDefinition",
])

interface Span {
  start: number
  end: number
}

function memberKeyRanges(node: unknown, ranges: Span[] = []): Span[] {
  if (Array.isArray(node)) {
    for (const item of node) memberKeyRanges(item, ranges)
  } else if (node && typeof node === "object") {
    const { type, kind, key, ...rest } = node as Record<string, unknown> & { key?: Span & { type: string } }
    if (typeof type === "string" && FILTERED_MEMBER_TYPES.has(type) && key && key.type !== "PrivateIdentifier" && kind !== "constructor") {
      ranges.push({ start: key.start, end: key.end })
    }
    for (const value of [key, ...Object.values(rest)]) memberKeyRanges(value, ranges)
  }
  return ranges
}

function dropMemberRedeclarations(errors: OxcError[], program: Program): OxcError[] {
  const isRedeclaration = (error: OxcError) => errorText(error).includes(REDECLARATION_MESSAGE)
  if (!errors.some(isRedeclaration)) return errors

  const ranges = memberKeyRanges(program)
  const inMemberKey = (label: ErrorLabel) =>
    ranges.some((range) => label.start >= range.start && label.end <= range.end)
  return errors.filter(
    (error) => !(isRedeclaration(error) && error.labels.length > 0 && error.labels.every(inMemberKey))
  )
}

// oxc binds a function an if clause holds in the enclosing scope, but it sits alone
// in a block of its own, so it never redeclares a name there (annex B.3.3)
// https://tc39.es/ecma262/#sec-functiondeclarations-in-ifstatement-statement-clauses
function ifClauseFunctionNames(node: unknown, ranges: Span[] = []): Span[] {
  if (Array.isArray(node)) {
    for (const item of node) ifClauseFunctionNames(item, ranges)
  } else if (node && typeof node === "object") {
    const { type, consequent, alternate } = node as Record<string, unknown> & { consequent?: Node; alternate?: Node }
    if (type === "IfStatement") {
      for (const clause of [consequent, alternate]) {
        const id = clause?.type === "FunctionDeclaration" ? (clause.id as Span | null) : null
        if (id) ranges.push({ start: id.start, end: id.end })
      }
    }
    for (const value of Object.values(node)) ifClauseFunctionNames(value, ranges)
  }
  return ranges
}

function dropIfClauseRedeclarations(errors: OxcError[], program: Program): OxcError[] {
  const isRedeclaration = (error: OxcError) => errorText(error).includes(REDECLARATION_MESSAGE)
  if (!errors.some(isRedeclaration)) return errors

  const ranges = ifClauseFunctionNames(program)
  const atName = (label: ErrorLabel) => ranges.some((range) => label.start >= range.start && label.end <= range.end)
  return errors.filter((error) => !(isRedeclaration(error) && error.labels.some(atName)))
}

// tsc reports duplicate names in an object literal and yuku follows it, except
// for a computed key: tsc names such a property by the value of its expression,
// which yuku's semantic pass does not resolve, so only a plain key names one
const KEY_PROPERTY = 1
const KEY_METHOD = 1 << 1
const KEY_GET = 1 << 2
const KEY_SET = 1 << 3
const KEY_ACCESSORS = KEY_GET | KEY_SET

// a string key joins the number it spells only when that spelling is canonical,
// so "1" is the name 1 while "1e3" is not the name 1000
function objectKeyName(key: unknown, computed: boolean): string | null {
  if (computed) return null
  const node = key as { type?: string; name?: string; value?: unknown } | null
  if (node?.type === "Identifier" && typeof node.name === "string") return `text:${node.name}`
  if (node?.type !== "Literal") return null
  if (typeof node.value === "number") return `number:${node.value}`
  if (typeof node.value !== "string") return null
  const number = Number(node.value)
  // "NaN" stays the name it spells, as tsc has no number for it to join
  return String(number) === node.value && node.value !== "NaN" ? `number:${number}` : `text:${node.value}`
}

// one name may name one member, or the pair of a getter and a setter
function objectNamesConflict(properties: unknown[]): boolean {
  const groups = new Map<string, { kinds: number; count: number }>()
  for (const property of properties) {
    const node = property as { type?: string; computed?: boolean; kind?: string; method?: boolean; key?: unknown }
    if (node.type !== "Property") continue
    const name = objectKeyName(node.key, node.computed === true)
    if (!name) continue
    const kind = node.kind === "get" ? KEY_GET : node.kind === "set" ? KEY_SET : node.method ? KEY_METHOD : KEY_PROPERTY
    const group = groups.get(name) ?? { kinds: 0, count: 0 }
    group.kinds |= kind
    group.count++
    groups.set(name, group)
  }
  return [...groups.values()].some(({ kinds, count }) => count > 1 && !(count === 2 && kinds === KEY_ACCESSORS))
}

function hasDuplicateObjectNames(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasDuplicateObjectNames)
  if (!node || typeof node !== "object") return false
  const record = node as Record<string, unknown>
  if (record.type === "ObjectExpression" && Array.isArray(record.properties) && objectNamesConflict(record.properties)) {
    return true
  }
  return Object.values(record).some(hasDuplicateObjectNames)
}

// tsc reports a conflict between bindings at every binding involved, which
// oxc misses for ambient declarations, namespace bodies, and class merges.
// a conflict with a class member is also reported at the member, or once
// for an implicit one like prototype, and is a checker rule yuku never reports
const TSC_CONFLICT_CODES = new Set([2300, 2451, 2567, 2813, 2814])

// tsc reports these at exported names that cannot be shared or name nothing, never at members
const TSC_EXPORT_CONFLICT_CODES = new Set([2304, 2323, 2484])

// tsc reports these from its own grammar, binder and checker on a file oxc
// parses cleanly, and yuku's semantic pass reports the same ones at the same places
const TSC_EARLY_ERROR_CODES = new Set([
  1005, 1035, 1036, 1063, 1079, 1194, 1212, 1213, 1214, 1235, 1319, 1344, 1540, 2371, 2378, 2384,
  2385, 2386, 2387, 2388, 2391, 2393, 2395, 2410, 2434, 2435, 2499, 2652, 2668, 2784,
])

const TSC = join(import.meta.dir, "node_modules", "typescript", "bin", "tsc")

const TSC_OPTIONS = [
  "--ignoreConfig",
  "--noEmit",
  "--noResolve",
  "--lib",
  "es5",
  "--jsx",
  "preserve",
  "--moduleDetection",
  "force",
  "--pretty",
  "false",
]

const NAMED_DECLARATION_TYPES = new Set([
  "FunctionDeclaration",
  "TSDeclareFunction",
  "ClassDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSEnumDeclaration",
  "TSModuleDeclaration",
  "TSImportEqualsDeclaration",
])

const IMPORT_SPECIFIER_TYPES = new Set(["ImportSpecifier", "ImportDefaultSpecifier", "ImportNamespaceSpecifier"])

const EXPORTED_NAME_TYPES = new Set(["ExportSpecifier", "ExportAllDeclaration"])

const IDENTIFIER = /[\p{ID_Continue}$\u200c\u200d]*/uy

type Node = Record<string, unknown> & { type?: string; start: number; end: number }

function patternBindingStarts(pattern: Node | null | undefined, starts: Set<number>) {
  if (!pattern) return
  if (pattern.type === "Identifier") starts.add(pattern.start)
  else if (pattern.type === "ObjectPattern") {
    for (const property of pattern.properties as Node[]) {
      patternBindingStarts((property.value ?? property.argument) as Node, starts)
    }
  } else if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements as (Node | null)[]) patternBindingStarts(element, starts)
  } else if (pattern.type === "AssignmentPattern") patternBindingStarts(pattern.left as Node, starts)
  else if (pattern.type === "RestElement") patternBindingStarts(pattern.argument as Node, starts)
}

// yuku checks the exported names of a module, not those of a namespace
function nameStarts(node: unknown, starts = new Set<number>(), inNamespace = false): Set<number> {
  if (Array.isArray(node)) {
    for (const item of node) nameStarts(item, starts, inNamespace)
  } else if (node && typeof node === "object") {
    const { type, id, local, exported } = node as Node & { id?: Node; local?: Node; exported?: Node }
    if (typeof type === "string") {
      if (NAMED_DECLARATION_TYPES.has(type) && id?.type === "Identifier") starts.add(id.start)
      else if (type === "VariableDeclarator") patternBindingStarts(id, starts)
      else if (IMPORT_SPECIFIER_TYPES.has(type) && local) starts.add(local.start)
      else if (EXPORTED_NAME_TYPES.has(type) && exported && !inNamespace) {
        starts.add(exported.start)
        if (local) starts.add(local.start)
      }
    }
    const nested = inNamespace || type === "TSModuleDeclaration"
    for (const value of Object.values(node)) nameStarts(value, starts, nested)
  }
  return starts
}

// yuku reports tsc's overload rules as well: a signature that no implementation
// follows (TS2391), and an implementation whose name differs from its signature's
// (TS2389). oxc reports only a class body's share of them, so the classification
// reads every container and the source the way yuku does. a container is a
// statement list or a class body, and a switch, whose clauses hold the
// declarations of one scope.
interface OverloadDeclaration {
  key: Node
  name: string | null
  hasBody: boolean
  ambient: boolean
  abstract: boolean
  optional: boolean
}

interface OverloadPosition {
  list: number
  item: number
  declaration: OverloadDeclaration
}

// a computed key names nothing here, as yuku does not resolve its expression,
// while a private name shares with no text name
function overloadKeyName(key: unknown, computed: boolean): string | null {
  if (computed) return null
  const node = key as { type?: string; name?: string } | null
  if (node?.type === "PrivateIdentifier" && typeof node.name === "string") return `private:${node.name}`
  return objectKeyName(key, false)
}

// a method's `declare` modifier is misplaced and the parser keeps none of it, so
// the member's own tokens are the record, as yuku reads them
function declaredMethod(node: Node, key: Node, source: string): boolean {
  const decorators = (node.decorators as Node[] | undefined) ?? []
  const from = decorators.length > 0 ? decorators[decorators.length - 1]!.end : node.start
  const modifiers = source.slice(0, key.start)
  let cursor = from
  while (true) {
    const at = modifiers.indexOf("declare", cursor)
    if (at < 0) return false
    cursor = at + 1
    if (at > from && isIdentifierByte(modifiers.charCodeAt(at - 1))) continue
    if (at + "declare".length < key.start && isIdentifierByte(modifiers.charCodeAt(at + "declare".length))) continue
    return true
  }
}

function isIdentifierByte(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f ||
    code === 0x24 ||
    code >= 0x80
  )
}

// the declaration a container child contributes to its overload sets, or null
function overloadOf(node: Node, source: string): OverloadDeclaration | null {
  switch (node.type) {
    case "FunctionDeclaration":
    case "TSDeclareFunction": {
      const id = node.id as Node | null
      const name = id?.name
      return {
        key: id ?? node,
        name: typeof name === "string" ? `text:${name}` : null,
        hasBody: node.body != null,
        ambient: node.declare === true,
        abstract: false,
        optional: false,
      }
    }
    case "ExportNamedDeclaration":
    case "ExportDefaultDeclaration": {
      const declaration = node.declaration as Node | null
      return declaration ? overloadOf(declaration, source) : null
    }
    case "MethodDefinition":
    case "TSAbstractMethodDefinition": {
      if (node.kind !== "method") return null
      const key = node.key as Node
      return {
        key,
        name: overloadKeyName(key, node.computed === true),
        hasBody: (node.value as Node).body != null,
        ambient: declaredMethod(node, key, source),
        abstract: node.type === "TSAbstractMethodDefinition",
        optional: node.optional === true,
      }
    }
    default:
      return null
  }
}

// whether only trivia stands between two declarations, as the positions tsc
// compares decide adjacency: a comment or a line break joins them, a statement
// or `;` does not
function consecutive(previous: Node, next: Node, source: string): boolean {
  const from = previous.end
  const to = next.start
  if (to < from) return false
  if (to === from) return true
  return isTriviaOnly(source, from, to)
}

function isTriviaOnly(source: string, from: number, to: number): boolean {
  if (to > source.length) return false
  let index = from
  while (index < to) {
    const code = source.charCodeAt(index)
    if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) {
      index += 1
      continue
    }
    // nothing but trivia can stand between two declarations of one container, so
    // a multi-byte character belongs to a comment
    if (code >= 0x80) {
      index += 1
      continue
    }
    if (code !== 0x2f || index + 1 === to) return false
    const following = source.charCodeAt(index + 1)
    if (following === 0x2f) {
      index += 2
      while (index < to && source[index] !== "\n" && source[index] !== "\r") index += 1
    } else if (following === 0x2a) {
      index += 2
      while (index + 1 < to && !(source[index] === "*" && source[index + 1] === "/")) index += 1
      index = Math.min(index + 2, to)
    } else {
      return false
    }
  }
  return true
}

// tsc looks at the node right after a declaration: a different name with a body
// is the implementation its signature lost, and anything else is a missing one
function reportsMissingImplementation(position: OverloadPosition, lists: Node[][], source: string): boolean {
  const declaration = position.declaration
  const children = lists[position.list]!
  const next = position.item + 1
  if (next < children.length) {
    const followingNode = children[next]!
    const following = overloadOf(followingNode, source)
    if (following) {
      if (consecutive(children[position.item]!, followingNode, source)) {
        if (following.name) {
          if (declaration.name === following.name) return false
        } else {
          return false
        }
        if (following.hasBody) return true
      }
    }
  }
  // a constructor and an abstract method carry their own message
  return !declaration.abstract
}

function overloadContainer(lists: Node[][], ambient: boolean, source: string): boolean {
  const groups = new Map<
    string,
    { previous: OverloadPosition | null; bodySeen: boolean; lastNonAmbient: OverloadPosition | null }
  >()

  for (const [list, children] of lists.entries()) {
    for (const [item, child] of children.entries()) {
      const declaration = overloadOf(child, source)
      if (!declaration?.name) continue
      declaration.ambient ||= ambient

      const group = groups.get(declaration.name) ?? { previous: null, bodySeen: false, lastNonAmbient: null }
      groups.set(declaration.name, group)
      const position: OverloadPosition = { list, item, declaration }

      // an ambient declaration leaves the overload list, so nothing has to follow it
      if (declaration.ambient) group.previous = null
      if (declaration.hasBody && group.bodySeen) {
        // a duplicate implementation, which tsc reports with its own code
      } else if (group.previous) {
        const previous = group.previous
        if (previous.list === list && !consecutive(children[previous.item]!, child, source)) {
          if (reportsMissingImplementation(previous, lists, source)) return true
        }
      }
      if (declaration.hasBody) group.bodySeen = true
      group.previous = position
      if (!declaration.ambient) group.lastNonAmbient = position
    }
  }

  for (const group of groups.values()) {
    const last = group.lastNonAmbient
    if (!last) continue
    if (last.declaration.hasBody || last.declaration.abstract || last.declaration.optional) continue
    if (reportsMissingImplementation(last, lists, source)) return true
  }
  return false
}

const FUNCTION_NODE_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "TSDeclareFunction",
  "TSEmptyBodyFunctionExpression",
])

function overloadsInNode(node: unknown, ambient: boolean, source: string, checked: Set<Node>): boolean {
  if (Array.isArray(node)) {
    for (const item of node) if (overloadsInNode(item, ambient, source, checked)) return true
    return false
  }
  if (!node || typeof node !== "object") return false
  const record = node as Node

  let inner = ambient
  if (record.type === "TSModuleDeclaration") inner ||= record.declare === true || record.global === true
  else if ((record.type === "ClassDeclaration" || record.type === "ClassExpression" || record.type === "TSEnumDeclaration") && record.declare === true) {
    inner = true
  }

  if (record.type === "Program") {
    if (overloadContainer([record.body as Node[]], inner, source)) return true
  } else if (FUNCTION_NODE_TYPES.has(record.type ?? "")) {
    const body = record.body as Node | null
    if (body?.type === "BlockStatement") {
      checked.add(body)
      if (overloadContainer([body.body as Node[]], inner, source)) return true
    }
  } else if (record.type === "BlockStatement") {
    if (!checked.has(record) && overloadContainer([record.body as Node[]], inner, source)) return true
  } else if (record.type === "StaticBlock" || record.type === "ClassBody" || record.type === "TSModuleBlock") {
    if (overloadContainer([record.body as Node[]], inner, source)) return true
  } else if (record.type === "SwitchStatement") {
    const lists = (record.cases as Node[]).map((clause) => clause.consequent as Node[])
    if (overloadContainer(lists, inner, source)) return true
  }

  for (const [key, value] of Object.entries(record)) {
    if (key === "parent") continue
    if (overloadsInNode(value, inner, source, checked)) return true
  }
  return false
}

function hasOverloadErrors(program: Program, lang: SourceLang, source: string): boolean {
  // a declaration file is ambient throughout
  if (lang === "dts") return false
  return overloadsInNode(program, false, source, new Set())
}

// yuku reports the ambient rules a declaration breaks while it parses: a
// `declare` modifier outside a module element, a module or global declaration
// outside the place tsc allows it, a global augmentation without the ambient
// context it needs, an initializer or an implementation in an ambient context,
// and a top-level `.d.ts` declaration that names neither `declare` nor `export`.
// oxc reports a part of them, at stages that do not say what yuku will report,
// so the rules read the containers and the ambient context the way yuku does.
type Placement = "file" | "module_block" | "nested"

// a `.d.ts` top level declaration needs one of the modifiers, except the forms
// that are ambient by themselves
function needsDeclareInDeclarationFile(node: Node): boolean {
  switch (node.type) {
    case "VariableDeclaration":
    case "FunctionDeclaration":
    case "TSDeclareFunction":
    case "ClassDeclaration":
    case "TSEnumDeclaration":
    case "TSModuleDeclaration":
      return node.declare !== true
    default:
      return false
  }
}

// `global { ... }` augments the global scope instead of naming a namespace
function isGlobalDeclaration(node: Node): boolean {
  return node.type === "TSModuleDeclaration" && node.global === true
}

// `module "m" { ... }` names its module with a string, which makes the module
// block it holds ambient wherever it sits
function isStringModule(node: Node): boolean {
  const id = node.id as Node | null | undefined
  return node.type === "TSModuleDeclaration" && node.kind === "module" && id?.type === "Literal"
}

function unwrapExport(node: Node): Node | null {
  if (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") {
    return (node.declaration as Node | null) ?? null
  }
  return node
}

// one statement, at the place it sits: a `declare` repeats an ambient context
// (TS1038), a nested module or `declare` is out of place (TS1234, TS1184), a
// global augmentation needs an external or ambient module (TS2669, TS2670), an
// ambient variable cannot have an initializer (TS1039), and a `.d.ts` top level
// declaration needs its modifier (TS1046)
function statementBreaksAmbient(
  statement: Node,
  placement: Placement,
  ambient: boolean,
  lang: SourceLang,
  isModule: boolean,
): boolean {
  const declares = statement.declare === true

  // the top level of a `.d.ts` file is ambient without a declaration context of
  // its own, so `declare` there is how a global is declared rather than a repeat
  if (declares && ambient && !(placement === "file" && lang === "dts")) return true

  if (placement === "file" && lang === "dts" && needsDeclareInDeclarationFile(statement)) return true

  if (placement === "nested") {
    const declaration = unwrapExport(statement)
    if (!declaration) return false
    // a nested `namespace` is a rule of its own, which yuku leaves out
    if (isGlobalDeclaration(declaration) || isStringModule(declaration)) return true
    return declaration.type !== "TSModuleDeclaration" && declaration.declare === true
  }

  if (isGlobalDeclaration(statement)) {
    if (placement === "file" && !isModule) return true
    if (placement !== "module_block" && !declares && !ambient) return true
  }

  // a const keeps its initializer in an ambient context, and tsc reports the
  // non-literal ones with a code of their own
  if (statement.type === "VariableDeclaration" && (ambient || declares) && statement.kind !== "const") {
    const declarators = statement.declarations as Node[]
    if (declarators.some((declarator) => declarator.init != null)) return true
  }

  return false
}

// a module block also decides the global augmentations it holds: only an ambient
// module declaration makes them legal (TS2669), and it supplies the `declare`
// they would otherwise need (TS2670). a `global` block runs no such rule.
function statementListBreaksAmbient(
  statements: Node[],
  placement: Placement,
  ambient: boolean,
  lang: SourceLang,
  isModule: boolean,
  ambientModule: boolean | null,
): boolean {
  for (const statement of statements) {
    if (statementBreaksAmbient(statement, placement, ambient, lang, isModule)) return true
    if (ambientModule !== null && isGlobalDeclaration(statement)) {
      if (!ambientModule) return true
      if (statement.declare !== true && !ambient) return true
    }
  }
  return false
}

// an ambient class reports a body it should not have (TS1183), and a field keeps
// an initializer only when it is readonly (TS1039). a parameter property declares
// a field, which only a constructor implementation can do (TS2369)
function classBodyBreaksAmbient(elements: Node[], ambient: boolean): boolean {
  for (const element of elements) {
    const value = element.value as Node | null | undefined
    if (element.type === "MethodDefinition" || element.type === "TSAbstractMethodDefinition") {
      if (ambient && value?.body != null) return true
      const params = (value?.params as Node[] | undefined) ?? []
      const implementation = element.kind === "constructor" && value?.body != null
      if (!implementation && params.some((param) => param.type === "TSParameterProperty")) return true
    } else if (
      element.type === "PropertyDefinition" ||
      element.type === "AccessorProperty" ||
      element.type === "TSAbstractPropertyDefinition"
    ) {
      if (value != null && element.readonly !== true && (element.declare === true || ambient)) return true
    }
  }
  return false
}

// a declaration's `declare` makes the body it holds ambient
function ambientErrorsInNode(node: unknown, ambient: boolean, lang: SourceLang, isModule: boolean): boolean {
  if (Array.isArray(node)) {
    for (const item of node) if (ambientErrorsInNode(item, ambient, lang, isModule)) return true
    return false
  }
  if (!node || typeof node !== "object") return false
  const record = node as Node
  const inner = ambient || record.declare === true

  switch (record.type) {
    case "Program":
      if (statementListBreaksAmbient(record.body as Node[], "file", inner, lang, isModule, null)) return true
      break
    case "TSModuleDeclaration": {
      const body = record.body as Node | null
      if (body?.type === "TSModuleBlock") {
        // the declaration around the block is the only one that knows whether it
        // is ambient, and a `global` block checks nothing of its own statements
        const ambientModule = isGlobalDeclaration(record) ? null : isStringModule(record)
        if (statementListBreaksAmbient(body.body as Node[], "module_block", inner, lang, isModule, ambientModule)) {
          return true
        }
      }
      break
    }
    case "ClassBody":
      if (classBodyBreaksAmbient(record.body as Node[], inner)) return true
      break
    case "FunctionDeclaration":
    case "TSDeclareFunction":
      // an implementation cannot be declared in an ambient context
      if (inner && (record.body as Node | null) != null) return true
      break
    case "BlockStatement":
      if (statementListBreaksAmbient(record.body as Node[], "nested", inner, lang, isModule, null)) return true
      break
    case "StaticBlock":
      if (statementListBreaksAmbient(record.body as Node[], "nested", inner, lang, isModule, null)) return true
      break
    case "SwitchCase":
      if (statementListBreaksAmbient(record.consequent as Node[], "nested", inner, lang, isModule, null)) return true
      break
    case "IfStatement": {
      for (const clause of [record.consequent, record.alternate] as (Node | null)[]) {
        if (clause && statementBreaksAmbient(clause, "nested", inner, lang, isModule)) return true
      }
      break
    }
    case "WhileStatement":
    case "DoWhileStatement":
    case "ForStatement":
    case "ForInStatement":
    case "ForOfStatement":
    case "LabeledStatement":
    case "WithStatement": {
      const body = record.body as Node | null
      if (body && statementBreaksAmbient(body, "nested", inner, lang, isModule)) return true
      break
    }
  }

  for (const [key, value] of Object.entries(record)) {
    if (key === "parent") continue
    if (ambientErrorsInNode(value, inner, lang, isModule)) return true
  }
  return false
}

function hasAmbientErrors(program: Program, lang: SourceLang, isModule: boolean): boolean {
  // a `.d.ts` file is ambient throughout
  return ambientErrorsInNode(program, lang === "dts", lang, isModule)
}

function lineStarts(source: string): number[] {
  const starts = [0]
  for (let index = 0; index < source.length; index++) {
    const char = source[index]
    if (char === "\r" && source[index + 1] === "\n") index++
    if (char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029") starts.push(index + 1)
  }
  return starts
}

function tscReportsSemantic(source: string, filename: string, program: Program): boolean {
  const dir = mkdtempSync(join(tmpdir(), "classify-"))
  try {
    writeFileSync(join(dir, filename), source)
    const run = Bun.spawnSync([process.execPath, TSC, ...TSC_OPTIONS, filename], { cwd: dir })
    // tsc exits with 1 or 2 when it reports errors
    if (![0, 1, 2].includes(run.exitCode ?? -1)) throw new Error(`tsc failed: ${run.stderr}`)
    const lines = lineStarts(source)
    const names = nameStarts(program)
    const reports = new Map<string, { named: number; others: number }>()
    for (const line of run.stdout.toString().split("\n")) {
      if (!line.startsWith(`${filename}(`)) continue
      const match = /^[^(]*\((\d+),(\d+)\): error TS(\d+):/.exec(line)
      if (!match) continue
      const code = Number(match[3])
      if (TSC_EARLY_ERROR_CODES.has(code)) return true
      const offset = lines[Number(match[1]) - 1] + Number(match[2]) - 1
      if (TSC_EXPORT_CONFLICT_CODES.has(code) && names.has(offset)) return true
      if (!TSC_CONFLICT_CODES.has(code)) continue
      IDENTIFIER.lastIndex = offset
      const name = IDENTIFIER.exec(source)![0]
      const count = reports.get(name) ?? { named: 0, others: 0 }
      if (names.has(offset)) count.named++
      else count.others++
      reports.set(name, count)
    }
    return [...reports.values()].some((count) => count.named >= 2 && count.others === 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// TS specific forms like export = are legal in scripts and must not count
const ES_MODULE_NODE_TYPES = new Set([
  "ImportDeclaration",
  "ExportNamedDeclaration",
  "ExportDefaultDeclaration",
  "ExportAllDeclaration",
])

const hasEsModuleNodes = (program: Program) => program.body.some((node) => ES_MODULE_NODE_TYPES.has(node.type))

export function classify(source: string, lang: SourceLang, initialModule = false): Classification {
  const filename = `input.${lang === "dts" ? "d.ts" : lang}`
  const isTs = lang === "ts" || lang === "tsx" || lang === "dts"

  const parse: Parse = (sourceType, showSemanticErrors) => {
    const result = parseSync(filename, source, { lang, astType: isTs ? "ts" : "js", sourceType, showSemanticErrors })
    const errors = isTs
      ? dropMemberRedeclarations(result.errors, result.program)
      : dropIfClauseRedeclarations(result.errors, result.program)
    return { errors, program: result.program }
  }

  const initial: SourceType = initialModule ? "module" : "script"
  const opposite: SourceType = initialModule ? "script" : "module"

  const { triggers, ...verdict } = resolve(parse, initial, opposite)
  let { folder, mode } = verdict

  if (folder !== "pass" && anyMatch(triggers, FORCE_FAIL_MODULE_MESSAGES)) {
    folder = "fail"
    mode = "module"
  }

  // yuku only parses TypeScript so files oxc cannot parse are untestable, except
  // where the error is one of the ambient rules: yuku parses the declaration and
  // reports the rule from its own pass, so the file is a semantic test after all
  if (isTs && folder === "fail") {
    if (!hasAmbientErrors(parse(mode, false).program, lang, mode === "module")) {
      return { folder: "skip", asModule: false }
    }
    folder = "semantic"
  }

  if (folder === "semantic" && mode === "script" && allMatch(triggers, STRICT_ONLY_MESSAGES)) {
    mode = "module"
  }

  // yuku rejects ES module declarations outside modules even where oxc
  // parses TypeScript scripts without complaint
  if (
    folder === "pass" &&
    mode === "script" &&
    hasEsModuleNodes(parse("script", false).program) &&
    parse("module", true).errors.length === 0
  ) {
    mode = "module"
  }

  // yuku reports a name conflict between bindings, a duplicate name in an object
  // literal, an overload without its implementation, and the ambient rule a
  // declaration breaks, of which oxc reports only a class body's share of the
  // overloads and a part of the ambient rules
  if (isTs && folder === "pass") {
    const program = parse(mode, false).program
    if (
      hasDuplicateObjectNames(program) ||
      hasOverloadErrors(program, lang, source) ||
      hasAmbientErrors(program, lang, mode === "module") ||
      tscReportsSemantic(source, filename, program)
    ) {
      folder = "semantic"
    }
  }

  return { folder, asModule: mode === "module" }
}

function resolve(parse: Parse, initial: SourceType, opposite: SourceType): Verdict {
  const initialSyntax = parse(initial, false).errors

  if (initialSyntax.length > 0) {
    if (anyMatch(initialSyntax, [REDECLARATION_MESSAGE])) {
      return { folder: "semantic", mode: initial, triggers: initialSyntax }
    }

    const oppositeSyntax = parse(opposite, false).errors
    if (oppositeSyntax.length > 0) {
      const triggers = [...initialSyntax, ...oppositeSyntax]
      return { folder: anyMatch(triggers, SEMANTIC_ERROR_MESSAGES) ? "semantic" : "fail", mode: initial, triggers }
    }

    // valid in the opposite mode, but known semantic errors are a stronger
    // test asserted in the initial mode
    if (anyMatch(initialSyntax, SEMANTIC_ERROR_MESSAGES)) {
      return { folder: "semantic", mode: initial, triggers: initialSyntax }
    }

    const oppositeFull = parse(opposite, true).errors
    return oppositeFull.length > 0
      ? { folder: "semantic", mode: opposite, triggers: oppositeFull }
      : { folder: "pass", mode: opposite, triggers: [] }
  }

  const initialFull = parse(initial, true).errors
  if (initialFull.length > 0) {
    return { folder: "semantic", mode: initial, triggers: initialFull }
  }

  // fully valid in the initial mode, so a misbehaving opposite mode is a
  // stronger assertion than a plain pass
  const oppositeSyntax = parse(opposite, false).errors
  if (oppositeSyntax.length > 0) {
    return { folder: anyMatch(oppositeSyntax, SEMANTIC_ERROR_MESSAGES) ? "semantic" : "fail", mode: opposite, triggers: oppositeSyntax }
  }

  const oppositeFull = parse(opposite, true).errors
  if (oppositeFull.length > 0) {
    return { folder: "semantic", mode: opposite, triggers: oppositeFull }
  }

  return { folder: "pass", mode: initial, triggers: [] }
}
