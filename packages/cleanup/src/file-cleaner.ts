import { Node, SyntaxKind, VariableDeclarationKind, type CallExpression, type Project, type SourceFile, type VariableDeclaration, type ts } from "ts-morph";
import type { CallSiteKind, CleanupCallSite } from "@expilot/contracts";
import { isNullish, isTruthy, isJsxTextSafe, jsxAttributeString, literalText, type Lit, type QuoteStyle } from "./lit.js";
import { removeUnusedImports } from "./imports.js";

/**
 * Rewrites one source file so that every experiment call site for `flagKey` behaves as if only `chosenKey` existed.
 *
 * The approach is a recursive text renderer over the ts-morph AST. Nothing is mutated in place: `render(node)` returns the
 * replacement text for a node (or REMOVED), unchanged subtrees are copied byte for byte, so the resulting diff stays minimal.
 *
 * Safety rules (never guess):
 *  - an experiment result is only collapsed when EVERY use of it is `.variant` or `.value`. Passing the flag along, a null
 *    check, `.enabled`, destructuring and so on leave the whole binding untouched and report a manual call site.
 *  - values derived from the flag (`const variant = flag?.variant ?? "control"`, `const on = variant === "x"`, object-map
 *    lookups) are propagated only through const, non-exported, single declarations whose every reference can be replaced.
 *  - only expressions that depend on the experiment are folded; unrelated constants are never touched.
 */

export interface FoldTarget {
  readonly flagKey: string;
  readonly chosenKey: string;
  readonly chosenValue: string | number | boolean;
}

export interface FileOutcome {
  readonly relPath: string;
  readonly original: string;
  readonly updated: string;
  readonly sites: CleanupCallSite[];
  readonly callSitesCollapsed: number;
  readonly deadBranchesRemoved: number;
  readonly importsRemoved: string[];
}

const REMOVED = Symbol("removed");
type Rendered = string | typeof REMOVED;
type Edit = { s: number; e: number; text: string };
type Red = { t: "lit"; lit: Lit } | { t: "node"; node: Node; changed: boolean };

interface MapInfo {
  readonly entries: Map<string, Lit | null>;
}

const FLAG_PROPS = new Set(["variant", "value"]);

const PRIMARY_KINDS = new Set<SyntaxKind>([
  SyntaxKind.Identifier,
  SyntaxKind.StringLiteral,
  SyntaxKind.NumericLiteral,
  SyntaxKind.BigIntLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateExpression,
  SyntaxKind.RegularExpressionLiteral,
  SyntaxKind.TrueKeyword,
  SyntaxKind.FalseKeyword,
  SyntaxKind.NullKeyword,
  SyntaxKind.ThisKeyword,
  SyntaxKind.ParenthesizedExpression,
  SyntaxKind.ArrayLiteralExpression,
  SyntaxKind.ObjectLiteralExpression,
  SyntaxKind.CallExpression,
  SyntaxKind.NewExpression,
  SyntaxKind.PropertyAccessExpression,
  SyntaxKind.ElementAccessExpression,
  SyntaxKind.TaggedTemplateExpression,
  SyntaxKind.JsxElement,
  SyntaxKind.JsxSelfClosingElement,
  SyntaxKind.JsxFragment,
  SyntaxKind.NonNullExpression,
]);

const CONTAINER_KINDS = new Set<SyntaxKind>([
  SyntaxKind.Block,
  SyntaxKind.SourceFile,
  SyntaxKind.CaseClause,
  SyntaxKind.DefaultClause,
  SyntaxKind.ModuleBlock,
]);

/** Statements that are safe to delete when they can never run (after a terminal return/throw). */
const DEAD_REMOVABLE = new Set<SyntaxKind>([
  SyntaxKind.ExpressionStatement,
  SyntaxKind.ReturnStatement,
  SyntaxKind.ThrowStatement,
  SyntaxKind.IfStatement,
  SyntaxKind.Block,
  SyntaxKind.ForStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.ForInStatement,
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
  SyntaxKind.TryStatement,
  SyntaxKind.SwitchStatement,
  SyntaxKind.BreakStatement,
  SyntaxKind.ContinueStatement,
]);

const BREAKABLE = new Set<SyntaxKind>([
  SyntaxKind.ForStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.ForInStatement,
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
  SyntaxKind.SwitchStatement,
]);

const isFlagProp = (name: string): boolean => FLAG_PROPS.has(name);

function isWrite(pa: Node): boolean {
  const p = pa.getParent();
  if (!p) return false;
  if (Node.isBinaryExpression(p) && p.getLeft() === pa) {
    const k = p.getOperatorToken().getKind();
    return k >= SyntaxKind.FirstAssignment && k <= SyntaxKind.LastAssignment;
  }
  if (Node.isPrefixUnaryExpression(p) || Node.isPostfixUnaryExpression(p)) {
    const k = p.getOperatorToken();
    return k === SyntaxKind.PlusPlusToken || k === SyntaxKind.MinusMinusToken;
  }
  return Node.isDeleteExpression(p);
}

function calleeKind(call: Node): "getExperimentFlag" | "useExperiment" | undefined {
  if (!Node.isCallExpression(call)) return undefined;
  const callee = call.getExpression();
  const name = Node.isIdentifier(callee)
    ? callee.getText()
    : Node.isPropertyAccessExpression(callee)
      ? callee.getName()
      : undefined;
  return name === "getExperimentFlag" || name === "useExperiment" ? name : undefined;
}

function isJump(stmt: Node): boolean {
  return (
    Node.isBreakStatement(stmt) || Node.isReturnStatement(stmt) || Node.isThrowStatement(stmt) || Node.isContinueStatement(stmt)
  );
}

function endsWithJump(stmt: Node | undefined): boolean {
  if (!stmt) return false;
  if (isJump(stmt)) return true;
  if (Node.isBlock(stmt)) return endsWithJump(stmt.getStatements().at(-1));
  if (Node.isIfStatement(stmt)) {
    const e = stmt.getElseStatement();
    return e !== undefined && endsWithJump(stmt.getThenStatement()) && endsWithJump(e);
  }
  return false;
}

function isTerminal(stmt: Node | undefined): boolean {
  return stmt !== undefined && (Node.isReturnStatement(stmt) || Node.isThrowStatement(stmt) || Node.isContinueStatement(stmt));
}

function isLexicalDecl(stmt: Node): boolean {
  if (Node.isVariableStatement(stmt)) return stmt.getDeclarationKind() !== VariableDeclarationKind.Var;
  return (
    Node.isClassDeclaration(stmt) ||
    Node.isFunctionDeclaration(stmt) ||
    Node.isEnumDeclaration(stmt) ||
    Node.isInterfaceDeclaration(stmt) ||
    Node.isTypeAliasDeclaration(stmt)
  );
}

function hasMultilineTemplate(text: string): boolean {
  return /`[^`]*\n[^`]*`/.test(text);
}

function dedentLines(text: string, outer: string, inner: string): string {
  if (inner === outer || !inner.startsWith(outer) || hasMultilineTemplate(text)) return text;
  return text
    .split("\n")
    .map((line, i) => (i > 0 && line.startsWith(inner) ? outer + line.slice(inner.length) : line))
    .join("\n");
}

export class FileCleaner {
  private readonly text: string;
  private readonly quote: QuoteStyle;
  private readonly checker: ts.TypeChecker;
  private readonly sites: CleanupCallSite[] = [];
  private readonly siteKeys = new Set<string>();
  private readonly deadCounted = new Set<Node>();
  private readonly evalMemo = new Map<Node, Lit | null>();
  private readonly aliasMemo = new Map<VariableDeclaration, Lit | null | "pending">();
  private readonly mapMemo = new Map<VariableDeclaration, MapInfo | null | "pending">();
  private readonly declByCompiler = new Map<ts.Node, VariableDeclaration>();
  private readonly safeBindings = new Set<VariableDeclaration>();
  private readonly safeSymbols = new Set<ts.Symbol>();
  private readonly inlineRefs = new Set<Node>();
  private readonly terminalIfs = new Set<Node>();
  private idsByText: Map<string, Node[]> | undefined;
  private collapsed = 0;
  private dead = 0;

  constructor(
    private readonly sf: SourceFile,
    private readonly relPath: string,
    private readonly target: FoldTarget,
    project: Project,
  ) {
    this.text = sf.getFullText();
    this.checker = project.getTypeChecker().compilerObject;
    const literals = sf.getDescendantsOfKind(SyntaxKind.StringLiteral);
    const singles = literals.filter((l) => l.getText().startsWith("'")).length;
    this.quote = singles > literals.length - singles ? "'" : '"';
  }

  run(): FileOutcome {
    this.discover();
    let updated = this.text;
    let importsRemoved: string[] = [];
    if (this.safeBindings.size > 0 || this.inlineRefs.size > 0) {
      const rendered = this.render(this.sf);
      const body = typeof rendered === "string" ? rendered : this.text;
      const cleaned = removeUnusedImports(this.text, body, this.sf.getBaseName());
      updated = cleaned.text;
      importsRemoved = cleaned.removed;
    }
    return {
      relPath: this.relPath,
      original: this.text,
      updated,
      sites: this.sites,
      callSitesCollapsed: updated === this.text ? 0 : this.collapsed,
      deadBranchesRemoved: updated === this.text ? 0 : this.dead,
      importsRemoved,
    };
  }

  // ------------------------------------------------------------------ discovery

  private addSite(node: Node, kind: CallSiteKind, action: "collapse" | "manual", note: string | null): void {
    const line = node.getStartLineNumber();
    const key = `${line}:${kind}:${action}:${note ?? ""}`;
    if (this.siteKeys.has(key)) return;
    this.siteKeys.add(key);
    this.sites.push({ file: this.relPath, line, kind, action, note });
  }

  private markDead(node: Node): void {
    if (this.deadCounted.has(node)) return;
    this.deadCounted.add(node);
    this.dead += 1;
  }

  private staticString(arg: Node): string | undefined {
    if (Node.isStringLiteral(arg) || Node.isNoSubstitutionTemplateLiteral(arg)) return arg.getLiteralText();
    const v = arg.getType().getLiteralValue();
    return typeof v === "string" ? v : undefined;
  }

  /** Outermost wrapper (await, parentheses, non-null, `as`) around an experiment call. */
  private climb(call: Node): Node {
    let cur = call;
    for (;;) {
      const p = cur.getParent();
      if (
        p &&
        (Node.isAwaitExpression(p) ||
          Node.isParenthesizedExpression(p) ||
          Node.isNonNullExpression(p) ||
          Node.isAsExpression(p) ||
          Node.isSatisfiesExpression(p) ||
          Node.isTypeAssertion(p))
      ) {
        cur = p;
      } else return cur;
    }
  }

  private climbRef(id: Node): Node {
    let cur = id;
    for (;;) {
      const p = cur.getParent();
      if (p && (Node.isParenthesizedExpression(p) || Node.isNonNullExpression(p))) cur = p;
      else return cur;
    }
  }

  private discover(): void {
    for (const vd of this.sf.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) this.declByCompiler.set(vd.compilerNode, vd);
    for (const call of this.sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const kind = calleeKind(call);
      const arg = call.getArguments()[0];
      if (!kind || !arg) continue;
      const name = this.staticString(arg);
      if (name === undefined) {
        this.addSite(call, "unsupported", "manual", `flag name passed to ${kind}() is not a statically known string, cannot tell whether it targets "${this.target.flagKey}"`);
        continue;
      }
      if (name === this.target.flagKey) this.classifyCall(call, kind);
    }
  }

  private classifyCall(call: Node, kind: "getExperimentFlag" | "useExperiment"): void {
    const ref = this.climb(call);
    const parent = ref.getParent();
    if (parent && Node.isVariableDeclaration(parent) && parent.getInitializer() === ref) {
      const problem = this.registerBinding(parent);
      if (problem) this.addSite(call, kind, "manual", problem);
      else {
        this.collapsed += 1;
        this.addSite(call, kind, "collapse", null);
      }
      return;
    }
    if (parent && Node.isPropertyAccessExpression(parent) && parent.getExpression() === ref && isFlagProp(parent.getName()) && !isWrite(parent)) {
      this.inlineRefs.add(ref);
      this.collapsed += 1;
      this.addSite(call, kind, "collapse", null);
      return;
    }
    this.addSite(call, kind, "manual", `the ${kind}() result is used as a value (passed, returned, spread, destructured or used other than .variant/.value), so it cannot be collapsed safely`);
  }

  /** Returns a problem description, or null after registering the binding as safely collapsible. */
  private registerBinding(decl: VariableDeclaration): string | null {
    const nameNode = decl.getNameNode();
    if (!Node.isIdentifier(nameNode)) return "the experiment result is destructured, which cannot be collapsed safely";
    const list = decl.getParent();
    const stmt = list.getParent();
    if (!Node.isVariableDeclarationList(list) || !Node.isVariableStatement(stmt)) return "the experiment result is declared outside a plain variable statement";
    if (list.getDeclarations().length !== 1) return "the experiment result shares a declaration statement with other variables";
    if (list.getDeclarationKind() !== VariableDeclarationKind.Const) return "the experiment result is not declared with const";
    if (stmt.isExported()) return "the experiment result is exported and may be used by other files";
    const name = nameNode.getText();
    const { refs, blocked } = this.collectRefs(decl);
    if (blocked) return `\`${name}\` is re-exported, so it cannot be collapsed safely`;
    for (const r of refs) {
      const outer = this.climbRef(r);
      const p = outer.getParent();
      const ok = p && Node.isPropertyAccessExpression(p) && p.getExpression() === outer && isFlagProp(p.getName()) && !isWrite(p);
      if (!ok) {
        return `\`${name}\` is used on line ${r.getStartLineNumber()} other than as .variant/.value (for example passed along, null-checked or read as .enabled), so it cannot be collapsed safely`;
      }
    }
    this.safeBindings.add(decl);
    const sym = nameNode.getSymbol()?.compilerSymbol;
    if (sym) this.safeSymbols.add(sym);
    return null;
  }

  // ------------------------------------------------------------------ symbols and references

  private symbolOfRef(id: Node): ts.Symbol | undefined {
    const p = id.getParent();
    if (p && Node.isShorthandPropertyAssignment(p) && p.getNameNode() === id) {
      return this.checker.getShorthandAssignmentValueSymbol(p.compilerNode);
    }
    return id.getSymbol()?.compilerSymbol;
  }

  private identifiersNamed(name: string): Node[] {
    if (!this.idsByText) {
      this.idsByText = new Map();
      for (const id of this.sf.getDescendantsOfKind(SyntaxKind.Identifier)) {
        const list = this.idsByText.get(id.getText());
        if (list) list.push(id);
        else this.idsByText.set(id.getText(), [id]);
      }
    }
    return this.idsByText.get(name) ?? [];
  }

  /** References to `decl` in this file. `blocked` when a reference sits somewhere a literal cannot replace it. */
  private collectRefs(decl: VariableDeclaration): { refs: Node[]; blocked: boolean } {
    const nameNode = decl.getNameNode();
    const sym = nameNode.getSymbol()?.compilerSymbol;
    const refs: Node[] = [];
    let blocked = false;
    if (!sym) return { refs, blocked: true };
    for (const id of this.identifiersNamed(nameNode.getText())) {
      if (id === nameNode) continue;
      const p = id.getParent();
      if (p && (Node.isExportSpecifier(p) || Node.isExportAssignment(p))) {
        blocked = true;
        continue;
      }
      if (this.symbolOfRef(id) !== sym) continue;
      if (p && Node.isTypeQuery(p)) blocked = true;
      refs.push(id);
    }
    return { refs, blocked };
  }

  private declOfIdentifier(id: Node): VariableDeclaration | undefined {
    const sym = this.symbolOfRef(id);
    const d = sym?.valueDeclaration;
    return d ? this.declByCompiler.get(d) : undefined;
  }

  private isFlagExpr(x: Node): boolean {
    if (this.inlineRefs.has(x)) return true;
    let cur = x;
    while (Node.isParenthesizedExpression(cur) || Node.isNonNullExpression(cur)) {
      cur = cur.getExpression();
      if (this.inlineRefs.has(cur)) return true;
    }
    if (!Node.isIdentifier(cur)) return false;
    const sym = this.symbolOfRef(cur);
    return sym !== undefined && this.safeSymbols.has(sym);
  }

  // ------------------------------------------------------------------ static evaluation

  private eval(n: Node): Lit | null {
    const cached = this.evalMemo.get(n);
    if (cached !== undefined) return cached;
    const r = this.evalUncached(n);
    this.evalMemo.set(n, r);
    return r;
  }

  private evalT(n: Node): Lit | null {
    return this.eval(n) ?? this.typeLiteral(n);
  }

  private typeLiteral(n: Node): Lit | null {
    if (!(Node.isIdentifier(n) || Node.isPropertyAccessExpression(n) || Node.isElementAccessExpression(n))) return null;
    const t = n.getType();
    const v = t.getLiteralValue();
    if (typeof v === "string" || typeof v === "number") return { v, derived: false };
    if (t.isBooleanLiteral()) return { v: t.getText() === "true", derived: false };
    return null;
  }

  private evalUncached(n: Node): Lit | null {
    if (Node.isStringLiteral(n) || Node.isNoSubstitutionTemplateLiteral(n)) return { v: n.getLiteralText(), derived: false };
    if (Node.isNumericLiteral(n)) return { v: n.getLiteralValue(), derived: false };
    switch (n.getKind()) {
      case SyntaxKind.TrueKeyword:
        return { v: true, derived: false };
      case SyntaxKind.FalseKeyword:
        return { v: false, derived: false };
      case SyntaxKind.NullKeyword:
        return { v: null, derived: false };
      default:
    }
    if (
      Node.isParenthesizedExpression(n) ||
      Node.isNonNullExpression(n) ||
      Node.isAsExpression(n) ||
      Node.isSatisfiesExpression(n) ||
      Node.isTypeAssertion(n)
    ) {
      return this.eval(n.getExpression());
    }
    if (Node.isPrefixUnaryExpression(n)) {
      if (n.getOperatorToken() !== SyntaxKind.ExclamationToken) return null;
      const o = this.eval(n.getOperand());
      return o ? { v: !isTruthy(o.v), derived: o.derived } : null;
    }
    if (Node.isPropertyAccessExpression(n)) {
      const name = n.getName();
      if (!isFlagProp(name) || !this.isFlagExpr(n.getExpression())) return null;
      return { v: name === "variant" ? this.target.chosenKey : this.target.chosenValue, derived: true };
    }
    if (Node.isElementAccessExpression(n)) return this.evalMapLookup(n);
    if (Node.isIdentifier(n)) return this.evalIdentifier(n);
    if (Node.isConditionalExpression(n)) {
      const c = this.eval(n.getCondition());
      if (!c?.derived) return null;
      const b = this.eval(isTruthy(c.v) ? n.getWhenTrue() : n.getWhenFalse());
      return b ? { v: b.v, derived: true } : null;
    }
    if (Node.isBinaryExpression(n)) return this.evalBinary(n);
    if (Node.isCallExpression(n)) return this.evalStringCall(n);
    return null;
  }

  /** The global `String(x)` with an experiment-derived argument folds to the string itself: `String(flag.value)` becomes `"Treat copy"`, not `String("Treat copy")`. */
  private evalStringCall(n: CallExpression): Lit | null {
    const callee = n.getExpression();
    const [arg, ...rest] = n.getArguments();
    if (!Node.isIdentifier(callee) || callee.getText() !== "String" || !arg || rest.length > 0 || Node.isSpreadElement(arg)) return null;
    const decls = this.symbolOfRef(callee)?.declarations ?? [];
    if (decls.length === 0 || !decls.every((d) => d.getSourceFile().isDeclarationFile)) return null;
    const a = this.eval(arg);
    return a?.derived ? { v: String(a.v), derived: true } : null;
  }

  private evalIdentifier(id: Node): Lit | null {
    if (id.getText() === "undefined" && !this.symbolOfRef(id)?.valueDeclaration) return { v: undefined, derived: false };
    const p = id.getParent();
    if (p && Node.isVariableDeclaration(p) && p.getNameNode() === id) return null;
    const decl = this.declOfIdentifier(id);
    return decl ? this.aliasValue(decl) : null;
  }

  private evalBinary(n: Node): Lit | null {
    if (!Node.isBinaryExpression(n)) return null;
    const op = n.getOperatorToken().getKind();
    if (op === SyntaxKind.AmpersandAmpersandToken || op === SyntaxKind.BarBarToken || op === SyntaxKind.QuestionQuestionToken) {
      const l = this.eval(n.getLeft());
      if (!l?.derived) return null;
      const keepLeft =
        op === SyntaxKind.AmpersandAmpersandToken ? !isTruthy(l.v) : op === SyntaxKind.BarBarToken ? isTruthy(l.v) : !isNullish(l.v);
      if (keepLeft) return l;
      const r = this.eval(n.getRight());
      return r ? { v: r.v, derived: true } : null;
    }
    const isEq = op === SyntaxKind.EqualsEqualsEqualsToken || op === SyntaxKind.EqualsEqualsToken;
    const isNe = op === SyntaxKind.ExclamationEqualsEqualsToken || op === SyntaxKind.ExclamationEqualsToken;
    if (!isEq && !isNe) return null;
    const l = this.evalT(n.getLeft());
    const r = this.evalT(n.getRight());
    if (!l || !r || !(l.derived || r.derived)) return null;
    const strict = op === SyntaxKind.EqualsEqualsEqualsToken || op === SyntaxKind.ExclamationEqualsEqualsToken;
    // eslint-disable-next-line eqeqeq
    const same = strict ? l.v === r.v : l.v == r.v;
    return { v: isEq ? same : !same, derived: true };
  }

  /** A const, non-exported, single declaration whose initializer is a flag-derived literal and whose references can all be replaced. */
  private aliasValue(decl: VariableDeclaration): Lit | null {
    const memo = this.aliasMemo.get(decl);
    if (memo === "pending") return null;
    if (memo !== undefined) return memo;
    this.aliasMemo.set(decl, "pending");
    let result: Lit | null = null;
    const nameNode = decl.getNameNode();
    const init = decl.getInitializer();
    const list = decl.getParent();
    const stmt = list.getParent();
    if (
      Node.isIdentifier(nameNode) &&
      init &&
      Node.isVariableDeclarationList(list) &&
      Node.isVariableStatement(stmt) &&
      list.getDeclarationKind() === VariableDeclarationKind.Const &&
      list.getDeclarations().length === 1 &&
      !stmt.isExported() &&
      !this.safeBindings.has(decl)
    ) {
      const lit = this.eval(init);
      if (lit?.derived && !this.collectRefs(decl).blocked) result = lit;
    }
    this.aliasMemo.set(decl, result);
    return result;
  }

  private literalOf(n: Node | undefined): Lit | null {
    if (!n) return null;
    if (Node.isStringLiteral(n) || Node.isNoSubstitutionTemplateLiteral(n) || Node.isNumericLiteral(n)) return this.eval(n);
    const k = n.getKind();
    return k === SyntaxKind.TrueKeyword || k === SyntaxKind.FalseKeyword || k === SyntaxKind.NullKeyword ? this.eval(n) : null;
  }

  /** `const MAP = { control: "a", other: "b" }` where every reference is `MAP[<flag derived key>]`. */
  private mapInfo(decl: VariableDeclaration): MapInfo | null {
    const memo = this.mapMemo.get(decl);
    if (memo === "pending") return null;
    if (memo !== undefined) return memo;
    this.mapMemo.set(decl, "pending");
    const result = this.computeMapInfo(decl);
    this.mapMemo.set(decl, result);
    return result;
  }

  private computeMapInfo(decl: VariableDeclaration): MapInfo | null {
    const nameNode = decl.getNameNode();
    const init = decl.getInitializer();
    const list = decl.getParent();
    const stmt = list.getParent();
    if (
      !Node.isIdentifier(nameNode) ||
      !init ||
      !Node.isObjectLiteralExpression(init) ||
      !Node.isVariableDeclarationList(list) ||
      !Node.isVariableStatement(stmt) ||
      list.getDeclarationKind() !== VariableDeclarationKind.Const ||
      list.getDeclarations().length !== 1 ||
      stmt.isExported()
    ) {
      return null;
    }
    const entries = new Map<string, Lit | null>();
    for (const prop of init.getProperties()) {
      if (!Node.isPropertyAssignment(prop)) return null;
      const nm = prop.getNameNode();
      if (!(Node.isIdentifier(nm) || Node.isStringLiteral(nm) || Node.isNumericLiteral(nm))) return null;
      const key = Node.isStringLiteral(nm) ? nm.getLiteralText() : nm.getText();
      entries.set(key, this.literalOf(prop.getInitializer()));
    }
    const { refs, blocked } = this.collectRefs(decl);
    if (blocked || refs.length === 0) return null;
    for (const r of refs) {
      const p = r.getParent();
      if (!p || !Node.isElementAccessExpression(p) || p.getExpression() !== r || isWrite(p)) return null;
      const key = this.eval(p.getArgumentExpression() as Node);
      if (!key?.derived || (typeof key.v !== "string" && typeof key.v !== "number")) return null;
      if (!entries.get(String(key.v))) return null;
    }
    return { entries };
  }

  private evalMapLookup(n: Node): Lit | null {
    if (!Node.isElementAccessExpression(n)) return null;
    const expr = n.getExpression();
    const arg = n.getArgumentExpression();
    if (!Node.isIdentifier(expr) || !arg) return null;
    const decl = this.declOfIdentifier(expr);
    const info = decl ? this.mapInfo(decl) : null;
    if (!info) return null;
    const key = this.eval(arg);
    if (!key?.derived || (typeof key.v !== "string" && typeof key.v !== "number")) return null;
    const value = info.entries.get(String(key.v));
    return value ? { v: value.v, derived: true } : null;
  }

  private isRemovableDeclStatement(stmt: Node): boolean {
    if (!Node.isVariableStatement(stmt)) return false;
    const decls = stmt.getDeclarations();
    const d = decls[0];
    if (decls.length !== 1 || !d) return false;
    return this.safeBindings.has(d) || this.aliasValue(d) !== null || this.mapInfo(d) !== null;
  }

  // ------------------------------------------------------------------ reduction (expression folding)

  private reduce(n: Node): Red {
    const lit = this.eval(n);
    if (lit?.derived) return { t: "lit", lit };
    if (Node.isParenthesizedExpression(n)) {
      const r = this.reduce(n.getExpression());
      return r.t === "lit" || r.changed ? r : { t: "node", node: n, changed: false };
    }
    if (Node.isConditionalExpression(n)) {
      const c = this.eval(n.getCondition());
      if (c?.derived) {
        this.addSite(n, "ternary", "collapse", null);
        const keep = isTruthy(c.v) ? n.getWhenTrue() : n.getWhenFalse();
        this.markDead(isTruthy(c.v) ? n.getWhenFalse() : n.getWhenTrue());
        return this.changed(this.reduce(keep));
      }
    }
    if (Node.isBinaryExpression(n)) {
      const op = n.getOperatorToken().getKind();
      const l = this.eval(n.getLeft());
      if (l?.derived) {
        const takeRight =
          (op === SyntaxKind.AmpersandAmpersandToken && isTruthy(l.v)) ||
          (op === SyntaxKind.BarBarToken && !isTruthy(l.v)) ||
          (op === SyntaxKind.QuestionQuestionToken && isNullish(l.v));
        if (takeRight) {
          this.addSite(n, "logical_and", "collapse", null);
          return this.changed(this.reduce(n.getRight()));
        }
      }
    }
    return { t: "node", node: n, changed: false };
  }

  private changed(r: Red): Red {
    return r.t === "lit" ? r : { ...r, changed: true };
  }

  private litText(lit: Lit): string {
    return literalText(lit.v, this.quote);
  }

  private markLitSite(n: Node): void {
    if (Node.isBinaryExpression(n)) {
      const op = n.getOperatorToken().getKind();
      if (op === SyntaxKind.AmpersandAmpersandToken || op === SyntaxKind.BarBarToken || op === SyntaxKind.QuestionQuestionToken) {
        this.addSite(n, "logical_and", "collapse", null);
        this.markDead(n.getRight());
      } else {
        this.addSite(n, "literal_compare", "collapse", null);
      }
    } else if (Node.isConditionalExpression(n)) {
      this.addSite(n, "ternary", "collapse", null);
      this.markDead(n);
    } else if (Node.isElementAccessExpression(n)) {
      this.addSite(n, "literal_compare", "collapse", "object map lookup keyed by the variation collapsed to one entry");
    }
  }

  private isPrimaryNode(r: Node, original: Node): boolean {
    if (!PRIMARY_KINDS.has(r.getKind())) return false;
    const p = original.getParent();
    const startsStatement = p && (Node.isExpressionStatement(p) || (Node.isArrowFunction(p) && p.getBody() === original));
    return !(startsStatement && Node.isObjectLiteralExpression(r));
  }

  private needsParens(replacement: Node, original: Node): boolean {
    if (this.isPrimaryNode(replacement, original)) return false;
    const p = original.getParent();
    if (!p) return false;
    if (Node.isExpressionStatement(p) && (Node.isObjectLiteralExpression(replacement) || Node.isFunctionExpression(replacement))) return true;
    if (Node.isArrowFunction(p) && Node.isObjectLiteralExpression(replacement)) return true;
    if (Node.isObjectLiteralExpression(replacement)) return false;
    switch (p.getKind()) {
      case SyntaxKind.ExpressionStatement:
      case SyntaxKind.VariableDeclaration:
      case SyntaxKind.ReturnStatement:
      case SyntaxKind.JsxExpression:
      case SyntaxKind.JsxAttribute:
      case SyntaxKind.PropertyAssignment:
      case SyntaxKind.ParenthesizedExpression:
      case SyntaxKind.ArrayLiteralExpression:
      case SyntaxKind.TemplateSpan:
      case SyntaxKind.ArrowFunction:
        return false;
      case SyntaxKind.ConditionalExpression:
        return Node.isConditionalExpression(p) && p.getCondition() === original;
      case SyntaxKind.CallExpression:
      case SyntaxKind.NewExpression:
        return (p as unknown as { getExpression(): Node }).getExpression() === original;
      default:
        return true;
    }
  }

  private lineIndent(pos: number): string {
    const lineStart = this.text.lastIndexOf("\n", pos - 1) + 1;
    const m = /^[ \t]*/.exec(this.text.slice(lineStart, pos));
    return m?.[0] ?? "";
  }

  private startsOwnLine(pos: number): boolean {
    const lineStart = this.text.lastIndexOf("\n", pos - 1) + 1;
    return /^[ \t]*$/.test(this.text.slice(lineStart, pos));
  }

  private reindent(text: string, chosen: Node, original: Node): string {
    if (!this.startsOwnLine(chosen.getStart())) return text;
    return dedentLines(text, this.lineIndent(original.getStart()), this.lineIndent(chosen.getStart()));
  }

  private emit(red: Red, original: Node): string {
    if (red.t === "lit") return this.litText(red.lit);
    const text = this.renderExpr(red.node);
    if (!red.changed) return text;
    const body = this.reindent(text, red.node, original);
    return this.needsParens(red.node, original) ? `(${body})` : body;
  }

  private renderExpr(n: Node): string {
    const r = this.render(n);
    return typeof r === "string" ? r : this.text.slice(n.getStart(), n.getEnd());
  }

  // ------------------------------------------------------------------ rendering

  private render(n: Node): Rendered {
    if (Node.isVariableStatement(n) && this.isRemovableDeclStatement(n)) return REMOVED;
    if (Node.isIfStatement(n)) {
      const r = this.renderIf(n);
      if (r !== null) return r;
    } else if (Node.isSwitchStatement(n)) {
      const r = this.renderSwitch(n);
      if (r !== null) return r;
    } else if (Node.isExpressionStatement(n)) {
      if (this.reduce(n.getExpression()).t === "lit") return REMOVED;
    } else if (Node.isJsxExpression(n)) {
      const r = this.renderJsxExpression(n);
      if (r !== null) return r;
    } else if (Node.isJsxAttribute(n)) {
      const r = this.renderJsxAttribute(n);
      if (r !== null) return r;
    } else if (Node.isShorthandPropertyAssignment(n)) {
      const lit = this.eval(n.getNameNode());
      if (lit?.derived) return `${n.getNameNode().getText()}: ${this.litText(lit)}`;
    }
    const red = this.reduce(n);
    if (red.t === "lit") {
      this.markLitSite(n);
      return this.litText(red.lit);
    }
    if (red.changed) return this.emit(red, n);
    return this.splice(n);
  }

  private splice(n: Node): string {
    const start = Node.isSourceFile(n) ? 0 : n.getStart();
    const end = Node.isSourceFile(n) ? this.text.length : n.getEnd();
    const children: Node[] = [];
    n.forEachChild((c) => {
      if (c.getKind() !== SyntaxKind.JSDoc) children.push(c);
    });
    return this.applyChildren(start, end, children);
  }

  private applyChildren(start: number, end: number, children: Node[]): string {
    const edits: Edit[] = [];
    const removed: Edit[] = [];
    let dead = false;
    for (const child of children) {
      const parent = child.getParent();
      if (dead && parent && CONTAINER_KINDS.has(parent.getKind()) && this.isDeadRemovable(child)) {
        removed.push(this.lineRange(child, start));
        this.markDead(child);
        continue;
      }
      const r = this.render(child);
      if (r === REMOVED) {
        this.handleRemoved(child, edits, removed, start);
        continue;
      }
      if (this.terminalIfs.has(child)) dead = true;
      const original = this.text.slice(child.getStart(), child.getEnd());
      if (r !== original) edits.push({ s: child.getStart(), e: child.getEnd(), text: r });
    }
    for (const range of this.mergeRemoved(removed)) edits.push(range);
    edits.sort((a, b) => b.s - a.s);
    let out = this.text.slice(start, end);
    for (const ed of edits) {
      out = out.slice(0, ed.s - start) + ed.text + out.slice(ed.e - start);
    }
    return out;
  }

  private isDeadRemovable(stmt: Node): boolean {
    if (DEAD_REMOVABLE.has(stmt.getKind())) return true;
    return Node.isVariableStatement(stmt) && stmt.getDeclarationKind() !== VariableDeclarationKind.Var;
  }

  private handleRemoved(child: Node, edits: Edit[], removed: Edit[], bound: number): void {
    const parent = child.getParent();
    if (parent && Node.isIfStatement(parent)) {
      if (parent.getElseStatement() === child) {
        edits.push({ s: parent.getThenStatement().getEnd(), e: child.getEnd(), text: "" });
        return;
      }
      edits.push({ s: child.getStart(), e: child.getEnd(), text: "{}" });
      return;
    }
    if (parent && (CONTAINER_KINDS.has(parent.getKind()) || Node.isJsxElement(parent) || Node.isJsxFragment(parent))) {
      removed.push(this.lineRange(child, bound));
      return;
    }
    edits.push({ s: child.getStart(), e: child.getEnd(), text: "{}" });
  }

  /** Whole-line range for a removed node (plus directly attached leading comments) when it is alone on its lines. */
  private lineRange(node: Node, bound: number): Edit {
    let s = node.getStart();
    const e0 = node.getEnd();
    const parent = node.getParent();
    const isFirstInFile = parent && Node.isSourceFile(parent) && parent.getStatements()[0] === node;
    if (!isFirstInFile && Node.isStatement(node)) {
      let cursorLine = this.lineNumberAt(s);
      const ranges = node.getLeadingCommentRanges();
      for (let i = ranges.length - 1; i >= 0; i--) {
        const cr = ranges[i];
        if (!cr) continue;
        const crStart = cr.getPos();
        const crEnd = cr.getEnd();
        if (crStart < bound) break;
        if (!this.startsOwnLine(crStart) || this.lineNumberAt(crEnd) + 1 !== cursorLine) break;
        s = crStart;
        cursorLine = this.lineNumberAt(crStart);
      }
    }
    const lineStart = this.text.lastIndexOf("\n", s - 1) + 1;
    let lineEnd = this.text.indexOf("\n", e0);
    if (lineEnd < 0) lineEnd = this.text.length;
    if (lineStart >= bound && /^[ \t]*$/.test(this.text.slice(lineStart, s)) && /^[ \t\r]*$/.test(this.text.slice(e0, lineEnd))) {
      return { s: lineStart, e: Math.min(lineEnd + 1, this.text.length), text: "" };
    }
    return { s, e: e0, text: "" };
  }

  private lineNumberAt(pos: number): number {
    let n = 1;
    for (let i = this.text.indexOf("\n"); i >= 0 && i < pos; i = this.text.indexOf("\n", i + 1)) n += 1;
    return n;
  }

  private mergeRemoved(ranges: Edit[]): Edit[] {
    const sorted = [...ranges].sort((a, b) => a.s - b.s);
    const merged: Edit[] = [];
    for (const r of sorted) {
      const last = merged.at(-1);
      if (last && (r.s <= last.e || /^\s*$/.test(this.text.slice(last.e, r.s)))) last.e = Math.max(last.e, r.e);
      else merged.push({ ...r });
    }
    for (const m of merged) {
      const atLineStart = m.s === 0 || this.text[m.s - 1] === "\n";
      if (!atLineStart) continue;
      const before = this.text.slice(0, Math.max(0, m.s - 1));
      const prevLine = before.slice(before.lastIndexOf("\n") + 1);
      const openedByBrace = /\{\s*$/.test(prevLine) || prevLine.trim() === "" || m.s === 0;
      const nl = this.text.indexOf("\n", m.e);
      const nextLine = this.text.slice(m.e, nl < 0 ? this.text.length : nl);
      if (openedByBrace && nl >= 0 && /^[ \t\r]*$/.test(nextLine) && m.e < this.text.length) m.e = nl + 1;
      else if (prevLine.trim() === "" && m.s > 0 && /^\s*[})\]]/.test(this.text.slice(m.e, nl < 0 ? this.text.length : nl))) {
        m.s = before.lastIndexOf("\n") + 1;
      }
    }
    return merged;
  }

  // ------------------------------------------------------------------ statements

  private renderIf(n: Node): Rendered | null {
    if (!Node.isIfStatement(n)) return null;
    const c = this.eval(n.getExpression());
    if (!c?.derived) return null;
    const truthy = isTruthy(c.v);
    const thenS = n.getThenStatement();
    const elseS = n.getElseStatement();
    const take = truthy ? thenS : elseS;
    const drop = truthy ? elseS : thenS;
    this.addSite(n, "if_else", "collapse", null);
    if (drop) this.markDead(drop);
    if (!take) return REMOVED;
    const parent = n.getParent();
    const container = parent !== undefined && CONTAINER_KINDS.has(parent.getKind());
    if (Node.isBlock(take)) {
      const stmts = take.getStatements();
      if (stmts.length === 0) return REMOVED;
      if (!container || stmts.some(isLexicalDecl)) return this.renderExpr(take);
      const first = stmts[0] as Node;
      const last = stmts[stmts.length - 1] as Node;
      let text = this.applyChildren(first.getStart(), last.getEnd(), stmts);
      if (this.startsOwnLine(first.getStart())) text = dedentLines(text, this.lineIndent(n.getStart()), this.lineIndent(first.getStart()));
      if (isTerminal(last)) this.terminalIfs.add(n);
      return text;
    }
    const r = this.render(take);
    if (r !== REMOVED && container && isTerminal(take)) this.terminalIfs.add(n);
    return r;
  }

  private looseBreakIn(stmt: Node, owner: Node): boolean {
    const breaks = [...(Node.isBreakStatement(stmt) ? [stmt] : []), ...stmt.getDescendantsOfKind(SyntaxKind.BreakStatement)];
    return breaks.some((b) => {
      if (b.getLabel()) return false;
      const target = b.getFirstAncestor((a) => BREAKABLE.has(a.getKind()));
      if (!target || target === owner) return true;
      return !(target.getPos() >= stmt.getPos() && target.getEnd() <= stmt.getEnd());
    });
  }

  private renderSwitch(n: Node): Rendered | null {
    if (!Node.isSwitchStatement(n)) return null;
    const d = this.eval(n.getExpression());
    const parent = n.getParent();
    if (!d?.derived || !parent || !CONTAINER_KINDS.has(parent.getKind())) return null;
    const clauses = n.getClauses();
    let matched = -1;
    let dflt = -1;
    for (let i = 0; i < clauses.length && matched < 0; i++) {
      const clause = clauses[i];
      if (!clause) continue;
      if (Node.isDefaultClause(clause)) {
        dflt = i;
        continue;
      }
      const label = this.evalT(clause.getExpression());
      if (!label) {
        this.addSite(n, "switch", "manual", `case label on line ${clause.getStartLineNumber()} is not a statically known literal, so the switch was left as is`);
        return null;
      }
      if (label.v === d.v) matched = i;
    }
    const startIdx = matched >= 0 ? matched : dflt;
    if (startIdx < 0) {
      this.addSite(n, "switch", "collapse", null);
      this.markDead(n);
      return REMOVED;
    }
    const groups: Node[][] = [];
    let used = 0;
    for (let j = startIdx; j < clauses.length; j++) {
      const clause = clauses[j];
      if (!clause) continue;
      used += 1;
      const ss = clause.getStatements();
      if (ss.length > 0) groups.push([...ss]);
      if (endsWithJump(ss.at(-1))) break;
    }
    const lastGroup = groups.at(-1);
    const lastStmt = lastGroup?.at(-1);
    if (lastGroup && lastStmt && Node.isBreakStatement(lastStmt) && !lastStmt.getLabel()) lastGroup.pop();
    const kept = groups.filter((g) => g.length > 0);
    const all = kept.flat();
    if (all.some(isLexicalDecl) || all.some((s) => this.looseBreakIn(s, n))) {
      this.addSite(n, "switch", "manual", "the taken case declares block-scoped names or uses break in a way that cannot be unwrapped safely, so the switch was left as is");
      return null;
    }
    this.addSite(n, "switch", "collapse", null);
    for (let k = 0; k < clauses.length; k++) if (k < startIdx || k >= startIdx + used) this.markDead(clauses[k] as Node);
    if (all.length === 0) return REMOVED;
    const parts = kept.map((g) => this.applyChildren((g[0] as Node).getStart(), (g.at(-1) as Node).getEnd(), g));
    const first = all[0] as Node;
    const inner = this.lineIndent(first.getStart());
    let text = parts.join(`\n${inner}`);
    if (this.startsOwnLine(first.getStart())) text = dedentLines(text, this.lineIndent(n.getStart()), inner);
    if (isTerminal(all.at(-1))) this.terminalIfs.add(n);
    return text;
  }

  // ------------------------------------------------------------------ JSX

  private jsxNeighbours(n: Node): { prev: Node | undefined; next: Node | undefined } {
    const parent = n.getParent();
    if (!parent || !(Node.isJsxElement(parent) || Node.isJsxFragment(parent))) return { prev: undefined, next: undefined };
    const kids = parent.getJsxChildren();
    const i = kids.indexOf(n as (typeof kids)[number]);
    return { prev: i > 0 ? kids[i - 1] : undefined, next: kids[i + 1] };
  }

  /** What JSX text neighbours imply for replacing/removing `{expr}`: content next to us and whether a line break separates it. */
  private jsxContext(n: Node): { prevHas: boolean; nextHas: boolean; prevBreak: boolean; nextBreak: boolean } {
    const { prev, next } = this.jsxNeighbours(n);
    const info = (t: Node | undefined, side: "prev" | "next") => {
      if (!t || !Node.isJsxText(t)) return { has: false, brk: false };
      const raw = t.getText();
      const has = /\S/.test(raw);
      const ws = side === "prev" ? raw.slice(raw.trimEnd().length) : raw.slice(0, raw.length - raw.trimStart().length);
      return { has, brk: has && ws.includes("\n") };
    };
    const p = info(prev, "prev");
    const x = info(next, "next");
    return { prevHas: p.has, nextHas: x.has, prevBreak: p.brk, nextBreak: x.brk };
  }

  private renderJsxExpression(n: Node): Rendered | null {
    if (!Node.isJsxExpression(n)) return null;
    const e = n.getExpression();
    const parent = n.getParent();
    if (!e || !parent || !(Node.isJsxElement(parent) || Node.isJsxFragment(parent))) return null;
    const red = this.reduce(e);
    if (red.t === "node" && !red.changed) return null;
    const ctx = this.jsxContext(n);
    const nothing = (): Rendered => (ctx.prevHas && ctx.nextHas && (ctx.prevBreak || ctx.nextBreak) ? "{null}" : REMOVED);
    const textOrBraces = (v: string): string => (isJsxTextSafe(v) && !ctx.prevBreak && !ctx.nextBreak ? v : `{${literalText(v, this.quote)}}`);
    if (red.t === "lit") {
      this.markLitSite(e);
      const v = red.lit.v;
      if (typeof v === "boolean" || v === null || v === undefined) return nothing();
      if (typeof v === "string") return textOrBraces(v);
      return `{${this.litText(red.lit)}}`;
    }
    let inner = red.node;
    while (Node.isParenthesizedExpression(inner)) inner = inner.getExpression();
    const kind = inner.getKind();
    if (kind === SyntaxKind.JsxElement || kind === SyntaxKind.JsxSelfClosingElement || kind === SyntaxKind.JsxFragment) {
      return this.reindent(this.renderExpr(inner), inner, n);
    }
    const innerLit = this.eval(inner);
    if (innerLit && !innerLit.derived) {
      if (typeof innerLit.v === "boolean" || innerLit.v === null || innerLit.v === undefined) return nothing();
      if (typeof innerLit.v === "string") return textOrBraces(innerLit.v);
    }
    if (Node.isIdentifier(inner) && inner.getText() === "undefined") return nothing();
    return `{${this.renderExpr(inner)}}`;
  }

  private renderJsxAttribute(n: Node): Rendered | null {
    if (!Node.isJsxAttribute(n)) return null;
    const init = n.getInitializer();
    if (!init || !Node.isJsxExpression(init)) return null;
    const e = init.getExpression();
    if (!e) return null;
    const red = this.reduce(e);
    if (red.t === "node" && !red.changed) return null;
    const name = n.getNameNode().getText();
    if (red.t === "lit") {
      this.markLitSite(e);
      const v = red.lit.v;
      if (v === true) return name;
      if (typeof v === "string") {
        const q = jsxAttributeString(v);
        return q ? `${name}=${q}` : `${name}={${this.litText(red.lit)}}`;
      }
      return `${name}={${this.litText(red.lit)}}`;
    }
    let inner = red.node;
    while (Node.isParenthesizedExpression(inner)) inner = inner.getExpression();
    const innerLit = this.eval(inner);
    if (innerLit && !innerLit.derived && typeof innerLit.v === "string") {
      const q = jsxAttributeString(innerLit.v);
      if (q) return `${name}=${q}`;
    }
    return `${name}={${this.renderExpr(inner)}}`;
  }
}
