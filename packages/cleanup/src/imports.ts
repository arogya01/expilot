import { ts } from "ts-morph";

/**
 * Removes import bindings that the cleanup itself orphaned: a name that was used in `original` (outside import
 * declarations) and is not used any more in `updated`. Imports that were already unused are left alone.
 */

function scriptKind(fileName: string): ts.ScriptKind {
  if (/\.tsx$/.test(fileName)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(fileName)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function parse(text: string, fileName: string): ts.SourceFile {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind(fileName));
}

function usageCounts(sf: ts.SourceFile): Map<string, number> {
  const counts = new Map<string, number>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node)) counts.set(node.text, (counts.get(node.text) ?? 0) + 1);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return counts;
}

interface Edit {
  s: number;
  e: number;
  text: string;
}

export function removeUnusedImports(original: string, updated: string, fileName: string): { text: string; removed: string[] } {
  if (original === updated) return { text: updated, removed: [] };
  const before = usageCounts(parse(original, fileName));
  const sf = parse(updated, fileName);
  const after = usageCounts(sf);
  const orphaned = (name: string): boolean => (before.get(name) ?? 0) > 0 && (after.get(name) ?? 0) === 0;
  const removed: string[] = [];
  const edits: Edit[] = [];

  for (const decl of sf.statements) {
    if (!ts.isImportDeclaration(decl) || !decl.importClause) continue;
    const clause = decl.importClause;
    const defaultName = clause.name;
    const named = clause.namedBindings;
    const elements = named && ts.isNamedImports(named) ? [...named.elements] : [];
    const namespaceImport = named && ts.isNamespaceImport(named) ? named : undefined;

    const dropDefault = defaultName !== undefined && orphaned(defaultName.text);
    const dropNamespace = namespaceImport !== undefined && orphaned(namespaceImport.name.text);
    const keptElements = elements.filter((el) => !orphaned(el.name.text));
    const droppedElements = elements.filter((el) => orphaned(el.name.text));
    if (!dropDefault && !dropNamespace && droppedElements.length === 0) continue;

    const keepDefault = defaultName !== undefined && !dropDefault;
    const keepNamed = namespaceImport ? !dropNamespace : keptElements.length > 0;
    if (dropDefault && defaultName) removed.push(defaultName.text);
    if (dropNamespace && namespaceImport) removed.push(namespaceImport.name.text);
    for (const el of droppedElements) removed.push(el.name.text);

    if (!keepDefault && !keepNamed) {
      const start = decl.getStart(sf);
      let end = decl.getEnd();
      let s = start;
      const lineStart = updated.lastIndexOf("\n", start - 1) + 1;
      const nl = updated.indexOf("\n", end);
      const lineEnd = nl < 0 ? updated.length : nl;
      if (/^[ \t]*$/.test(updated.slice(lineStart, start)) && /^[ \t\r]*$/.test(updated.slice(end, lineEnd))) {
        s = lineStart;
        end = Math.min(lineEnd + 1, updated.length);
      }
      edits.push({ s, e: end, text: "" });
      continue;
    }

    if (dropDefault && defaultName && named) {
      edits.push({ s: defaultName.getStart(sf), e: named.getStart(sf), text: "" });
    } else if (dropDefault && defaultName) {
      continue;
    }
    if (dropNamespace && namespaceImport && defaultName) {
      edits.push({ s: defaultName.getEnd(), e: namespaceImport.getEnd(), text: "" });
    } else if (droppedElements.length > 0 && named && ts.isNamedImports(named)) {
      if (keptElements.length === 0 && defaultName) {
        edits.push({ s: defaultName.getEnd(), e: named.getEnd(), text: "" });
      } else {
        const raw = named.getText(sf);
        const kept = keptElements.map((el) => el.getText(sf));
        if (raw.includes("\n")) {
          const first = elements[0];
          const indent = first ? (/^[ \t]*/.exec(updated.slice(updated.lastIndexOf("\n", first.getStart(sf) - 1) + 1))?.[0] ?? "  ") : "  ";
          edits.push({ s: named.getStart(sf), e: named.getEnd(), text: `{\n${kept.map((k) => `${indent}${k},`).join("\n")}\n}` });
        } else {
          edits.push({ s: named.getStart(sf), e: named.getEnd(), text: `{ ${kept.join(", ")} }` });
        }
      }
    }
  }

  edits.sort((a, b) => b.s - a.s);
  let text = updated;
  for (const ed of edits) text = text.slice(0, ed.s) + ed.text + text.slice(ed.e);
  return { text, removed };
}
