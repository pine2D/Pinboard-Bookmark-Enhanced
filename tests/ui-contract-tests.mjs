import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { SURFACES } from "../docs/theme-surface/tools/apply-ui-themes.mjs";
import { parseStyleRules as scanStyleRules, parseDeclarations as scanDeclarations, splitSelectorList, closeOfBracket, cmpSpecificity, selectorSpecificity } from "../docs/theme-surface/tools/css-syntax.mjs";
import { readOptionsDensity } from "../docs/theme-surface/tools/options-density.mjs";
import { contrast, hexToRgb, FILL_SEPARATE_MIN, FIELD_ROLES, UI_DERIVED_OUTPUT_ROLES } from "../docs/theme-surface/composers/_ui-derive.mjs";
import { FIELD_TARGETS } from "../docs/theme-surface/composers/ui-components.mjs";
import * as uiDerive from "../docs/theme-surface/composers/_ui-derive.mjs";
import { composeOptionsThemeMap } from "../docs/theme-surface/composers/options-chrome.mjs";
import { composePopupThemeMap, POPUP_THEME_MAP } from "../docs/theme-surface/composers/popup-chrome.mjs";
import { composeLibraryThemeMap } from "../docs/theme-surface/composers/library-chrome.mjs";
import { patternsLayer } from "../docs/theme-surface/composers/_patterns.mjs";
import { THEMES as RENDER_AUDIT_THEMES } from "./render-audit-checklist.mjs";
import { checkAiProviderSync } from "../scripts/sync-ai-providers.mjs";
import { checkSettingsSchemaSync } from "../scripts/sync-settings-schema.mjs";

// The audit repeatedly reads the same sheets and declaration bodies. Cache
// by exact source text (including fixture variants), for this process only.
// Freeze every shared array/object; value maps below remain caller-owned.
// The shared scanner keeps its existing mutable-return API for other tools.
const timingEnabled = process.env.PBP_UI_CONTRACT_TIMING === "1";
const auditStarted = performance.now();
const cssCacheStats = {};
function memoizeCss(name, scan, freeze) {
  const cache = new Map();
  const stats = cssCacheStats[name] = { calls: 0, misses: 0, milliseconds: 0 };
  return (text) => {
    stats.calls++;
    if (!cache.has(text)) {
      const started = timingEnabled ? performance.now() : 0;
      cache.set(text, freeze(scan(text)));
      stats.misses++;
      if (timingEnabled) stats.milliseconds += performance.now() - started;
    }
    return cache.get(text);
  };
}
const parseStyleRules = memoizeCss("rules", scanStyleRules, (rules) => Object.freeze(rules.map((rule) => {
  Object.freeze(rule.selectors);
  Object.freeze(rule.context);
  return Object.freeze(rule);
})));
const parseDeclarations = memoizeCss("declarations", scanDeclarations,
  (declarations) => Object.freeze(declarations.map(Object.freeze)));
function declarationValueMap(css, selector, { context = [] } = {}) {
  const output = new Map();
  for (const rule of parseStyleRules(css)) {
    if (rule.context.length !== context.length || rule.context.some((item, index) => item !== context[index])) continue;
    if (!rule.selectors.includes(selector)) continue;
    for (const declaration of parseDeclarations(rule.body)) {
      output.set(declaration.property, `${declaration.value}${declaration.important ? " !important" : ""}`);
    }
  }
  return output;
}

const root = resolve(import.meta.dirname, "..");
const qaRequire = createRequire(resolve(root, ".qa-scan/package.json"));
const espree = qaRequire("espree");
const eslintScope = qaRequire("eslint-scope");
const read = (file) => readFileSync(resolve(root, file), "utf8");
const fail = [];
const check = (ok, msg) => { if (!ok) fail.push(msg); };
const jsAstCache = new Map();
const jsScopeCache = new Map();
function parseJsAst(src) {
  let ast = jsAstCache.get(src);
  if (!ast) {
    try {
      ast = espree.parse(src, { ecmaVersion: "latest", sourceType: "script", range: true, loc: true });
    } catch {
      ast = espree.parse(src, { ecmaVersion: "latest", sourceType: "module", range: true, loc: true });
    }
    jsAstCache.set(src, ast);
  }
  return ast;
}
function parseJsSnippet(code) {
  try {
    return parseJsAst(code);
  } catch {
    return espree.parse(`async function __pbpSnippet() {\n${code}\n}`, {
      ecmaVersion: "latest", sourceType: "script", range: true,
    }).body[0].body;
  }
}
function walkJsAst(node, visit, parent = null) {
  if (!node || typeof node.type !== "string") return;
  visit(node, parent);
  for (const key of Object.keys(node)) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    const v = node[key];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c.type === "string") walkJsAst(c, visit, node);
    } else if (v && typeof v.type === "string") {
      walkJsAst(v, visit, node);
    }
  }
}
function jsDeclNode(src, name) {
  const ast = parseJsAst(src);
  const topHits = [];
  for (const stmt of ast.body) {
    if (stmt.type === "FunctionDeclaration" && stmt.id?.name === name) topHits.push(stmt);
    else if (stmt.type === "VariableDeclaration") {
      for (const d of stmt.declarations) {
        if (d.id?.type === "Identifier" && d.id.name === name) topHits.push(d);
      }
    }
  }
  if (topHits.length === 1) return topHits[0];
  if (topHits.length > 1) return null;
  const innerHits = [];
  walkJsAst(ast, (n) => {
    if (n.type === "FunctionDeclaration" && n.id?.name === name) innerHits.push(n);
    else if (n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === name) innerHits.push(n);
  });
  return innerHits.length === 1 ? innerHits[0] : null;
}
function jsDeclCode(src, name, label) {
  const node = jsDeclNode(src, name);
  check(!!node, `ui-contract: JS declaration missing or ambiguous (${label || name})`);
  return node ? src.slice(node.range[0], node.range[1]) : "";
}
function jsListenerNode(src, targetText, eventType) {
  const hits = [];
  walkJsAst(parseJsAst(src), (n) => {
    if (n.type !== "CallExpression") return;
    const cal = n.callee?.type === "ChainExpression" ? n.callee.expression : n.callee;
    if (cal?.type !== "MemberExpression" || cal.property?.name !== "addEventListener") return;
    if (n.arguments[0]?.type !== "Literal" || n.arguments[0].value !== eventType) return;
    if (src.slice(cal.object.range[0], cal.object.range[1]) === targetText && n.arguments[1]) {
      hits.push(n.arguments[1]);
    }
  });
  if (hits.length !== 1) return null;
  let handler = hits[0];
  if (handler.type === "Identifier") {
    const decl = jsDeclNode(src, handler.name);
    handler = decl?.type === "VariableDeclarator" ? decl.init : decl;
  }
  return handler && /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(handler.type)
    ? handler : null;
}
function jsListenerCode(src, targetText, eventType, label) {
  const fn = jsListenerNode(src, targetText, eventType);
  check(!!fn, `ui-contract: JS listener missing, ambiguous, or non-function (${label || `${targetText}:${eventType}`})`);
  return fn ? src.slice(fn.range[0], fn.range[1]) : "";
}
const isJsFnNode = (n) => !!n && /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(n.type);
const unchainAst = (n) => (n?.type === "ChainExpression" ? n.expression : n);
function staticStrAst(n) {
  if (!n) return null;
  if (n.type === "Literal" && typeof n.value === "string") return n.value;
  if (n.type === "TemplateLiteral" && n.expressions.length === 0) return n.quasis[0]?.value?.cooked ?? null;
  return null;
}
function memberPropAst(member) {
  const m = unchainAst(member);
  if (!m || m.type !== "MemberExpression") return null;
  return m.computed ? staticStrAst(m.property) : m.property?.name ?? null;
}
function astAll(rootNode, pred, { sameFunction = false } = {}) {
  const out = [];
  if (!rootNode) return out;
  const visit = (node, parent, depth) => {
    if (!node || typeof node.type !== "string") return;
    if (sameFunction && depth > 0 && isJsFnNode(node)) return;
    if (pred(node, parent)) out.push(node);
    for (const key of Object.keys(node)) {
      if (key === "parent" || key === "loc" || key === "range") continue;
      const v = node[key];
      if (Array.isArray(v)) {
        for (const c of v) if (c && typeof c.type === "string") visit(c, node, depth + 1);
      } else if (v && typeof v.type === "string") {
        visit(v, node, depth + 1);
      }
    }
  };
  visit(rootNode, null, 0);
  return out;
}
function astFirst(rootNode, pred, opts) {
  return astAll(rootNode, pred, opts)[0] || null;
}
function astPos(rootNode, pred, opts) {
  const n = astFirst(rootNode, pred, opts);
  return n ? n.range[0] : -1;
}
function astSpanMatch(src, rootNode, text, opts) {
  return astFirst(rootNode, (n) => src.slice(n.range[0], n.range[1]) === text, opts);
}
function astSpanOrder(src, rootNode, parts, opts) {
  let cursor = -1;
  for (const part of parts) {
    const hit = astFirst(rootNode, (n) => n.range[0] > cursor && (typeof part === "function"
      ? part(n, src)
      : src.slice(n.range[0], n.range[1]) === part), opts);
    if (!hit) return false;
    cursor = hit.range[0];
  }
  return true;
}
function analyzeJsScope(src) {
  let entry = jsScopeCache.get(src);
  if (!entry) {
    const ast = parseJsAst(src);
    const sm = eslintScope.analyze(ast, {
      ecmaVersion: 2024,
      sourceType: ast.sourceType || "script",
      childVisitorKeys: espree.VisitorKeys,
      optimistic: true,
    });
    const vars = new Set();
    const identToVar = new Map();
    for (const s of sm.scopes) {
      for (const v of s.variables) {
        vars.add(v);
        for (const r of v.references) identToVar.set(r.identifier, v);
        for (const d of v.defs) if (d.name) identToVar.set(d.name, v);
      }
      for (const r of s.references) if (r.resolved) identToVar.set(r.identifier, r.resolved);
    }
    const parentMap = new Map();
    walkJsAst(ast, (node, parent) => { if (parent) parentMap.set(node, parent); });
    entry = { ast, sm, vars: [...vars], identToVar, parentMap };
    jsScopeCache.set(src, entry);
  }
  return entry;
}
function jsVariableEpochRefs(variable, targetOffset) {
  const writeStarts = [];
  for (const def of variable.defs) if (def.node?.range) writeStarts.push(def.node.range[0]);
  for (const ref of variable.references) if (ref.isWrite() && ref.identifier?.range) writeStarts.push(ref.identifier.range[0]);
  writeStarts.sort((a, b) => a - b);
  let lo = -Infinity, hi = Infinity;
  for (const w of writeStarts) {
    if (w <= targetOffset) lo = w;
    else { hi = w; break; }
  }
  return variable.references.filter((r) => {
    const pos = r.identifier?.range?.[0] ?? -1;
    return pos >= lo && pos < hi;
  });
}
function evalObjectExprAst(objNode) {
  if (!objNode || objNode.type !== "ObjectExpression") return null;
  const out = {};
  for (const p of objNode.properties) {
    if (p.type !== "Property" || p.computed) return null;
    const k = p.key.type === "Identifier" ? p.key.name : staticStrAst(p.key);
    if (k === null) return null;
    if (p.value.type === "Literal") out[k] = p.value.value;
    else if (p.value.type === "ArrayExpression" && p.value.elements.every((e) => e?.type === "Literal")) {
      out[k] = p.value.elements.map((e) => e.value);
    } else return null;
  }
  return out;
}
function fnBodyChecked(src, sig) {
  const name = /(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(sig)?.[1] || sig.trim();
  const node = jsDeclNode(src, name);
  const body = node?.type === "FunctionDeclaration" ? node.body : node?.init?.body;
  check(!!body && body.type === "BlockStatement",
    `ui-contract: function body anchor missing (${sig.trim()})`);
  return body && body.type === "BlockStatement" ? src.slice(body.range[0] + 1, body.range[1] - 1) : "";
}

const HTML_VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);
const HTML_RAW_TEXT_TAGS = new Set(["script", "style"]);
const htmlDocCache = new Map();
function decodeHtmlBasicEntities(str) {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    if (str[i] === "&") {
      if (str.startsWith("&amp;", i)) { out += "&"; i += 4; continue; }
      if (str.startsWith("&lt;", i)) { out += "<"; i += 3; continue; }
      if (str.startsWith("&gt;", i)) { out += ">"; i += 3; continue; }
      if (str.startsWith("&quot;", i)) { out += '"'; i += 5; continue; }
      if (str.startsWith("&nbsp;", i)) { out += "\u00a0"; i += 5; continue; }
      if (str.startsWith("&#39;", i)) { out += "'"; i += 4; continue; }
      if (str.startsWith("&apos;", i)) { out += "'"; i += 5; continue; }
    }
    out += str[i];
  }
  return out;
}
function parseHtmlDoc(html, { fresh = false } = {}) {
  if (!fresh) {
    const cached = htmlDocCache.get(html);
    if (cached) return cached;
  }
  const root = {
    tag: "#root", id: "", attrs: {}, classes: [], parent: null, children: [],
    directText: "", text: "", order: -1, start: 0, openEnd: 0, closeStart: html.length, end: html.length,
    staticClasses: new Set(), staticAttrs: new Set(), staticIds: new Set(),
  };
  const nodes = [];
  const byIdMap = new Map();
  let cur = root;
  let i = 0;
  const n = html.length;
  const isSpace = (ch) => ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
  const isAlpha = (ch) => {
    if (!ch) return false;
    const c = ch.charCodeAt(0);
    return (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
  };
  const isNameChar = (ch) => {
    const c = ch.charCodeAt(0);
    return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || ch === "-" || ch === "_" || ch === ":";
  };
  while (i < n) {
    if (html[i] !== "<") {
      const start = i;
      while (i < n && html[i] !== "<") i++;
      cur.directText += decodeHtmlBasicEntities(html.slice(start, i));
      continue;
    }
    if (html.startsWith("<!--", i)) {
      i += 4;
      while (i < n && !html.startsWith("-->", i)) i++;
      i = Math.min(n, i + 3);
      continue;
    }
    if (html[i + 1] === "!" || html[i + 1] === "?") {
      i += 2;
      while (i < n && html[i] !== ">") i++;
      i = Math.min(n, i + 1);
      continue;
    }
    if (html[i + 1] === "/" && isAlpha(html[i + 2])) {
      const closeStart = i;
      i += 2;
      const nameStart = i;
      while (i < n && isNameChar(html[i])) i++;
      const tag = html.slice(nameStart, i).toLowerCase();
      while (i < n && html[i] !== ">") i++;
      if (i < n) i++;
      for (let p = cur; p !== root; p = p.parent) {
        if (p.tag === tag) {
          p.closeStart = closeStart;
          p.end = i;
          cur = p.parent;
          break;
        }
      }
      continue;
    }
    if (i + 1 < n && isAlpha(html[i + 1])) {
      const tagStart = i;
      i++;
      const nameStart = i;
      while (i < n && isNameChar(html[i])) i++;
      const tag = html.slice(nameStart, i).toLowerCase();
      const attrs = {};
      const dupAttrs = new Set();
      let selfClose = false;
      while (i < n) {
        while (i < n && isSpace(html[i])) i++;
        if (i >= n) break;
        if (html[i] === ">") { i++; break; }
        if (html[i] === "/" && html[i + 1] === ">") { selfClose = true; i += 2; break; }
        const attrStart = i;
        while (i < n && !isSpace(html[i]) && html[i] !== "=" && html[i] !== ">" && !(html[i] === "/" && html[i + 1] === ">")) i++;
        const attrName = html.slice(attrStart, i).toLowerCase();
        if (!attrName) { i++; continue; }
        while (i < n && isSpace(html[i])) i++;
        let attrVal = "";
        if (i < n && html[i] === "=") {
          i++;
          while (i < n && isSpace(html[i])) i++;
          if (i < n && (html[i] === '"' || html[i] === "'")) {
            const q = html[i++];
            const valStart = i;
            while (i < n && html[i] !== q) i++;
            attrVal = decodeHtmlBasicEntities(html.slice(valStart, i));
            if (i < n) i++;
          } else {
            const valStart = i;
            while (i < n && !isSpace(html[i]) && html[i] !== ">" && !(html[i] === "/" && html[i + 1] === ">")) i++;
            attrVal = decodeHtmlBasicEntities(html.slice(valStart, i));
          }
        }
        // HTML5 §13.2.5.32: the first occurrence of a duplicate attribute wins;
        // record duplicates explicitly so callers can reject malformed markup.
        if (Object.hasOwn(attrs, attrName)) dupAttrs.add(attrName);
        else attrs[attrName] = attrVal;
      }
      const openEnd = i;
      const classes = (attrs.class || "").split(/\s+/).filter(Boolean);
      const node = {
        tag, id: attrs.id || "", attrs, dupAttrs, classes, parent: cur, children: [],
        directText: "", text: "", order: nodes.length,
        start: tagStart, openEnd, closeStart: openEnd, end: openEnd,
      };
      for (const cls of classes) root.staticClasses.add(cls);
      for (const name of Object.keys(attrs)) root.staticAttrs.add(name);
      if (node.id) {
        root.staticIds.add(node.id);
        if (!byIdMap.has(node.id)) byIdMap.set(node.id, []);
        byIdMap.get(node.id).push(node);
      }
      cur.children.push(node);
      nodes.push(node);
      if (!selfClose && !HTML_VOID_TAGS.has(tag)) {
        if (HTML_RAW_TEXT_TAGS.has(tag)) {
          const rawStart = i;
          const needle = "</" + tag;
          while (i < n) {
            if (html[i] === "<" && html.slice(i, i + needle.length).toLowerCase() === needle) {
              const after = html[i + needle.length] || "";
              if (after === ">" || isSpace(after)) break;
            }
            i++;
          }
          node.directText = html.slice(rawStart, i);
          node.closeStart = i;
          while (i < n && html[i] !== ">") i++;
          if (i < n) i++;
          node.end = i;
        } else {
          cur = node;
        }
      }
      continue;
    }
    cur.directText += "<";
    i++;
  }
  const fillText = (el) => {
    let t = el.directText;
    for (const c of el.children) t += fillText(c);
    el.text = t;
    return t;
  };
  fillText(root);
  const doc = {
    root,
    nodes,
    byId: (id) => (byIdMap.get(id) || [])[0] || null,
    allById: (id) => byIdMap.get(id) || [],
    byTag: (tag) => nodes.filter((el) => el.tag === tag),
    byClass: (cls) => nodes.filter((el) => el.classes.includes(cls)),
    byAttr: (name, val) => nodes.filter((el) => val === undefined ? Object.hasOwn(el.attrs, name) : el.attrs[name] === val),
  };
  if (!fresh) htmlDocCache.set(html, doc);
  return doc;
}
function htmlAncestor(node, pred) {
  for (let p = node?.parent; p && p.tag !== "#root"; p = p.parent) {
    if (pred(p)) return p;
  }
  return null;
}
function htmlDescendants(rootNode, pred = () => true) {
  const out = [];
  if (!rootNode) return out;
  const walk = (el) => {
    for (const c of el.children) {
      if (pred(c)) out.push(c);
      walk(c);
    }
  };
  walk(rootNode);
  return out;
}
function htmlNextSibling(node) {
  if (!node?.parent) return null;
  const sibs = node.parent.children;
  const idx = sibs.indexOf(node);
  return idx >= 0 && idx + 1 < sibs.length ? sibs[idx + 1] : null;
}

// Cached syntax data is shared only within this audit invocation. These
// fixtures guard both the context/source-order contract and accidental
// mutation leaking from one gate to a later gate.
{
  const css = `.same, .peer { color: red !important; content: ":;"; --Brand: first; }
.same { color: blue; --brand: second; }
@media print { .same { color: black !important; } }
@supports (display: grid) { @media print { .same { color: green; } } }`;
  const rules = parseStyleRules(css);
  check(rules === parseStyleRules(css) && Object.isFrozen(rules) &&
    rules.every((rule) => Object.isFrozen(rule) && Object.isFrozen(rule.selectors) && Object.isFrozen(rule.context)),
  "ui-contract CSS cache: repeated text must reuse deeply immutable rules");
  const body = rules[0].body;
  const declarations = parseDeclarations(body);
  check(declarations === parseDeclarations(body) && Object.isFrozen(declarations) && declarations.every(Object.isFrozen),
    "ui-contract CSS cache: repeated bodies must reuse immutable declarations");
  const plain = declarationValueMap(css, ".same");
  check(JSON.stringify([...plain]) === JSON.stringify([["color", "blue"], ["content", '":;"'], ["--Brand", "first"], ["--brand", "second"]]),
    "ui-contract CSS cache: source order, quoted values and custom-property case must survive reuse");
  plain.set("color", "mutated");
  plain.clear();
  check(declarationValueMap(css, ".same").get("color") === "blue" &&
    declarationValueMap(css, ".peer").get("color") === "red !important" &&
    declarationValueMap(css, ".same", { context: ["@media print"] }).get("color") === "black !important" &&
    declarationValueMap(css, ".same", { context: ["@supports (display: grid)", "@media print"] }).get("color") === "green" &&
    declarationValueMap(css, ".missing").size === 0,
  "ui-contract CSS cache: value maps must be fresh and isolate selectors and ordered at-rule contexts");
  check(declarationValueMap(css.replace("color: blue", "color: orange"), ".same").get("color") === "orange",
    "ui-contract CSS cache: changed text must never reuse stale syntax or declarations");
  const htmlProbe = parseHtmlDoc('<!-- <div id="ghost"></div> --><div id="a" role="button" role="link">1 <5 &amp; <-2<input id="v" hidden><script>if (a < b) c();</script></div>');
  const probeA = htmlProbe.byId("a");
  const fresh1 = parseHtmlDoc('<span id="x"></span>', { fresh: true }).byId("x");
  const fresh2 = parseHtmlDoc('<span id="x"></span>', { fresh: true }).byId("x");
  fresh1.parent = probeA;
  check(!htmlProbe.byId("ghost") && !!probeA && probeA.attrs.role === "button" && probeA.dupAttrs.has("role") &&
    probeA.directText === "1 <5 & <-2" && htmlProbe.byId("v")?.parent === probeA &&
    htmlProbe.byTag("script")[0]?.directText === "if (a < b) c();" && fresh2.parent !== probeA,
    "ui-contract parseHtmlDoc self-test: HTML5 first-attribute-wins, dupAttrs, non-alpha <, void/raw tags, and fresh tree isolation must hold");
}

const extensionIdFromKey = (key) => {
  const hex = createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 32);
  return [...hex].map((char) => String.fromCharCode(97 + Number.parseInt(char, 16))).join("");
};

// Cuts every "@generated:<name> start ... @generated:<name> end" region out
// of a *-chrome theme CSS file -- ui-themes AND ui-components, both of which
// popup/options/library each carry -- not just the first "ui-themes start"
// marker. The prior library-only bare-hex scan split on that single marker,
// which happened to also exclude the ui-components block (it sits before
// ui-themes) but never excluded anything *after* ui-themes -- and
// popup.css/options.css both carry ~300 hand-written lines after
// "@generated:ui-themes end" that a single split silently never scans.
// Composer output is exempt by construction (render-audit and the
// theme-factory lints already gate it), so only the surrounding hand-written
// CSS this returns should ever reach a hardcoded-color count.
function stripGeneratedRegions(css) {
  let out = css;
  for (const s of SURFACES) {
    const start = out.indexOf(s.start);
    if (start === -1) continue;
    const end = out.indexOf(s.end, start + s.start.length);
    check(end > start, `${s.name}: @generated end marker missing after start marker`);
    if (end !== -1) out = out.slice(0, start) + out.slice(end + s.end.length);
  }
  return out;
}
function generatedRegionsOf(css) {
  const out = [];
  for (const s of SURFACES) {
    const start = css.indexOf(s.start);
    if (start === -1) continue;
    const end = css.indexOf(s.end, start + s.start.length);
    check(end > start, `${s.name}: @generated end marker missing after start marker`);
    if (end !== -1) out.push(css.slice(start + s.start.length, end));
  }
  return out;
}
function surfaceRegion(css, name) {
  const s = SURFACES.find((entry) => entry.name === name);
  if (!s) throw new Error(`unknown surface "${name}"`);
  const start = css.indexOf(s.start);
  const end = start === -1 ? -1 : css.indexOf(s.end, start + s.start.length);
  check(start !== -1 && end > start, `${name}: @generated region markers not found`);
  return start !== -1 && end > start ? css.slice(start + s.start.length, end) : "";
}

// Removes every var(...) call, including a fallback that itself contains a
// parenthesized function (rgba(), color-mix()...). A naive
// `/var\([^()]*\)/g` innermost-out replace loop cannot see past those nested
// parens -- e.g. `var(--opt-danger-bg, rgba(220,80,80,0.08))` never matches
// `[^()]*` because the fallback's own "(" breaks the class -- so it silently
// left an already-tokenized declaration's rgba() fallback in the scan.
function stripVarCalls(text) {
  let out = "", i = 0;
  while (i < text.length) {
    if (text.startsWith("var(", i)) {
      let depth = 1, j = i + 4;
      while (j < text.length && depth > 0) {
        if (text[j] === "(") depth++;
        else if (text[j] === ")") depth--;
        j++;
      }
      i = j; // skip the whole var(...) span, nested parens and all
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
}

// Neither scan below is a real CSS parser -- both are regex/brace-walk text
// scans, same tradeoff Task 8 made for its own text-scanning checks. A hex
// or rgba() sitting inside a quoted string (`content: "#fff"`) or a url()
// would still be counted; nothing in the current hand-maintained regions
// does that (verified by grep), so it's a known, currently-inert blind
// spot rather than a live false positive.
//
// Both functions drop comments *before* stripVarCalls on purpose: a
// half-written comment containing "var(" with no matching ")" would
// otherwise send stripVarCalls's paren-depth walk to the end of the file,
// silently eating real code after it.

// Counts bare hex color literals in the hand-maintained region of a *-chrome
// theme CSS file (popup.css / options.css / library.css). A bare hex outside
// a var() fallback means a rule hardcoded a color instead of consuming a
// token, so it silently ignores every theme (the exact options.css migration
// regression this is meant to catch). Shared by the popup/options ratchet
// gate and library's zero-tolerance gate below.
function countBareHex(css) {
  let hand = stripGeneratedRegions(css);
  hand = hand.replace(/^\s*--[\w-]+\s*:[^;]*;/gm, "");   // drop custom-prop definitions (:root literals are the exempt source of truth)
  hand = hand.replace(/\/\*[\s\S]*?\*\//g, "");           // drop comments
  hand = stripVarCalls(hand);                             // drop var() incl. nested fallbacks
  // color-mix() may deliberately blend a token against a literal #000/#fff
  // (popup's darken-on-hover pattern) instead of a missing token -- strip
  // only that operand, not the whole color-mix(), before counting.
  hand = hand.replace(/color-mix\([^)]*\)/g, (m) => m.replace(/#(?:000|fff)\b/gi, ""));
  return (hand.match(/#[0-9a-fA-F]{3,8}\b/g) || []).length;
}

// Counts bare rgba()/rgb() color literals used as the value of a
// background/background-color/color/border-*-color declaration in the
// hand-maintained region. A raw rgba() there is the same debt as a bare hex
// -- a hardcoded color instead of a --pp-*/--opt-*/--lib-* token -- but a
// hex-only regex can never see it (library.css:497's
// `background: rgba(220, 80, 80, 0.08); /* no --lib-danger-bg token */` is
// exactly this blind spot). box-shadow/text-shadow/outline etc. are excluded
// on purpose: shadow rgba() is an existing, intentional convention in this
// codebase (AGENTS.md), not a missed token.
function countQualifyingRgba(css) {
  let hand = stripGeneratedRegions(css).replace(/\/\*[\s\S]*?\*\//g, "");
  hand = stripVarCalls(hand); // a var()-wrapped rgba() fallback is already token-routed, same treatment as hex
  // The four border-*-color longhands belong here alongside the shorthand
  // border-color -- omitting them was a controller checklist typo, not an
  // intentional scope cut (popup.css:1106's
  // `border-bottom-color: rgba(255,255,255,0.06)` is the case that exposed it).
  // The border/border-top/-right/-bottom/-left SHORTHANDS (width+style+color
  // in one declaration) belong here too, same reasoning: a value scan for
  // `rgba(`/`rgb(` doesn't care whether the property is a longhand or a
  // shorthand, and popup.css:958/:986's `border-bottom: 1px solid
  // rgba(0,0,0,0.05)` / `border: 1px solid rgba(0,0,0,0.12)` were a live
  // blind spot the ratchet never saw (design-uplift Task 13 review round).
  const targets = new Set([
    "background", "background-color", "color", "border-color",
    "border-top-color", "border-right-color", "border-bottom-color", "border-left-color",
    "border", "border-top", "border-right", "border-bottom", "border-left",
  ]);
  let depth = 0, chunk = "", count = 0;
  // Brace walk (same shape as the --opt-* token-coverage scan above): only
  // text between "{"/";" boundaries *while inside a rule body* (depth > 0)
  // is a candidate declaration -- this is what keeps a selector like
  // `.tab-btn:hover:not(.active) {` from ever being misread as a property.
  const consider = (text) => {
    if (depth === 0) return;
    const colon = text.indexOf(":");
    if (colon === -1) return;
    const prop = text.slice(0, colon).trim().toLowerCase();
    if (!targets.has(prop)) return;
    const hits = text.slice(colon + 1).match(/\brgba?\(/g);
    if (hits) count += hits.length;
  };
  for (const ch of hand) {
    if (ch === "{") { depth++; chunk = ""; }
    else if (ch === "}") { consider(chunk); depth = Math.max(0, depth - 1); chunk = ""; }
    else if (ch === ";") { consider(chunk); chunk = ""; }
    else chunk += ch;
  }
  return count;
}

const popupHtml = read("popup.html");
const manifest = JSON.parse(read("manifest.json"));
const backgroundJs = read("background.js");
const optionsHtml = read("options.html");
const releaseSh = read("scripts/release.sh");
const zipInstallSmoke = read("scripts/zip-install-smoke.mjs");
const privacyMd = read("docs/privacy.md");
check(!optionsHtml.includes('Requires "Access all websites" permission'), "options Batch hint still advertises the retired all-sites request");
check(optionsHtml.includes('data-i18n="secBackupRestore">Backup &amp; Restore</h2>'),
  "options.html: backup section fallback still advertises sync");

// Indentation means dependency (2026-10-15 options critiques, both rounds):
// every `.pref-row-sub` names its parent through data-parent, and that id is a
// checkbox outside the row, so options.js syncSubRows() can dim and disable the
// row while the parent is off. Exempt rows have their own enable logic.
{
  const SUB_ROW_EXEMPT = new Set([
    // Indented under Chrome Sync; its disabled state follows the account-wide
    // marker as well (it stays operable to scrub cloud credentials), so
    // options.js drives it and #opt-sync-api-keys-requires says why.
    "opt-sync-api-keys",
  ]);
  const optionsDoc = parseHtmlDoc(optionsHtml);
  const subRows = optionsDoc.byClass("pref-row-sub").filter((el) => el.tag === "div");
  check(subRows.length >= 7, `options.html: expected the seven .pref-row-sub rows, found ${subRows.length} -- the scan stopped matching`);
  for (const row of subRows) {
    const ownInput = htmlDescendants(row, (el) => el.tag === "input" && !!el.id)[0];
    const ownId = ownInput?.id || "";
    const parent = row.attrs["data-parent"];
    if (SUB_ROW_EXEMPT.has(ownId)) { check(!parent, `options.html: exempt sub row ${ownId} gained a data-parent -- drop it from SUB_ROW_EXEMPT`); continue; }
    check(!!parent, `options.html: .pref-row-sub holding #${ownId} has no data-parent -- it will not dim while its parent switch is off`);
    if (!parent) continue;
    const parentEl = optionsDoc.byId(parent);
    check(!!parentEl && parentEl.tag === "input" && parentEl.attrs.type === "checkbox" && !htmlAncestor(parentEl, (anc) => anc === row),
      `options.html: sub row #${ownId} names data-parent="${parent}", which is not a checkbox outside the row`);
  }
  // Indented field blocks hold controls too; each one that does must name its
  // parent switch the same way. A block with no control just follows its
  // neighbours' indent (the archive.org "Get key" line was one until it moved
  // under the S3 Access Key field).
  const blockOpens = optionsDoc.byClass("entry-block-sub").filter((el) => el.tag === "div" || el.tag === "p");
  check(blockOpens.length >= 8, `options.html: expected at least eight .entry-block-sub blocks, found ${blockOpens.length}`);
  for (const block of blockOpens) {
    const controls = htmlDescendants(block, (el) =>
      (el.tag === "input" || el.tag === "textarea" || el.tag === "select") &&
      !htmlAncestor(el, (anc) => anc !== block && anc.tag === "div" &&
        (anc.classes.includes("fg") || anc.classes.includes("pref-group") || anc.classes.includes("pref-row"))));
    if (!controls.length) continue;
    const ownId = controls[0].id || "";
    const parent = block.attrs["data-parent"];
    check(!!parent, `options.html: .entry-block-sub holding #${ownId} has no data-parent -- indentation must mean dependency`);
  }
}
const mdHtml = read("md-preview.html");
const mdPreviewJs = read("md-preview.js");
const mdExportSendJs = read("md-export-send.js");
const sharedJs = read("shared.js");
const jinaJs = read("jina.js");
const mdAiCoreJs = read("md-ai-core.js");
const mdAskJs = read("md-ask.js");
const mdHighlightJs = read("md-highlight.js");
const mdSkimJs = read("md-skim.js");
const mdTranslateJs = read("md-translate.js");
const mdReaderJsSource = read("md-reader.js");
const mdCss = read("md-preview.css");
const popupJs = read("popup.js");
const popupAiJs = read("popup-ai.js");
const popupBatchJs = read("popup-batch.js");
const popupCss = read("popup.css");
const optionsConnectivityJs = read("options-connectivity.js");
const aiJs = read("ai.js");
const optionsCss = read("options.css");
const optionsJs = read("options.js");
const optionsBackupJs = read("options-backup.js");
const optionsVocabJs = read("options-vocab.js");
const libraryVocabJs = read("library-vocab.js");
const libraryHtml = read("library.html");
const libraryCss = read("library.css");
const vocabGdriveJs = read("vocab-gdrive.js");
const mdDictJs = read("md-dict.js");
const vocabStore = read("vocab-store.js");
const mdDict = read("md-dict.js");
const optionsThemeEarlyJs = read("options-theme-early.js");
const popupThemeEarlyJs = read("popup-theme-early.js");
const mdPreviewThemeEarlyJs = read("md-preview-theme-early.js");
const popupTagsJs = read("popup-tags.js");

// Stage-0 density tokens (spec 2026-09-23-ui-system-stage0-design §2): the
// comfortable tier lives on :root, compact overrides a fixed subset under
// html[data-density="compact"]. Consumed by every options panel (the row
// model, stage 3c) — this guards the tokens/hook it reads by exact name.
check(/--opt-sp-8:\s*32px;/.test(optionsCss) &&
  /--opt-control-h:\s*32px;/.test(optionsCss) &&
  /--opt-row-min-h:\s*44px;/.test(optionsCss) &&
  /--opt-label-gap:\s*var\(--opt-sp-4\);/.test(optionsCss),
  "options.css does not define the stage-0 density tokens on :root");
check(/html\[data-density="compact"\]\s*\{[^}]*--opt-control-h:\s*28px;[^}]*--opt-label-gap:\s*var\(--opt-sp-2\);[^}]*\}/s.test(optionsCss),
  "options.css compact density overrides are not scoped under html[data-density=\"compact\"]");
// Stage-0 button rung + sub-panel rhythm (spec 2026-09-24-ui-system-stage2-design
// §2, task 1): the panel padding token has both density tiers, and the composer
// emits the density-height button rung consumed by every options panel.
check(/--opt-panel-pad:\s*var\(--opt-sp-6\)/.test(optionsCss) &&
  /html\[data-density="compact"\]\s*\{[^}]*--opt-panel-pad:\s*var\(--opt-sp-5\)/s.test(optionsCss),
  "options.css defines --opt-panel-pad in both tiers");
check(/(?:^|\n)\.btn:not\(\.context-help-toggle\)\s*\{[^}]*height:\s*var\(--opt-control-h\)/.test(optionsCss),
  "generated ui-components emits the options density button rung");
// Library density tier + geometry tokens (spec 2026-10-03-library-redesign-
// design §2.3 / §6.2, plan T1). Same two-tier shape as the options block
// above: comfortable on the hand-written :root, compact under
// html[data-density="compact"] (options-theme-early.js writes that attribute
// on library.html too). Read through css-syntax's declaration maps, so a
// comment or a same-named declaration on another selector cannot satisfy it.
const libHandCss = stripGeneratedRegions(libraryCss);
const libHandRoot = declarationValueMap(libHandCss, ":root");
{
  const libCompact = declarationValueMap(libHandCss, 'html[data-density="compact"]');
  const LIB_DENSITY = [
    ["--lib-control-h", "32px", "28px"],
    ["--lib-control-pad-x", "12px", "10px"],
    ["--lib-control-pad-x-sm", "10px", "8px"],
    ["--lib-text-body", "14px", "13px"],
    ["--lib-lh-body", "20px", "18px"],
    ["--lib-text-secondary", "13px", "12px"],
    ["--lib-lh-secondary", "18px", "16px"],
    ["--lib-text-meta", "12px", null],
    ["--lib-lh-meta", "16px", null],
    ["--lib-text-row-title", "15px", "14px"],
    ["--lib-lh-row-title", "20px", "18px"],
    ["--lib-row-pad-y", "var(--lib-sp-2)", "var(--lib-sp-1)"],
    ["--lib-row-pad-x", "var(--lib-sp-3)", "var(--lib-sp-2)"],
  ];
  for (const [name, comfortable, compact] of LIB_DENSITY) {
    check(libHandRoot.get(name) === comfortable,
      `library.css :root must define ${name}: ${comfortable} (comfortable tier, spec §6.2); got ${libHandRoot.get(name) ?? "nothing"}`);
    check(compact === null ? !libCompact.has(name) : libCompact.get(name) === compact,
      compact === null
        ? `library.css html[data-density="compact"] must not override ${name} (one value in both tiers, spec §6.2)`
        : `library.css html[data-density="compact"] must set ${name}: ${compact}; got ${libCompact.get(name) ?? "nothing"}`);
  }

  // Spacing scale 2..96 (ten rungs). The runner's spacingScale fallback is
  // used only when no live --lib-sp-N resolves, so a stale fallback is
  // invisible until the day it matters: pin it to the real :root values,
  // and pin `names` to probe every rung :root defines.
  const scale = [...libHandRoot]
    .map(([property, value]) => [/^--lib-sp-(\d+)$/.exec(property), /^(\d+)px$/.exec(value)])
    .filter(([name, px]) => name && px)
    .map(([name, px]) => [Number(name[1]), Number(px[1])])
    .sort((a, b) => a[0] - b[0]);
  check(JSON.stringify(scale.map(([, px]) => px)) === JSON.stringify([2, 4, 8, 12, 16, 24, 32, 48, 64, 96]) &&
    scale.every(([n], i) => n === i),
  `library.css :root must define --lib-sp-0..9 = 2/4/8/12/16/24/32/48/64/96 (spec §6.2); got ${JSON.stringify(scale)}`);
  const runnerAst = parseJsAst(read("scripts/ui-render-audit.mjs"));
  const spProp = astFirst(runnerAst, (n) =>
    n.type === "Property" && !n.computed && n.key?.name === "spacingScale" && n.value?.type === "ObjectExpression");
  const spNamesProp = (spProp?.value.properties || []).find((p) => p.type === "Property" && !p.computed && p.key?.name === "names");
  const spTokensProp = (spProp?.value.properties || []).find((p) => p.type === "Property" && !p.computed && p.key?.name === "tokens");
  const spLibProp = (spTokensProp?.value?.properties || []).find((p) => p.type === "Property" && !p.computed && p.key?.name === "library");
  const spNames = spNamesProp?.value?.type === "ArrayExpression" ? spNamesProp.value.elements.map(staticStrAst).filter((x) => x !== null) : [];
  const libFallback = spLibProp?.value?.type === "ArrayExpression"
    ? spLibProp.value.elements.map((e) => (e?.type === "Literal" && typeof e.value === "number" ? e.value : NaN))
    : null;
  check(scale.length > 0 && scale.every(([n]) => spNames.includes(String(n))),
    `scripts/ui-render-audit.mjs spacingScale.names must probe every --lib-sp-N on :root (through sp-9); got ${JSON.stringify(spNames)}`);
  check(JSON.stringify(libFallback) === JSON.stringify(scale.map(([, px]) => px)),
    `scripts/ui-render-audit.mjs spacingScale.tokens.library fallback must equal library.css's --lib-sp-* values; got ${JSON.stringify(libFallback)}`);

  // Layout widths are theme invariants (spec §2.3 / §6.2): defined only on the
  // hand-written :root (P and G switch by viewport through @media-scoped
  // :root blocks), never in a generated block or on any other selector.
  const WIDTH_TOKENS = ["--lib-hang-w", "--lib-main-max", "--lib-ref-min", "--lib-ref-max", "--lib-excerpt-max", "--lib-side-min", "--lib-side-max"];
  const definers = (css, name) => parseStyleRules(css).filter((rule) => parseDeclarations(rule.body).some((d) => d.property === name));
  for (const name of ["--lib-page-pad", "--lib-index-w", "--lib-gap", ...WIDTH_TOKENS]) {
    const hand = definers(libHandCss, name);
    const all = definers(libraryCss, name);
    check(hand.length > 0 && hand.length === all.length && hand.every((rule) => rule.selectors.length === 1 && rule.selectors[0] === ":root"),
      `${name} must be defined only on library.css's hand-written :root (a theme invariant, spec §6.2); found ${all.length} definition(s), ${hand.length} hand-written`);
    if (WIDTH_TOKENS.includes(name) || name === "--lib-index-w") {
      check(hand.length === 1 && hand[0].context.length === 0, `${name} has one value at every width: exactly one top-level :root definition`);
    }
  }
  const WIDTHS = { "--lib-hang-w": "112px", "--lib-main-max": "840px", "--lib-ref-min": "448px", "--lib-ref-max": "720px",
    "--lib-excerpt-max": "800px", "--lib-side-min": "336px", "--lib-side-max": "420px", "--lib-index-w": "clamp(360px, 20vw, 520px)" };
  for (const [name, value] of Object.entries(WIDTHS)) {
    check(libHandRoot.get(name) === value, `library.css :root ${name} must be ${value} (spec §2.3 / §6.2); got ${libHandRoot.get(name) ?? "nothing"}`);
  }
  const at1280 = declarationValueMap(libHandCss, ":root", { context: ["@media (min-width: 1280px)"] });
  const at1920 = declarationValueMap(libHandCss, ":root", { context: ["@media (min-width: 1920px)"] });
  check(libHandRoot.get("--lib-page-pad") === "var(--lib-sp-5)" && at1280.get("--lib-page-pad") === "var(--lib-sp-6)" &&
    at1920.get("--lib-page-pad") === "var(--lib-sp-7)",
  "--lib-page-pad (P) must be 24 below 1280, 32 from 1280, 48 from 1920 (spec §2.3)");
  check(libHandRoot.get("--lib-gap") === "var(--lib-sp-7)" && !at1280.has("--lib-gap") && at1920.get("--lib-gap") === "var(--lib-sp-8)",
    "--lib-gap (G) must be 48 below 1920 and 64 from 1920 (spec §2.3)");
}
// The composer's lib branch of btnRules (ui-components.mjs, plan T1b): the
// button rung reads the density tokens, and carries box-sizing because
// library has no global `*` rule -- its two <a class="btn btn-sm"> links are
// content-box under the UA and would render 2px taller without it. The
// group unit's text entry is the sm rung minus the shell's 1px border.
{
  const libGen = surfaceRegion(libraryCss, "library-components");
  const LIB_RUNG = {
    ".btn": { "box-sizing": "border-box", height: "var(--lib-control-h)", padding: "0 var(--lib-control-pad-x)",
      "font-size": "var(--lib-text-body)", "line-height": "calc(var(--lib-control-h) - 2px)" },
    ".btn-sm": { "box-sizing": "border-box", height: "calc(var(--lib-control-h) - 4px)", padding: "0 var(--lib-control-pad-x-sm)",
      "font-size": "calc(var(--lib-text-body) - 1px)", "line-height": "calc(var(--lib-control-h) - 6px)" },
    '.vocab-group-unit input[type="text"]': { height: "calc(var(--lib-control-h) - 6px)", padding: "0 var(--lib-control-pad-x-sm)",
      "font-size": "calc(var(--lib-text-body) - 1px)", "line-height": "calc(var(--lib-control-h) - 6px)" },
  };
  for (const [selector, want] of Object.entries(LIB_RUNG)) {
    const got = declarationValueMap(libGen, selector);
    for (const [property, value] of Object.entries(want)) {
      check(got.get(property) === value,
        `generated ui-components (library) must resolve ${selector} { ${property}: ${value} } (lib density rung, spec §6.2); got ${got.get(property) ?? "nothing"}`);
    }
    check(!declarationValueMap(libHandCss, selector).has("height"),
      `library.css hand layer must not set a height on bare ${selector}: the rung lives in the composer's lib branch (a same-specificity hand rule wins by source order)`);
  }
}
{
  // Registry-driven, not enumerated: options-theme-early.js's
  // PBP_OPTIONS_DENSITY_MAP must name exactly the DATA-THEME TARGETS that
  // trace back to a pilot with ui.density === "compact" (COMPONENTS.md
  // §11) -- no more, no less. Fixwave F5: a pilot slug and a density-map
  // key live in different spaces. The density map's keys are runtime
  // `data-theme` targets (`flexoki-light`/`flexoki-dark`), while a pilot
  // is named by its file slug (`flexoki`) -- an UMBRELLA slug (a key of
  // PBP_OPTIONS_ADAPTIVE_MAP) never appears as a `data-theme` value itself;
  // pbpApplyOptionsEarlyTheme resolves it to one of its two expanded
  // targets before ever touching the density map. Comparing the map's keys
  // directly against pilot slugs (the pre-fixwave version of this check)
  // was only coincidentally correct while every compact pilot happened to
  // be non-umbrella (terminal, gruvbox-dark): an umbrella pilot declaring
  // compact needs BOTH its light and dark targets in the map, and a check
  // expecting the bare slug instead would reject the only implementation
  // that actually works at runtime -- or, worse, pass a map that added the
  // inert bare slug instead of the two real targets.
  // readOptionsDensity throws (a SETUP failure, not a check() row) if the
  // adaptive map or any pilot's ui.density cannot be trusted -- fix round 1,
  // task-2-review: letting that propagate here beats degrading to an empty
  // table and silently passing the two checks below on nothing.
  const density = readOptionsDensity(root);
  const compactFromPilots = density.compactTargets;

  const mapDecl = jsDeclNode(optionsThemeEarlyJs, "PBP_OPTIONS_DENSITY_MAP");
  const mapObjNode = mapDecl?.init?.type === "CallExpression" ? mapDecl.init.arguments[0] : mapDecl?.init;
  const densityMap = evalObjectExprAst(mapObjNode) || {};
  const compactFromMap = Object.entries(densityMap).filter(([, v]) => v === "compact").map(([k]) => k).sort();
  check(compactFromPilots.length > 0 && JSON.stringify(compactFromPilots) === JSON.stringify(compactFromMap),
    "options-theme-early.js density map does not equal the pilots' ui.density=\"compact\" set, expanded through PBP_OPTIONS_ADAPTIVE_MAP (both directions)");

  // Second assertion (fixwave F5): every KEY of the density map must be a
  // reachable data-theme target -- either a non-umbrella pilot slug, or one
  // of an umbrella pilot's two expanded targets. A key naming neither (a
  // typo, a retired preset, a bare umbrella slug that was never expanded)
  // would sit in the map inert: pbpApplyOptionsEarlyTheme's resolved
  // `target` never equals it, so PBP_OPTIONS_DENSITY_MAP's lookup never
  // matches and the density silently never applies.
  const unreachable = Object.keys(densityMap).filter((key) => !density.reachableTargets.has(key));
  check(unreachable.length === 0,
    `options-theme-early.js density map has keys that are not reachable data-theme targets: ${unreachable.join(", ")}`);
}

check(/<form[^>]*id="login-form"[^>]*class="login-body"/.test(popupHtml) &&
  /id="login-btn"[^>]*type="submit"[^>]*class="btn/.test(popupHtml) &&
  /id="login-error"[^>]*role="alert"[^>]*aria-live="assertive"/.test(popupHtml) &&
  popupJs.includes('$id("login-form").addEventListener("submit"'),
  "popup login is not a semantic submit form with an announced inline error");

// CSP form-action 'none' relies on both extension-page <form> submit
// handlers actually calling preventDefault() as their first statement —
// otherwise a real submit would try to navigate and CSP would silently
// swallow it instead of the JS handler running as designed.
check(/\$id\("login-form"\)\.addEventListener\("submit",\s*async\s*\(event\)\s*=>\s*\{\s*event\.preventDefault\(\);/.test(popupJs),
  "popup.js: #login-form submit handler no longer preventDefaults first — form-action 'none' would break login");
check(/#ask-form"\)\.addEventListener\("submit",\s*\(e\)\s*=>\s*\{\s*e\.preventDefault\(\);/.test(mdAskJs),
  "md-ask.js: #ask-form submit handler no longer preventDefaults first — form-action 'none' would break Ask");

check(mdPreviewJs.includes('renderEmptyState(t("mdPreviewEmpty"), "mdPreviewClose")') &&
  /function renderEmptyState\(message, actionKey\)/.test(mdPreviewJs) &&
  mdPreviewJs.includes("window.close()"),
  "md-preview empty payload state does not offer a localized close action");

{
  const searchSetup = jsDeclCode(optionsJs, "setupOptionsSearch", "options.js setupOptionsSearch");
  const searchEl = parseHtmlDoc(optionsHtml).byId("options-search-input");
  check(!!searchEl && !Object.hasOwn(searchEl.attrs, "aria-expanded") &&
    !/setAttribute\("aria-expanded"/.test(searchSetup),
    "options searchbox uses aria-expanded without a combobox/listbox contract");
}

check(/\.connection-health\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/.test(optionsCss),
  "connection overview does not use the balanced three-column desktop grid");

// Shared by the three weak-text-on-fill offender scans below (options/popup/
// library) and the T3 review's own scratch reproduction (Ruling 16). The
// ORIGINAL exemption was a bare `/:disabled\b/.test(selector)` substring
// test, which is foolable two ways a real selector in this codebase already
// uses dozens of times (`.btn:hover:not(:disabled)` etc., verified: `grep -c
// ':not(:disabled)' popup.css options.css library.css` is non-zero in all
// three):
//   - `.x:not(:disabled)` matches an ENABLED element -- the opposite of the
//     WCAG 1.4.3 exemption this is supposed to recognize -- but the
//     substring ":disabled" is still textually present inside the `:not()`
//     argument, so the old test wrongly exempted it.
//   - `.x:disabled ~ .y` describes TWO elements: `.x` (disabled) and `.y`
//     (the one this rule's declarations actually paint, and which is NOT
//     itself disabled). The old test still matched the substring anywhere in
//     the selector and wrongly exempted a rule that paints an enabled
//     element.
// Fixed to match scripts/ui-render-audit.mjs's own weakTextOnFill family
// (T5): exempt only when `:disabled` is a pseudo-class on the selector's
// FINAL compound (the segment after the last top-level combinator, which is
// the element the rule's declarations actually paint) and not inside a
// `:not(...)`/`:is(...)`/`:where(...)` argument.
function selectorEndsWithDisabled(selector) {
  // Drop every parenthesized argument (its parens included) before
  // compound-splitting -- ':not(:disabled)' becomes ':not', which no longer
  // contains the literal ':disabled' pseudo-class.
  let depth = 0, stripped = "";
  for (const ch of selector) {
    if (ch === "(") { depth++; continue; }
    if (ch === ")") { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0) stripped += ch;
  }
  // Split on the LAST top-level combinator (descendant space, or '>' / '+' /
  // '~') to isolate the FINAL compound -- an earlier ':disabled' (an
  // ancestor or previous sibling, e.g. '.x:disabled ~ .y') describes a
  // DIFFERENT element than the one this rule paints.
  const combinator = stripped.match(/(.*[\s>+~])([^\s>+~]+)\s*$/);
  const finalCompound = combinator ? combinator[2] : stripped;
  // F7 (T5 fix wave): `\b` is a WORD-boundary assertion, and '-' is not a
  // word character, so the transition from 'd' to '-' in ':disabled-thing'
  // already satisfies `\b` right after "disabled" -- `/:disabled\b/` wrongly
  // matched a LONGER identifier that merely starts with "disabled", not the
  // real pseudo-class. Require the match to be the end of the compound, or
  // immediately followed by '::' (a chained pseudo-element still targets the
  // disabled element, e.g. ':disabled::before').
  return /:disabled($|::)/.test(finalCompound);
}

// F7 (T5 fix wave): a CSS rule's selector LIST is comma-separated
// (`rule.selectors`), and every selector in that list shares the SAME
// declaration block -- `#submit-btn:disabled, .t5-listhole { color: ...;
// background: ...; }` paints BOTH, one of them disabled and one not. The
// three checks below used to test the exemption with `rule.selectors.some(
// ...)`, which exempts the WHOLE RULE (every co-listed selector, including
// the enabled ones) the moment ANY ONE selector in the list ends with
// `:disabled` -- an enabled `.t5-listhole` riding along in the same rule as
// `#submit-btn:disabled` was silently exempted too. Fixed to filter
// per-selector: only the selectors that themselves end with `:disabled` are
// dropped, and if any non-exempt selector remains, the whole rule's
// declarations are still checked against it.
function nonExemptSelectors(rule) {
  return rule.selectors.filter((s) => !selectorEndsWithDisabled(s));
}

// The options control fills law 8 keeps weak text off, as one pattern for the
// three static options scans below (the two discrimination blocks and the
// real check): the four btn / input / chip fills, plus -- stage 4, spec
// 2026-09-30-ui-fields-stage4-design §3.1 -- the value boxes' own field-bg /
// -hover / -focus (render family 13's options fill set gained the same three).
const OPT_CONTROL_FILL_RE = /--opt-(?:btn-bg|btn-hover|input-bg|chip-bg|field-bg(?:-hover|-focus)?)\b/;

// A colour literal inside a url() of a value box's own rule (stage 4 spec
// 2026-09-30 §2.2 / §5.1): `%23<hex>` / `#<hex>` / rgb() / hsl() in a data URI
// paints the same colour on every theme and sails past countBareHex (it looks
// for a bare "#"). Module-level so each surface's block can run it with its
// own value-box predicate (options's Stage 4 Task 4 block; popup / library
// follow). Keep both ABOVE their first caller: URL_COLOUR_RE is a const, and
// calling the function before this line has run throws a TDZ ReferenceError.
const URL_COLOUR_RE = /%23[0-9a-f]{3,8}(?![0-9a-z])|#[0-9a-f]{3,8}(?![0-9a-z])|\b(?:rgba?|hsla?)\(/i;
function valueBoxUrlColourOffenders(css, isBox) {
  return parseStyleRules(css).flatMap((r) => {
    const boxes = r.selectors.filter(isBox);
    if (!boxes.length) return [];
    return parseDeclarations(r.body).filter((d) => /url\(/i.test(d.value) && URL_COLOUR_RE.test(d.value))
      .map((d) => `${boxes.join(", ")} { ${d.property}: ${d.value.slice(0, 72)}... }`);
  });
}

// The stage 4 value-box SHAPE scan (spec 2026-09-30-ui-fields-stage4-design
// §2.1 / §5.1; COMPONENTS.md §6.1): no hand rule draws a value box apart from
// its one frame colour and one radius -- no bottom-side border property
// (physical or logical; shorthand, colour, width or style), no value naming a
// --<ns>-field-edge* token, no multi-value border-color / border-block-color
// whose bottom differs from its top, no multi-value border-radius and no
// per-corner radius longhand. Module level since Task 6 so each surface's
// block runs it with its own value-box predicate (`isBox`, per selector):
// options since Task 2, popup since Task 6, library since Task 7. `exempt(
// sels, decl)` lets a surface name its one sanctioned exception (popup: the
// open tags shell's two square bottom corners; library: the group unit's text
// passenger's concentric left corners). Keep the const ABOVE its first
// caller (TDZ; the popup block runs long before the options one).
function valueTokens(value) {
  const out = [];
  let cur = "", depth = 0;
  for (const ch of value.replace(/!important\s*$/i, "").trim()) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    if (/\s/.test(ch) && depth === 0) { if (cur) out.push(cur); cur = ""; } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}
const RADIUS_CORNER_RE = /^border-(?:(?:top|bottom)-(?:left|right)|(?:start|end)-(?:start|end))-radius$/;
function valueBoxShapeOffenders(css, isBox, { ns = "opt", exempt = null } = {}) {
  const edgeRe = new RegExp(`--${ns}-field-edge`);
  const out = [];
  for (const r of parseStyleRules(css)) {
    const sels = r.selectors.filter(isBox);
    if (!sels.length) continue;
    for (const d of parseDeclarations(r.body)) {
      if (exempt && exempt(sels, d)) continue;
      const ts = valueTokens(d.value);
      const splitBottom = (d.property === "border-color" && ts.length >= 3 && ts[2] !== ts[0]) ||
        (d.property === "border-block-color" && ts.length >= 2 && ts[1] !== ts[0]);
      const splitRadius = (d.property === "border-radius" && ts.length > 1) || RADIUS_CORNER_RE.test(d.property);
      if (/^border-(?:bottom|block-end)(?:-(?:color|width|style))?$/.test(d.property) || edgeRe.test(d.value) || splitBottom || splitRadius) {
        out.push(`${sels.join(", ")} { ${d.property}: ${d.value} }`);
      }
    }
  }
  return out;
}

// Windows High Contrast contexts (stage 4 Task 4 fix round 1). A rule inside
// `@media (forced-colors: active)` paints system colours by design, so the
// value-box scans exempt it and the forced-colours focus gate counts its
// outline as coverage. `@media (forced-colors: none)` is the OPPOSITE --
// ordinary rendering (options.css has one such block) -- so a bare
// /forced-colors/ test, which matched both, exempted normal-mode rules and
// credited normal-mode outlines as High Contrast coverage.
const FORCED_ACTIVE_RE = /forced-colors\s*:\s*active/;
const FORCED_NONE_RE = /forced-colors\s*:\s*none/;
const inForcedColors = (rule) => rule.context.some((c) => FORCED_ACTIVE_RE.test(c));

// ---- Ruling 16 (T3 review) + F7 (T5 fix wave): three adversarial selector
// shapes, reproduced as scratch CSS (not the real popup/options/library
// source), pairing a weak-text colour with a control fill on the SAME rule,
// run through the exact same exempt-then-pair pipeline the three real checks
// below use. All three must be CAUGHT as offenders (not silently exempted),
// and the negative control (a GENUINE `:disabled` selector) must NOT be --
// proving the fix end-to-end, not just asserting selectorEndsWithDisabled's
// return value in isolation.
{
  const scratch = ".x:not(:disabled) { color: var(--opt-fg-hint); background: var(--opt-btn-bg); }\n"
    + ".x:disabled ~ .y { color: var(--opt-fg-hint); background: var(--opt-btn-bg); }\n"
    // F7: a selector LIST where one entry is a genuine `:disabled` selector
    // and the other is not -- `rule.selectors.some(...)` used to exempt the
    // WHOLE rule (both co-listed selectors) the moment #submit-btn:disabled
    // matched, silently waving the enabled .t5-listhole through too.
    + "#submit-btn:disabled, .t5-listhole { color: var(--opt-fg-hint); background: var(--opt-btn-bg); }\n"
    // F7: `\b` after ":disabled" wrongly matched a LONGER identifier that
    // merely starts with "disabled" -- not a real pseudo-class, but a
    // realistic adversarial shape (a hypothetical custom pseudo/attribute
    // token) this scan must not treat as the WCAG 1.4.3 exemption.
    + ".t5-longer-token:disabled-thing { color: var(--opt-fg-hint); background: var(--opt-btn-bg); }\n";
  const rules = parseStyleRules(scratch);
  const caught = [];
  const exempted = [];
  for (const rule of rules) {
    const liveSelectors = nonExemptSelectors(rule); // the real (fixed) exemption path
    for (const s of rule.selectors) if (!liveSelectors.includes(s)) exempted.push(s);
    if (!liveSelectors.length) continue;
    const decls = parseDeclarations(rule.body);
    const colorDecl = decls.find((d) => d.property === "color");
    const bgDecl = decls.find((d) => d.property === "background" || d.property === "background-color");
    if (!colorDecl || !bgDecl) continue;
    if (/--opt-(fg-hint|fg-muted|link)\b/.test(colorDecl.value) && OPT_CONTROL_FILL_RE.test(bgDecl.value)) {
      caught.push(...liveSelectors);
    }
  }
  const expectCaught = [".x:not(:disabled)", ".x:disabled ~ .y", ".t5-listhole", ".t5-longer-token:disabled-thing"];
  check(expectCaught.every((s) => caught.includes(s)) && caught.length === expectCaught.length,
    "ui-contract-tests.mjs: the tightened :disabled exemption still lets " +
    expectCaught.filter((s) => !caught.includes(s)).join(", ") +
    " through as a false exemption, or over-catches -- caught=[" + caught.join(", ") + "]");
  check(exempted.length === 1 && exempted.includes("#submit-btn:disabled"),
    "ui-contract-tests.mjs: the genuine :disabled selector #submit-btn:disabled was not exempted (or something else wrongly was) -- exempted=[" + exempted.join(", ") + "]");
}

// ---- Q3 (T5 fix wave, discrimination): the static pair regex used to be
// `btn-bg|btn-hover` only -- law 8 names FOUR control fills
// (btn-bg/btn-hover/input-bg/chip-bg), so a rule pairing a weak-text colour
// with `--opt-input-bg` or `--opt-chip-bg` on the SAME selector was
// structurally invisible to this static scan even though it is exactly the
// shape law 8 forbids. Proven end-to-end (not just regex-in-isolation) with
// scratch CSS run through the exact same pipeline the three real checks use.
{
  const scratch = ".t5-input { color: var(--opt-fg-muted); background: var(--opt-input-bg); }\n"
    + ".t5-chip { color: var(--opt-fg-hint); background: var(--opt-chip-bg); }\n"
    // stage 4: a value box's own fill is a control fill too
    + ".t5-field { color: var(--opt-fg-muted); background-color: var(--opt-field-bg-hover); }\n"
    + ".t5-safe { color: var(--opt-fg); background: var(--opt-input-bg); }\n"; // fg is not a weak-text role -- must NOT be caught
  const rules = parseStyleRules(scratch);
  const caught = [];
  for (const rule of rules) {
    const liveSelectors = nonExemptSelectors(rule);
    if (!liveSelectors.length) continue;
    const decls = parseDeclarations(rule.body);
    const colorDecl = decls.find((d) => d.property === "color");
    const bgDecl = decls.find((d) => d.property === "background" || d.property === "background-color");
    if (!colorDecl || !bgDecl) continue;
    if (/--opt-(fg-hint|fg-muted|link)\b/.test(colorDecl.value) && OPT_CONTROL_FILL_RE.test(bgDecl.value)) {
      caught.push(...liveSelectors);
    }
  }
  check(caught.length === 3 && caught.includes(".t5-input") && caught.includes(".t5-chip") && caught.includes(".t5-field") && !caught.includes(".t5-safe"),
    "ui-contract-tests.mjs: the Q3-widened pair regex does not catch a weak-text-on-input-bg/chip-bg/field-bg pairing (or over-catches .t5-safe's fg-on-input-bg, which law 8 permits) -- caught=[" + caught.join(", ") + "]");
}

// ---- weak-text-on-fill (T2, COMPONENTS.md §9.1 law 8): --opt-fg-hint /
// --opt-fg-muted must never paint text that rests on a control fill
// (--opt-btn-bg / --opt-btn-hover); the only sanctioned token for secondary
// text on those fills is --opt-btn-fg-muted. Parsed with the theme-factory's
// own CSS-syntax scanner (not a text-grep regex) over the HAND-WRITTEN region
// only, so a comment or string literal that happens to mention one of these
// token names can't be counted as coverage the way a plain grep could
// (COMPONENTS.md's own "text grep 覆盖判定被注释击穿" lesson).
//
// STATED BLIND SPOTS (honestly, not just in a comment nobody reads): this is
// a STATIC source scan, not a render probe.
//   - It cannot see the CASCADE. A higher-specificity `html[data-theme] ...`
//     rule restating `color` on the SAME selector can silently win at
//     runtime and this check has no way to know which declaration actually
//     paints -- that is scripts/ui-render-audit.mjs's `weakTextOnFill`
//     family's job (T5), not this one's.
//   - It cannot see INHERITANCE across rules. A selector with no `background`
//     of its own that happens to sit inside a btn-bg/btn-hover ancestor at
//     runtime (the real shape every consumer this task fixed actually has --
//     .connection-health-state's fill comes from its PARENT
//     .connection-health-row, not its own rule) is invisible to a same-rule
//     pairing check. Check 2 below only catches the narrower case of a
//     single rule declaring BOTH `color` and `background` on the same
//     selector -- a real, if narrower, regression shape worth guarding
//     against even though it is not the shape any of this task's real bugs
//     took.
{
  const hand = stripGeneratedRegions(optionsCss);
  const rules = parseStyleRules(hand);

  const stateRule = rules.find((r) => r.context.length === 0 && r.selectors.includes(".connection-health-state"));
  const stateUsesBtnFgMuted = !!stateRule && parseDeclarations(stateRule.body)
    .some((d) => d.property === "color" && d.value.includes("--opt-btn-fg-muted"));
  check(stateUsesBtnFgMuted,
    "options.css: .connection-health-state's base rule no longer reads --opt-btn-fg-muted for its (rest + hover) text color");

  // Critique 6 TH-12: the warning triangle is Lucide triangle-alert (24-box,
  // stroke 2) painted through a mask in --opt-warn. A colour baked into the
  // SVG (the old #c0840a) or a background-image triangle would ignore every
  // preset again. TH-12 follow-up (2026-10-30): at every width the line takes
  // a hanging indent -- icon at the column edge (left: 0), text one spacing
  // step in -- instead of hanging the icon in the panel padding, where it sat
  // ~3px from the card border at >= 600px.
  const warnIcon = rules.filter((r) => r.context.length === 0 && r.selectors.includes(".hint-warn::before"));
  const warnDecls = warnIcon.flatMap((r) => parseDeclarations(r.body));
  const warnDecl = (prop) => warnDecls.filter((d) => d.property === prop).map((d) => d.value).pop() || "";
  const warnMask = warnDecl("mask");
  check(warnIcon.length === 1 && warnDecl("background-color") === "var(--opt-warn)" && !warnDecl("background-image")
      && /viewBox='0 0 24 24'/.test(warnMask) && /stroke-width='2'/.test(warnMask) && warnMask.includes("m21.73 18-8-14")
      && !/%23[0-9a-f]{3,8}|#[0-9a-f]{3,8}|rgb\(|hsl\(/i.test(warnMask) && warnDecl("-webkit-mask") === warnMask
      && warnDecl("position") === "absolute" && warnDecl("left") === "0",
    "options.css: .hint-warn::before must be the Lucide triangle-alert mask (24-box, stroke 2, no colour literal) painted in var(--opt-warn) and placed at the column edge (position: absolute; left: 0) -- critique 6 TH-12 follow-up");
  // Critique 6 SP-11: an indented row's hairline starts at the indent (the
  // same --opt-sp-7 the sub-row label is padded by), with the 1px border kept
  // transparent so no row height moves.
  const subLine = rules.filter((r) => r.context.length === 0 && r.selectors.includes(".pref-row + .pref-row-sub"))
    .flatMap((r) => parseDeclarations(r.body));
  const subLineBg = subLine.filter((d) => d.property === "background").map((d) => d.value).pop() || "";
  check(subLine.some((d) => d.property === "border-top-color" && d.value === "transparent")
      && subLineBg.includes("var(--opt-border-section)") && /\)\s*var\(--opt-sp-7\)\s+0\s*\//.test(subLineBg),
    "options.css: `.pref-row + .pref-row-sub` must keep its 1px border transparent and paint the hairline from the --opt-sp-7 indent (critique 6 SP-11)");
  // One hanging indent for every width: the base rule carries it, and no
  // @media rule (or any other context) may move the icon or the indent, so the
  // icon can never drift back into the panel padding at some width.
  const warnBase = rules.filter((r) => r.context.length === 0 && r.selectors.includes(".hint-warn")).flatMap((r) => parseDeclarations(r.body));
  check(warnBase.some((d) => d.property === "padding-left" && /^var\(--opt-sp-\d\)$/.test(d.value)),
    "options.css: .hint-warn must take a hanging indent at every width (base-rule padding-left on the spacing scale) -- critique 6 TH-12 follow-up");
  const warnContextual = rules.filter((r) => r.context.length > 0 && r.selectors.some((sel) => /\.hint-warn/.test(sel))
    && parseDeclarations(r.body).some((d) => /^(left|right|padding(-left|-inline-start)?|margin(-left|-inline-start)?|inset(-inline-start)?)$/.test(d.property)));
  check(warnContextual.length === 0,
    `options.css: no @media/@supports rule may move .hint-warn's icon or indent (one hanging indent at every width) -- found ${warnContextual.map((r) => r.context.join(" ") + " " + r.selectors.join(", ")).join("; ")}`);

  const offenders = [];
  for (const rule of rules) {
    // :disabled is the one documented WCAG 1.4.3 exemption (plan §0 /
    // COMPONENTS.md's #submit-btn:disabled note) -- excluded PER SELECTOR
    // via nonExemptSelectors (Ruling 16 + F7: the old `rule.selectors.some
    // (...)` exempted the WHOLE rule, including any enabled selector
    // co-listed with a genuine `:disabled` one), which options.css has no
    // live consumer of today (verified: `grep -c 'fg-hint\|fg-muted'
    // options.css` around any `:disabled` selector is 0) but is kept here
    // for parity with the popup/library checks below and to stay correct if
    // one is added.
    const liveSelectors = nonExemptSelectors(rule);
    if (!liveSelectors.length) continue;
    const decls = parseDeclarations(rule.body);
    const colorDecl = decls.find((d) => d.property === "color");
    const bgDecl = decls.find((d) => d.property === "background" || d.property === "background-color");
    if (!colorDecl || !bgDecl) continue;
    // Q3 (T5 fix wave): widened from btn-bg/btn-hover to law 8's full
    // four-fill set (input-bg, chip-bg added) -- the discrimination run
    // confirmed cross-rule offenders on all three surfaces, and this static
    // pair scan's own fill list was narrower than the fills it claims to
    // guard (COMPONENTS.md §9.1 law 8 / §10.3 weakTextOnFill).
    if (/--opt-(fg-hint|fg-muted)\b/.test(colorDecl.value) && OPT_CONTROL_FILL_RE.test(bgDecl.value)) {
      offenders.push(...liveSelectors);
    }
  }
  check(offenders.length === 0,
    "options.css: a hand-written rule pairs --opt-fg-hint/--opt-fg-muted directly with --opt-btn-bg/--opt-btn-hover on the SAME selector -- weak text on a control fill (COMPONENTS.md §9.1 law 8); offenders: " + offenders.join(", "));
}

// ---- weak-text-on-fill (T3, COMPONENTS.md §9.1 law 8, D3(b)): --pp-fg-hint /
// --pp-fg-muted / --pp-link must never paint text that rests on a control
// fill (--pp-btn-bg / --pp-btn-hover). The only sanctioned tokens for text on
// those fills are --pp-btn-fg-muted (secondary) and --pp-btn-fg (primary /
// hover-deepened) -- .qbtn and .md-strip-btn are buttons, not links, so D3(b)
// drops --pp-link from both rather than deriving a third `btn-link` role.
// Same theme-factory CSS-syntax scanner as the T2 options check above (not a
// text-grep regex) over the HAND-WRITTEN region only.
//
// STATED BLIND SPOTS (same shape as the T2 options check above): this is a
// STATIC source scan, not a render probe.
//   - It cannot see the CASCADE. A higher-specificity `html[data-theme] ...`
//     rule restating `color` on the SAME selector can silently win at
//     runtime -- that is scripts/ui-render-audit.mjs's `weakTextOnFill`
//     family's job (T5), not this one's.
//   - It cannot see INHERITANCE across rules. A selector with no `background`
//     of its own is invisible to a same-rule pairing check. Check 2 below
//     only catches a single rule declaring BOTH `color` and `background` on
//     the same selector.
// No render-audit-checklist.mjs CHECKS row is added for this task: T5's
// `weakTextOnFill` family (scripts/ui-render-audit.mjs) is a class-scan, not
// a hand-enumerated selector list, so a `.qbtn` render-probe row would never
// exist as its own checklist entry -- the family's own header comment there
// documents its scope instead.
{
  const hand = stripGeneratedRegions(popupCss);
  const rules = parseStyleRules(hand);

  const qbtnRule = rules.find((r) => r.context.length === 0 && r.selectors.includes(".qbtn"));
  const qbtnUsesBtnFgMuted = !!qbtnRule && parseDeclarations(qbtnRule.body)
    .some((d) => d.property === "color" && d.value.includes("--pp-btn-fg-muted"));
  check(qbtnUsesBtnFgMuted,
    "popup.css: .qbtn's base rule no longer reads --pp-btn-fg-muted for its resting text color");

  const offendersPp = [];
  for (const rule of rules) {
    // :disabled is the one documented WCAG 1.4.3 exemption (plan §0 /
    // COMPONENTS.md's #submit-btn:disabled note) -- excluded PER SELECTOR
    // via nonExemptSelectors (Ruling 16: a bare `:disabled\b` substring test
    // wrongly exempted `:not(:disabled)` and `:disabled ~ .y`, matching
    // scripts/ui-render-audit.mjs's weakTextOnFill family's own exemption
    // rule, which walks the live `disabled` IDL property instead; F7: the
    // per-RULE `rule.selectors.some(...)` shape also wrongly exempted any
    // enabled selector co-listed with a genuine `:disabled` one).
    const liveSelectors = nonExemptSelectors(rule);
    if (!liveSelectors.length) continue;
    const decls = parseDeclarations(rule.body);
    const colorDecl = decls.find((d) => d.property === "color");
    const bgDecl = decls.find((d) => d.property === "background" || d.property === "background-color");
    if (!colorDecl || !bgDecl) continue;
    // Q3 (T5 fix wave): widened to law 8's full four-fill set (input-bg,
    // chip-bg added) -- see the options check above for the rationale.
    // Stage 4 Task 6: the field fills joined law 8's set -- popup's value
    // boxes paint --pp-field-bg(-hover|-focus) now, not --pp-input-bg.
    if (/--pp-(fg-hint|fg-muted|link)\b/.test(colorDecl.value) && /--pp-(btn-bg|btn-hover|input-bg|chip-bg|field-bg(?:-hover|-focus)?)\b/.test(bgDecl.value)) {
      offendersPp.push(...liveSelectors);
    }
  }
  check(offendersPp.length === 0,
    "popup.css: a hand-written rule pairs --pp-fg-hint/--pp-fg-muted/--pp-link directly with a control fill (--pp-btn-bg/-hover, --pp-input-bg, --pp-chip-bg, --pp-field-bg/-hover/-focus) on the SAME selector -- weak text on a control fill (COMPONENTS.md §9.1 law 8); offenders: " + offendersPp.join(", "));
}

// ---- weak-text-on-fill (T4, COMPONENTS.md §9.1 law 8, D6): --lib-fg-hint /
// --lib-fg-muted / --lib-link must never paint text that rests on a control
// fill (--lib-btn-bg / --lib-btn-hover). The sort segment that was this
// check's one named consumer retired in T6; the same-rule pairing scan below
// still runs. Same theme-factory CSS-syntax scanner as the T2/T3 checks above
// (not a text-grep regex) over the HAND-WRITTEN region only.
//
// STATED BLIND SPOTS (same shape as the T2/T3 checks above): this is a
// STATIC source scan, not a render probe.
//   - It cannot see the CASCADE. A higher-specificity rule restating `color`
//     on the SAME selector can silently win at runtime -- that is
//     scripts/ui-render-audit.mjs's `weakTextOnFill` family's job (T5), not
//     this one's.
//   - It cannot see INHERITANCE across rules. A selector with no `background`
//     of its own (a transparent cell resting on an ancestor's fill, the
//     retired sort segment's shape) is invisible to a same-rule pairing
//     check, which only catches a single rule declaring BOTH `color` and
//     `background` on the same selector -- the four D6 batch-selection-band
//     consumers (.vocab-row-gloss / .notes-row-meta / .notes-hit-note /
//     .notes-hit-meta) are a THIRD blind spot this static scan cannot see at
//     all: their fill is a runtime color-mix() composed from a CSS custom
//     property the row sets, not a `background`/`background-color` literal
//     on their own rule or any ancestor's -- and D6 itself did not ship this
//     task (see this commit's message / task-4-report.md: `fg` failed the
//     26% band on 2/15 blocks, so the plan's own stop line applied).
// No render-audit-checklist.mjs CHECKS row is added for this task, same
// reasoning as the T3 popup check above: T5's `weakTextOnFill` family is a
// class-scan (including the four D6 batch-band consumers this static scan's
// third blind spot names above), not a hand-enumerated selector list.
{
  const hand = stripGeneratedRegions(libraryCss);
  const rules = parseStyleRules(hand);

  const offendersLib = [];
  for (const rule of rules) {
    // :disabled is the one documented WCAG 1.4.3 exemption (plan §0 /
    // COMPONENTS.md's #submit-btn:disabled note) -- excluded PER SELECTOR
    // via nonExemptSelectors (Ruling 16 + F7), matching scripts/ui-render-
    // audit.mjs's weakTextOnFill family's own exemption rule. library.css
    // has no disabled-state consumer of these tokens today; the exclusion is
    // kept for parity with the T2/T3 checks and to stay correct if one is
    // added later.
    const liveSelectors = nonExemptSelectors(rule);
    if (!liveSelectors.length) continue;
    const decls = parseDeclarations(rule.body);
    const colorDecl = decls.find((d) => d.property === "color");
    const bgDecl = decls.find((d) => d.property === "background" || d.property === "background-color");
    if (!colorDecl || !bgDecl) continue;
    // Q3 (T5 fix wave): widened to law 8's full four-fill set (input-bg,
    // chip-bg added) -- see the options check above for the rationale. Stage 4
    // (Task 7, T7-f): the value boxes' own fills (field-bg / -hover / -focus)
    // joined it, as on options and popup.
    if (/--lib-(fg-hint|fg-muted|link)\b/.test(colorDecl.value) && /--lib-(btn-bg|btn-hover|input-bg|chip-bg|field-bg(?:-hover|-focus)?)\b/.test(bgDecl.value)) {
      offendersLib.push(...liveSelectors);
    }
  }
  check(offendersLib.length === 0,
    "library.css: a hand-written rule pairs --lib-fg-hint/--lib-fg-muted/--lib-link directly with a control fill (--lib-btn-bg/-hover, --lib-input-bg, --lib-chip-bg, --lib-field-bg/-hover/-focus) on the SAME selector -- weak text on a control fill (COMPONENTS.md §9.1 law 8); offenders: " + offendersLib.join(", "));
}

// ---- weak-text-on-fill (D6 follow-up / Ruling 17): the batch-selected
// (.selected) state's four text consumers named in the T4 comment above as
// its THIRD blind spot -- .vocab-row-gloss / .notes-row-meta /
// .notes-hit-note / .notes-hit-meta -- must read --lib-row-selected-fg,
// which library-chrome.mjs derives against all six highlight row fills (S2,
// spec 2026-10-03-library-redesign §6.4; contrast-audit's
// auditLibraryRowStates gates it). This check is the CSS-consumer-side
// guard: it does not re-derive contrast, only that the selectors'
// `.selected`-scoped rule actually reads the role. The plain [aria-current]
// rules read --lib-row-current-fg-muted instead and are pinned by the S2
// block below, not here. ----
{
  const hand = stripGeneratedRegions(libraryCss);
  const rules = parseStyleRules(hand);
  const usesRowSelectedFg = (selector) => {
    const rule = rules.find((r) => r.context.length === 0 && r.selectors.includes(selector));
    return !!rule && parseDeclarations(rule.body)
      .some((d) => d.property === "color" && d.value.includes("--lib-row-selected-fg"));
  };
  const batchSelectedConsumers = [
    ".vocab-card.selected .vocab-row-gloss",
    ".vocab-card.selected .notes-row-meta",
    ".vocab-card.selected .vocab-row-groups",
    ".notes-hit.selected .notes-hit-note",
    ".notes-hit.selected .notes-hit-meta",
  ];
  const missing = batchSelectedConsumers.filter((s) => !usesRowSelectedFg(s));
  check(missing.length === 0,
    "library.css: the batch-selected (.selected) state for .vocab-row-gloss/.notes-row-meta/.vocab-row-groups/.notes-hit-note/.notes-hit-meta no longer reads --lib-row-selected-fg -- weak text on the batch-selection accent band (COMPONENTS.md §9.1 law 8, D6 follow-up / Ruling 17); missing: " + missing.join(", "));
}

// ---- S2 row states (spec docs/superpowers/specs/2026-10-03-library-redesign-
// design.md §3.8 / §3.10 / §9.3; COMPONENTS.md §9.1 law 3, C55). Three
// category gates over library.css's hand region, each with a synthetic
// discrimination proof:
//   (a) no current-row marker: outside @media (forced-colors: active), a rule
//       whose selector carries [aria-current] paints no box-shadow, border*,
//       background-image / gradient / url() background, or outline (unless
//       the selector is a positive :focus-visible), and no selector carrying
//       [aria-current] may name ::before / ::after -- "fill only" (S2);
//   (b) row fills read their derived token: every rule that sets --row-bg on
//       a row (.notes-hit-btn / .notes-card-top) is a plain state compound
//       whose state set maps to exactly one --lib-row-* token (rest: --lib-bg
//       or transparent; press has no rule of its own -- it reuses hover);
//       is-error rules read the one danger mix; all eight states exist per
//       list;
//   (c) is-error out-ranks every state: for each non-error rule S, the error
//       rule for S's states + .is-error + [aria-current] exists and
//       selectorSpecificity(E) > selectorSpecificity(S). is-error always lands
//       on the CURRENT row (library-notes.js / library-vocab.js) and S2 left
//       that row no marker of its own (facts-s2 R3-1). ----
{
  const ROW_SUBJECTS = [".notes-hit-btn", ".notes-card-top"];
  const STATE_TOKENS = [".selected", "[aria-current]", ":hover", ":active", ".is-error"];
  const IS_ERROR_FILL = "color-mix(in srgb, var(--lib-danger) 10%, var(--lib-bg))";
  const stateKey = (states) => [...states].sort().join(" ");
  const STATE_FILL = new Map([
    ["", ["var(--lib-bg)", "transparent"]],
    [":hover", ["var(--lib-row-bg-hover)"]],
    ["[aria-current]", ["var(--lib-row-current-bg)"]],
    [":hover [aria-current]", ["var(--lib-row-current-bg-hover)"]],
    [".selected", ["var(--lib-row-band-bg)"]],
    [".selected :hover", ["var(--lib-row-band-bg-hover)"]],
    [".selected [aria-current]", ["var(--lib-row-band-current-bg)"]],
    [".selected :hover [aria-current]", ["var(--lib-row-band-current-bg-hover)"]],
  ]);
  const handRules = (css) => parseStyleRules(stripGeneratedRegions(css)).filter((r) => !inForcedColors(r));
  function rowFillRules(css) {
    const out = [];
    for (const r of handRules(css)) {
      const fills = parseDeclarations(r.body).filter((d) => d.property === "--row-bg");
      if (!fills.length) continue;
      for (const sel of r.selectors) {
        const subject = ROW_SUBJECTS.find((s) => sel.includes(s));
        if (!subject) continue;
        out.push({ sel, subject, value: fills.at(-1).value, states: STATE_TOKENS.filter((t) => sel.includes(t)), wrapped: /:(?:not|is|where|has)\(/.test(sel) });
      }
    }
    return out;
  }
  function rowFillOffenders(css) {
    const rows = rowFillRules(css);
    const out = [];
    for (const r of rows) {
      if (r.wrapped) { out.push(`${r.sel}: a row-fill rule must be a plain state compound (no :not / :is / :where / :has) so its state set and specificity stay readable`); continue; }
      if (r.states.includes(".is-error")) {
        if (r.value !== IS_ERROR_FILL) out.push(`${r.sel} { --row-bg: ${r.value} } -- the failure fill is ${IS_ERROR_FILL}`);
        continue;
      }
      const want = STATE_FILL.get(stateKey(r.states));
      if (!want) out.push(`${r.sel}: no derived row token for state {${r.states.join(" ")}} -- press and other transient states reuse the hover value (spec §3.8)`);
      else if (!want.includes(r.value)) out.push(`${r.sel} { --row-bg: ${r.value} } -- state {${r.states.join(" ")}} reads ${want.join(" or ")}`);
    }
    for (const subject of ROW_SUBJECTS) {
      const seen = new Set(rows.filter((r) => r.subject === subject && !r.wrapped && !r.states.includes(".is-error")).map((r) => stateKey(r.states)));
      for (const key of STATE_FILL.keys()) if (!seen.has(key)) out.push(`${subject}: no --row-bg rule for state {${key}}`);
    }
    return out;
  }
  // A failed row meets each state rule twice: while it is still the current
  // row, and after the selection moved on (a failed row stays .is-error until
  // the next attempt, so Ctrl-click can leave it selected but not current).
  // For each such row state, the is-error rules that MATCH it (their state
  // set is a subset of the row's) are the ones the cascade can pick; the
  // strongest of them must out-rank the state rule, or hovering a failed
  // selected row repaints it as a plain band.
  function isErrorSpecificityOffenders(css) {
    const rows = rowFillRules(css).filter((r) => !r.wrapped);
    const out = [];
    for (const s of rows) {
      if (s.states.includes(".is-error")) continue;
      const ss = selectorSpecificity(s.sel);
      for (const extra of [[".is-error", "[aria-current]"], [".is-error"]]) {
        const rowState = new Set([...s.states, ...extra]);
        const want = stateKey(rowState);
        const matching = rows.filter((r) => r.subject === s.subject && r.states.includes(".is-error") && r.states.every((t) => rowState.has(t)));
        if (!matching.length) { out.push(`${s.sel}: no is-error rule matches a failed row in state {${want}}`); continue; }
        const e = matching.reduce((a, b) => (cmpSpecificity(selectorSpecificity(b.sel), selectorSpecificity(a.sel)) > 0 ? b : a));
        const es = selectorSpecificity(e.sel);
        if (cmpSpecificity(es, ss) <= 0) out.push(`{${want}}: ${e.sel} (${es.join(",")}) does not out-rank ${s.sel} (${ss.join(",")})`);
      }
    }
    return [...new Set(out)];
  }
  function currentMarkerOffenders(css) {
    const out = [];
    for (const r of handRules(css)) {
      const decls = parseDeclarations(r.body);
      for (const sel of r.selectors) {
        if (!sel.includes("[aria-current]")) continue;
        if (/::?(?:before|after)\b/.test(sel)) { out.push(`${sel}: a pseudo-element on a current-row selector (only the forced-colors bar may draw one)`); continue; }
        for (const d of decls) {
          const p = d.property;
          const paints = p === "box-shadow" || /^border(?:-|$)/.test(p) || p === "background-image" ||
            (p === "background" && /gradient\(|url\(/i.test(d.value)) ||
            (/^outline(?:-|$)/.test(p) && !/:focus-visible/.test(sel.replace(/:not\([^()]*(?:\([^()]*\)[^()]*)*\)/g, "")));
          if (paints) out.push(`${sel} { ${p}: ${d.value} }`);
        }
      }
    }
    return out;
  }
  // Discrimination on synthetic CSS: the shipped shape passes all three; each
  // single regression trips exactly the gate meant for it.
  const listCss = (row, subject) => [
    `${subject} { --row-bg: var(--lib-bg); }`,
    `${subject}:hover { --row-bg: var(--lib-row-bg-hover); }`,
    `${row}[aria-current] ${subject} { --row-bg: var(--lib-row-current-bg); }`,
    `${row}[aria-current] ${subject}:hover { --row-bg: var(--lib-row-current-bg-hover); }`,
    `${row}.selected ${subject} { --row-bg: var(--lib-row-band-bg); box-shadow: inset 0 0 0 1px var(--lib-accent); }`,
    `${row}.selected ${subject}:hover { --row-bg: var(--lib-row-band-bg-hover); }`,
    `${row}.selected[aria-current] ${subject} { --row-bg: var(--lib-row-band-current-bg); }`,
    `${row}.selected[aria-current] ${subject}:hover { --row-bg: var(--lib-row-band-current-bg-hover); }`,
    `${row}.is-error ${subject}, ${row}.is-error[aria-current] ${subject}, ${row}.is-error[aria-current] ${subject}:hover, ${row}.is-error.selected ${subject}, ${row}.is-error.selected ${subject}:hover, ${row}.is-error.selected[aria-current] ${subject}, ${row}.is-error.selected[aria-current] ${subject}:hover { --row-bg: ${IS_ERROR_FILL}; }`,
    `@media (forced-colors: active) { ${row}[aria-current] ${subject}::before { content: ""; width: 3px; background: Highlight; } }`,
  ].join("\n");
  const good = listCss(".notes-hit", ".notes-hit-btn") + "\n" + listCss(".vocab-card", ".notes-card-top");
  const counts = (css) => [currentMarkerOffenders(css).length, rowFillOffenders(css).length, isErrorSpecificityOffenders(css).length].join("/");
  const bar = good + "\n.notes-hit[aria-current] .notes-hit-btn { box-shadow: inset 2px 0 0 var(--lib-accent); }";
  const pseudo = good + "\n.vocab-card[aria-current] .notes-card-top::before { content: \"\"; }";
  const handMix = good.replace("var(--lib-row-current-bg-hover)", "color-mix(in srgb, var(--lib-fg) 5%, var(--lib-row-current-bg))");
  const press = good + "\n.notes-hit-btn:active { --row-bg: color-mix(in srgb, var(--lib-fg) 9%, var(--lib-bg)); }";
  const tie = good.replace(".notes-hit.is-error.selected[aria-current] .notes-hit-btn:hover", ".is-error.selected[aria-current] .notes-hit-btn:hover");
  // A failed row that is selected but no longer current (T5b shipped this
  // gap): without its own .is-error.selected hover rule, the plain band hover
  // (0,4,0) beats the bare .is-error rule (0,3,0).
  const selHover = good.replace(", .vocab-card.is-error.selected .notes-card-top:hover,", ",");
  check(counts(good) === "0/0/0" && counts(bar) === "1/0/0" && counts(pseudo) === "1/0/0" && counts(handMix) === "0/1/0" &&
    counts(press).startsWith("0/1/") && counts(tie) === "0/0/1" && selHover !== good && counts(selHover) === "0/0/1",
    `ui-contract-tests.mjs: the S2 gates no longer discriminate (marker/fill/is-error offender counts) -- good ${counts(good)}, bar ${counts(bar)}, pseudo ${counts(pseudo)}, hand mix ${counts(handMix)}, press ${counts(press)}, tie ${counts(tie)}, selected hover ${counts(selHover)}`);
  // The shipped page.
  const marker = currentMarkerOffenders(libraryCss), fill = rowFillOffenders(libraryCss), err = isErrorSpecificityOffenders(libraryCss);
  check(marker.length === 0,
    "library.css: a current-row rule paints a marker -- S2 is fill only (user ruling 2026-10-03; the forced-colors bar is the one exception and lives in that media block):\n    " + marker.join("\n    "));
  check(fill.length === 0,
    "library.css: a row-fill rule does not read its derived S2 token (or a state is missing) -- the composer owns every row fill:\n    " + fill.join("\n    "));
  check(err.length === 0,
    "library.css: the failed-row fill does not out-rank a row state it can meet (spec §3.10):\n    " + err.join("\n    "));
  // Ink per state (category: every secondary text node of a row, and the
  // row's delete X while it is not itself hovered).
  const hand = parseStyleRules(stripGeneratedRegions(libraryCss)).filter((r) => r.context.length === 0);
  const colorOf = (selector) => {
    const r = hand.filter((x) => x.selectors.includes(selector)).at(-1);
    return r ? parseDeclarations(r.body).filter((d) => d.property === "color").at(-1)?.value : undefined;
  };
  const INK = [
    ...[".vocab-row-gloss", ".vocab-row-groups", ".notes-row-meta"].map((t) => [`.vocab-card[aria-current]:not(.selected) ${t}`, "var(--lib-row-current-fg-muted)"]),
    ...[".notes-hit-note", ".notes-hit-meta"].map((t) => [`.notes-hit[aria-current]:not(.selected) ${t}`, "var(--lib-row-current-fg-muted)"]),
    ...[".vocab-row-gloss", ".vocab-row-groups", ".notes-row-meta"].map((t) => [`.vocab-card.selected ${t}`, "var(--lib-row-selected-fg)"]),
    ...[".notes-hit-note", ".notes-hit-meta"].map((t) => [`.notes-hit.selected ${t}`, "var(--lib-row-selected-fg)"]),
    [".vocab-card[aria-current] .notes-card-head", "var(--lib-row-selected-fg)"],
    [".notes-hit[aria-current] .notes-hit-btn", "var(--lib-row-selected-fg)"],
  ];
  const inkBad = INK.filter(([sel, want]) => colorOf(sel) !== want).map(([sel, want]) => `${sel} reads ${colorOf(sel)}, want ${want}`);
  check(inkBad.length === 0,
    "library.css: a row text / delete-X ink no longer follows its state (current -> --lib-row-current-fg-muted, selected -> --lib-row-selected-fg; spec §3.8 / §7.5):\n    " + inkBad.join("\n    "));
  // .lib-toggle's unpressed hover reads the plain row hover fill (spec §3.2).
  // Any non-forced context: T4 may have wrapped the hover in @media (hover: hover).
  // Subject = the toggle itself (one compound, no combinator): the companion
  // `.lib-toggle:hover:not(...) .lib-toggle-count` rule only re-inks the count.
  // Two readings of each selector (stripPseudoArgs below): `flat` has every
  // functional pseudo-class argument gone, so a space, `+` or comma inside
  // :is(.a, .b) or :nth-child(2n + 1) is not taken for a combinator of the
  // selector itself; `positive` drops only the :not() groups, so a :hover or
  // a pressed state written inside :is() / :where() still counts.
  const toggleHoverRules = (css) => handRules(css).filter((r) => r.selectors.some((s) => {
    const flat = stripPseudoArgs(s).trim();
    const positive = stripPseudoArgs(s, { keepArgs: true });
    return s.startsWith(".lib-toggle") && positive.includes(":hover") && !/[\s>+~]/.test(flat) && !positive.includes('[aria-pressed="true"]');
  }));
  const paintsRowHover = (r) => parseDeclarations(r.body).some((d) => /^background(?:-color)?$/.test(d.property) && d.value === "var(--lib-row-bg-hover)");
  // Discrimination: an :is() list on the subject compound is still the
  // toggle's own hover (it used to fall out of the scan on the space after
  // the comma); a descendant rule and a pressed-only rule still do not count.
  const toggleSamples = [
    ".lib-toggle:hover:is(.a, .b) { background: var(--lib-btn-hover); }",
    ".lib-toggle:hover:not(.x, .y) .lib-toggle-count { color: red; }",
    '.lib-toggle:hover:is([aria-pressed="true"]) { background: red; }',
    ".lib-toggle:hover:where(.a > .b):not(:disabled) { background: var(--lib-row-bg-hover); }",
    // Any functional pseudo-class, not only the four logical ones: the
    // spaces and `+` inside :nth-child(2n + 1) are not combinators either.
    ".lib-toggle:hover:nth-child(2n + 1) { background: var(--lib-btn-hover); }",
    // A :hover written inside :is() is still the toggle's hover.
    ".lib-toggle:is(:hover) { background: var(--lib-btn-hover); }",
  ].join("\n");
  const sampledRules = toggleHoverRules(toggleSamples);
  const sampled = sampledRules.map((r) => r.selectorText);
  const SAMPLED_WANT = [".lib-toggle:hover:is(.a, .b)", ".lib-toggle:hover:where(.a > .b):not(:disabled)", ".lib-toggle:hover:nth-child(2n + 1)", ".lib-toggle:is(:hover)"];
  check(sampled.join(" | ") === SAMPLED_WANT.join(" | ") &&
    sampledRules.map(paintsRowHover).join(",") === "false,true,false,false",
    "ui-contract-tests.mjs: the .lib-toggle hover scan no longer reads a functional pseudo-class's argument as part of the subject compound -- got " + sampled.join(" | "));
  const toggleHover = toggleHoverRules(libraryCss);
  check(toggleHover.length > 0 && toggleHover.every(paintsRowHover),
    "library.css: the unpressed .lib-toggle hover no longer paints --lib-row-bg-hover (spec §3.2) -- found " + toggleHover.map((r) => r.selectorText).join(" | "));
  // Retired roles stay retired: no declaration defines or reads them anywhere
  // in the file (hand region or generated).
  const RETIRED = ["--lib-row-selected-bg", "--lib-band-mix", "--lib-band-mix-hover"];
  const retiredHits = parseStyleRules(libraryCss).flatMap((r) => parseDeclarations(r.body)
    .filter((d) => RETIRED.includes(d.property) || RETIRED.some((t) => new RegExp(`var\\(\\s*${t}\\s*[,)]`).test(d.value)))
    .map((d) => `${r.selectorText} { ${d.property}: ${d.value} }`));
  check(retiredHits.length === 0, "library.css: a retired S2 predecessor is back (row-selected-bg / band-mix):\n    " + retiredHits.join("\n    "));
}
// ---- S2 under forced colours (spec 2026-10-03-library-redesign §7.3, §11
// V26). Forced colours repaint every --row-bg fill to Canvas and drop
// box-shadow, so the whole S2 signal collapses. Pinned: the current row's
// 3px Highlight bar (a ::before, out of flow and straight-edged -- never a
// border, which bends with the radius and shoves the text 3px), the selected
// row's 1px Highlight outline that steps aside for the focus ring, and a
// ButtonText frame on the value boxes and filled sm buttons that lose their
// fill. ----
{
  const forced = parseStyleRules(stripGeneratedRegions(libraryCss)).filter(inForcedColors);
  const declsFor = (sel) => forced.filter((r) => r.selectors.includes(sel)).flatMap((r) => parseDeclarations(r.body));
  const has = (sel, prop, value) => declsFor(sel).some((d) => d.property === prop && d.value === value);
  const bad = [];
  for (const sel of [".vocab-card[aria-current] .notes-card-top::before", ".notes-hit[aria-current] .notes-hit-btn::before"]) {
    for (const [p, v] of [["content", '""'], ["position", "absolute"], ["inset-inline-start", "0"], ["top", "0"], ["bottom", "0"], ["width", "3px"], ["forced-color-adjust", "none"], ["background", "Highlight"]]) {
      if (!has(sel, p, v)) bad.push(`${sel} lacks ${p}: ${v}`);
    }
  }
  if (!has(".notes-hit[aria-current] .notes-hit-btn", "position", "relative")) bad.push(".notes-hit[aria-current] .notes-hit-btn lacks position: relative (the bar's containing block)");
  for (const sel of [".vocab-card.selected .notes-card-top:not(:has(> .notes-card-head:focus-visible))", ".notes-hit.selected .notes-hit-btn:not(:focus-visible)"]) {
    if (!has(sel, "outline", "1px solid Highlight") || !has(sel, "outline-offset", "-1px")) bad.push(`${sel} lacks outline: 1px solid Highlight / outline-offset: -1px`);
  }
  for (const sel of ['.notes-toolbar input[type="search"]', '.vocab-lookup-bar input[type="search"]', ".vocab-group-unit", ".btn.btn-sm:not(.ghost, .vocab-group-step)"]) {
    if (!has(sel, "border-color", "ButtonText")) bad.push(`${sel} lacks border-color: ButtonText`);
  }
  const borderBar = forced.filter((r) => r.selectors.some((s) => s.includes("[aria-current]")) &&
    parseDeclarations(r.body).some((d) => /^border(?:-(?:inline-start|left))?(?:-(?:width|style|color))?$/.test(d.property)));
  if (borderBar.length) bad.push("a forced-colours current-row rule draws a border (it bends with the radius and shifts the text): " + borderBar.map((r) => r.selectorText).join(" | "));
  check(bad.length === 0, "library.css: the S2 forced-colours cues are incomplete:\n    " + bad.join("\n    "));
}

// ---- D4 (batch3 T2): the notes/vocab source links read body fg at rest,
// not the page link color -- a link-blue title over-signalled "this is the
// important thing" when its only job is attribution. --lib-fg vs bg/panel is
// already AA-gated for every library theme (contrast-audit.mjs's "* vs bg"
// / "* vs panel" rows for the default text tier), so this swap needs no new
// contrast gate -- only that the selector's own `color` declaration still
// reads the role. Same shape as the row-selected-fg check above; the
// negative lookahead keeps --lib-fg-hint/--lib-fg-muted from false-matching
// as a substring of --lib-fg. ----------------------------------------------
{
  const hand = stripGeneratedRegions(libraryCss);
  const rules = parseStyleRules(hand);
  const usesLibFg = (selector) => {
    const rule = rules.find((r) => r.context.length === 0 && r.selectors.includes(selector));
    return !!rule && parseDeclarations(rule.body)
      .some((d) => d.property === "color" && /--lib-fg(?![\w-])/.test(d.value));
  };
  const sourceLinkSelectors = [".notes-detail-source", ".notes-detail-link", ".notes-row-open"];
  const missing = sourceLinkSelectors.filter((s) => !usesLibFg(s));
  check(missing.length === 0,
    "library.css: .notes-detail-source/.notes-detail-link/.notes-row-open no longer read --lib-fg for their resting text color (D4: source links read as body text with hover-only underline, not the page link color) -- missing: " + missing.join(", "));
}

check(/id="vocab-no-account"[^>]*role="region"[^>]*aria-labelledby="vocab-no-account-title"/.test(libraryHtml) &&
  /id="vocab-signed-out-lookup"[^>]*data-i18n="libraryLookupOpen"/.test(libraryHtml),
  "signed-out Vocabulary state lacks a named region or localized narrow lookup route");

{
  const renderPreview = jsDeclCode(optionsBackupJs, "renderPreview", "options-backup.js renderPreview");
  check(renderPreview.includes("pbpLargeFallbackFieldLabel(key)") &&
    !renderPreview.includes('customTagPrompt: "labelTagPrompt"') &&
    !renderPreview.includes('savedThemes: "labelSavedThemes"'),
    "options-backup.js: fallback field labels drifted from the shared mapping");
  check(renderPreview.includes('checkbox.checked = key === "secrets" ? false :'),
    "options-backup.js: the credential import section no longer defaults to unchecked");
}

// Writing usable secrets to disk is gated on a stop-and-read step; an ordinary
// export must stay one click.
check(/checked !== true\) \{ runExport\(\); return; \}/.test(optionsBackupJs) &&
  optionsBackupJs.includes('showConfirmPopover($id("export-settings")') &&
  optionsBackupJs.includes('msg: t("backupSecretsExportTitle")') &&
  optionsBackupJs.includes('detail: t("backupSecretsExportConfirm")'),
  "options-backup.js: the credential export lost its plaintext-risk confirmation");

check(!existsSync(resolve(root, "webdav.js")), "webdav.js still exists");
check(!optionsHtml.includes('id="opt-webdav') &&
  !optionsHtml.includes('src="webdav.js"'), "options.html still exposes WebDAV");
check(!optionsJs.toLowerCase().includes("webdav"), "options.js still owns WebDAV behavior");
check(!optionsCss.toLowerCase().includes("webdav"), "options.css still ships WebDAV styles");
check(manifest.permissions.includes("alarms"), "shared alarms permission was removed");
check(manifest.optional_host_permissions.join(",") ===
  "https://*/*,http://localhost/*,http://127.0.0.1/*,http://[::1]/*",
  "shared optional-host declaration changed");
check(extensionIdFromKey(manifest.key || "") === "feoognahlmfmbllpmgailahcnjppiegb",
  "manifest.json: source build no longer has the verified development extension ID");
check(manifest.content_security_policy?.extension_pages ===
    "script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'",
  "manifest.json: extension_pages CSP changed — update this assertion AND run node scripts/zip-install-smoke.mjs");
check(manifest.optional_permissions?.includes("identity") &&
  manifest.oauth2?.client_id ===
    "1002273768498-c6d7mdsd58dfoth1khb21uocmq8kveg5.apps.googleusercontent.com" &&
  manifest.oauth2?.scopes?.join(",") === "https://www.googleapis.com/auth/drive.appdata",
  "manifest.json: development Drive OAuth capability is incomplete or over-broad");
check(releaseSh.includes("DEV_EXTENSION_ID = 'feoognahlmfmbllpmgailahcnjppiegb'") &&
  releaseSh.includes("DEV_OAUTH_CLIENT_ID = '1002273768498-c6d7mdsd58dfoth1khb21uocmq8kveg5.apps.googleusercontent.com'") &&
  releaseSh.includes("RELEASE_OAUTH_CLIENT_ID = '1002273768498-uh3bdcaqsrl1rt7dlnrfducebdeg6h63.apps.googleusercontent.com'") &&
  releaseSh.includes("manifest['key'] = RELEASE_EXTENSION_KEY") &&
  releaseSh.includes("manifest['oauth2']['client_id'] = RELEASE_OAUTH_CLIENT_ID"),
  "scripts/release.sh: source identity validation or production OAuth replacement is missing");
check(zipInstallSmoke.includes("const EXPECTED_EXTENSION_ID = 'pnjndmjhljjbdlbejeenkepdalokfooh';") &&
  zipInstallSmoke.includes("const EXPECTED_OAUTH_CLIENT_ID = '1002273768498-uh3bdcaqsrl1rt7dlnrfducebdeg6h63.apps.googleusercontent.com';") &&
  zipInstallSmoke.includes("'vocab-store.js'") &&
  zipInstallSmoke.includes("'vocab-gdrive.js'") &&
  zipInstallSmoke.includes("hasDriveOAuthCapability(packagedManifest)") &&
  zipInstallSmoke.includes("simulatedActiveDriveManifest") &&
  zipInstallSmoke.includes("OAuth-inactive manifest exposed Google Drive actions") &&
  zipInstallSmoke.includes("OAuth-active manifest did not expose Connect Google Drive"),
  "zip-install-smoke.mjs: release ID, vocabulary runtime, or both Drive OAuth UI states are not verified");
{
  const storage = privacyMd.slice(
    privacyMd.indexOf("## Data storage"),
    privacyMd.indexOf("## Chrome Web Store data categories")
  );
  const rows = storage.split("\n").filter((line) => line.startsWith("|"));
  const local = rows.find((line) => line.includes("Drive sync runtime/account state"));
  const pending = rows.find((line) => line.includes("Pending vocabulary upload data"));
  const remote = rows.find((line) => line.includes("Convergence metadata sent to Google Drive"));
  check(local && pending && remote &&
    !/(version vector|dot|deletion marker|outbox|pending batch)/i.test(local) &&
    ["record key", "version vector", "dot", "deletion marker"].every((field) =>
      remote.toLowerCase().includes(field)) &&
    !/\|\s*No\s*\|\s*$/.test(remote),
  "privacy.md: local Drive state is conflated with uploaded convergence metadata");

  const driveRequest = privacyMd.slice(
    privacyMd.indexOf("16. **Google Drive API**"),
    privacyMd.indexOf("\n\nFor configured AI", privacyMd.indexOf("16. **Google Drive API**"))
  ).toLowerCase();
  const driveThirdParty = privacyMd.slice(
    privacyMd.indexOf("- **Google Drive**"),
    privacyMd.indexOf("\n-", privacyMd.indexOf("- **Google Drive**") + 1)
  ).toLowerCase();
  check(["record keys", "version vectors", "dots", "deletion markers"].every((field) =>
    driveRequest.includes(field) && driveThirdParty.includes(field)),
  "privacy.md: Google Drive request or third-party disclosure omits convergence fields");
}
check(!backgroundJs.includes('"webdav.js"'), "background.js still imports webdav.js");
{
  const bgImports = astAll(parseJsAst(backgroundJs), (n) => n.type === "CallExpression" && n.callee?.type === "Identifier" && n.callee.name === "importScripts")
    .flatMap((c) => c.arguments.map(staticStrAst).filter(Boolean));
  const storeIdx = bgImports.indexOf("vocab-store.js");
  const gdriveIdx = bgImports.indexOf("vocab-gdrive.js");
  check(storeIdx >= 0 && gdriveIdx > storeIdx,
    "background.js does not load the vocabulary sync dependencies in order");
}
check(vocabGdriveJs.includes("function pbpCreateDriveSyncRunner("),
  "vocab-gdrive.js is missing the serialized sync runner");


{
  const mdAst = parseJsAst(mdPreviewJs);
  const readyDecl = jsDeclNode(mdPreviewJs, "pbpDeferredScriptsReady");
  const readyCode = readyDecl ? mdPreviewJs.slice(readyDecl.range[0], readyDecl.range[1]) : "";
  const renderedNode = astFirst(mdAst, (n) =>
    n.type === "NewExpression" && n.callee?.name === "CustomEvent" && staticStrAst(n.arguments[0]) === "pbp:rendered");
  const awaitNodes = astAll(mdAst, (n) =>
    n.type === "AwaitExpression" && n.argument?.type === "Identifier" && n.argument.name === "pbpDeferredScriptsReady");
  const awaitBeforeRendered = renderedNode ? awaitNodes.filter((n) => n.range[0] < renderedNode.range[0]).pop() : null;
  check(!!readyDecl && !!renderedNode && !!awaitBeforeRendered &&
    awaitBeforeRendered.range[0] > readyDecl.range[0] &&
    readyCode.includes('document.readyState === "complete"') &&
    readyCode.includes("DOMContentLoaded"),
    "md-preview.js: pbp:rendered can fire before later defer scripts register their listeners");
}
{
  const targetLink = jsListenerCode(mdTranslateJs, "tgtLink", "click", "md-translate.js tgtLink click");
  check(targetLink.includes('pbpOpenOptionsTab("reader")') && !targetLink.includes("openOptionsPage("),
    "md-translate.js: target-language link does not open the Reader settings tab");
}

// K156: the reader's only general settings entry point -- a static
// icon-only gear button in the rail (rail-ident/view-toggle neighbourhood,
// deliberately NOT the #rail-bottom-row tray, whose four cells are all
// in-page reading-experience toggles).
{
  const btn = parseHtmlDoc(mdHtml).byId("rail-settings-btn");
  check(!!btn && btn.tag === "button" && btn.attrs.title === "Settings" && btn.attrs["data-i18n-title"] === "settings" &&
    btn.attrs["aria-label"] === "Settings" && btn.attrs["data-i18n-aria"] === "settings" &&
    htmlDescendants(btn, (el) => el.tag === "svg").length > 0,
    "md-preview.html: #rail-settings-btn is missing title/aria-label/icon (or dropped the shared \"settings\" i18n key)");
  check(/function pbpRailSettingsBtnInit\(\)[\s\S]{0,300}getElementById\("rail-settings-btn"\)[\s\S]{0,120}addEventListener\("click", \(\) => pbpOpenOptionsTab\("reader"\)\)/.test(mdPreviewJs),
    "md-preview.js: #rail-settings-btn's click handler does not open the Reader settings tab");
  check(/let _pbpRailSettingsInited = false;\s*\nfunction pbpRailSettingsBtnInit\(\) \{\s*\n\s*if \(_pbpRailSettingsInited\) return;/.test(mdPreviewJs),
    "md-preview.js: pbpRailSettingsBtnInit lost its idempotency guard (rail-bottom-row family precedent)");
}

// Critique round 5 (2026-10-22): macOS reads Ctrl-click as the context
// menu. Every key library.html shows that names the Ctrl/Strg mouse chord
// must have a Mac twin in library.js's PBP_LIB_MAC_KEYS, and the twin must
// exist in en. The keys are read from the attributes library.html really
// applies, the chord from the message itself, so a new hint cannot slip by.
{
  const en = JSON.parse(read("_locales/en/messages.json"));
  const libJsSrc = read("library.js");
  const macDecl = jsDeclNode(libJsSrc, "PBP_LIB_MAC_KEYS");
  const macMap = Object.fromEntries((macDecl?.init?.properties || [])
    .filter((p) => p.type === "Property" && (p.key.type === "Identifier" || p.key.type === "Literal") && p.value.type === "Literal")
    .map((p) => [p.key.type === "Identifier" ? p.key.name : String(p.key.value), String(p.value.value)]));
  const used = new Set();
  for (const el of parseHtmlDoc(libraryHtml).nodes) {
    for (const attr of ["data-i18n", "data-i18n-title", "data-i18n-aria"]) {
      if (el.attrs[attr]) used.add(el.attrs[attr]);
    }
  }
  const chordKeys = [...used].filter((k) => en[k] && /\bCtrl[-+]\s?(?:click|clic)/i.test(en[k].message));
  const missing = chordKeys.filter((k) => !macMap[k] || !en[macMap[k]] || /Ctrl/.test(en[macMap[k]].message));
  check(chordKeys.length >= 1 && missing.length === 0,
    `library: keys naming the Ctrl-click chord need a Cmd twin in PBP_LIB_MAC_KEYS (library.js) -- missing or still Ctrl: ${missing.join(", ") || "(no chord keys found)"}`);
}
for (const id of ["vocab-search", "vocab-group-filter", "vocab-sort", "vocab-select-all",
  "vocab-invert-selection", "vocab-batch-toolbar", "vocab-group-input", "vocab-add-group",
  "vocab-batch-delete", "vocab-no-results", "vocab-load-more", "vocab-list",
  "vocab-sort-label", "vocab-sort-face", "vocab-stat-all", "vocab-filter-narrow", "vocab-filter-set", "vocab-context-bar"]) {
  check(!!parseHtmlDoc(libraryHtml).byId(id), `library.html: scalable vocabulary control #${id} is missing`);
}
// options.html no longer renders the word list (retired for the library
// page, Task 9) -- what has to hold here is that the settings tab still
// opens with the entry link, ahead of the collapsed secondary settings.
const optionsDocMain = parseHtmlDoc(optionsHtml);
const optionsDisclosures = optionsDocMain.nodes.filter((el) =>
  el.tag === "details" && el.classes.includes("disclosure") && el.attrs["data-acc-key"]);
check(optionsDisclosures.filter((el) => el.attrs["data-acc-key"].startsWith("vocab-")).length === 5 &&
  (optionsDocMain.byId("vocab-open-library")?.order ?? Infinity) < (optionsDocMain.byId("dict-anki-deck")?.order ?? -1),
  "options.html: the library entry link is not first or secondary settings are not collapsed");
const disclosureKeys = optionsDisclosures.map((el) => el.attrs["data-acc-key"]);
check(disclosureKeys.join(",") ===
  "connection-overview,ai-deepseek-tools,ai-mistral-ocr,vocab-reading,vocab-learning,vocab-multilingual-packs,vocab-ecdict-pack,vocab-dictionary-pack",
  "options.html: settings disclosures lack stable pp-acc keys");
check(optionsJs.includes('querySelectorAll("details[data-acc-key]")') &&
  /addEventListener\("toggle",[\s\S]{0,500}pbpAccSet\(det\.dataset\.accKey, det\.open\)/.test(optionsJs),
  "options.js: native details state is not restored and persisted through pp-acc");
check(/vocab:\s*\{[\s\S]{0,260}"dict-echo-enabled": true/.test(optionsJs) &&
  !/<details class="vocab-card"[^>]*data-acc-key=/.test(optionsHtml),
  "options: vocab reset is not on or per-word cards were made persistent");
check(libraryVocabJs.includes("PBP_VOCAB_RENDER_BATCH = 100") &&
  libraryVocabJs.includes("pbpVocabFilterSort") && libraryVocabJs.includes("pbpVocabSelectRange") &&
  libraryVocabJs.includes('showConfirmPopover(button') && !libraryVocabJs.includes("window.confirm"),
  "library-vocab.js: scalable render/selection or safe batch-delete confirmation contract is missing");
check(libraryVocabJs.includes('.normalize("NFC")') && libraryVocabJs.includes('.toLowerCase()') &&
  libraryVocabJs.includes('.replace(/i\\u0307/g, "i")') &&
  libraryVocabJs.includes('.replace(/ß/g, "ss")') && libraryVocabJs.includes('.replace(/ς/g, "σ")') &&
  !libraryVocabJs.includes("toLocaleLowerCase") && !libraryVocabJs.includes("\\p{M}"),
  "library-vocab.js: vocabulary search does not use the narrow locale-independent case-fold contract");
check(libraryVocabJs.includes("pbpVocabSelectionSnapshotValid(ids, _vocabSelected, _vocabViewRows)") &&
  libraryVocabJs.includes('t("vocabSelectionChanged")') &&
  libraryVocabJs.includes('search.focus({ preventScroll: true })'),
  "library-vocab.js: stale destructive confirmations or post-action focus are not guarded");
check(libraryVocabJs.includes('t("vocabRefreshFailed")') &&
  libraryVocabJs.includes("const refreshed = await _pbpVocabReloadAfterMutation(owner, gen)") &&
  libraryVocabJs.includes("if (gen !== _vocabRenderGen) return;") &&
  libraryVocabJs.includes("_pbpVocabRenderList(true)"),
  "library-vocab.js: committed mutations, refresh failures, or incremental rendering are conflated");
check(["vocab-search", "vocab-group-filter", "vocab-sort", "vocab-group-input", "vocab-list"].every((id) =>
  new RegExp(`id="${id}"[^>]*aria-label=`).test(libraryHtml)) &&
  /class="lib-cluster" role="group" data-i18n-aria="vocabSelectionActions" aria-label=/.test(libraryHtml) &&
  /id="vocab-batch-toolbar"[^>]*role="group"[^>]*aria-label=/.test(libraryHtml) &&
  /id="vocab-selected-count"[^>]*aria-live="polite"/.test(libraryHtml),
  "library.html: production vocabulary controls lost accessible names, groups, or live selection status");
// Master-detail rows: a row reports its own selected state and marks itself
// as the one the detail pane is showing. It must NOT claim to expand -- there
// is no body under it any more, so an aria-expanded here would be a lie.
// The selection half moved off a per-row checkbox onto the row itself
// (2026-08-06 user ruling), which is why this asserts aria-selected rather
// than a checkbox label: `aria-selected` is the ONLY thing a screen reader
// has left, and it is only supported on grid/listbox descendants -- hence the
// role trio, checked here because a row built with the right attribute inside
// the wrong container announces nothing at all.
check(libraryVocabJs.includes('card.setAttribute("aria-selected", isSelected ? "true" : "false")') &&
  libraryVocabJs.includes('card.setAttribute("role", "row")') &&
  libraryVocabJs.includes('top.setAttribute("role", "gridcell")') &&
  /id="vocab-list"[^>]*role="grid"[^>]*aria-multiselectable="true"/.test(libraryHtml) &&
  libraryVocabJs.includes('card.setAttribute("aria-current", "true")') &&
  libraryVocabJs.includes("_pbpVocabOnRowActivate(w)") &&
  // The one disclosure on this page is the detail's "Edit groups" (T7b, spec
  // §4.5): its writes live in _pbpVocabToggleGroupEditor and on editBtn's own
  // lines inside _pbpVocabRenderDetail (the only place editBtn is built).
  // The count row's Export menu button is the second disclosure (a menu
  // button: aria-haspopup="menu" in the markup), written only by the two
  // functions that open and close that menu. The resting note's "Show full
  // note" (2026-10-16) is the third, written only on noteMore's own lines in
  // _pbpVocabBuildNoteEditor. Every other aria-expanded in the file -- an
  // editBtn or noteMore line anywhere else included -- is still the row lie.
  (() => {
    const { ast, parentMap } = analyzeJsScope(libraryVocabJs);
    const fnMap = new Map(["_pbpVocabToggleGroupEditor", "_pbpVocabOpenExportMenu", "_pbpVocabCloseExportMenu", "_pbpVocabRenderDetail", "_pbpVocabBuildNoteEditor"]
      .map((name) => [name, jsDeclNode(libraryVocabJs, name)]));
    if ([...fnMap.values()].some((fn) => !fn)) return false;
    const inRange = (fn, n) => n.range[0] >= fn.range[0] && n.range[1] <= fn.range[1];
    const receiverName = (hit) => {
      if (hit.type === "MemberExpression") return unchainAst(hit.object)?.name || "";
      const p = parentMap.get(hit);
      if (p?.type === "CallExpression" && unchainAst(p.callee)?.type === "MemberExpression") {
        return unchainAst(unchainAst(p.callee).object)?.name || "";
      }
      return "";
    };
    const renderNode = fnMap.get("_pbpVocabRenderDetail");
    const noteNode = fnMap.get("_pbpVocabBuildNoteEditor");
    const hasEditInit = !!astFirst(renderNode, (n) =>
      n.type === "CallExpression" && memberPropAst(n.callee) === "setAttribute" &&
      unchainAst(unchainAst(n.callee)?.object)?.name === "editBtn" &&
      staticStrAst(n.arguments[0]) === "aria-expanded" && staticStrAst(n.arguments[1]) === "false");
    const hasNoteMoreInit = !!astFirst(noteNode, (n) =>
      n.type === "CallExpression" && memberPropAst(n.callee) === "setAttribute" &&
      unchainAst(unchainAst(n.callee)?.object)?.name === "noteMore" &&
      staticStrAst(n.arguments[0]) === "aria-expanded");
    const hits = astAll(ast, (n) =>
      staticStrAst(n) === "aria-expanded" || (n.type === "MemberExpression" && memberPropAst(n) === "ariaExpanded"));
    return hasEditInit && hasNoteMoreInit && hits.length >= 5 && hits.every((hit) => {
      if (inRange(fnMap.get("_pbpVocabToggleGroupEditor"), hit) ||
          inRange(fnMap.get("_pbpVocabOpenExportMenu"), hit) ||
          inRange(fnMap.get("_pbpVocabCloseExportMenu"), hit)) return true;
      if (inRange(renderNode, hit)) return receiverName(hit) === "editBtn";
      if (inRange(noteNode, hit)) return receiverName(hit) === "noteMore";
      return false;
    });
  })() &&
  /\nfunction _pbpVocabToggleGroupEditor\(/.test(libraryVocabJs),
  "library-vocab.js/library.html: vocabulary rows lost the grid/aria-selected selection path or master-detail activation state");
// Inspect the shipped view mapping. Each real view must have a matching
// field and its own single-pane switch, including Ask.
const { views: libraryViews, panes: libraryPanes } = runInNewContext(
  read("library.js") + "\n;({ views: PBP_LIB_VIEWS, panes: PBP_LIB_PANES })",
  { document: { addEventListener() {} } },
);
check(libraryViews.length === Object.keys(libraryPanes).length &&
  libraryViews.every(view => libraryPanes[view] && libraryHtml.includes('id="' + libraryPanes[view].searchId + '"')) &&
  libraryPanes.notes.searchId === "notes-filter" && libraryPanes.vocab.searchId === "vocab-search" &&
  libraryPanes.ask.searchId === "ask-library-search" && libraryPanes.ask.detailClass === "lib-narrow-ask",
  "library: every view needs a search field and a narrow detail mode");

// Multi-select is a pointer gesture only (user ruling 2026-10-22: the
// Ctrl+Space / Shift+Space chords collided with the macOS input-source
// switch and Spotlight). Both lists still swallow a modified Space -- the
// button's synthesised click would carry the modifier into the click
// handler and select after all -- and neither keydown path selects.
{
  const libraryNotesSrc = read("library-notes.js");
  const vocabSpace = jsListenerCode(libraryVocabJs, "head", "keydown", "library-vocab.js head keydown");
  const notesSpace = jsListenerCode(libraryNotesSrc, "btn", "keydown", "library-notes.js btn keydown");
  check([vocabSpace, notesSpace].every((h) => /e\.key !== " "/.test(h) && /e\.preventDefault\(\)/.test(h) && !/RowSelect/.test(h)) &&
    libraryVocabJs.includes('head.setAttribute("aria-keyshortcuts", "/ K Delete Escape")') &&
    libraryNotesSrc.includes('btn.setAttribute("aria-keyshortcuts", "/ Delete Escape")') &&
    ![libraryVocabJs, libraryNotesSrc].some((s) => astAll(parseJsAst(s), (n) =>
      n.type === "CallExpression" && memberPropAst(n.callee) === "setAttribute" &&
      staticStrAst(n.arguments[0]) === "aria-keyshortcuts" &&
      !!astFirst(n.arguments[1], (lit) => /Control\+Space|Shift\+Space/.test(
        staticStrAst(lit) || (lit.type === "TemplateElement" ? lit.value.raw : "")))).length > 0) &&
    !/Control\+Space|Shift\+Space/.test(libraryHtml),
    "library: multi-select must stay pointer-only -- a row keydown handler selects on Space again, stopped swallowing a modified Space, or a Control+Space / Shift+Space announcement came back");
  // "/" and "?" are page-wide (2026-10-22: "/" used to live on the two
  // lists and died once focus left them), in library.js, gated on the
  // focused element being no text field and on ctrl/meta/alt only -- never
  // shift, which German / French layouts need for "/" and every layout for
  // "?". The list handlers must not grow their own "/" branch back.
  const libJsSrc = read("library.js");
  const pageKey = jsDeclCode(libJsSrc, "pbpLibOnPageKey", "library.js pbpLibOnPageKey");
  check(/document\.addEventListener\("keydown", pbpLibOnPageKey\);/.test(libJsSrc) &&
    /e\.ctrlKey \|\| e\.metaKey \|\| e\.altKey/.test(pageKey) && !/shiftKey/.test(pageKey) &&
    /pbpLibIsTypingTarget\(document\.activeElement\)/.test(pageKey) &&
    pageKey.includes("const { searchId, detailClass } = PBP_LIB_PANES[pbpLibActiveView()]") &&
    pageKey.includes("$id(searchId)") && pageKey.includes("classList.remove(detailClass)") &&
    pageKey.includes('$id("lib-keys-open")') &&
    !/e\.key === "\/"/.test(libraryVocabJs + libraryNotesSrc) &&
    /^function pbpLibOnPageKey\(e\) \{\n  if \(e\.isComposing \|\| e\.keyCode === 229\) return;\n  pbpLibRouteListKey\(e\);/m.test(libJsSrc) &&
    /function pbpLibRouteListKey\(e\)[\s\S]{0,400}pbpLibIsTypingTarget\(ae\)/.test(libJsSrc) &&
    /id="lib-keys-open"[^>]*aria-keyshortcuts="\?"/.test(libraryHtml) &&
    /<kbd>\?<\/kbd><\/dt><dd data-i18n="kbdHelpShowHelp">/.test(libraryHtml),
    "library: \"/\" and \"?\" must be page-wide keys in library.js pbpLibOnPageKey (no text field, no ctrl/meta/alt, shift allowed), listed in the shortcuts panel and announced on its button, and the list keys must be routed to the open list from outside it (pbpLibRouteListKey)");
}
check(vocabStore.includes('const _PBP_VOCAB_DB_VERSION = 2'),
  "vocabulary database is upgraded through the dedicated store");
check(!mdDict.includes('indexedDB.open(_PBP_VOCAB_DB_NAME'),
  "md-dict no longer owns vocabulary persistence");
check(vocabStore.includes("function _pbpVocabLocalMutation") && vocabStore.includes("tx.abort()") &&
  vocabStore.includes("tx.oncomplete") && vocabStore.includes("pbpVocabBatchAddGroup"),
  "vocab-store.js: vocabulary batch mutations are not one owner-checked atomic transaction");
// Batch rows replace the count rows in place (spec §3.9): each one is its
// count row's NEXT element sibling in the list header -- never inside a
// scrolling list region, never sticky. What they may paint is held by the
// flat-canvas gate (both are canvasStructures since T4d).
{
  const libDoc = parseHtmlDoc(libraryHtml);
  for (const [ctx, bar] of [["vocab-context-bar", "vocab-batch-toolbar"], ["notes-context-bar", "notes-batch-toolbar"]]) {
    const ctxEl = libDoc.byId(ctx);
    const nextEl = htmlNextSibling(ctxEl);
    check(!!ctxEl && ctxEl.tag === "div" && !!nextEl && nextEl.tag === "div" && nextEl.id === bar,
      `library.html: #${bar} is not #${ctx}'s next sibling -- the batch row replaces the count row in place (spec §3.9)`);
  }
  const batchHand = stripGeneratedRegions(libraryCss);
  check(!/\.(?:vocab|notes)-batch-bar[^{}]*\{[^}]*position:\s*sticky/.test(batchHand) &&
    /\.vocab-batch-bar:not\(\.selecting\),\s*\n\.notes-batch-bar:not\(\.selecting\) \{ display: none; \}/.test(batchHand) &&
    // 2026-10-20 (critique round 3): the group unit owns a row of its own --
    // in a shared grid column it kept two characters in de / ru.
    !/\.vocab-batch-bar \{[^}]*display:\s*grid/.test(batchHand) &&
    /\.vocab-batch-bar > \.vocab-group-unit \{[^}]*flex:\s*1 1 100%/.test(batchHand) &&
    /\.lib-batch-status \{ display: contents; \}/.test(batchHand),
    "library.css: the batch rows must be display:none at rest, never sticky, the vocabulary one a wrapping row whose group unit takes a line of its own, with a contents-only status slot (spec §3.9)");
  const vocabList = libDoc.byId("vocab-list");
  const vocabLoadMore = libDoc.byId("vocab-load-more");
  const vocabBatchToolbar = libDoc.byId("vocab-batch-toolbar");
  const vocabListRegion = libDoc.byClass("vocab-list-region")[0];
  check(libraryCss.includes(".vocab-card .notes-card-top") &&
    !!vocabList && !!vocabLoadMore && !!vocabBatchToolbar && !!vocabListRegion &&
    !!htmlAncestor(vocabList, (anc) => anc === vocabListRegion) &&
    !!htmlAncestor(vocabLoadMore, (anc) => anc === vocabListRegion) &&
    vocabList.order < vocabLoadMore.order &&
    vocabBatchToolbar.order < vocabListRegion.order,
    "library.html: Load more must follow the list inside its region, and the batch row must sit in the header above the region");
}
check(/#view-vocab\s+\.vocab-load-more\[hidden\][\s\S]{0,80}display:\s*none/.test(libraryCss),
  "library.css: vocabulary hidden controls can be redisplayed by component display rules");
check(libraryVocabJs.includes('t("vocabLoading")') &&
  libraryVocabJs.includes('list.setAttribute("aria-busy", loading ? "true" : "false")'),
  "library-vocab.js: vocabulary loading is not visible or aria-busy is not closed consistently");
{
  // The two pages never co-load, and since the phase-A test split (2026-08)
  // neither does any test page -- nothing browser-side would notice the two
  // copies drifting apart (a second `function` declaration of the same name
  // just shadows the first; it is not a SyntaxError). This is the only
  // remaining guard for the "verbatim twin" comment both files carry.
  const optionsFlash = jsDeclCode(optionsVocabJs, "_pbpVocabFlashStatus", "options-vocab.js _pbpVocabFlashStatus");
  const libraryFlash = jsDeclCode(libraryVocabJs, "_pbpVocabFlashStatus", "library-vocab.js _pbpVocabFlashStatus");
  check(optionsFlash.length > 0 && optionsFlash === libraryFlash,
    "options-vocab.js/library-vocab.js: _pbpVocabFlashStatus twin definitions drifted");
}
check(sharedJs.includes("async function pbpVocabCurrentOwner()") &&
  sharedJs.includes("function pbpVocabOwnerLabel(owner)") &&
  libraryVocabJs.includes("pbpVocabCurrentOwner(") && optionsVocabJs.includes("pbpVocabCurrentOwner(") &&
  // T8g: the two counts arrive as singular/plural phrases; the owner label is
  // still the sentence's third argument.
  /t\("vocabResultCount",\s*t\(pbpLibCountKey\(found, "vocabResultFoundOne", "vocabResultFound"\), String\(found\)\),\s*t\(pbpLibCountKey\(saved, "vocabResultSavedOne", "vocabResultSaved"\), String\(saved\)\),\s*_vocabOwnerLabel\)/.test(libraryVocabJs) &&
  libraryVocabJs.includes("const found = rows.length, saved = _vocabRows.length;") &&
  libraryVocabJs.includes('full.textContent = t("dictVocabEmpty", _vocabOwnerLabel)') &&
  !libraryVocabJs.includes('t("jinaFailed")') && !optionsVocabJs.includes('t("jinaFailed")'),
  "vocabulary account scope is absent or action errors still reuse Jina copy");
// The library migration deleted the "vocabulary view controls leak into
// settings auto-save" check outright (library.html's data-no-autosave
// attributes are now inert -- library.js has no auto-save sweep at all for
// them to guard against). That left options.js's OWN half of the old
// contract -- the sweep still has to exclude [data-no-autosave] on every
// field family it walks, or a future options.html field that opts out would
// silently start auto-saving anyway -- with no coverage. Re-assert just that
// half, scoped to options.js only.
check(optionsJs.includes('input[type="checkbox"]:not([data-no-autosave])') &&
  optionsJs.includes('input[type="text"]:not([data-no-autosave])') &&
  optionsJs.includes('select:not([data-no-autosave])'),
  "options.js: the autosave sweep dropped its [data-no-autosave] exclusion on the checkbox/text/select field families");
check(/id="vocab-export-complete-btn"[^>]*data-i18n="dictExportCompleteTsv"/.test(optionsHtml) &&
  /id="vocab-export-btn"[^>]*data-i18n="dictExportLegacyTsv"/.test(optionsHtml) && /data-i18n="dictAnkiSend"/.test(optionsHtml) &&
  /data-i18n="dictEudicSend"/.test(optionsHtml) && /data-i18n="dictEudicSupportedHint"/.test(optionsHtml) &&
  /data-i18n="dictPackImportHint"/.test(optionsHtml) &&
  /id="dict-pack-file"[^>]*accept="[^"]*\.txt[^"]*\.txt\.gz[^"]*\.zip/.test(optionsHtml),
  "options.html: full-scope actions, Eudic support, or pack import formats are not explicit");
check(!read("anki-connect.js").includes("PBP_ANKI_ENDPOINT"),
  "anki-connect.js: unused PBP_ANKI_ENDPOINT remains");
{
  const libraryJs = read("library.js");
  const libraryNotesJs = read("library-notes.js");
  // A genuine view switch and an explicit search shortcut reveal the list. The
  // visibilitychange re-fire dispatches pbp-lib-view WITHOUT going through
  // _pbpLibApplyView, which is exactly what keeps an open detail alive.
  const applyViewBody = jsDeclCode(libraryJs, "_pbpLibApplyView", "library.js _pbpLibApplyView");
  check(libraryPanes.vocab.detailClass === "lib-narrow-detail" &&
    applyViewBody.includes("classList.remove(PBP_LIB_PANES[v].detailClass)") &&
    // The re-fire dispatches pbp-lib-view straight, never through
    // _pbpLibApplyView -- that split is the whole mechanism. The window is
    // sized to the listener body, so routing it through the view applier
    // (or padding the listener until it reaches one) trips this.
    !/addEventListener\("visibilitychange"[\s\S]{0,160}_pbpLibApplyView/.test(libraryJs) &&
    /addEventListener\("visibilitychange"[\s\S]{0,160}dispatchEvent\(new CustomEvent\("pbp-lib-view"/.test(libraryJs) &&
    libraryVocabJs.includes('else if (enterNarrow) document.body.classList.add("lib-narrow-detail")') &&
    // Entering narrow mode hides whatever was focused to get there, so the
    // handoff belongs at the render root every activation passes through --
    // not at one call site.
    /detail\.replaceChildren\(frag\);[\s\S]{0,400}if \(enterNarrow\) _pbpVocabFocusNarrowBack\(\)/.test(libraryVocabJs) &&
    /function _pbpVocabFocusNarrowBack[\s\S]{0,400}focus\(\{ preventScroll: true \}\)/.test(libraryVocabJs),
    "library: narrow mode is entered by refresh renders, left by a visibility re-fire, or strands focus on <body>");
  // Notes rebuild everything on every activation; the SELECTED highlight and
  // the scroll position that put it on screen are the user's place in the
  // page (master-detail rewrite: this was card expansion before).
  // Sliced to the function's own body (up to its column-0 closing brace)
  // rather than matched through a character window: this one carries enough
  // comment to make any distance bound a tripwire for editing the comment.
  const notesRefreshNode = jsDeclNode(libraryNotesJs, "_pbpNotesRefreshPreservingState");
  const notesRefresh = fnBodyChecked(libraryNotesJs, "async function _pbpNotesRefreshPreservingState");
  const captureNotesAt = astPos(notesRefreshNode, (n) => n.type === "CallExpression" && n.callee?.name === "_pbpNotesCaptureView");
  const restoreScrollAt = astPos(notesRefreshNode, (n) =>
    n.type === "AssignmentExpression" && n.left?.type === "MemberExpression" &&
    n.left.object?.name === "region" && memberPropAst(n.left) === "scrollTop" && n.right?.name === "listScroll");
  check(libraryNotesJs.includes("rowEl.dataset.notesKey = hit.key") &&
    ["_pbpNotesMarkCurrentRow()", "_pbpNotesFocus("].every((s) => notesRefresh.includes(s)) &&
    libraryNotesJs.includes("const listScroll = region ? region.scrollTop : 0;") &&
    captureNotesAt >= 0 && restoreScrollAt > captureNotesAt &&
    !/window\.scroll(?:To|Y)/.test(notesRefresh) &&
    /pbp-lib-view[\s\S]{0,120}_pbpNotesRefreshPreservingState\(\)/.test(libraryNotesJs) &&
    // Debounced: a single highlight drag rewrites the whole record per
    // stroke, and each refresh is a full scan plus a full rebuild.
    /startsWith\("pbp_hl_"\)[\s\S]{0,400}setTimeout\([\s\S]{0,300}_pbpNotesRefreshPreservingState\(\)[\s\S]{0,40}\}, 250\)/.test(libraryNotesJs) &&
    // The confirm popover restores focus to the delete button the rebuild
    // removes, so the deleted card's neighbour has to claim it.
    libraryNotesJs.includes("_pbpNotesFocusAfterDelete(position)") &&
    /function _pbpNotesFocusAfterDelete[\s\S]{0,500}\$id\("notes-filter"\)/.test(libraryNotesJs) &&
    // Narrow mode, same three-part contract the vocabulary view above is held
    // to -- on its OWN body class, and with the focus handoff at the render
    // root every activation passes through.
    libraryNotesJs.includes('if (enterNarrow) document.body.classList.add("lib-narrow-notes")') &&
    // The window buys adjacency and nothing else: the handoff has to stay at
    // this render root rather than migrate to a call site. Notes puts it on the
    // very next line (the pane scrollTop reset #86 added follows it), so the
    // budget matches the vocabulary twin above -- which needs the room for the
    // comment standing between its own two anchors -- rather than being sized
    // to this exit, where a tighter bound would only turn an edit to that
    // comment into a red gate.
    /detail\.replaceChildren\(frag\);[\s\S]{0,400}if \(enterNarrow\) _pbpNotesFocusNarrowBack\(detail\)/.test(libraryNotesJs) &&
    // preventScroll lives in the one focus primitive every notes path calls
    // (row refocus, post-delete neighbour, narrow back, detail restore).
    /function _pbpNotesFocus\(el\)[\s\S]{0,300}focus\(\{ preventScroll: true \}\)/.test(libraryNotesJs) &&
    /function _pbpNotesFocusNarrowBack[\s\S]{0,300}_pbpNotesFocus\(host\.querySelector\("\.notes-detail-back"\)\)/.test(libraryNotesJs) &&
    libraryPanes.notes.detailClass === "lib-narrow-notes" &&
    applyViewBody.includes("classList.remove(PBP_LIB_PANES[v].detailClass)"),
    "library-notes.js: a re-render loses the selected highlight/scroll/focus, narrow mode strands focus, or reader writes are not picked up while visible");
  // One tab per extension page, not one per click.
  check(sharedJs.includes("async function pbpOpenExtensionTab(page, hash)") &&
    /pbpOpenOptionsTab[\s\S]{0,200}pbpOpenExtensionTab\("options\.html"/.test(sharedJs) &&
    ["popup.js", "md-ask.js", "md-highlight.js", "options-vocab.js"].every((file) =>
      read(file).includes('pbpOpenExtensionTab("library.html"')) &&
    !/tabs\.create\(\{\s*url:\s*chrome\.runtime\.getURL\("library\.html/.test(popupJs),
    "library entry points still stack a duplicate tab per click");
}
check(sharedJs.includes('const state = ok ? "ok" : "bad"') &&
  sharedJs.includes('el.classList.toggle("bad", !ok)') && sharedJs.includes('ic.className = "status-ic " + state'),
  "shared.js: setStatusIcon does not apply matching ok/bad host and icon states");
{
  const removedOptionsHints = [
    "apiKeySecurityHint", "backupHint", "optBgSaveModeHint", "qsHint", "shortcutsManual",
    "rlHint", "batchHint", "hintClaudeModel", "hintZhipuModel", "hintKimiModel",
    "mdExportExtendedMetaHint", "secSendDestinationsHint", "optTagSortByPopHint",
    "customStyleHint", "customFontHint", "themePresetsHint", "kbdHelpVideoNote",
    "previewAiSectionHint", "previewAiEnabledHint", "previewAiModelHint",
    "optVideoDarkSchemeHint", "optVideoPauseOnLookupHint",
  ];
  check(removedOptionsHints.every((key) => !optionsHtml.includes(`data-i18n="${key}"`)),
    "options.html: redundant helper copy returned after the settings-density reduction");
  const requiredDisclosures = [
    "syncApiKeysHint", "backupPlaintextDisclosure", "backupIncludeSecretsHint", "batchAiHint",
    "skimEnableHint", "optVideoUseLoginHint", "vocabDriveScope", "vocabDriveDisclosure",
    "ecdictFormatNote", "tagGovIrreversibleWarn", "tagGovBundlesWarn", "optWaybackHint",
    "optWaybackBatchHint", "optWaybackS3Hint", "storageIntro", "diagnosticsHint",
  ];
  check(requiredDisclosures.every((key) => optionsHtml.includes(`data-i18n="${key}"`)),
    "options.html: settings-density reduction removed a security, privacy, cost, or irreversible-action disclosure");
  // The import preview counts what the file HOLDS; this line is the only place
  // that says what restoring DOES to what is already on this device. It is a
  // plain .hint between the counts and the warning slot -- a fact about the
  // operation, not an alarm, so it must not borrow hint-warn.
  {
    const previewEl = optionsDocMain.byId("backup-import-preview");
    const countsDl = previewEl ? htmlDescendants(previewEl, (el) => el.tag === "dl")[0] : null;
    const semantics = optionsDocMain.byId("backup-preview-semantics");
    const warning = optionsDocMain.byId("backup-preview-warning");
    check(!!previewEl && !!countsDl && !!semantics && !!warning &&
      semantics.tag === "p" && semantics.attrs["data-i18n"] === "backupPreviewSemantics" &&
      semantics.classes.includes("hint") && !semantics.classes.includes("hint-warn") &&
      !!htmlAncestor(semantics, (anc) => anc === previewEl) &&
      !htmlAncestor(semantics, (anc) => anc === countsDl) &&
      countsDl.order > previewEl.order && semantics.order > countsDl.order && semantics.order < warning.order,
      "options.html: the import preview no longer states which sections a restore replaces, as a plain hint between the counts and the warning slot");
  }
  const readerPanel = optionsDocMain.byId("panel-reader");
  check(!!readerPanel &&
    htmlDescendants(readerPanel, (el) => el.id === "open-shortcuts-link-md").length > 0 &&
    htmlDescendants(readerPanel, (el) => el.classes.includes("kbd-help-list") || el.attrs["data-i18n"] === "kbdHelpIntro").length === 0,
    "options.html: Reader still duplicates its in-page shortcut help or lost the Chrome shortcut entry point");
  check(!/\.kbd-help-(list|row|chips|subtitle)/.test(optionsCss),
    "options.css: removed Reader shortcut list left dead layout rules behind");

  const contextualHelpKeys = [
    "optSyncHint", "syncApiKeysHint", "backupPlaintextDisclosure",
    "backupIncludeHighlightsHint",
    "optPopupWidthHelp",
    "tagPresetsHint", "batchTagsHint", "batchAiHint", "hintOpenAIBaseUrl",
    "hintOllamaModel", "hintCustomBaseUrl", "hintCustomKey",
    "freeTierTitle", "freeTierResourcesPrefix", "openrouterTagline", "jinaFreeTierHint",
    "aiContentSourceLocalHint", "aiContentSourceJinaHint", "optAiUseTranscriptHint",
    "aiCacheHint", "promptsHint", "tagPromptHint", "summaryPromptHint",
    "translateGlossaryHint", "skimEnableHint", "optVideoLangPrefHint", "optVideoUseLoginHint",
    "dictEchoHint", "dictEudicSupportedHint", "mdExportImagePolicyHint", "optWaybackHint", "optWaybackBatchHint",
    "optWaybackS3Hint", "archiveLogNote",
    "optThemeHint", "popupFollowHint", "customCSSOverlayHelp", "saveAsThemeHint",
    "storageIntro", "diagnosticsHint",
    "personalLibraryHint", "bookmarkKarakeepHint",
    "bookmarkKarakeepTokenHelp", "bookmarkLinkdingTokenHelp", "themeGroupAdaptiveHint",
    "optUrlCleanCustomHint", "optUrlCleanExcludeHint",
    "optRespectTagCaseHint", "optAutoDescriptionHint", "tagSeparatorHint", "mdExportExtendedMetaHelp",
    "vocabCompleteExportHint", "ecdictHint", "dictPackHint",
  ];
  const isInsideContextHelp = (key) => {
    const matches = optionsDocMain.byAttr("data-i18n", key);
    return matches.length > 0 && matches.every((el) =>
      !!htmlAncestor(el, (anc) => anc.tag === "details" && anc.classes.includes("context-help")));
  };
  check(contextualHelpKeys.every(isInsideContextHelp),
    "options.html: routine explanatory copy is still permanently expanded instead of using contextual help");
  const contextHelps = optionsDocMain.nodes.filter((el) => el.tag === "details" && el.classes.includes("context-help"));
  const contextHelpCount = contextHelps.length;
  const contextHelpSummaries = contextHelps.filter((det) => {
    const sum = det.children[0];
    return !!sum && sum.tag === "summary" &&
      ["btn", "btn-sm", "ghost", "context-help-toggle"].every((c) => sum.classes.includes(c)) &&
      sum.attrs["data-i18n-title"] === "contextHelpTitle" &&
      sum.attrs["data-i18n-aria"] === "contextHelpTitle" &&
      htmlDescendants(sum, (el) => el.tag === "span" && el.classes.includes("btn-ic") && el.attrs["data-ic"] === "help").length > 0;
  }).length;
  check(contextHelpCount >= 25 && contextHelpSummaries === contextHelpCount,
    "options.html: contextual-help toggles are missing the shared ghost/help-icon/accessibility contract");
  const contextHelpHosts = optionsDocMain.nodes.filter((el) =>
    el.tag === "div" && (el.classes.includes("context-help-host") || el.classes.includes("context-help-action-row")));
  const contextHelpRoles = new Set(["section", "field", "choice", "group", "action"]);
  check(contextHelpHosts.length === contextHelpCount && contextHelpHosts.every((host) =>
    !host.dupAttrs.has("data-help-role") && contextHelpRoles.has(host.attrs["data-help-role"] || "")) &&
    [...contextHelpRoles].every((role) => contextHelpHosts.some((host) => host.attrs["data-help-role"] === role)),
  "options.html: contextual-help hosts no longer have one complete semantic-role registry");
  // Fold language (COMPONENTS.md §3): collapse at --motion-collapse-out with a
  // faster opacity fade, expand at --motion-collapse with the fade-in, both
  // ease-out, and the entry grows from height 0 + opacity 0. Context help owns
  // no fold transition of its own beyond one companion: the gap to the control
  // after an answer (margin-top) rides the answer's own duration and curve
  // while the clicked help carries .motion-toggle; its toggle only fades
  // colour/opacity.
  // The fold box is a flow root in every state, so its children's margins
  // never collapse through it only while it is visible (2026-11-05 measured:
  // a .switch answer jumped 6px on the first frame of the open and sprang 2px
  // back on the last; a fold body jumped 2px). The .switch answer keeps its
  // 6px / -2px geometry from margins that do not change with the fold.
  {
    const optRules = parseStyleRules(optionsCss);
    const rootVars = declarationValueMap(optionsCss, ":root");
    const baseRule = optRules.find((r) => r.context.length === 0 && r.selectors.includes("html.motion-ready details.motion-toggle::details-content"));
    const openRule = optRules.find((r) => r.context.length === 0 && r.selectors.includes("html.motion-ready details.motion-toggle[open]::details-content"));
    const baseTransition = declarationValueMap(optionsCss, "html.motion-ready details.motion-toggle::details-content").get("transition") || "";
    const openDuration = declarationValueMap(optionsCss, "html.motion-ready details.motion-toggle[open]::details-content").get("transition-duration") || "";
    const allowedCompanionSel = "html.motion-ready .context-help-host > .context-help.motion-toggle + *, html.motion-ready .context-help-host > .context-help.motion-toggle + select[data-listbox] + .listbox";
    const illegalHelpTransitions = optRules.filter((r) =>
      r.selectorText.includes(".context-help") &&
      parseDeclarations(r.body).some((d) =>
        d.property === "transition" && /\b(?:height|all|grid|margin|padding)\b/.test(d.value) &&
        !(r.selectorText === allowedCompanionSel && d.value === "margin-top var(--motion-collapse-out) var(--ease-out)")));
    check(rootVars.get("--motion-collapse-out") === "160ms" && rootVars.get("--motion-collapse") === "200ms" &&
      !!baseRule && !!openRule &&
      /height var\(--motion-collapse-out\) var\(--ease-out\)/.test(baseTransition) &&
      /opacity var\(--motion-pop-out\) var\(--ease-out\)/.test(baseTransition) &&
      /content-visibility var\(--motion-collapse-out\) allow-discrete/.test(baseTransition) &&
      !/ease-in-out/.test(baseTransition + " " + openDuration) &&
      openDuration === "var(--motion-collapse), var(--motion-pop), var(--motion-collapse)" &&
      /@starting-style\s*\{\s*height:\s*0;\s*opacity:\s*0;\s*\}/.test(openRule.body) &&
      declarationValueMap(optionsCss, "details::details-content").get("opacity") === "0" &&
      declarationValueMap(optionsCss, "details[open]::details-content").get("opacity") === "1" &&
      illegalHelpTransitions.length === 0 &&
      optRules.some((r) =>
        r.selectorText === "html.motion-ready .context-help-host > .context-help.motion-toggle[open] + *, html.motion-ready .context-help-host > .context-help.motion-toggle[open] + select[data-listbox] + .listbox" &&
        parseDeclarations(r.body).some((d) => d.property === "transition-duration" && d.value === "var(--motion-collapse)")) &&
      declarationValueMap(optionsCss, "details::details-content").get("display") === "flow-root" &&
      declarationValueMap(optionsCss, "label.switch > .context-help > .context-help-body").get("margin-top") === "var(--opt-sp-2)" &&
      declarationValueMap(optionsCss, "label.switch > .context-help > .context-help-body").get("cursor") === "auto" &&
      declarationValueMap(optionsCss, "label.switch > .context-help::details-content").get("margin-top") === "var(--opt-sp-1)" &&
      declarationValueMap(optionsCss, "label.switch > .context-help::details-content").get("margin-bottom") === "calc(var(--opt-sp-1) * -1)" &&
      declarationValueMap(optionsCss, ".context-help > summary.context-help-toggle").get("transition") === "color var(--motion-state) ease, opacity var(--motion-state) ease",
      "options.css: the native-details fold lost its recipe (collapse 160ms + faster fade-out / expand 200ms + fade-in, ease-out, entry from height 0 + opacity 0, a flow-root box, the .switch answer's fold-independent margins, the answer -> control gap riding the same curve), contextual help grew its own fold transition, or the ? toggle lost its colour/opacity hover fade");
    // `*` never matches ::details-content, so reduced motion must name it.
    const reducedMotionCtx = ["@media (prefers-reduced-motion: reduce)"];
    const hasUniversalReduced = optRules.some((r) =>
      r.context.length === 1 && r.context[0] === reducedMotionCtx[0] &&
      ["*", "*::before", "*::after"].every((sel) => r.selectors.includes(sel)));
    check(hasUniversalReduced, "options.css: missing prefers-reduced-motion media block");
    check(declarationValueMap(optionsCss, "details::details-content", { context: reducedMotionCtx }).get("transition-duration") === "0.01ms !important",
      "options.css: prefers-reduced-motion no longer stops the native-details fold (the universal selector does not reach ::details-content)");
  }
  // Hosts with copy anchor the toggle to the copy baseline (font ascent/descent
  // splits differ between the Windows and CI font stacks; a centred constant fits
  // only one of them); the choice label exposes its text baseline through the
  // copy span opting into baseline alignment; the action row's wrapper and toggle
  // share the button-text baseline while the row container itself stays centred.
  check(["section", "field", "group", "choice"].every((role) =>
    new RegExp(`\\.context-help-host\\[data-help-role="${role}"\\][^{]*\\{[^}]*align-items:\\s*baseline`).test(optionsCss) &&
    new RegExp(`\\.context-help-host\\[data-help-role="${role}"\\] > \\.context-help > summary\\.context-help-toggle[^{]*\\{[^}]*align-self:\\s*baseline`).test(optionsCss)) &&
    /\.context-help-host\[data-help-role="choice"\] > label > span[^{]*\{[^}]*align-self:\s*baseline/.test(optionsCss) &&
    !/\[data-help-role="action"\][^{]*\{[^}]*align-items:\s*baseline/.test(optionsCss) &&
    /(?:^|\n)\.context-help-action-row\[data-help-role="action"\] > \.save-theme-wrap,\s*\.context-help-action-row\[data-help-role="action"\] > \.context-help > summary\.context-help-toggle \{ align-self: baseline; \}/.test(optionsCss) &&
    // An import toolbar anchors on its LAST button's text baseline (its first
    // button may lead with an icon whose synthesized baseline is its bottom).
    /(?:^|\n)\.context-help-action-row\[data-help-role="action"\] > \.vocab-toolbar,\s*\.context-help-action-row\[data-help-role="action"\] > \.vocab-toolbar ~ \.context-help > summary\.context-help-toggle \{ align-self: last baseline; \}/.test(optionsCss),
    "options.css: contextual help lost its anchoring split (copy roles on the text baseline via the label span, the action row's wrapper and toggle on the button-text baseline, its container centred)");
  // Each ? toggles on its own (2026-11-05 user ruling, replacing the
  // one-open-per-panel rule of 5aa9ba0c): the click gate never closes another
  // <details>, and the scroll-pinning loop that only existed to hide the
  // sibling's close is gone. Motion follows the pointer: a pointer click
  // (detail > 0, motion-ready, no reduced motion) marks the clicked <details>;
  // keyboard and reduced motion strip the marker so the flip is instant.
  {
    const detListener = astFirst(parseJsAst(optionsJs), (n) =>
      n.type === "CallExpression" && memberPropAst(n.callee) === "addEventListener" &&
      n.callee?.object?.name === "document" && staticStrAst(n.arguments[0]) === "click" &&
      n.arguments[2]?.value === true && isJsFnNode(n.arguments[1]) &&
      optionsJs.slice(n.arguments[1].range[0], n.arguments[1].range[1]).includes('summary.closest("details")'));
    const handler = detListener ? optionsJs.slice(detListener.arguments[1].range[0], detListener.arguments[1].range[1]) : "";
    check(handler !== "" &&
      /const animate = e\.detail > 0 && !pbpPrefersReducedMotion\(\)\s*&& document\.documentElement\.classList\.contains\("motion-ready"\);/.test(handler) &&
      /if \(animate\) pbpMotionMark\(det\);\s*else pbpMotionUnmark\(det\);/.test(handler) &&
      !/\.open\s*=\s*false|querySelectorAll\(|scrollBy\(/.test(handler) &&
      !/pbpPinDuringFold|pbpStopPinLoop|overflow-anchor/.test(optionsJs) &&
      /function pbpMotionUnmark\(el\) \{\s*clearTimeout\(el\._ppMotionT\);\s*el\.classList\.remove\("motion-toggle"\);/.test(optionsJs),
      "options.js: the details click gate closes other <details> again (one-open), kept the scroll-pinning loop, or lost its motion split (pointer marks the clicked fold; keyboard / reduced motion flip instantly)");
  }
  check(/const det = e\.target\.matches\?\.\("details\[data-acc-key\]"\) \? e\.target : null/.test(optionsJs) &&
    !/const det = e\.target\.closest\?\.\("details\[data-acc-key\]"\)/.test(optionsJs),
    "options.js: nested contextual help can overwrite its parent accordion persistence state");
  const directWarnings = ["backupIncludeSecretsHint", "tagGovIrreversibleWarn", "tagGovBundlesWarn"];
  check(directWarnings.every((key) => !isInsideContextHelp(key)),
    "options.html: a conditional or irreversible-action warning was hidden behind contextual help");

  // COMPONENTS.md §2.5 copy policy registry. The DOM half (every hint on the
  // page classified, visible classes outside ?, help inside it) runs in
  // tests/options-context-help-tests.html; this half keeps the file honest.
  {
    const policy = JSON.parse(read("tests/options-hint-policy.json"));
    const enMessages = JSON.parse(read("_locales/en/messages.json"));
    const categories = Object.keys(policy.categories || {});
    const expected = ["success", "credential", "obtain", "guide", "consequence", "status", "help", "pending"];
    check(categories.length === expected.length && expected.every((name) => categories.includes(name)),
      "tests/options-hint-policy.json: the copy-policy categories drifted from COMPONENTS.md §2.5");
    const all = categories.flatMap((name) => policy.categories[name]);
    check(new Set(all).size === all.length, "tests/options-hint-policy.json: a hint is classified more than once");
    const dangling = all.filter((entry) => entry.startsWith("#")
      ? !optionsHtml.includes(`id="${entry.slice(1)}"`)
      : !Object.prototype.hasOwnProperty.call(enMessages, entry));
    check(!dangling.length, `tests/options-hint-policy.json: entries name no message or element: ${dangling.join(", ")}`);
    // Ratchet: copy the policy sends into ? but that has not moved yet.
    // Emptied 2026-10-30 (the last three notes moved into ?): nothing may be
    // parked here again.
    check((policy.categories.pending || []).length === 0,
      "tests/options-hint-policy.json: the pending list is closed; classify new copy instead of parking it");
    check(contextualHelpKeys.every((key) => policy.categories.help.includes(key)) &&
      directWarnings.every((key) => ["consequence", "status"].some((name) => policy.categories[name].includes(key))),
      "tests/options-hint-policy.json: disagrees with the contextual-help and direct-warning lists above");
    check(read("tests/options-context-help-tests.html").includes('fetch("options-hint-policy.json")'),
      "tests/options-context-help-tests.html: the DOM half of the copy-policy gate is gone");
  }

  // Field help expands between the label and its control. Putting <details>
  // after a tall textarea/input makes the question icon and its answer appear
  // in different visual regions even though both are inside the same host.
  const helpBeforeControl = {
    tagPresetsHint: "opt-tag-presets", batchTagsHint: "opt-batch-tag",
    hintOpenAIBaseUrl: "opt-openai-baseurl",
    hintOllamaModel: "opt-ollama-model",
    hintCustomBaseUrl: "opt-custom-baseurl", hintCustomKey: "opt-custom-key",
    aiCacheHint: "opt-ai-cache-duration", tagSeparatorHint: "opt-ai-tag-separator",
    tagPromptHint: "opt-custom-tag-prompt",
    summaryPromptHint: "opt-custom-summary-prompt", translateGlossaryHint: "opt-translate-glossary",
    optVideoLangPrefHint: "opt-md-video-lang", dictEudicSupportedHint: "dict-eudic-token",
    mdExportImagePolicyHint: "opt-md-image-policy", customCSSOverlayHelp: "opt-custom-css",
    bookmarkKarakeepTokenHelp: "opt-karakeep-token", bookmarkLinkdingTokenHelp: "opt-linkding-token",
    optUrlCleanCustomHint: "opt-urlclean-custom", optUrlCleanExcludeHint: "opt-urlclean-exclude",
  };
  check(Object.entries(helpBeforeControl).every(([key, id]) => {
    const helpEl = optionsDocMain.byAttr("data-i18n", key)[0];
    const controlEl = optionsDocMain.byId(id);
    return !!helpEl && !!controlEl && helpEl.order < controlEl.order;
  }), "options.html: field contextual help expands after its control instead of directly below the label");

  const themeTitle = optionsDocMain.byId("opt-theme-label");
  const themeSelect = optionsDocMain.byId("opt-theme");
  const themeHelp = optionsDocMain.nodes.find((el) =>
    el.tag === "details" && el.classes.includes("context-help") &&
    !!themeTitle && !!themeSelect && el.order > themeTitle.order && el.order < themeSelect.order);
  check(!!themeTitle && !!themeSelect && !!themeHelp,
    "options.html: theme help is anchored over the select chevron instead of beside the section title");

  check(Object.hasOwn(optionsDocMain.byId("batch-legacy-permission")?.attrs || {}, "hidden") &&
    /batchLegacy = \$id\("batch-legacy-permission"\)[\s\S]{0,300}batchLegacy\.hidden = !has/.test(optionsJs),
    "options: the legacy all-sites maintenance block still occupies space when no broad grant exists");
  const waybackHost = optionsDocMain.byClass("wayback-log-host")[0];
  const waybackHeading = waybackHost ? htmlDescendants(waybackHost, (el) => el.classes.includes("wayback-log-heading"))[0] : null;
  const waybackHelp = waybackHeading ? htmlDescendants(waybackHeading, (el) => el.classes.includes("context-help-host") && el.classes.includes("wayback-log-help"))[0] : null;
  const waybackTitle = waybackHelp ? htmlDescendants(waybackHelp, (el) => el.attrs["data-i18n"] === "archiveLogTitle")[0] : null;
  const waybackNote = waybackHelp ? htmlDescendants(waybackHelp, (el) => el.attrs["data-i18n"] === "archiveLogNote")[0] : null;
  const waybackClear = optionsDocMain.byId("wayback-log-clear");
  const waybackLog = optionsDocMain.byId("wayback-log");
  check(!!waybackHost && !!waybackHeading && !!waybackHelp && !!waybackTitle && !!waybackNote && !!waybackClear && !!waybackLog &&
    waybackHeading.order > waybackHost.order && waybackHelp.order > waybackHeading.order &&
    waybackTitle.order > waybackHelp.order && waybackNote.order > waybackTitle.order &&
    waybackClear.order > waybackNote.order && waybackLog.order > waybackClear.order &&
    declarationValueMap(optionsCss, ".wayback-log-help").get("flex") === "1" &&
    declarationValueMap(optionsCss, ".wayback-log-help").get("min-width") === "0",
    "options.html: Wayback Clear still burns a standalone action row");
}

{
  for (const [file, css] of [["popup.css", popupCss], ["options.css", optionsCss],
    ["library.css", libraryCss], ["md-preview.css", mdCss]]) {
    const popoverDecl = declarationValueMap(css, ".confirm-popover");
    const messageDecl = declarationValueMap(css, ".confirm-popover .confirm-msg");
    const actionsDecl = declarationValueMap(css, ".confirm-popover .confirm-actions");
    check(popoverDecl.get("box-sizing") === "border-box" && popoverDecl.get("flex-direction") === "column" &&
      actionsDecl.get("flex-wrap") === "wrap" && actionsDecl.get("min-width") === "0" &&
      popoverDecl.get("white-space") !== "nowrap" && messageDecl.get("min-width") === "0" &&
      messageDecl.get("overflow-wrap") === "anywhere",
    `${file}: confirm popover can overflow a narrow content surface`);
  }
  check(/window\.addEventListener\("resize",\s*schedulePosition\)/.test(sharedJs) &&
    /window\.removeEventListener\("resize",\s*schedulePosition\)/.test(sharedJs) &&
    /new ResizeObserver\(schedulePosition\)/.test(sharedJs) &&
    /visualViewport\?\.addEventListener\("resize",\s*schedulePosition\)/.test(sharedJs) &&
    !/window\.addEventListener\("resize",\s*dismiss\)/.test(sharedJs),
  "shared.js: confirm positioning does not track viewport and content-surface resizes");
}
{
  const ankiTest = optionsDocMain.byId("vocab-anki-test-btn");
  const ankiStatus = optionsDocMain.byId("vocab-anki-test-status");
  const eudicTest = optionsDocMain.byId("vocab-eudic-test-btn");
  const eudicStatus = optionsDocMain.byId("vocab-eudic-test-status");
  const vocabToolbar = optionsDocMain.nodes.find((el) => el.classes.includes("vocab-toolbar") && el.order > (eudicStatus?.order ?? -1));
  const toolbarStatus = optionsDocMain.byId("vocab-status");
  check(!!ankiTest && !!ankiStatus && !!eudicTest && !!eudicStatus && !!vocabToolbar && !!toolbarStatus &&
    ankiStatus.order > ankiTest.order && ankiStatus.order < eudicTest.order &&
    eudicStatus.order > eudicTest.order && eudicStatus.order < vocabToolbar.order &&
    toolbarStatus.order > vocabToolbar.order,
    "options.html: vocabulary connection tests or export actions lost their local status slot");
  // The flex row's gap owns button -> status spacing everywhere (.fg-actions,
  // .vocab-toolbar, .vocab-drive-actions); a margin on the status itself would
  // double it in every row and need a per-row reset (five of those were
  // deleted in the 2026-09 rhythm retrospective).
  check(!declarationValueMap(optionsCss, ".save-status").has("margin-left"),
    "options.css: .save-status carries its own horizontal margin again; the row gap owns button->status spacing");
  check(!optionsVocabJs.includes('_pbpVocabConnectionResult(id, ok, text, code) {\n  _pbpVocabFlashStatus(ok, text);'),
    "options-vocab.js: connection tests still route feedback through the vocabulary toolbar status");
  for (const [buttonId, statusId] of [
    ["vocab-drive-sync", "vocab-drive-action-status"],
    ["ecdict-pack-import", "ecdict-pack-action-status"],
    ["dict-pack-import", "dict-pack-action-status"],
  ]) {
    const button = optionsDocMain.byId(buttonId);
    const status = optionsDocMain.byId(statusId);
    check(!!button && !!status && status.order > button.order,
      `options.html: #${buttonId} lost its nearby #${statusId} feedback slot`);
  }
  check(optionsVocabJs.includes('_pbpVocabFlashLocalStatus("vocab-drive-action-status"') &&
    optionsVocabJs.includes('_pbpVocabFlashLocalStatus("dict-pack-action-status"') &&
    optionsVocabJs.includes('_pbpVocabFlashLocalStatus("ecdict-pack-action-status"'),
    "options-vocab.js: Drive or dictionary-pack outcomes still escape their own card");
  check(/class="vocab-drive-notice-row"[\s\S]{0,240}id="vocab-drive-notices"[\s\S]{0,240}class="btn btn-sm ghost vocab-drive-notice-dismiss"[^>]*id="vocab-drive-clear-notices"[\s\S]{0,240}<span class="btn-ic" data-ic="cross"><\/span>/.test(optionsHtml),
    "options.html: Drive conflict notices still use a detached full-width clear action");

  const inHelp = (key) => {
    const matches = optionsDocMain.byAttr("data-i18n", key);
    return matches.length > 0 && matches.every((el) =>
      !!htmlAncestor(el, (anc) => anc.tag === "details" && anc.classes.includes("context-help")));
  };
  const packSection = optionsDocMain.byAttr("data-i18n", "dictPackSection")[0];
  const packHint = optionsDocMain.byAttr("data-i18n", "dictPackHint")[0];
  const packStatus = optionsDocMain.byId("dict-pack-status");
  const packImport = optionsDocMain.byId("dict-pack-import");
  const packRow = optionsDocMain.nodes.find((el) =>
    el.classes.includes("context-help-action-row") && el.attrs["data-help-role"] === "action" &&
    !!packStatus && el.order > packStatus.order && !!packImport && htmlAncestor(packImport, (anc) => anc === el));
  check(!!packSection && !!packStatus && !!packRow && !!packHint && !!packImport &&
    packStatus.order > packSection.order && packRow.order > packStatus.order &&
    packHint.order > packRow.order && packImport.order < packHint.order && inHelp("dictPackHint") &&
    optionsHtml.includes("Simplified or Traditional Chinese terms") &&
    !optionsHtml.includes("does not support English word lookup"),
  "options.html: CC-CEDICT capability hint is missing, misplaced, or still denies English lookup");

  // The ECDICT block states the opposite direction, offers no download route,
  // and reuses the same control families as the pack above it.
  const eSection = optionsDocMain.byAttr("data-i18n", "ecdictSection")[0];
  const eHint = optionsDocMain.byAttr("data-i18n", "ecdictHint")[0];
  const eNote = optionsDocMain.byAttr("data-i18n", "ecdictFormatNote")[0];
  const eStatus = optionsDocMain.byId("ecdict-pack-status");
  const eImport = optionsDocMain.byId("ecdict-pack-import");
  const eRow = optionsDocMain.nodes.find((el) =>
    el.classes.includes("context-help-action-row") && el.attrs["data-help-role"] === "action" &&
    !!eStatus && el.order > eStatus.order && !!eImport && htmlAncestor(eImport, (anc) => anc === el));
  check(!!eSection && !!eNote && !!eStatus && !!eRow && !!eHint && !!eImport &&
    eNote.order > eSection.order && eStatus.order > eNote.order && eRow.order > eStatus.order &&
    eHint.order > eRow.order && eImport.order < eHint.order && inHelp("ecdictHint"),
    "options.html: ECDICT section, provenance note, status and the import row's ? (ecdictHint) are missing or out of order");
  check(!optionsDocMain.byId("ecdict-pack-open") &&
    !/ecdict[\s\S]{0,400}mdbg\.net|ecdict[\s\S]{0,400}github\.com/i.test(optionsHtml),
    "options.html: the ECDICT block offers a download route, which its licence position forbids");
  check(eStatus?.attrs.role === "status" && eStatus?.attrs["aria-live"] === "polite" &&
    !!eImport && eImport.classes.includes("btn") && eImport.classes.includes("btn-sm") &&
    optionsHtml.includes('accept=".csv,.txt,.gz,.zip"'),
    "options.html: ECDICT controls left the shared status/button/file-input families");
  // One rung, the widest, chosen once in code. A picker was declined (it would
  // need a "re-import to change it" caveat, since the rung is baked into the
  // stored rows), so the constant is the only place it can drift.
  check(/pbpEcdictImportFile\(f, \{ rung: "R3"/.test(optionsVocabJs),
    "options-vocab.js: the ECDICT import no longer requests the widest rung");
  check(!/id="ecdict-(rung|tier|level)"/.test(optionsHtml) && !/ecdictRung/.test(optionsHtml),
    "options.html: a rung picker appeared, which the shipped design has no copy or re-import story for");
}

// Corner radius is a per-theme token now: the pilot's radius scale is derived
// into --pp-radius-* / --opt-radius-* for all 13 themes (composers/_ui-derive.mjs).
// A literal px value opts that control out of every theme at once -- which is
// how the settings page ended up with buttons at 0, inputs at 0, search at 3px
// and selects at a hardcoded 7px copied over from md-preview. Only 0 and 50%
// (a circle, not a corner) are literals with no theme meaning.
{
  const offenders = [];
  for (const file of ["popup.css", "options.css"]) {
    for (const rule of parseStyleRules(read(file))) {
      for (const decl of parseDeclarations(rule.body)) {
        if (decl.property !== "border-radius") continue;
        const value = decl.value.trim();
        // Split on top-level whitespace, keeping var(...) groups intact.
        const parts = value.match(/var\([^)]*\)|[^\s]+/g) || [];
        const bad = parts.filter((p) => !/^var\(--(?:pp|opt)-radius-/.test(p) && p !== "0" && p !== "50%");
        if (bad.length) offenders.push(`${file}: border-radius: ${value}`);
      }
    }
  }
  check(offenders.length === 0,
    `hardcoded corner radius bypasses the per-theme radius scale: ${offenders.join(" | ")}`);

  // The :root blocks are the no-preset generic -- the only state left where the
  // two surfaces could disagree, since all 13 themes derive their own scale.
  const scale = (file, prefix) => {
    const rootDecls = declarationValueMap(read(file), ":root");
    return ["sm", "md", "lg", "full"]
      .map((k) => rootDecls.get(`--${prefix}-radius-${k}`) || "")
      .join("/");
  };
  const popupScale = scale("popup.css", "pp"), optionsScale = scale("options.css", "opt");
  check(popupScale === optionsScale && /^\d/.test(popupScale),
    `popup and options disagree on the default radius scale: ${popupScale} vs ${optionsScale}`);
}

// Theme tokens that are NOT declared on :root only exist once a data-theme is
// set. options-theme-early.js leaves data-theme unset for the no-preset LIGHT
// state -- the default a new user sees -- so `var(--opt-input-border)` with no
// fallback makes the whole declaration invalid there. Shipped that way, the
// vocabulary toolbar's controls had no border at all in the default theme, and
// nothing caught it: cascade-lint probes the 13 presets, which is the one state
// where these tokens DO resolve.
{
  const optionsCss = read("options.css");
  // Fold EVERY top-level `:root { ... }` block, not just the first: Task 5
  // added a second one (generated, at the end of @generated:ui-themes) that
  // supplies the default-state value for a handful of newly-derived tokens
  // (--opt-btn-fg among them) alongside the original hand-written block up
  // top. Same "browser-applied" folding contrast-audit.mjs already does for
  // this exact two-:root-blocks shape (task-7-report.md) -- a single-block
  // scan here would flag those tokens as "invisible" even though the second
  // block makes them resolve just fine (same specificity, later source wins
  // is irrelevant to *whether* it resolves, only to *which value* wins).
  const declaredOnRoot = new Set();
  const parsedRules = parseStyleRules(optionsCss);
  for (const rule of parsedRules) {
    if (rule.context.length === 0 && rule.selectors.includes(":root")) {
      for (const d of parseDeclarations(rule.body)) {
        if (/^--opt-[a-z0-9-]+$/.test(d.property)) declaredOnRoot.add(d.property);
      }
    }
  }
  const themeOnlyOffendersIn = (rules) => {
    const out = [];
    for (const rule of rules) {
      if (rule.context.some((c) => c.includes("html[data-theme")) ||
          rule.selectors.every((s) => s.includes("html[data-theme"))) continue;
      for (const d of parseDeclarations(rule.body)) {
        for (const m of d.value.matchAll(/var\((--opt-[a-z0-9-]+)\s*\)/g)) {
          if (!declaredOnRoot.has(m[1])) out.push(`${rule.selectorText.slice(0, 60)} -> ${m[1]}`);
        }
      }
    }
    return out;
  };
  const offenders = themeOnlyOffendersIn(parsedRules);
  check(offenders.length === 0,
    `options.css: theme-only token used with no fallback outside html[data-theme] (invisible in the default light state): ${offenders.join(", ")}`);
  check(themeOnlyOffendersIn(parseStyleRules('.unthemed, html[data-theme="nord"] .themed { border-color: var(--opt-never-on-root); }')).length === 1,
    "ui-contract-tests.mjs: theme-only token scan must not exempt mixed unthemed/themed selector lists");
}

check(!mdTranslateJs.includes("lastViewMode") &&
  /function pbpTrNextMode\(mode\)/.test(mdTranslateJs) &&
  mdTranslateJs.includes("_pbpTrSetMode(st, pbpTrNextMode(st.replay?.mode || st.mode), true)"),
  "md-translate.js: v does not implement the strict three-state cycle");
check(mdTranslateJs.includes("pbpTrSingleKeyAllowed(") && mdAskJs.includes("pbpTrSingleKeyAllowed(") &&
  mdHighlightJs.includes("pbpTrSingleKeyAllowed("),
  "md-preview single-key shortcuts do not share the modifier/typing/raw-view gate");
{
  const explainShortcut = jsDeclCode(mdAskJs, "_pbpExplainOnShortcut", "md-ask.js _pbpExplainOnShortcut");
  const explainInitNode = jsDeclNode(mdAskJs, "pbpExplainInit");
  const triggerOffAt = astPos(explainInitNode, (n) =>
    n.type === "IfStatement" && n.test?.type === "BinaryExpression" &&
    n.test.left?.name === "_pbpExplainTrigger" && staticStrAst(n.test.right) === "off" &&
    (n.consequent?.type === "ReturnStatement" || n.consequent?.body?.[0]?.type === "ReturnStatement"));
  const keydownBindAt = astPos(explainInitNode, (n) =>
    n.type === "CallExpression" && memberPropAst(n.callee) === "addEventListener" &&
    staticStrAst(n.arguments[0]) === "keydown" && n.arguments[1]?.name === "_pbpExplainOnShortcut");
  const trHotkey = jsDeclCode(mdTranslateJs, "_pbpTrHotkey", "md-translate.js _pbpTrHotkey");
  const trTrigger = jsDeclCode(mdTranslateJs, "_pbpTrTrigger", "md-translate.js _pbpTrTrigger");
  check(trHotkey.includes("_pbpTrTrigger(st)") &&
    /if \(st\.running\) return;[\s\S]*?if \(st\.replay\) return;[\s\S]*?if \(st\.status === "done"\) \{[\s\S]*?if \(!st\.staleVerdict\) return;/.test(trTrigger) &&
    explainShortcut.includes('_pbpExplainTrigger === "off"') &&
    explainShortcut.includes('pbpExplainInvoke(key === "d" ? "dict" : "explain")') &&
    triggerOffAt >= 0 && triggerOffAt < keydownBindAt,
    "t/d shortcuts bypass the shared translation/selection action chains");
}
check(/\{ chips: \["t"\], key: "kbdHelpTranslate" \}/.test(mdReaderJsSource) &&
  /\{ chips: \["d"\], key: "kbdHelpDictionary" \}/.test(mdReaderJsSource) &&
  /\{ chips: \["v"\], key: "kbdHelpToggleView" \}/.test(mdReaderJsSource) &&
  /\{ chips: \["h", "1-5"\], key: "kbdHelpHighlight" \}/.test(mdReaderJsSource) &&
  !optionsHtml.includes('class="kbd-help-list"') &&
  !optionsHtml.includes("<kbd>V</kbd>") && !optionsHtml.includes("<kbd>H</kbd>"),
  "reader keyboard help lost t/d/v/h or the removed Settings duplicate returned");
check(/btn\.setAttribute\("aria-keyshortcuts", "t"\)/.test(mdTranslateJs) &&
  /wrap\.setAttribute\("aria-keyshortcuts", "v"\)/.test(mdTranslateJs) &&
  /b\.setAttribute\("aria-pressed", "false"\)/.test(mdTranslateJs) &&
  /b\.setAttribute\("aria-pressed", active \? "true" : "false"\)/.test(mdTranslateJs) &&
  mdTranslateJs.includes('t(key) + " (v)"'),
  "translation controls lack lowercase shortcut metadata or production toggle state");
// K87: three more rail-bottom/Ask buttons declare their bare-letter shortcut
// the same way t/v do above. "?" is deliberately the literal character, not
// "Shift+Slash" -- _pbpKbdHelpOnKeyDown judges e.key !== "?", and that key
// NAME (not a US-layout modifier combo) is what stays accurate on
// QWERTZ/AZERTY. The zen button is optional per spec; when present it must
// carry the one-line reachability comment explaining why a non-toggling
// click handler is still safe to pair with a keyshortcut.
check(mdAskJs.includes('btn.setAttribute("aria-keyshortcuts", "a")'),
  "md-ask.js: #ask-open lost its \"a\" aria-keyshortcuts");
check(mdReaderJsSource.includes('btn.setAttribute("aria-keyshortcuts", "?")'),
  "md-reader.js: #rail-kbd-help-btn lost its \"?\" aria-keyshortcuts");
if (mdReaderJsSource.includes('btn.setAttribute("aria-keyshortcuts", "z")')) {
  check(/reachable while non-zen, where enter and toggle are the same action/.test(mdReaderJsSource),
    "md-reader.js: #rail-zen-btn declares \"z\" aria-keyshortcuts without the reachability comment explaining why a non-toggling click handler is safe");
}
check(mdReaderJsSource.includes('#rail-kbd-help-btn button both open this popover') &&
  !mdReaderJsSource.includes("options static section all point at the same popover"),
  "md-reader.js: the keyboard-help comment still claims a non-existent options.html entry point");
check(mdTranslateJs.includes('scrollIntoView({ block: "start", behavior: "instant" })') &&
  mdTranslateJs.includes("document.startViewTransition") &&
  // The predicate moved into shared.js; what matters is that it still gates the
  // View Transition, so assert the gate rather than the spelling.
  /const reduceMotion = pbpPrefersReducedMotion\(\);/.test(mdTranslateJs) &&
  /!reduceMotion && typeof document\.startViewTransition === "function"/.test(mdTranslateJs) &&
  mdCss.includes("view-transition-name: pbp-tr-article") &&
  /::view-transition-group\(root\),[\s\S]{0,100}::view-transition-group\(pbp-tr-article\) \{ animation: none; \}/.test(mdCss) &&
  mdCss.includes("animation-name: pbp-tr-fade-out") && mdCss.includes("animation-name: pbp-tr-fade-in") &&
  mdCss.includes("140ms"),
  "translation view switching lacks instant anchor restore or reduced-motion-safe article transition");
{
  const settle = jsDeclCode(mdTranslateJs, "_pbpTrSettleViewAnchor", "md-translate.js _pbpTrSettleViewAnchor");
  check(settle.includes('behavior: "instant"') && !settle.includes(".focus("),
    "translation view anchor restore animates scroll or steals keyboard focus");
}
{
  const captureFocus = jsDeclCode(mdTranslateJs, "_pbpTrCaptureFocusHandoff", "md-translate.js _pbpTrCaptureFocusHandoff");
  const applyFocus = jsDeclCode(mdTranslateJs, "_pbpTrApplyFocusHandoff", "md-translate.js _pbpTrApplyFocusHandoff");
  const applyModeNode = jsDeclNode(mdTranslateJs, "_pbpTrApplyMode");
  const focusHandoffAt = astPos(applyModeNode, (n) => n.type === "CallExpression" && n.callee?.name === "_pbpTrApplyFocusHandoff");
  const settleAnchorAt = astPos(applyModeNode, (n) => n.type === "CallExpression" && n.callee?.name === "_pbpTrSettleViewAnchor");
  check(captureFocus.includes('mode !== "original" && mode !== "translated"') &&
    applyFocus.includes("document.activeElement !== handoff.active") &&
    applyFocus.includes("target.focus({ preventScroll: true })") &&
    focusHandoffAt >= 0 && focusHandoffAt < settleAnchorAt,
  "translation view switching can hide focus or let focus scroll override anchor restoration");
}
check(/orig\.dataset\.pbTrDone = "1";[\s\S]{0,380}_pbpTrSyncToc\(st, "translated"\)/.test(mdTranslateJs),
  "md-translate.js: progressively filled translated headings do not update the live TOC");
{
  // Both quality gates use the language captured when the request started.
  // Only an explicit user action may retry an incomplete segment.
  const queue = jsDeclNode(mdTranslateJs, "pbpTrRunQueue");
  const usesPlan = name => astFirst(queue, n => n.type === "MemberExpression" &&
    n.object?.name === "plan" && memberPropAst(n) === name);
  check(queue && usesPlan("requestBatch") && !usesPlan("requestSingle"),
    "md-translate.js: the translation queue must not automatically repurchase missing items");
  const retryBlock = jsDeclCode(mdTranslateJs, "_pbpTrRetryBlock", "md-translate.js _pbpTrRetryBlock");
  check(mdTranslateJs.includes('const targetCode = plan.targetCode || ""') &&
    mdTranslateJs.includes("pbpTrLengthRatioOk(seg.text, item.text, targetCode)") &&
    mdTranslateJs.includes("lang = st.target.code, langName = st.target.name") &&
    retryBlock.includes("const lang = st.target.code;") &&
    retryBlock.includes("_pbpTrTranslateBlock(st, w, ctrl.signal, lang, langName)") &&
    mdTranslateJs.includes("pbpTrLengthRatioOk(sendText, got, lang)") &&
    /pbpTrRunQueue\(\{[\s\S]{0,140}targetCode:\s*st\.target\.code/.test(mdTranslateJs),
    "md-translate.js: target language code does not reach batch and manual retry quality gates");
}
{
  const waybackLogNode = jsDeclNode(optionsJs, "renderWaybackLog");
  const waybackLog = jsDeclCode(optionsJs, "renderWaybackLog", "options.js renderWaybackLog");
  const permIf = astFirst(waybackLogNode, (n) =>
    n.type === "IfStatement" && n.test?.type === "BinaryExpression" &&
    n.test.left?.name === "outcome" && staticStrAst(n.test.right) === "permDenied");
  const permissionBranch = permIf ? optionsJs.slice(permIf.consequent.range[0], permIf.consequent.range[1]) : "";
  check(!!permIf && waybackLog.includes("wayback-perm-help") &&
    waybackLog.includes("PBP_ICONS.warning") &&
    waybackLog.includes('pbpScrollIntoView(target, { block: "center", behavior: "smooth" })') &&
    waybackLog.includes('focus({ preventScroll: true })') &&
    !permissionBranch.includes("outcomeEl.title"),
    "options.js: archive permission recovery remains hover-only or cannot reach the controlling setting");
}
// Both disclosure paths must exist, and the hover half must stay behind a
// fine-pointer gate: it inserts a full-width grid row inside a scrolling log,
// and on touch :hover latches after a tap and wedges the tip open.
// COMPONENTS.md §7.3 focus-ring recipes, for the two converged sites the
// render oracle cannot reach: .theme-name-popover only exists after the
// disabled #save-custom-theme is enabled and clicked, and popup's
// .regen-link is created by popup-ai.js only after an AI response. Both are
// static text contracts here rather than render entries whose setup would be
// longer than the rule they guard. Every other §7.3 site is gated live in
// tests/render-audit-checklist.mjs via `focusRecipe`.
check(/\.theme-name-popover input\[type="text"\]:focus \{[^}]*border-color: var\(--opt-field-border-focus\)/.test(optionsCss) &&
  /\.theme-name-popover input\[type="text"\]:focus-visible \{ box-shadow: var\(--opt-focus-ring\); \}/.test(optionsCss) &&
  !/theme-name-popover input\[type="text"\]:focus-visible \{ box-shadow: 0 0 0 2px/.test(optionsCss),
  "options.css: the theme-name popover input is back on a bespoke focus ring instead of --opt-field-border-focus/--opt-focus-ring (§7.3 + B+ field family)");
// The two `borderless` sites (§7.3, 2026-08-06 unification): a 1px accent
// core PLUS the surface's --{ns}-focus-ring glow. Both halves are asserted
// separately, and the glow specifically has to be the TOKEN: its shape is
// per-theme identity (terminal's 6px phosphor blur, paper-ink's flat
// `0 0 0 1px`, solarized's translucent 2px), so an inlined shadow here would
// flatten 13 presets into one look while still "having a focus ring".
// The tnp pair are `borderless` rather than `bordered` on purpose -- tnp-save
// is a solid accent button whose 1px edge is its tier, not neutral chrome.
const hasBorderlessFocus = (css, selector, ns) => {
  const d = declarationValueMap(css, selector);
  return d.get("outline") === `1px solid var(--${ns}-accent)` &&
    d.get("outline-offset") === "2px" &&
    d.get("box-shadow") === `var(--${ns}-focus-ring)`;
};
check(hasBorderlessFocus(optionsCss, ".theme-name-popover .tnp-save:focus-visible", "opt") &&
  hasBorderlessFocus(optionsCss, ".theme-name-popover .tnp-cancel:focus-visible", "opt"),
  "options.css: the theme-name popover's Save/Cancel lost the §7.3 borderless focus recipe (1px accent core + var(--opt-focus-ring) glow)");
check(hasBorderlessFocus(popupCss, ".regen-link:focus-visible", "pp"),
  "popup.css: .regen-link lost the §7.3 borderless focus recipe (1px accent core + var(--pp-focus-ring) glow)");
// §7.3 unification, file-wide, WHITELIST form: every hand-written
// :focus-visible rule that draws a focus indicator must match one of the
// three placements exactly. This replaced a blacklist ("no `outline: 2px
// solid var(--ns-accent)` growing outward") that the 2026-08-06 independent
// review defeated five different ways with the same visual regression --
// omit outline-offset, swap declaration order, spell it in longhands, draw
// the ring as a literal box-shadow, or delete the 1px core and keep only the
// glow. All five are the same defect and a string blacklist can only ever
// name the spellings someone already thought of (AGENTS.md, "断言问得太窄
// 等于没门" -- ask what the simplest missed counter-example looks like).
//
// So: parse declarations instead of matching text. Comments are stripped,
// longhands folded into the shorthand, order irrelevant, and any box-shadow
// that is not literally the theme's own --{ns}-focus-ring token counts as a
// hand-drawn ring.
const FOCUS_SHAPE_EXEMPT = {
  // Selection marks, not focus indicators. Empty since 2026-10-20: the preset
  // pills' selection ring retired (options critique 4), so every ring left on
  // the page is a focus ring and must match a placement.
  ring: [],
  // §7.3's one sanctioned bare `outline: none`: a passenger that hands its
  // indicator to the container drawing the ring on its behalf (§8 law 2).
  // Listed explicitly so "defers to container" stays a deliberate, reviewed
  // choice rather than the escape hatch every un-styled control falls into.
  defer: [
    /^\.notes-card-head:focus-visible$/,
    // The fused text input inside .vocab-group-unit: the shell draws the ring
    // for it (§8 law 2, field flavour), so the passenger must draw nothing --
    // including not falling through to Chromium's default ring.
    /^\.vocab-group-unit > input\[type="text"\]:focus, \.vocab-group-unit > input\[type="text"\]:focus-visible$/,
  ],
};
function parseFocusShape(body) {
  const d = {};
  for (const decl of parseDeclarations(body)) {
    d[decl.property] = `${decl.value}${decl.important ? " !important" : ""}`;
  }
  const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
  const COLOR = /var\([^)]*\)|#[0-9a-fA-F]{3,8}|rgba?\([^)]*\)|color-mix\([^)]*\)|\bHighlight\b/i;
  let width = null, style = null, color = null;
  if (d.outline !== undefined) {
    const v = d.outline.trim();
    if (v === "none") { style = "none"; width = 0; }
    else {
      const w = /(-?\d*\.?\d+)px/.exec(v); if (w) width = parseFloat(w[1]);
      const s = /\b(solid|dashed|dotted|double|none)\b/.exec(v); if (s) style = s[1];
      const c = COLOR.exec(v); if (c) color = c[0];
    }
  }
  // Longhands win over the shorthand when both appear (later-wins is already
  // handled: `d` keeps the last declaration of each property).
  if (d["outline-width"] !== undefined) width = num(d["outline-width"]);
  if (d["outline-style"] !== undefined) style = d["outline-style"];
  if (d["outline-color"] !== undefined) color = d["outline-color"];
  return {
    width, style, color,
    offset: d["outline-offset"] !== undefined ? num(d["outline-offset"]) : null,
    offsetDeclared: d["outline-offset"] !== undefined,
    outlineTouched: ["outline", "outline-width", "outline-style", "outline-color"].some(k => d[k] !== undefined),
    shadow: d["box-shadow"],
    borderColor: d["border-color"],
  };
}
// ---- B+ value-box selector model (fix round 1; shared by §7.3's field core
// and the Task 2 value-box scans below). A selector is judged by its SUBJECT
// compound -- the text after the last top-level combinator -- and every
// :is()/:where() argument inside that compound is judged on its own. An
// exclusion ([type="checkbox"], <option>, a pseudo-element) therefore counts
// only when it is the subject's OWN condition: `.fg input:not([type=
// "checkbox"])` is still a text box, and `.fg :is(input[type="checkbox"],
// textarea)` still reaches the textarea. Value boxes addressed by id count
// too: the ids come from the text-entry controls options.html ships, plus
// each data-listbox select's runtime `<id>-btn` button (listbox.js).
// Search inputs count too (stage 4, spec 2026-09-30-ui-fields-stage4-design
// §3.1): the sidebar search box joined the field family -- rest and focus;
// it has no hover by design -- so every value-box scan below reads it.
const TEXT_ENTRY_TYPES = new Set(["text", "password", "number", "search", "url", "email", "tel"]);
// closeOfBracket / cmpSpecificity / selectorSpecificity are imported from
// css-syntax.mjs, the one Selectors-4 engine shared with cascade-lint (stage 4
// T0); only the subject model below is local to this file.
function subjectOf(sel) {
  let start = 0;
  for (let i = 0; i < sel.length; i += 1) {
    const ch = sel[i];
    if (ch === "(" || ch === "[") { i = closeOfBracket(sel, i); continue; }
    if (ch === " " || ch === ">" || ch === "+" || ch === "~") start = i + 1;
  }
  return sel.slice(start).trim();
}
function subjectAlternatives(compound) {
  for (let i = 0; i < compound.length; i += 1) {
    if (compound[i] === "[") { i = closeOfBracket(compound, i); continue; }
    const fn = compound.startsWith(":is(", i) ? 4 : compound.startsWith(":where(", i) ? 7 : 0;
    if (fn) {
      const close = closeOfBracket(compound, i + fn - 1);
      const head = compound.slice(0, i), tail = compound.slice(close + 1);
      return splitSelectorList(compound.slice(i + fn, close))
        .flatMap((arg) => subjectAlternatives(head + subjectOf(arg) + tail));
    }
    if (compound[i] === "(") i = closeOfBracket(compound, i); // :not(...) & co. stay intact
  }
  return [compound];
}
function classifyCompound(compound) {
  let own = "";
  for (let i = 0; i < compound.length; i += 1) {
    if (compound[i] === "(") { i = closeOfBracket(compound, i); continue; } // drop :not(...) etc. arguments
    if (compound[i] === "[") { const close = closeOfBracket(compound, i); own += compound.slice(i, close + 1); i = close; continue; }
    own += compound[i];
  }
  const bare = own.replace(/\[[^\]]*\]/g, "");
  return {
    tag: ((/^([a-zA-Z][\w-]*)/.exec(own) || [])[1] || "").toLowerCase() || null,
    type: ((/\[\s*type\s*=\s*["']?([\w-]+)["']?\s*(?:[iIsS]\s*)?\]/.exec(own) || [])[1] || "").toLowerCase() || null,
    ids: [...bare.matchAll(/#([\w-]+)/g)].map((m) => m[1]),
    classes: [...bare.matchAll(/\.([\w-]+)/g)].map((m) => m[1]),
    pseudoElement: /::|:(?:before|after|first-line|first-letter)\b/.test(bare),
  };
}
const OPTIONS_VALUE_BOX_IDS = (() => {
  const ids = new Set(), selectIds = new Set();
  for (const el of parseHtmlDoc(optionsHtml).nodes) {
    if (el.tag !== "input" && el.tag !== "textarea" && el.tag !== "select") continue;
    const id = el.id;
    if (!id) continue;
    if (el.tag === "input" && !TEXT_ENTRY_TYPES.has((el.attrs.type || "text").toLowerCase())) continue;
    ids.add(id);
    if (el.tag === "select") {
      selectIds.add(id);
      if (Object.hasOwn(el.attrs, "data-listbox")) ids.add(`${id}-btn`);
    }
  }
  return { ids, selectIds };
})();
check(OPTIONS_VALUE_BOX_IDS.ids.has("dict-anki-deck") && OPTIONS_VALUE_BOX_IDS.ids.has("opt-custom-css") && OPTIONS_VALUE_BOX_IDS.ids.has("opt-lang-btn") &&
  OPTIONS_VALUE_BOX_IDS.selectIds.has("mobile-tab-select") && OPTIONS_VALUE_BOX_IDS.ids.has("options-search-input") && OPTIONS_VALUE_BOX_IDS.ids.size > 60,
  "ui-contract-tests.mjs: the options.html value-box id harvest drifted (expected text/password/number/search inputs, textareas, selects and their -btn listbox buttons) -- got " + OPTIONS_VALUE_BOX_IDS.ids.size + " ids");
// ---- Stage 4 Task 7: library's value boxes (spec 2026-09-30-ui-fields-stage4-
// design §1.2 / §3.3). Static ones are harvested from library.html: every
// text-entry input (TEXT_ENTRY_TYPES, search included), textarea and select
// that carries an id and is not one of the `hidden` state carriers
// (#vocab-status-filter is driven by the status toggles and never renders; the
// select[data-listbox] carriers render as their `<id>-btn`). Runtime ones are
// the elements library-vocab.js builds -- the note editor (.vocab-note-input)
// and the detail pane's group-unit text input -- harvested
// from every createElement("input" | "select" | "textarea") site of the
// library scripts and pinned below, so a new runtime value box fails here
// instead of silently escaping the class-level scans. The fused shell
// .vocab-group-unit is its unit's value box (COMPONENTS.md §8 law 1); its
// children are passengers.
const LIBRARY_VALUE_BOX = (() => {
  const ids = new Set(), ghostTriggers = new Set();
  for (const el of parseHtmlDoc(libraryHtml).nodes) {
    if (el.tag !== "input" && el.tag !== "textarea" && el.tag !== "select") continue;
    const id = el.id;
    if (!id) continue;
    // listbox.js (library redesign T6, spec §8.4) renders a select[data-listbox]
    // as the button it builds, `<id>-btn`, whether or not the carrier itself is
    // `hidden`. That button is a value box unless the select wears the ghost
    // face (the sort menu button: a .btn, never a value box), which is
    // harvested apart so the gates below can say so.
    if (el.tag === "select" && el.attrs["data-listbox"]) {
      (el.attrs["data-listbox-face"] === "ghost" ? ghostTriggers : ids).add(`${id}-btn`);
    }
    if (Object.hasOwn(el.attrs, "hidden")) continue;
    if (el.tag === "input" && !TEXT_ENTRY_TYPES.has((el.attrs.type || "text").toLowerCase())) continue;
    ids.add(id);
  }
  const built = [];
  // Harvest runtime value-box createElement("input"|"select"|"textarea") calls via
  // AST + eslint-scope lexical write-epochs (including md-dict.js's shared
  // _pbpDictEntryMount mounted by library-vocab.js).
  for (const [file, source, onlyFn] of [
    ["library-vocab.js", read("library-vocab.js"), null],
    ["library-notes.js", read("library-notes.js"), null],
    ["library.js", read("library.js"), null],
    ["md-dict.js", mdDictJs, "_pbpDictEntryMount"],
  ]) {
    const { ast, identToVar, parentMap } = analyzeJsScope(source);
    const fnScope = onlyFn ? jsDeclNode(source, onlyFn) : ast;
    check(!!fnScope, `ui-contract-tests.mjs: missing ${onlyFn} in ${file} for LIBRARY_VALUE_BOX harvest`);
    if (!fnScope) continue;
    for (const decl of astAll(fnScope, (n) => n.type === "VariableDeclarator" && n.id?.type === "Identifier")) {
      const call = unchainAst(decl.init);
      if (call?.type !== "CallExpression") continue;
      const cal = unchainAst(call.callee);
      if (cal?.type !== "MemberExpression" || cal.object?.name !== "document" || memberPropAst(cal) !== "createElement") continue;
      const tag = staticStrAst(call.arguments[0]);
      if (tag !== "input" && tag !== "select" && tag !== "textarea") continue;
      const variable = identToVar.get(decl.id);
      const refs = variable ? jsVariableEpochRefs(variable, decl.range[0]) : [];
      let cls = "", type = "";
      for (const ref of refs) {
        if (!ref.isRead()) continue;
        const p1 = parentMap.get(ref.identifier);
        const p2 = p1 ? parentMap.get(p1) : null;
        if (p1?.type === "MemberExpression" && p1.object === ref.identifier && p2?.type === "AssignmentExpression" && p2.left === p1) {
          const pn = memberPropAst(p1);
          const sv = staticStrAst(p2.right);
          if (pn === "className" && sv && !cls) cls = sv;
          if (pn === "type" && sv && !type) type = sv;
        }
      }
      built.push(`${file}:${tag}${type ? `[type="${type}"]` : ""}${cls ? `.${cls}` : ""}`);
    }
  }
  // The fused shell is named by class: it is a <span>, invisible to a tag harvest.
  const shells = new Set(["vocab-group-unit"]);
  const classOf = (b) => (/\.([\w-]+)$/.exec(b) || [])[1];
  return {
    ids, ghostTriggers, built: built.sort(), shells,
    classes: new Set([...shells, ...built.map(classOf).filter(Boolean)]),
    selectClasses: new Set(built.filter((b) => /:select\./.test(b)).map(classOf)),
  };
})();
check(JSON.stringify([...LIBRARY_VALUE_BOX.ids].sort()) === JSON.stringify(["ask-library-search", "notes-filter", "vocab-group-filter", "vocab-group-filter-btn", "vocab-group-input", "vocab-language-filter-btn", "vocab-lookup-input", "vocab-lookup-lang", "vocab-lookup-lang-btn", "vocab-search"]),
  `ui-contract-tests.mjs: the library.html value-box id harvest drifted -- got ${JSON.stringify([...LIBRARY_VALUE_BOX.ids].sort())}. ` +
  "A new value box must join composers/ui-components.mjs FIELD_TARGETS.lib and scripts/ui-render-audit.mjs's VALUE_BOX_LEGS.library in the same commit; then update this list.");
check(JSON.stringify([...LIBRARY_VALUE_BOX.ghostTriggers].sort()) === JSON.stringify(["vocab-sort-btn"]) &&
  ![...LIBRARY_VALUE_BOX.ghostTriggers].some((id) => LIBRARY_VALUE_BOX.ids.has(id)),
  `ui-contract-tests.mjs: the library ghost-trigger harvest drifted -- got ${JSON.stringify([...LIBRARY_VALUE_BOX.ghostTriggers].sort())}. ` +
  "A select with data-listbox-face=\"ghost\" renders a .btn trigger, not a value box: it must never also land in LIBRARY_VALUE_BOX.ids.");
check(JSON.stringify(LIBRARY_VALUE_BOX.built) === JSON.stringify(['library-notes.js:textarea.vocab-note-input', 'library-vocab.js:input[type="text"]', 'library-vocab.js:input[type="text"].vocab-lemma-input', 'library-vocab.js:select.vocab-save-definition', "library-vocab.js:textarea.vocab-note-input"]) &&
  /groupUnit\.className = "vocab-group-unit";[\s\S]{0,400}groupUnit\.appendChild\(groupInput\);/.test(libraryVocabJs) &&
  /unit\.className = "vocab-group-unit vocab-lemma-control"/.test(libraryVocabJs) && /unit\.append\(lemmaInput, save\)/.test(libraryVocabJs) &&
  /definition\.dataset\.listbox = "float"/.test(libraryVocabJs) && /window\.pbpEnhanceListbox\?\.\(definition\)/.test(libraryVocabJs),
  `ui-contract-tests.mjs: the runtime library value-box harvest drifted -- got ${JSON.stringify(LIBRARY_VALUE_BOX.built)} ` +
  "(expected both note editors, group/base-form shell passengers, and the enhanced definition selector; the usage topic input was removed in 1B.5 and the supplement category select in 1B.8). " +
  "A new runtime value box must join FIELD_TARGETS.lib and VALUE_BOX_LEGS.library; then update this list.");
function isValueBoxCompound(compound) {
  const c = classifyCompound(compound);
  if (c.pseudoElement || c.tag === "option") return false;
  if (c.ids.some((id) => OPTIONS_VALUE_BOX_IDS.ids.has(id)) || c.classes.includes("listbox-btn")) return true;
  if (c.ids.some((id) => LIBRARY_VALUE_BOX.ids.has(id)) || c.classes.some((cl) => LIBRARY_VALUE_BOX.classes.has(cl))) return true;
  if (c.tag === "textarea" || c.tag === "select") return true;
  return c.tag === "input" && (c.type === null || TEXT_ENTRY_TYPES.has(c.type));
}
function isValueBoxSelector(sel) { return subjectAlternatives(subjectOf(sel)).some(isValueBoxCompound); }
// The placeholder pseudo-element OF a value box (follow-up 7a): the subject
// compound minus its ::placeholder (or the legacy ::-webkit-input-placeholder)
// must itself be a value box. Since stage 4 the search box is in too
// (TEXT_ENTRY_TYPES above); its placeholder consumer is also pinned by name
// in the Task 1 block (G1).
const PLACEHOLDER_PSEUDO_RE = /::(?:-webkit-input-)?placeholder\b/;
function isValueBoxPlaceholderSelector(sel) {
  return subjectAlternatives(subjectOf(sel)).some((compound) =>
    PLACEHOLDER_PSEUDO_RE.test(compound) && isValueBoxCompound(compound.replace(PLACEHOLDER_PSEUDO_RE, "")));
}
function isNativeSelectSelector(sel) {
  return subjectAlternatives(subjectOf(sel)).some((compound) => {
    const c = classifyCompound(compound);
    return !c.pseudoElement && (c.tag === "select" || c.ids.some((id) => OPTIONS_VALUE_BOX_IDS.selectIds.has(id)));
  });
}
// §7.3's --opt-field-border-focus core belongs to value boxes and to the
// key-wrap eye that sits on a value box's fill -- nothing else (GI-5). Every
// selector of the rule's list must qualify. Stricter than isValueBoxCompound
// on one point (final fix wave, T2 minor): a TYPELESS `input` subject does
// not qualify here -- `.pick > input:focus-visible` / `.switch > input` style
// overlays are radio/checkbox inputs whose type lives in the HTML, not the
// selector -- so the field core needs an explicit text-like [type], an
// options.html value-box id, .listbox-btn, a textarea or a select.
function isTypedValueBoxCompound(compound) {
  if (!isValueBoxCompound(compound)) return false;
  const c = classifyCompound(compound);
  return !(c.tag === "input" && c.type === null && !c.ids.some((id) => OPTIONS_VALUE_BOX_IDS.ids.has(id)));
}
function acceptsFieldFocusCore(selectorText) {
  const list = splitSelectorList(selectorText);
  return list.length > 0 && list.every((sel) => subjectAlternatives(subjectOf(sel)).some(isTypedValueBoxCompound) ||
    subjectAlternatives(subjectOf(sel)).some((compound) => { const c = classifyCompound(compound); return !c.pseudoElement && c.classes.includes("key-toggle"); }));
}
// The model itself must discriminate, or every scan built on it is blind.
check(isValueBoxSelector('.fg input:not([type="checkbox"])') && isValueBoxSelector('.fg :is(input[type="checkbox"], textarea)') &&
  isValueBoxSelector("#dict-anki-deck") && isValueBoxSelector("#opt-lang-btn:hover") && isValueBoxSelector('.entry-block input[type="text"]') &&
  !isValueBoxSelector('.fg input[type="checkbox"]') && !isValueBoxSelector(".fg select::picker(select)") && !isValueBoxSelector(".fg option") &&
  !isValueBoxSelector(".listbox-btn .btn-ic") && isValueBoxSelector('.options-search input[type="search"]') &&
  acceptsFieldFocusCore('.options-search input[type="search"]:focus-visible') &&
  cmpSpecificity(selectorSpecificity('.fg input[type="text"]:hover:not(:focus, :disabled)'), [0, 4, 1]) === 0 &&
  !isValueBoxSelector("input:hover:not(:disabled) + .tag-gov-chip-face") && !isValueBoxSelector(".fg input::placeholder") &&
  isNativeSelectSelector(".mobile-tab-picker select:hover:not(:focus)") && isNativeSelectSelector("#mobile-tab-select") && !isNativeSelectSelector(".listbox-btn") &&
  acceptsFieldFocusCore(".key-toggle:focus-visible") && !acceptsFieldFocusCore(".btn:focus-visible") &&
  !acceptsFieldFocusCore(".listbox-btn:focus-visible, .btn:focus-visible") &&
  !acceptsFieldFocusCore(".pick > input:focus-visible") && !acceptsFieldFocusCore(".switch > input:focus-visible") &&
  acceptsFieldFocusCore('.fg input[type="text"]:focus') && acceptsFieldFocusCore("#dict-anki-deck:focus") &&
  acceptsFieldFocusCore(".fg textarea:focus") && isValueBoxSelector(".pick > input:focus-visible") &&
  cmpSpecificity(selectorSpecificity('html[data-theme] .theme-name-popover input[type="text"]'), [0, 3, 2]) === 0 &&
  cmpSpecificity(selectorSpecificity('.fg :is(input[type="text"], textarea):hover:not(:focus)'), [0, 4, 1]) === 0 &&
  cmpSpecificity(selectorSpecificity(".fg input:hover:not(:focus)"), [0, 3, 1]) === 0 &&
  cmpSpecificity(selectorSpecificity("#opt-custom-css.over-limit"), [1, 1, 0]) === 0 &&
  cmpSpecificity(selectorSpecificity(".x:where(.a .b) p::before"), [0, 1, 2]) === 0,
  "ui-contract-tests.mjs: the B+ value-box selector model (subject compound / :is() arguments / ids / specificity) no longer discriminates");
// Functional pseudo-class arguments, removed from ONE complex selector so a
// gate can ask about its positive, top-level part. Bracket-aware throughout
// (css-syntax.mjs's shared closeOfBracket), so nested parentheses and quoted
// attribute values ([title="a (b)"]) never end a group early.
// - default: every :not(...) goes whole; every other function (:is, :where,
//   :has, :nth-child, :lang, :dir, ...) keeps its name and loses its
//   argument -- the form to look for combinators in;
// - keepArgs: only the :not(...) groups go; every other argument stays, so a
//   :hover or :focus-visible written inside :is() / :has() still reads as
//   positive (a :not() nested inside one is still dropped).
function stripPseudoArgs(selector, { keepArgs = false } = {}) {
  let out = "";
  for (let i = 0; i < selector.length; i += 1) {
    if (selector[i] === "[") { const close = closeOfBracket(selector, i); out += selector.slice(i, close + 1); i = close; continue; }
    const fn = /^:([a-z-]+)\(/i.exec(selector.slice(i, i + 64));
    if (fn) {
      const name = fn[1].toLowerCase();
      if (name === "not") { i = closeOfBracket(selector, i + fn[0].length - 1); continue; }
      if (!keepArgs) { out += `:${fn[1]}()`; i = closeOfBracket(selector, i + fn[0].length - 1); continue; }
    }
    out += selector[i];
  }
  return out;
}
// The scan is a function (P12, B+ field family 2026-09-28) so its widening
// below can be run against synthetic CSS, not only the shipped files.
function focusShapeOffenders(css, ns) {
  const rules = parseStyleRules(stripGeneratedRegions(css)).map((r) => ({
    selector: r.selectorText,
    body: r.body,
    forcedColors: inForcedColors(r),
  }));
  // Partners -- the `:focus` rule that carries a glow-only rule's core --
  // are looked up in the WHOLE file, generated regions included (stage 4
  // Task 6, spec §5.1): popup's value-box cores live in FIELD_TARGETS.pp's
  // generated focus rules, and a partner map that could not see them would
  // reject every popup glow. Only hand rules are CHECKED; bodies of equal
  // selector lists merge.
  const bySelector = new Map();
  for (const r of parseStyleRules(css)) {
    const sel = r.selectorText;
    bySelector.set(sel, `${bySelector.get(sel) ?? ""};${r.body}`);
  }
  // Stage 4 (spec §5.1, Task 7 T7-d): a value box's focus border now lives in
  // @generated:ui-components (composers/ui-components.mjs FIELD_TARGETS) and
  // the hand rule keeps only the glow / outline suppression. So a hand rule is
  // judged on the generated declarations of the SAME selector text merged
  // under its own (hand wins, as in the cascade: it comes later) -- library's
  // listbox button suppresses its outline on the very selector whose generated
  // rule paints the core -- and a glow-only rule's :focus partner is looked up
  // in both regions (bySelector above already reads the whole file).
  const generatedBySelector = new Map();
  for (const region of generatedRegionsOf(css)) {
    for (const r of parseStyleRules(region)) {
      if (r.context.length !== 0) continue;
      const sel = r.selectorText.trim().replace(/\s+/g, " ");
      generatedBySelector.set(sel, `${generatedBySelector.get(sel) ?? ""};${r.body}`);
    }
  }
  const RING = `var(--${ns}-focus-ring)`, BD = `var(--${ns}-focus-bd)`, ACCENT = `var(--${ns}-accent)`;
  // Stage 4 end state (Tasks 6/7): every surface's value boxes carry their own
  // derived focus border, var(--<ns>-field-border-focus) (= focus-bd wherever
  // that clears 3:1 on the field fill; re-derived where it does not -- options
  // flexoki-light). Accepted as a `bordered` / glow-partner core, and as the
  // eye's `inset` core, only on VALUE-BOX selectors (fix round 1, GI-5) and
  // only in its OWN namespace: another namespace's literal is still a leak.
  const FIELD_CORE = `var(--${ns}-field-border-focus)`;
  const coresFor = (selector) => (acceptsFieldFocusCore(selector) ? [BD, FIELD_CORE] : [BD]);
  const coreReFor = (cores) => new RegExp(`border-color:\\s*(?:${cores.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`);
  const bad = [];
  for (const { selector, body, forcedColors } of rules) {
    // A forced-colours focus adaptation keyed on a fused shell's
    // :focus-within (popup's tags shell / token field, stage 4 R5) is judged
    // by the forced-colours branch below like a :focus-visible one.
    // In a forced-colours block, a :focus-visible / :focus-within that only
    // sits inside :not() is a state cue keeping clear of the ring (spec
    // 2026-10-03-library-redesign §7.3), not a focus adaptation. Normal-mode
    // rules keep the old trigger test, so nothing outside forced colours
    // drops out of this scan.
    const trigger = forcedColors ? stripPseudoArgs(selector, { keepArgs: true }) : selector;
    if (!/:focus-visible/.test(trigger) && !(forcedColors && /:focus-within\b/.test(trigger))) continue;
    if (FOCUS_SHAPE_EXEMPT.ring.some(re => re.test(selector))) continue;
    const BORDERED_CORES = coresFor(selector), INSET_CORES = BORDERED_CORES, coreRe = coreReFor(BORDERED_CORES);
    const s = parseFocusShape(`${generatedBySelector.get(selector) ?? ""};${body}`);
    const drawsOutline = s.style && s.style !== "none" && s.width > 0;
    const suppressesOutline = s.outlineTouched && (s.style === "none" || s.width === 0);
    const fail = (why) => bad.push(`${selector} — ${why}`);
    if (forcedColors) {
      // In forced-colours mode author shadows are suppressed and authored
      // colours are remapped. Keep the normal §7.3 recipe in the base rule,
      // then restore one structural edge with a system colour here. This is
      // deliberately context-gated: the same spelling outside this media
      // query is still rejected by the three-placement whitelist below.
      if (!drawsOutline) fail("forced-colors focus adaptation must draw a system-colour outline");
      else if (s.width !== 1) fail(`forced-colors outline must be 1px, got ${s.width}px`);
      else if (s.style !== "solid") fail(`forced-colors outline must be solid, got ${s.style}`);
      else if (!/^Highlight$/i.test(s.color || "")) fail(`forced-colors outline must use Highlight, got ${s.color}`);
      else if (!s.offsetDeclared || s.offset < 0) fail(`forced-colors outline must declare a non-negative offset, got ${s.offset}`);
      else if (s.shadow !== undefined && s.shadow !== "none") fail(`forced-colors adaptation must not draw an authored shadow, got ${s.shadow}`);
      continue;
    }
    if (drawsOutline) {
      // Placement is decided by the SIGN of the offset, so an omitted offset
      // is not a cosmetic slip: it silently becomes 0 and turns `inset` into
      // an outward ring.
      if (!s.offsetDeclared) { fail("draws an outline with no outline-offset (0 by default flips inset into an outward ring)"); continue; }
      if (s.offset >= 0) {
        if (s.width !== 1) fail(`borderless core must be 1px, got ${s.width}px`);
        else if (s.color !== ACCENT) fail(`borderless core must be ${ACCENT}, got ${s.color}`);
        else if (s.shadow !== RING) fail(`borderless needs the ${RING} glow, got ${s.shadow === undefined ? "no box-shadow" : s.shadow}`);
      } else {
        if (!(s.width >= 2)) fail(`inset core must be >=2px, got ${s.width}px`);
        else if (!INSET_CORES.includes(s.color)) fail(`inset core must be ${INSET_CORES.join(" or ")}, got ${s.color}`);
        else if (s.shadow !== "none") fail(`inset must suppress box-shadow (the .btn family's glow leaks across a fused seam and stacks on the core), got ${s.shadow === undefined ? "no box-shadow declaration" : s.shadow}`);
      }
    } else if (suppressesOutline) {
      if (BORDERED_CORES.includes(s.borderColor) && s.shadow === RING) continue;             // bordered
      if (!s.borderColor && s.shadow === undefined
          && FOCUS_SHAPE_EXEMPT.defer.some(re => re.test(selector))) continue; // §8 law 2 passenger
      fail(`suppresses the outline without the bordered pair (border-color: ${BORDERED_CORES.join(" or ")} + box-shadow: ${RING}); got border-color=${s.borderColor} shadow=${s.shadow}`);
    } else if (s.shadow !== undefined && s.shadow !== "none") {
      // No outline of its own. Legal only as the glow half of `bordered`,
      // whose core lives on the matching :focus rule -- and only as the TOKEN,
      // never a literal (a literal here is the box-shadow spelling of a hard
      // ring, which is what defeated the previous blacklist).
      if (s.shadow !== RING) { fail(`box-shadow focus ring must be ${RING}, got ${s.shadow}`); continue; }
      if (BORDERED_CORES.includes(s.borderColor)) continue;                                   // themed bordered twin
      const partnerSel = selector.replaceAll(":focus-visible", ":focus");
      const partner = [generatedBySelector.get(partnerSel), bySelector.get(partnerSel)].filter(Boolean).join(";") || undefined;
      if (!partner || !coreRe.test(partner)) {
        fail(`glow with no core — needs either border-color: ${BORDERED_CORES.join(" or ")} here, or the matching :focus rule to set it`);
      }
    }
  }
  return bad;
}
for (const [file, css, ns] of [["popup.css", popupCss, "pp"], ["options.css", optionsCss, "opt"], ["library.css", libraryCss, "lib"]]) {
  const bad = focusShapeOffenders(css, ns);
  check(bad.length === 0,
    `${file}: hand-written focus rule(s) do not match any §7.3 placement (bordered / borderless / inset):\n    ${bad.join("\n    ")}`);
}
// A selector whose :focus-visible sits only inside :not() EXCLUDES the
// focused state. Inside @media (forced-colors: active) that is a state cue
// written to stay out of the focus ring's way (library's selected-row
// outline, spec 2026-10-03-library-redesign §7.3), not a focus adaptation --
// the forced branch must not hold it to the focus-outline shape. A positive
// :focus-visible next to a :not() is still a focus rule.
check(focusShapeOffenders("@media (forced-colors: active) { .r.selected .b:not(:focus-visible) { outline: 1px solid Highlight; outline-offset: -1px; } }", "lib").length === 0 &&
  focusShapeOffenders("@media (forced-colors: active) { .r.selected .b:not(:has(> .h:focus-visible)) { outline: 1px solid Highlight; outline-offset: -1px; } }", "lib").length === 0 &&
  focusShapeOffenders("@media (forced-colors: active) { .r .b:focus-visible { outline: 1px solid Highlight; outline-offset: -1px; } }", "lib").length === 1 &&
  focusShapeOffenders("@media (forced-colors: active) { .r .b:not(.x):focus-visible { outline: 1px solid Highlight; outline-offset: -1px; } }", "lib").length === 1,
  "ui-contract-tests.mjs: the forced-colours focus scan no longer tells a focus-EXCLUDING state cue (:not(:focus-visible)) from a real focus adaptation");
// P12 discrimination for the field-core widening, on synthetic CSS (value-box
// selectors throughout, so a rejection below is about the CORE, not the
// selector). Stage 4 end state: every surface accepts ITS OWN derived focus
// border, var(--<ns>-field-border-focus), as a bordered core (on the rule
// itself or on the :focus partner of a glow-only rule) and as an inset core
// (the eye). A foreign namespace's literal is still a leak (fix round 1
// T2-Q1: a popup/library rule borrowing the options token, and the reverse),
// a non-focus core (--opt-border) plus the ring is still rejected, and so is
// the field core on a non-value-box selector (fix round 1 GI-5: .btn).
// Stage 4 Task 7 (T7-d): the same-selector merge -- a hand rule that only
// suppresses the outline and adds the glow passes on the core its OWN
// selector's generated rule paints, and fails once that generated rule is gone.
{
  const focusCss = (ns, core) => `.fg input[type="text"]:focus-visible { outline: none; border-color: ${core}; box-shadow: var(--${ns}-focus-ring); }
.theme-name-popover input[type="text"]:focus { outline: none; border-color: ${core}; }
.theme-name-popover input[type="text"]:focus-visible { box-shadow: var(--${ns}-focus-ring); }
.key-toggle:focus-visible { outline: 2px solid ${core}; outline-offset: -2px; box-shadow: none; }
`;
  const WANT = ['.fg input[type="text"]:focus-visible', '.theme-name-popover input[type="text"]:focus-visible', ".key-toggle:focus-visible"];
  const allRejected = (bad) => bad.length === 3 && WANT.every((sel, i) => bad[i].startsWith(sel + " "));
  for (const ns of ["opt", "pp", "lib"]) {
    const ownBad = focusShapeOffenders(focusCss(ns, `var(--${ns}-field-border-focus)`), ns);
    check(ownBad.length === 0,
      `ui-contract-tests.mjs: §7.3 no longer accepts var(--${ns}-field-border-focus) as the ${ns} bordered / glow-partner / inset core on value boxes: ` + ownBad.join(" | "));
    for (const foreign of ["opt", "pp", "lib"].filter((other) => other !== ns)) {
      const leakBad = focusShapeOffenders(focusCss(ns, `var(--${foreign}-field-border-focus)`), ns);
      check(allRejected(leakBad),
        `ui-contract-tests.mjs: §7.3 accepts the ${foreign} field core var(--${foreign}-field-border-focus) in the ${ns} namespace (expected all three value-box rules rejected) -- got [${leakBad.join(" | ")}]`);
    }
  }
  const generatedCore = (core) => `/* @generated:ui-components start (library) */
.listbox-btn:focus-visible:not(:disabled) { background-color: var(--lib-field-bg-focus); border-color: ${core}; }
.vocab-note-input:focus:not(:disabled) { background-color: var(--lib-field-bg-focus); border-color: ${core}; }
/* @generated:ui-components end (library) */
.listbox-btn:focus-visible:not(:disabled) { outline: none; box-shadow: var(--lib-focus-ring); }
.vocab-note-input:focus-visible:not(:disabled) { box-shadow: var(--lib-focus-ring); }
`;
  const mergedOwn = focusShapeOffenders(generatedCore("var(--lib-field-border-focus)"), "lib");
  const mergedForeign = focusShapeOffenders(generatedCore("var(--opt-field-border-focus)"), "lib");
  const mergedNone = focusShapeOffenders(generatedCore("var(--lib-field-border)").replace(/border-color: var\(--lib-field-border\); /g, ""), "lib");
  check(mergedOwn.length === 0 && mergedForeign.length === 2 && mergedNone.length === 2,
    "ui-contract-tests.mjs: §7.3's same-selector generated merge no longer discriminates (a hand outline-suppressor / glow must pass on its own or its :focus partner's GENERATED lib field core, and fail on a foreign or missing one) -- got " +
    JSON.stringify({ own: mergedOwn, foreign: mergedForeign, none: mergedNone }));
  const frameBad = focusShapeOffenders(focusCss("opt", "var(--opt-border)"), "opt");
  check(allRejected(frameBad),
    "ui-contract-tests.mjs: §7.3 accepts a non-focus core (--opt-border + ring) on options value boxes -- got [" + frameBad.join(" | ") + "]");
  const btnBad = focusShapeOffenders(`.btn:focus-visible { outline: none; border-color: var(--opt-field-border-focus); box-shadow: var(--opt-focus-ring); }
.tab-btn:focus { outline: none; border-color: var(--opt-field-border-focus); }
.tab-btn:focus-visible { box-shadow: var(--opt-focus-ring); }
.pick-mark:focus-visible { outline: 2px solid var(--opt-field-border-focus); outline-offset: -2px; box-shadow: none; }
`, "opt");
  check(btnBad.length === 3 && [".btn:focus-visible ", ".tab-btn:focus-visible ", ".pick-mark:focus-visible "].every((sel, i) => btnBad[i].startsWith(sel)),
    "ui-contract-tests.mjs: §7.3 accepts var(--opt-field-border-focus) on a non-value-box selector (GI-5: the field core is for value boxes and the key-wrap eye only) -- got [" + btnBad.join(" | ") + "]");
}
// The same-specificity deletion this sweep made must stay deleted -- it was
// measured, not eyeballed (AGENTS.md's two-way cascade rule). .lib-tab had
// TWO (0,2,0) :focus-visible rules; the later one won `outline` while the
// earlier kept supplying `box-shadow`, shipping a hard rectangle with a glow
// behind it. (The sweep's second deletion, the retired sort segment's shell
// ring, went with the segment in T6; the T6b block pins it gone.)
// Flat window-filling page (library redesign spec 2026-10-03 §2.3-§2.4; the
// 2026-08-06 fixed 1164px canvas is overturned, §0.2): one index column and
// one detail column on the page itself, two scroll containers per tab and
// nothing else that scrolls. What the source can show is pinned here, one
// assertion per load-bearing piece; the render oracle's noPageScroll / libAxis
// states measure the composed result.
{
  const hand = stripGeneratedRegions(libraryCss);
  const live = hand.replace(/\/\*[\s\S]*?\*\//g, "");
  const decl = (selector) => declarationValueMap(hand, selector);
  check(!/--lib-canvas-max|--lib-header-h/.test(live),
    "library.css: --lib-canvas-max / --lib-header-h are back — the page fills the window (there is no canvas to centre in) and nothing is offset by a measured header height any more (it had drifted 1.7px from the real header)");
  const header = decl(".lib-header");
  check(header.get("flex") === "none" && header.get("padding") === "var(--lib-sp-4) var(--lib-page-pad) var(--lib-sp-5)" &&
    !header.has("position") && !header.has("background") && !header.has("border-bottom"),
    `library.css: .lib-header must be a flat flex: none row padded var(--lib-sp-4) var(--lib-page-pad) var(--lib-sp-5) — no sticky, no fill, no rule; got ${JSON.stringify(Object.fromEntries(header))}`);
  const html = decl("html"), body = decl("body");
  check(html.get("height") === "100%" && body.get("height") === "100%" && body.get("display") === "flex" && body.get("flex-direction") === "column",
    "library.css: the body flex chain is gone (html, body { height: 100% } + body { display: flex; flex-direction: column }) — without a definite height the two scroll containers grow with their content and the page scrolls instead");
  for (const sel of [".lib-main", ".lib-view"]) {
    const m = decl(sel);
    check(m.get("flex") === "1 1 auto" && m.get("min-height") === "0" && m.get("display") === "flex" && m.get("flex-direction") === "column",
      `library.css: ${sel} must hand the window height down (flex: 1 1 auto; min-height: 0; a column flex box)`);
  }
  check(decl(".lib-view[hidden]").get("display") === "none",
    "library.css: .lib-view[hidden] lost display: none — .lib-view's own display: flex outranks the UA [hidden] rule and both tabs render at once");
  for (const bench of [".vocab-workbench", ".notes-workbench"]) {
    const m = decl(bench);
    check(m.get("grid-template-columns") === "var(--lib-index-w) minmax(0, 1fr)" && m.get("column-gap") === "var(--lib-gap)" &&
      m.get("padding-inline-start") === "var(--lib-page-pad)" && m.get("min-height") === "0" && !m.has("align-items") && !m.has("justify-content"),
      `library.css: ${bench} lost the index + detail grid (var(--lib-index-w) minmax(0, 1fr), column-gap var(--lib-gap), start gutter var(--lib-page-pad), stretched and never centred) — got ${JSON.stringify(Object.fromEntries(m))}`);
  }
  for (const region of [".vocab-list-region", ".notes-list-region"]) {
    const m = decl(region);
    check(m.get("overflow-y") === "auto" && m.get("scrollbar-gutter") === "stable" && m.get("min-height") === "0" &&
      /var\(--lib-sb-w, /.test(m.get("margin-inline") || ""),
      `library.css: ${region} must be the list's own scroll container (overflow-y auto, scrollbar-gutter stable, min-height 0) and bleed into the gap by the measured scrollbar (--lib-sb-w)`);
  }
  for (const pane of [".vocab-detail-pane", ".notes-detail-pane"]) {
    const m = decl(pane);
    const drawn = ["background", "border", "border-radius", "box-shadow", "max-height", "top", "position", "justify-content"].filter((p) => m.has(p));
    check(m.get("overflow-y") === "auto" && m.get("container-type") === "inline-size" && m.get("container-name") === "lib-detail" && drawn.length === 0,
      `library.css: ${pane} must be its own scroll container and the lib-detail size container — never sticky, centred or a drawn panel; stray: ${drawn.join(", ") || "none"}`);
  }
  // The reading measure belongs to the detail column, not to each child: a
  // child that carries its own cap re-creates the left-hugging prose the pane
  // column replaced.
  const PANE_CHILD_CAP_RE = /\.(?:notes-excerpt-quote|notes-excerpt-note|vocab-detail-gloss|vocab-detail-context|vocab-context-quote|vocab-note-edit|vocab-note-input)\b/;
  const paneChildCaps = parseStyleRules(libraryCss)
    .filter((r) => r.selectors.some((s) => PANE_CHILD_CAP_RE.test(s)) &&
      parseDeclarations(r.body).some((d) => d.property === "max-width" && /^6[68]ch$/.test(d.value)))
    .map((r) => r.selectorText);
  check(paneChildCaps.length === 0,
    `library.css: per-child reading-measure caps are back inside the detail panes — the detail column already sets the measure: ${paneChildCaps.join(" | ")}`);
  // Prose that keeps its own newlines (`white-space: pre-wrap`) sits in a
  // detail column that shrinks rather than widens, so an unbreakable run — a
  // data URI, a hash, a long identifier lifted out of a code block — paints
  // straight past the pane unless the rule also names a break policy. Asked as
  // a CATEGORY ("every pre-wrap/pre-line rule in the hand layer"), not as the
  // selectors that carry it today.
  const unbrokenProse = parseStyleRules(hand)
    .filter((r) => {
      const m = new Map(parseDeclarations(r.body).map((d) => [d.property, d.value]));
      return /^pre-(?:wrap|line)$/.test(m.get("white-space") || "") && m.get("overflow-wrap") !== "anywhere";
    })
    .map((r) => r.selectorText);
  check(unbrokenProse.length === 0,
    `library.css: a pre-wrap prose rule declares no break policy — inside the detail column an unbreakable run overflows the pane instead of wrapping: ${unbrokenProse.join(" | ")}`);
  // The vocabulary tail: delete first, air pushing the rest to the right end
  // (spec §4.7). The notes footer's own shape -- the page delete alone, hung
  // at the main column's start, off .lib-section -- is pinned in the T8 block
  // at the end of this file (spec §5.6).
  check(/\.vocab-detail-footer > \.vocab-detail-delete \{ margin-inline-end: auto; \}/.test(libraryCss) &&
    /footer\.className = "vocab-detail-footer";/.test(libraryVocabJs),
    "library.css/library-vocab.js: the vocabulary detail's closing action row is gone or lost its delete-first shape");
}
// Flat canvas (library redesign 2026-10-03, user ruling: "不要用色块分隔，
// 强行制造视觉束缚分区"): the page skeleton paints nothing of its own -- no
// fill but the page's, no line, no shadow, no outline outside a keyboard
// focus. Sections are divided by type, space, column alignment, hanging
// labels and section heads. The class list is read from the registry key the
// gate consumes, so a skeleton class registered later is covered the moment
// it is registered (T4 / T7 / T8 append theirs). Interactive primitives
// (.lib-toggle, .lib-mark, row fills) and the list-box family are not
// skeleton and are not listed.
{
  const registry = JSON.parse(read("docs/theme-surface/ui-vocabulary.json"));
  const structures = registry.surfaces?.library?.canvasStructures;
  // .lib-section / .lib-block left the skeleton in T9: the detail panes
  // stopped producing them (T7 / T8), and their rules and registry entries
  // went with them (T9c).
  const T3_SKELETON = ["lib-header", "vocab-workbench", "notes-workbench", "vocab-list-region", "notes-list-region", "vocab-detail-pane", "notes-detail-pane"];
  check(Array.isArray(structures) && T3_SKELETON.every((c) => structures.includes(c)),
    `ui-vocabulary.json: library.canvasStructures must list the page skeleton (at least ${T3_SKELETON.join(", ")}) — got ${JSON.stringify(structures)}`);
  const skeleton = new Set(Array.isArray(structures) ? structures : []);
  const BACKGROUND_OK = new Set(["var(--lib-bg)", "transparent", "none"]);
  const offenders = [];
  let subjects = 0;
  for (const rule of parseStyleRules(stripGeneratedRegions(libraryCss))) {
    const declarations = parseDeclarations(rule.body);
    for (const selector of rule.selectors) {
      const isSkeleton = subjectAlternatives(subjectOf(selector)).some((compound) => {
        const { classes, ids } = classifyCompound(compound);
        return classes.some((c) => skeleton.has(c)) || ids.some((id) => skeleton.has(id));
      });
      if (!isSkeleton) continue;
      subjects += 1;
      const focus = /:focus-visible/.test(selector);
      for (const { property, value } of declarations) {
        const paints =
          (/^background(-color)?$/.test(property) && !BACKGROUND_OK.has(value)) ||
          (property === "background-image" && value !== "none") ||
          (/^border(-|$)/.test(property) && !/^(0|none)$/.test(value)) ||
          (property === "box-shadow" && value !== "none") ||
          (/^outline(-|$)/.test(property) && !focus && !/^(0|none)$/.test(value));
        if (paints) offenders.push(`${selector} { ${property}: ${value} }${rule.context.length ? ` in ${rule.context.join(" > ")}` : ""}`);
      }
    }
  }
  check(subjects >= 10,
    `ui-contract-tests.mjs: the flat-canvas gate matched only ${subjects} hand-written skeleton selector(s) — the subject model or the registry key broke, and an empty scan passes anything`);
  check(offenders.length === 0,
    `library.css: the page skeleton paints a surface, a line or a shadow (flat canvas, user ruling 2026-10-03 — divide with type, space, column alignment, hanging labels and section heads instead): ${offenders.join(" | ")}`);
}
// Narrow back button (library redesign §2.6, user ruling 10-03): a ghost sm
// button with Lucide v0.525.0 arrow-left in both views. `cross` belongs to the
// delete / remove / close family, and "back to the list" is not a close.
{
  const backBtn = parseHtmlDoc(libraryHtml).byId("vocab-detail-back");
  const notesSrc = read("library-notes.js");
  check(sharedJs.includes(`arrowLeft: '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg>'`) &&
    backBtn?.tag === "button" && backBtn.attrs.class === "btn btn-sm ghost vocab-detail-back" &&
    (backBtn.attrs["data-ic"] === "arrowLeft" || htmlDescendants(backBtn).some((c) => c.attrs["data-ic"] === "arrowLeft")) &&
    notesSrc.includes('back.className = "btn btn-sm ghost notes-detail-back";') &&
    notesSrc.includes('setBtnIcon(back, "arrowLeft", t("libraryBack"));'),
    "shared.js/library.html/library-notes.js: the narrow back button is not a ghost Lucide arrow-left (v0.525.0, 14px) in both views");
}
// Scrollbar gutter (library redesign §2.4, Review Focus 1): measured into
// --lib-sb-w at load AND again whenever it can change while the page is open
// -- a window resize / page zoom, and the two <html> attributes another tab's
// theme switch rewrites. Behaviour is measured by the render oracle's libAxis
// state; this pins the wiring it depends on.
{
  const libraryJsSrc = read("library.js");
  const measure = jsDeclCode(libraryJsSrc, "pbpLibMeasureScrollbar", "library.js pbpLibMeasureScrollbar");
  check(/probe\.offsetWidth - probe\.clientWidth/.test(measure) &&
    /document\.documentElement\.style\.setProperty\("--lib-sb-w", w \+ "px"\)/.test(measure) &&
    libraryJsSrc.includes('window.addEventListener("resize", pbpLibMeasureScrollbar);') &&
    libraryJsSrc.includes('new MutationObserver(pbpLibMeasureScrollbar).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-density"] });'),
    "library.js: pbpLibMeasureScrollbar is gone, does not write --lib-sb-w, or is not re-run on resize and on html[data-theme|data-density] changes");
}
// List header, round 2 (2026-08-07). Four bare rows that each run the full
// width of the list column; the geometry itself is measured live by the render
// oracle's headerRowsFlush entry. What is asserted here is the wiring the
// oracle cannot see.
{
  // The status filter keeps its <select> -- hidden, as a state carrier, the
  // same shape #vocab-sort has used since the sort segment landed. Every
  // handler and every test still writes a value and dispatches `change`; if
  // the chips ever mutated their own state directly instead, filtering and
  // the URL of that state would fork.
  check(/id="vocab-status-filter"[^>]*\shidden/.test(libraryHtml),
    "library.html: #vocab-status-filter lost its `hidden` attribute — the status toggles replaced it in the UI, it may not come back as a second visible control");
  check(/const target = chip\.dataset\.status;\s*\n\s*filter\.value = filter\.value === target \? "" : target;\s*\n\s*filter\.dispatchEvent\(new Event\("change"\)\);/.test(libraryVocabJs),
    "library-vocab.js: the status toggles stopped writing #vocab-status-filter + dispatching change — they must drive the existing filter pipeline, not a parallel one");
  const chipHand = stripGeneratedRegions(libraryCss);
  // The three status toggles are the .lib-toggle primitive (spec §3.2): no
  // frame, transparent + fg-muted at rest, btn-bg + btn-fg + Bold when pressed.
  // Hand-written layer only; the chip recipe they used to borrow is gone from
  // CHIP_TARGETS, so nothing generated competes with these rules.
  const toggleRules = parseStyleRules(chipHand);
  const toggleBody = (sel) => (toggleRules.find((r) => r.context.length === 0 && r.selectors.includes(sel)) || {}).body || "";
  const toggleRest = toggleBody(".lib-toggle");
  const togglePressed = toggleBody('.lib-toggle[aria-pressed="true"]');
  check(/background:\s*transparent/.test(toggleRest) && /color:\s*var\(--lib-fg-muted\)/.test(toggleRest) &&
    /border:\s*0/.test(toggleRest) && /height:\s*var\(--lib-control-h\)/.test(toggleRest) &&
    /border-radius:\s*var\(--lib-radius-md\)/.test(toggleRest) &&
    /background:\s*var\(--lib-btn-bg\)/.test(togglePressed) && /color:\s*var\(--lib-btn-fg\)/.test(togglePressed) &&
    /font-weight:\s*bold/.test(togglePressed) && !/row-current-bg/.test(togglePressed),
    "library.css: .lib-toggle lost its spec §3.2 look -- rest is transparent + --lib-fg-muted with no frame, pressed is --lib-btn-bg + --lib-btn-fg + bold, and it must not borrow the current-row fill");
  check(!/vocab-stat-chip/.test(libraryCss + libraryHtml + libraryVocabJs),
    "library: .vocab-stat-chip came back -- the status filter is the .lib-toggle primitive now (spec §3.2)");
  // An empty status span still carried its 8px margin and stole 16px off the
  // right edge of the count row, which is the row that has to end flush. It
  // collapses out of flow, and stays rendered: a polite live region hidden by
  // display:none while empty enters the accessibility tree together with its
  // first text, which screen readers often skip (task 3d).
  {
    const empty = declarationValueMap(libraryCss, ".save-status:empty");
    const hasEmptyDisplayNone = parseStyleRules(libraryCss).some((r) =>
      r.selectors.some((s) => s === ".save-status:empty" || s === ".xp-dict-ai-status:empty") &&
      parseDeclarations(r.body).some((d) => d.property === "display" && d.value === "none"));
    check(empty.get("position") === "absolute" && empty.get("margin") === "0" &&
      empty.get("clip-path") === "inset(50%)" && empty.get("display") !== "none" && !hasEmptyDisplayNone,
      "library.css: an empty .save-status (or lookup status line) must collapse out of flow without display:none — it takes no room and stays in the accessibility tree, so its first text is announced");
  }
  // The count text takes the slack so Select all lands on the right edge.
  // Without it the slack went to the status span's `margin-left: auto`, which
  // right-aligned an EMPTY span and left Select all mid-row.
  check(/\.vocab-ctx-text \{[^}]*flex: 1 1 auto/.test(libraryCss),
    "library.css: .vocab-ctx-text stopped taking the count row's slack — Select all drifts back to the middle of the line");
}
// Lookup row moved into the detail panel (2026-08-07, L1). It filters nothing,
// and its result renders in #vocab-ref-result beside it -- a control belongs where its
// output appears, and beside the search box it read as a second search box.
{
  const detailPane = parseHtmlDoc(libraryHtml).byId("vocab-detail-pane");
  const detailIds = new Set(detailPane ? htmlDescendants(detailPane).map((n) => n.id).filter(Boolean) : []);
  check(detailIds.has("vocab-lookup-bar") && detailIds.has("vocab-detail-back"),
    "library.html: the lookup row and/or the back button left the detail pane — the lookup row must live where its result renders, and the back button must exist in EVERY pane state (empty included)");
  // De-islanded. These declarations sat on an ID selector, which is why the
  // mockup's class-level override was silently outranked twice; the fix is
  // that they are gone from the ID rule, not fought from a class.
  const barRules = parseStyleRules(libraryCss).filter((r) => r.selectors.includes("#vocab-lookup-bar"));
  const barDecls = barRules.flatMap((r) => parseDeclarations(r.body));
  check(barRules.length > 0 && !barDecls.some((d) => ["background", "border-radius", "border", "padding"].includes(d.property)),
    "library.css: #vocab-lookup-bar grew its island back (background / border / radius / padding) — on the panel that is a box inside a box, and its right edge misses the reading column by its own padding and border");
  // The pane is a grid whose default justify-items is stretch, so a direct
  // child button spans the whole 66ch reading column without this.
  check(/\.vocab-detail-back \{[^}]*justify-self: start/.test(libraryCss),
    "library.css: .vocab-detail-back lost `justify-self: start` — as a direct grid child of the pane it stretches across the entire reading column");
  // The narrow door: list-side entry, gated to the single-pane range, and it
  // opens the tool rather than running it.
  check(/@media \(max-width: 860px\) \{[\s\S]*?\.vocab-filter-row > \.vocab-lookup-narrow \{ display: inline-flex; \}[\s\S]*?\n\}/.test(libraryCss) &&
    /\.vocab-filter-row > \.vocab-lookup-narrow \{ display: none;/.test(libraryCss),
    "library.css: the narrow lookup door is not media-gated to the single-pane range (it is the door to a pane that is only hidden down there)");
  // The narrow door (spec §2.5 row 3): the lookup row lives in the reference
  // column now, which on one column sits under the word -- bring the column
  // into view first, then put the caret in the box without scrolling again.
  check(/function _pbpVocabOpenLookupPane\(\) \{\s*\n\s*document\.body\.classList\.add\("lib-narrow-detail"\);[\s\S]{0,160}?\$id\("vocab-ref"\)[\s\S]{0,80}?scrollIntoView\(\{ block: "start" \}\)[\s\S]{0,200}?input\.focus\(\{ preventScroll: true \}\)/.test(libraryVocabJs) &&
    /\["vocab-lookup-narrow", "vocab-signed-out-lookup"\][\s\S]{0,160}?addEventListener\("click", _pbpVocabOpenLookupPane\)/.test(libraryVocabJs),
    "library-vocab.js: a narrow lookup door stopped bringing #vocab-ref into view before focusing the lookup box (preventScroll)");
  check(/id="vocab-lookup-narrow"[^>]*data-i18n-title=/.test(libraryHtml) &&
    /id="vocab-lookup-narrow"[^>]*aria-label=/.test(libraryHtml) &&
    /id="vocab-lookup-narrow"[^>]*title=/.test(libraryHtml),
    "library.html: the icon-only narrow lookup door lost its title/aria-label (icon-only buttons carry both, always)");
  // The empty-state copy must not name a direction: below 860px the page is
  // one column and there is no "left". BOTH views, not just the vocab one --
  // the notes view has its own single-pane fallback (body.lib-narrow-notes)
  // and its own empty-state string, which stayed wrong for a day because this
  // pin named one key instead of the class of strings it was defending
  // (independent review F3, 2026-08-07).
  // Asked as a CATEGORY (every library*Empty, library*Cover*, library*Hint key),
  // not as named keys: a new cover or hint string must not be able to slip a
  // direction past this gate, and a deleted key (libraryDetailEmpty, T7) must
  // not turn the loop into a TypeError.
  const enMsgs = JSON.parse(read("_locales/en/messages.json"));
  const zhMsgs = JSON.parse(read("_locales/zh_CN/messages.json"));
  const directional = Object.keys(enMsgs).filter((key) => /^library\w*(?:Empty|Cover\w*|Hint)$/.test(key));
  check(directional.length >= 7 && directional.includes("libraryVocabCoverHint") && !("libraryDetailEmpty" in enMsgs),
    `_locales: the direction-word gate lost its category (got ${JSON.stringify(directional)}) or libraryDetailEmpty came back`);
  for (const key of directional) {
    check(!/\b(?:left|right)\b/i.test(enMsgs[key].message) && !/[左右]/.test((zhMsgs[key] || {}).message || ""),
      `_locales: ${key} points at a direction -- in the single-pane layout there is nothing to the left or right of anything`);
  }
}
// English capitalisation, one style per level (options critique 6, TH-10 /
// ruling U12 B): section titles (h2.section-title) and disclosure titles
// (a non-help <summary>, or its first span) are Title Case; field labels and
// group subheads (.bl, .bl.subhead) are sentence case. Asked as a category
// over every such element in options.html, so a new heading or label is
// covered the moment it lands. Sentence case keeps acronyms (API, URL, AI)
// and the few proper names below: credential names (API Token / API Key /
// Client Secret / S3 Access Key, PRODUCT.md) and the product names Chrome
// Sync and Google Drive.
{
  const en = JSON.parse(read("_locales/en/messages.json"));
  const msg = (key) => (en[key] || {}).message;
  const optNodes = parseHtmlDoc(optionsHtml).nodes;
  const harvestKeys = (label, pred, getKey = (el) => el.attrs["data-i18n"]) => {
    const keys = optNodes.filter(pred).map(getKey).filter(Boolean);
    check(keys.length > 0, `options.html: capitalisation category "${label}" matched zero elements`);
    return [...new Set(keys)];
  };
  const titleKeys = [
    ...harvestKeys("h2.section-title", (el) => el.tag === "h2" && el.classes.includes("section-title") && el.attrs["data-i18n"]),
    ...harvestKeys("summary[data-i18n]", (el) => el.tag === "summary" && !el.classes.includes("context-help-toggle") && el.attrs["data-i18n"]),
    ...harvestKeys("summary > span[data-i18n]", (el) => el.tag === "summary" && !el.classes.includes("context-help-toggle") && el.children[0]?.tag === "span" && el.children[0]?.attrs["data-i18n"], (el) => el.children[0].attrs["data-i18n"]),
  ];
  const labelKeys = harvestKeys(".bl / .bl.subhead", (el) => (el.tag === "label" || el.tag === "div") && (el.attrs.class === "bl" || el.attrs.class === "bl subhead") && el.attrs["data-i18n"]);
  check(titleKeys.length >= 35 && labelKeys.length >= 60,
    `options.html: the English capitalisation gate stopped finding headings (${titleKeys.length}) or labels (${labelKeys.length})`);
  const SMALL = new Set("a an and as at but by for from in into of on or per the to vs via with".split(" "));
  const PROPER = new Set(["Token", "Key", "Secret", "Access", "Sync", "Drive"]);
  const words = (text) => text.match(/[A-Za-z][A-Za-z.'’]*/g) || [];
  for (const key of titleKeys) {
    const text = msg(key);
    const bad = words(text || "").filter((w, i) => /^[a-z]/.test(w) && !/^[a-z]+\.[a-z]+$/.test(w) && (i === 0 || !SMALL.has(w)));
    check(typeof text === "string" && bad.length === 0,
      `_locales/en: heading ${key} ("${text}") is not Title Case -- section and disclosure titles capitalise every major word (U12): ${bad.join(", ")}`);
  }
  for (const key of labelKeys) {
    const text = msg(key);
    const bad = words(text || "").slice(1).filter((w) => /^[A-Z][a-z]+$/.test(w) && !PROPER.has(w));
    check(typeof text === "string" && bad.length === 0,
      `_locales/en: label ${key} ("${text}") is not sentence case -- field labels and group subheads capitalise only the first word, acronyms and proper names (U12): ${bad.join(", ")}`);
  }
}
// Note editor (2026-08-06): the save button must stay IN LAYOUT while hidden.
// `display: none` is what made the textarea jump narrower on the first
// keystroke; `visibility: hidden` keeps the box, and still drops the button
// from the tab order and the a11y tree so library-vocab.js's
// `noteSave.hidden = true` keeps its exact meaning and needs no change.
// Asserted statically because the render oracle has no display/visibility
// vocabulary, and the defect is precisely a display value.
{
  const saveHiddenRules = parseStyleRules(libraryCss).filter((r) => r.selectors.includes(".vocab-note-save[hidden]"));
  const saveHidden = declarationValueMap(libraryCss, ".vocab-note-save[hidden]");
  check(saveHiddenRules.length > 0 && saveHidden.get("visibility") === "hidden" && saveHidden.get("display") !== "none",
    "library.css: .vocab-note-save[hidden] is back on display:none (or lost visibility:hidden) — revealing the save button then reflows the note row and the textarea jumps under the cursor");
  // .btn's author-origin `display: inline-flex` already outranks the UA
  // `[hidden] { display: none }` rule, so this rule must NOT be nested under
  // html.motion-ready: before that class lands the button would be fully
  // visible rather than merely un-animated.
  check(!/html\.motion-ready\s+\.vocab-note-save\[hidden\]/.test(libraryCss),
    "library.css: the .vocab-note-save[hidden] rule is gated on html.motion-ready — the button renders fully visible until that class is added");
  // The HAND-WRITTEN rule, by exact selector: since stage 4 the generated
  // field recipe also emits a `.vocab-note-input {` rule (colours only), and a
  // first-match regex over the whole file would read that one instead.
  const input = declarationValueMap(stripGeneratedRegions(libraryCss), ".vocab-note-input");
  check(input.get("field-sizing") === "content" && input.has("min-height") && input.has("max-height") && input.get("resize") === "vertical",
    "library.css: .vocab-note-input lost auto-grow (field-sizing: content) or one of its bounds — without the max-height a 500-char note pushes the rest of the detail pane off-screen");
  // v2b (USER RULING 2026-08-06): Save is a commit control, so it lives with
  // the other commit controls at the right end of the pane's closing row --
  // not hanging off the textarea's trailing edge. Asserted on the JS because
  // that is where the placement is decided; the zero-shift half is already
  // guaranteed by the visibility rule above (the box never leaves layout).
  check(/footer\.appendChild\(noteEditor\.save\)/.test(libraryVocabJs) &&
    /\.vocab-detail-footer > \.vocab-note-save \{/.test(libraryCss),
    "library-vocab.js/library.css: the note Save button left the detail pane's closing row");
}
// Comments stripped first, same as the class-level gate above: BOTH of these
// name a selector that the surrounding prose also has every reason to
// mention, and a scan over raw source cannot tell a rule from an explanation
// of why that rule is gone. This is the same failure mode AGENTS.md records
// for contrast-audit's orphan guard, where a comment quoting "info-fg" made
// the guard believe the token was already handled.
{
  const libRules = libraryCss.replace(/\/\*[\s\S]*?\*\//g, "");
  check((libRules.match(/\.lib-tab:focus-visible/g) || []).length === 1,
    "library.css: .lib-tab has more than one :focus-visible rule again — the later same-specificity one silently wins `outline` while the earlier still supplies `box-shadow`");
}
// ---- Stage 4 Task 6 (spec 2026-09-30-ui-fields-stage4-design §2.1 / §3.2 /
// §5.1): popup's value boxes are one fill-only field family. Colour comes
// ONLY from the FIELD_TARGETS.pp registry (composers/ui-components.mjs ->
// @generated:ui-components); the hand-written region keeps geometry, the
// focus ring and `outline: none`. Everything below reads the registry the
// composer actually consumes and popup.html's real DOM -- no hand list of
// selectors or ids (AGENTS.md, 测试与夹具). This replaces the regex pins that
// used to name each popup focus rule and its html[data-theme] twin (both
// gone: the base rules moved into the generated region and the twins were
// deleted in the same commit).
//
// popup.html as a tree: tag, content attributes (exactly as written -- no
// defaults: an <input> without `type` has no type attribute, and
// `[type="text"]` does not match it, just as in the browser), class list,
// parent, and its element children in document order (`children`, which the
// sibling combinators read). popup.html has no inline <script> / <style> body
// (CSP), so a tag scan is exact here. The synthetic root (every top-level
// node's `parent`) carries what the static markup names anywhere -- every
// class (`staticClasses`), attribute name (`staticAttrs`) and id
// (`staticIds`) -- which scanScopeOf hands to selectorReaches so
// nodeMatchesCompound can tell a runtime state (.ac-open, toggled by
// popup-tags.js; html[data-section], set by popup-theme-early.js; neither in
// the markup) from a static one the node simply lacks.
function htmlNodes(html) {
  return parseHtmlDoc(html, { fresh: true }).nodes;
}
// The scan-mode scope of a tree (what its static markup names), for
// selectorReaches' third argument; without one, matching is strict.
function scanScopeOf(nodes) {
  let root = nodes[0];
  while (root?.parent) root = root.parent;
  return root?.staticClasses ? { classes: root.staticClasses, attrs: root.staticAttrs, ids: root.staticIds } : null;
}
// One attribute selector's text between the brackets -> { name, op, value,
// flag }. Selectors Level 4 attribute matching in full: presence, `=`, `~=`,
// `|=`, `^=`, `$=`, `*=`, and the ` i` / ` s` case flags. Anything else (a
// namespace prefix, an unknown operator) THROWS: a matcher that silently
// dropped a condition it could not read would widen the selector and call
// covered what the browser does not paint.
function parseAttributeSelector(inner) {
  const m = /^\s*([A-Za-z_][\w-]*)\s*(?:([~|^$*]?=)\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^\s"'\]]+))\s*(?:([iIsS])\s*)?)?$/.exec(inner);
  if (!m) throw new TypeError(`ui-contract-tests.mjs: unsupported attribute selector [${inner}] (the structural matcher refuses to drop a condition it cannot read)`);
  const raw = m[3] ?? m[4] ?? m[5];
  return {
    name: m[1].toLowerCase(),
    op: m[2] ?? null,
    value: raw === undefined ? null : raw.replace(/\\(.)/g, "$1"),
    flag: m[6] ? m[6].toLowerCase() : null,
  };
}
// HTML attributes whose VALUES match ASCII case-insensitively under a plain
// attribute selector in an HTML document (HTML Living Standard, "case-
// sensitivity of selectors"); an explicit ` s` / ` i` flag overrides.
const HTML_CASE_INSENSITIVE_ATTRS = new Set(["accept", "accept-charset", "align", "alink", "axis", "bgcolor", "charset", "checked", "clear", "codetype", "color", "compact", "declare", "defer", "dir", "direction", "disabled", "enctype", "face", "frame", "hreflang", "http-equiv", "lang", "language", "link", "media", "method", "multiple", "nohref", "noresize", "noshade", "nowrap", "readonly", "rel", "rev", "rules", "scope", "scrolling", "selected", "shape", "target", "text", "type", "valign", "valuetype", "vlink"]);
function attributeMatches(have, a) {
  if (have === undefined) return false;
  if (a.op === null) return true;
  const ci = a.flag ? a.flag === "i" : HTML_CASE_INSENSITIVE_ATTRS.has(a.name);
  const h = ci ? have.toLowerCase() : have, v = ci ? a.value.toLowerCase() : a.value;
  switch (a.op) {
    case "=": return h === v;
    case "~=": return v !== "" && !/\s/.test(v) && h.split(/\s+/).includes(v);
    case "|=": return h === v || h.startsWith(`${v}-`);
    case "^=": return v !== "" && h.startsWith(v);
    case "$=": return v !== "" && h.endsWith(v);
    case "*=": return v !== "" && h.includes(v);
    default: throw new TypeError(`ui-contract-tests.mjs: unsupported attribute operator ${a.op}`);
  }
}
// One compound's structural conditions (tag, #id, .class, attribute
// selectors); pseudo-classes and their arguments (:hover, :where(), :not(),
// ...) are dropped -- the question is which ELEMENT a rule can reach, not in
// which state. A pseudo-element is reported so callers can tell a
// ::placeholder rule from a rule on the box itself.
function structuralCompound(text) {
  let own = "", pseudoElement = null;
  const attrs = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "[") { const j = closeOfBracket(text, i); attrs.push(parseAttributeSelector(text.slice(i + 1, j))); i = j; continue; }
    if (text[i] === ":") {
      let j = i + 1;
      const element = text[j] === ":";
      if (element) j += 1;
      const start = j;
      while (j < text.length && /[\w-]/.test(text[j])) j += 1;
      if (element) pseudoElement = text.slice(start, j).toLowerCase();
      if (text[j] === "(") j = closeOfBracket(text, j) + 1;
      i = j - 1;
      continue;
    }
    own += text[i];
  }
  return {
    tag: ((/^([a-zA-Z][\w-]*)/.exec(own) || [])[1] || "").toLowerCase() || null,
    ids: [...own.matchAll(/#([\w-]+)/g)].map((m) => m[1]),
    classes: [...own.matchAll(/\.([\w-]+)/g)].map((m) => m[1]),
    attrs,
    pseudoElement,
  };
}
// Complex selector -> compounds, each with the combinator BEFORE it (null on
// the first). `themed` reports a leading html[data-theme...] compound (the
// preset layer's prefix) for messages only: it is matched like any other
// compound -- a runtime attribute in scan mode, unmatched in strict mode.
function structuralParts(sel) {
  const parts = [];
  let buf = "", pending = null;
  const flush = () => { if (buf) { parts.push({ c: structuralCompound(buf), comb: pending }); buf = ""; } };
  for (let i = 0; i < sel.length; i += 1) {
    const ch = sel[i];
    if (ch === "(" || ch === "[") { const j = closeOfBracket(sel, i); buf += sel.slice(i, j + 1); i = j; continue; }
    if (ch === " ") { if (buf) { flush(); pending = " "; } continue; }
    if (ch === ">" || ch === "+" || ch === "~") { flush(); pending = ch; continue; }
    buf += ch;
  }
  flush();
  if (parts.length) parts[0] = { ...parts[0], comb: null };
  const themed = parts.length > 0 && parts[0].c.tag === "html" && parts[0].c.attrs.some((a) => a.name === "data-theme");
  return { parts, themed };
}
// Attributes a script sets by design: ARIA states and properties, data-*
// and the HTML boolean states. Their VALUE in the static markup says nothing
// about the value at run time (popup.html ships aria-busy="true" on the
// suggestion area and popup-tags.js flips it; library.html ships
// #vocab-detail hidden).
const RUNTIME_STATE_ATTR = /^(?:aria-[\w-]+|data-[\w-]+|hidden|disabled|open|inert|checked|selected|readonly)$/;
// Tag and ids are exact, attribute selectors follow Selectors 4 against the
// node's CONTENT attributes only (attributeMatches; no implied defaults, so
// `input[type="text"]` never reaches an untyped <input>). Without a scope
// (null) that is all: strict mode, the one the coverage count runs on --
// only what the static markup proves.
// Scan mode (a scanScopeOf scope; every hand-rule scan) asks what the
// BROWSER can reach, so runtime state counts:
//   - a class the node lacks fails the match when the static markup names it
//     somewhere; one it never names is a RUNTIME state class (.ac-open,
//     .dragging) that script may put on this very node, so it is allowed --
//     except on the SUBJECT, which must still be anchored by something the
//     node really carries (a `.tag-item` rule, a runtime-only class, would
//     otherwise reach every box);
//   - an attribute condition on a compound OTHER than the subject is
//     satisfiable when the static markup never carries that attribute name
//     (html[data-section] / :root[data-theme], set by popup-theme-early.js)
//     or when it is a RUNTIME_STATE_ATTR (whatever value the markup ships).
//     The subject's own attributes stay exact ([type="text"] must still tell
//     a text box from a checkbox).
function nodeMatchesCompound(node, c, scope = null, subject = false) {
  if (c.tag && node.tag !== c.tag) return false;
  if (c.ids.some((id) => node.attrs.id !== id)) return false;
  let anchored = !!c.tag || c.ids.length > 0 || c.attrs.length > 0;
  for (const cls of c.classes) {
    if (node.classes.includes(cls)) anchored = true;
    else if (!scope || scope.classes.has(cls)) return false;
  }
  if (subject && scope && c.classes.length && !anchored) return false;
  return c.attrs.every((a) => attributeMatches(node.attrs[a.name], a) ||
    (!!scope && !subject && (!scope.attrs.has(a.name) || RUNTIME_STATE_ATTR.test(a.name))));
}
// Could a compound in a sibling position be an element a script inserts
// (popup-tags.js puts the .tag-item chips into .tags-input-wrap)? Yes unless
// it names something only the static markup has: an id the markup carries,
// a class the markup names, an attribute name the markup carries that is not
// a runtime state. A bare tag, a runtime class or attribute proves nothing.
function mayBeInserted(c, scope) {
  return !c.ids.some((id) => scope.ids.has(id)) && !c.classes.some((cls) => scope.classes.has(cls)) &&
    c.attrs.every((a) => !scope.attrs.has(a.name) || RUNTIME_STATE_ATTR.test(a.name));
}
// Does `sel` reach `node`? Strict mode (no scope) keeps the pre-final-wave
// answer for the sibling combinators: `+` / `~` reach nothing -- a coverage
// claim through a sibling the static markup may not keep proves nothing.
// Scan mode models them in document order (node.parent.children): `+` the
// immediately preceding element sibling, `~` any preceding one -- and, fail-
// closed, also a sibling a script may insert (mayBeInserted), or ANY sibling
// when the node itself is a runtime box whose place is unknown (`unplaced`,
// library's grafted boxes). Such a virtual sibling shares the node's parent,
// so the compounds left of it still resolve against the real tree.
function selectorReaches(sel, node, scope = null) {
  const { parts } = structuralParts(sel);
  if (!parts.length) return false;
  if (!scope && parts.some((p) => p.comb === "+" || p.comb === "~")) return false;
  const inTree = (n) => !!n?.parent; // the synthetic root is no element
  const from = (n, i) => nodeMatchesCompound(n, parts[i].c, scope, i === parts.length - 1) && leftOf(n, i);
  // Compound i is matched by n (a virtual sibling: { parent, virtual: true });
  // do the compounds before it resolve?
  const leftOf = (n, i) => {
    if (i === 0) return true;
    const comb = parts[i].comb;
    if (comb === ">") return inTree(n.parent) && from(n.parent, i - 1);
    if (comb === " ") {
      for (let p = n.parent; inTree(p); p = p.parent) if (from(p, i - 1)) return true;
      return false;
    }
    if (!n.virtual && !n.unplaced && n.parent?.children) {
      const siblings = n.parent.children, at = siblings.indexOf(n);
      const before = comb === "+" ? siblings.slice(Math.max(0, at - 1), Math.max(0, at)) : siblings.slice(0, Math.max(0, at));
      if (before.some((p) => from(p, i - 1))) return true;
    }
    return !!n.parent && (n.virtual || n.unplaced || mayBeInserted(parts[i - 1].c, scope)) && leftOf({ parent: n.parent, virtual: true }, i - 1);
  };
  return from(node, parts.length - 1);
}
// A selector with every pseudo-class removed, whitespace normalized: the
// structural "which box" part the same-box check compares across states.
function structuralText(sel) {
  let out = "";
  for (let i = 0; i < sel.length; i += 1) {
    if (sel[i] === "[") { const j = closeOfBracket(sel, i); out += sel.slice(i, j + 1); i = j; continue; }
    if (sel[i] === ":") {
      let j = i + 1;
      if (sel[j] === ":") j += 1;
      while (j < sel.length && /[\w-]/.test(sel[j])) j += 1;
      if (sel[j] === "(") j = closeOfBracket(sel, j) + 1;
      i = j - 1;
      continue;
    }
    out += sel[i];
  }
  return out.replace(/\s*>\s*/g, " > ").replace(/\s+/g, " ").trim();
}
const selectorListOf = (text) => (text ? splitSelectorList(text) : []);
// Coverage of an html tree by one surface's FIELD_TARGETS entries: every
// text-entry control (a textarea, or an <input> whose type -- absent means
// text -- is a text-entry type) must be reached by exactly one entry, either
// as that entry's box (rest) or as the passenger of a shell some ancestor of
// it is the box of. Matching is strict (selectorReaches without runtime
// classes): the registry's own selectors name static structure. Library
// (Task 7) runs the same function over library.html plus its grafted
// runtime boxes.
function valueBoxCoverage(nodes, targets) {
  const entries = nodes.filter((n) => n.tag === "textarea" || (n.tag === "input" && TEXT_ENTRY_TYPES.has((n.attrs.type || "text").toLowerCase())));
  const restHits = (node) => targets.filter((t) => selectorListOf(t.rest).some((sel) => selectorReaches(sel, node)));
  const passengerHits = (node) => targets.filter((t) => selectorListOf(t.passenger).some((sel) => selectorReaches(sel, node)));
  const boxes = new Set(), passengers = new Set(), uncovered = [];
  for (const node of entries) {
    const asBox = restHits(node), asPassenger = passengerHits(node);
    const label = `#${node.attrs.id || "?"}`;
    if (asBox.length === 1 && asPassenger.length === 0) boxes.add(node);
    else if (asBox.length === 0 && asPassenger.length === 1) {
      let host = null;
      for (let p = node.parent; p?.parent && !host; p = p.parent) if (restHits(p).includes(asPassenger[0])) host = p;
      if (host) { passengers.add(node); boxes.add(host); }
      else uncovered.push(`${label}: passenger of ${asPassenger[0].id}, but no ancestor is that entry's box`);
    } else uncovered.push(`${label}: rest of [${asBox.map((t) => t.id).join(", ")}], passenger of [${asPassenger.map((t) => t.id).join(", ")}]`);
  }
  const dead = targets.filter((t) => !nodes.some((n) => restHits(n).includes(t)));
  return { entries: entries.length, boxes, passengers, uncovered, dead };
}
// The state grammar of one FIELD_TARGETS box (R1 / T6-g, every surface): the
// focus selector carries exactly ONE focus trigger -- `:focus`,
// `:focus-visible`, `:focus-within` or a `:has(...)` whose argument holds
// one of those (library's group unit: `:has(> input[type="text"]:focus)`) --
// on some compound (the box itself, or the shell that carries the box's
// state: popup's .secret-field); the hover selector carries `:hover` on
// that same compound and a `:not(...)` whose argument list contains that
// exact trigger (text-equal after whitespace normalisation -- `:focus` does
// not excuse `:focus-visible`), and excludes the disabled state with
// `:disabled` in a `:not(...)` on that compound or on the subject, or with
// `:has(... :disabled)` there (the group unit's `:has(> input:disabled)`).
// `:not()` / `:hover` count at the compound's top level or inside a
// `:where()` / `:is()` of it (the exclusions live in :where() by R1).
// Bracket-aware throughout (closeOfBracket); no text `includes`.
function compoundTexts(sel) {
  const out = [];
  let cur = "";
  for (let i = 0; i < sel.length; i += 1) {
    const ch = sel[i];
    if (ch === "(" || ch === "[") { const j = closeOfBracket(sel, i); cur += sel.slice(i, j + 1); i = j; continue; }
    if (ch === " " || ch === ">" || ch === "+" || ch === "~") { if (cur) out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}
// Pseudo-class tokens of one compound: [{ name, arg (text inside the
// parentheses, or null), text }], top level only.
function pseudoClassTokens(compound) {
  const out = [];
  for (let i = 0; i < compound.length; i += 1) {
    if (compound[i] === "[") { i = closeOfBracket(compound, i); continue; }
    if (compound[i] !== ":") continue;
    if (compound[i + 1] === ":") { i += 1; continue; } // pseudo-element: not a state
    let j = i + 1;
    while (j < compound.length && /[\w-]/.test(compound[j])) j += 1;
    const name = compound.slice(i + 1, j).toLowerCase();
    let arg = null;
    if (compound[j] === "(") { const close = closeOfBracket(compound, j); arg = compound.slice(j + 1, close); j = close + 1; }
    out.push({ name, arg, text: compound.slice(i, j) });
    i = j - 1;
  }
  return out;
}
// The compound's state tokens with :where() / :is() arguments flattened in
// (each argument read as a compound of its own).
function stateTokens(compound) {
  return pseudoClassTokens(compound).flatMap((t) => ((t.name === "where" || t.name === "is") && t.arg !== null
    ? splitSelectorList(t.arg).flatMap((a) => (compoundTexts(a).length === 1 ? stateTokens(a) : []))
    : [t]));
}
const normSel = (text) => text.replace(/\s*([>+~])\s*/g, " $1 ").replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").trim();
const FOCUS_TRIGGER_RE = /:focus(?:-visible|-within)?(?![\w-])/;
function focusTriggerOf(focusSel) {
  const found = [];
  compoundTexts(focusSel).forEach((compound, index) => {
    for (const t of stateTokens(compound)) {
      if (["focus", "focus-visible", "focus-within"].includes(t.name) && t.arg === null) found.push({ index, text: t.text });
      else if (t.name === "has" && t.arg !== null && FOCUS_TRIGGER_RE.test(t.arg)) found.push({ index, text: normSel(t.text) });
    }
  });
  return found.length === 1 ? found[0] : { index: -1, text: null, found: found.map((f) => f.text) };
}
// A `:has(... :disabled)` :not() argument (normalised text): the busy-state
// exclusion of a SHELL, whose own :disabled never matches (a <span> or <div>
// is not a form control) -- the disabled one is the control inside it.
function hasDisabledArgument(a) {
  const [t] = pseudoClassTokens(a);
  if (!t || t.name !== "has" || t.arg === null || t.text !== a) return false;
  const inner = compoundTexts(t.arg);
  return stateTokens(inner[inner.length - 1] ?? "").some((x) => x.name === "disabled" && x.arg === null);
}
// Every :not() argument of a selector, on any compound (top level or inside
// :where() / :is()), whitespace-normalised.
const notArgumentsOf = (sel) => compoundTexts(sel).flatMap((c) => stateTokens(c))
  .filter((t) => t.name === "not" && t.arg !== null).flatMap((t) => splitSelectorList(t.arg).map(normSel));
// Problems with one (rest, hover, focus) box, [] when it is sound.
function fieldLadderProblems(rest, hover, focus) {
  const problems = [];
  if (!rest || !hover || !focus) return ["rest / hover / focus are not parallel"];
  const [sr, sh, sf] = [rest, hover, focus].map(selectorSpecificity);
  if (!(cmpSpecificity(sr, sh) < 0 && cmpSpecificity(sh, sf) < 0)) problems.push(`specificity must climb rest < hover < focus -- got ${sr.join(",")} / ${sh.join(",")} / ${sf.join(",")}`);
  if (!(structuralText(hover) === structuralText(rest) && structuralText(focus) === structuralText(rest))) {
    problems.push(`hover / focus must name the same box as rest (\`${structuralText(hover)}\` / \`${structuralText(focus)}\` vs \`${structuralText(rest)}\`)`);
    return problems;
  }
  const trigger = focusTriggerOf(focus);
  if (trigger.index < 0) {
    problems.push(`the focus selector must carry exactly one focus trigger (:focus / :focus-visible / :focus-within / :has(...:focus...)) -- found ${JSON.stringify(trigger.found)}`);
    return problems;
  }
  const H = compoundTexts(hover);
  const on = stateTokens(H[trigger.index] ?? "");
  const subject = stateTokens(H[H.length - 1] ?? "");
  const notArgs = (tokens) => tokens.filter((t) => t.name === "not" && t.arg !== null).flatMap((t) => splitSelectorList(t.arg).map(normSel));
  if (!on.some((t) => t.name === "hover" && t.arg === null)) problems.push(`the hover selector must carry :hover on the compound that holds the focus trigger (\`${H[trigger.index] ?? ""}\`)`);
  if (!notArgs(on).includes(trigger.text)) problems.push(`the hover selector must exclude the exact focus trigger \`${trigger.text}\` with :not(...) on that compound -- got :not() arguments ${JSON.stringify(notArgs(on))}`);
  const disabledArg = (a) => a === ":disabled" || hasDisabledArgument(a);
  if (![...notArgs(on), ...notArgs(subject)].some(disabledArg)) problems.push("the hover selector must exclude the disabled state (:not(:disabled), or :not(:has(> input:disabled)) on a shell) on that compound or the subject");
  return problems;
}
// The hand ring of a registry entry (rule 4 below) and its forced-colours
// outline (rule 10) sit on the entry's own focus selectors: :focus becomes
// :focus-visible for the :focus-triggered boxes (a text field matches both on
// any focus), the :focus-within shells keep theirs.
const fieldRingSelectors = (t) => selectorListOf(t.focus).map((sel) => sel.replace(/:focus(?=:not\(:disabled\))/g, ":focus-visible"));

// ---- Stage 4 shared value-box gates (Task 7 fix round 1). Each gate below
// used to be written out once per surface; one implementation now, called
// from the options / popup / library blocks with that surface's own
// registry, box model and discriminating cases (the precedent is
// valueBoxShapeOffenders / valueBoxUrlColourOffenders and the ladder gate).
//
// (a) The generated half of FIELD_TARGETS[ns]: every role of every entry
//     emitted with exactly the declarations the binding contract names
//     (spec §4). Returns one message per wrong selector; `checked` counts the
//     selectors read.
const FIELD_TARGET_EMITS = Object.freeze({
  rest: [["background-color", "field-bg"], ["border-color", "field-border"], ["color", "field-fg"]],
  hover: [["background-color", "field-bg-hover"], ["border-color", "field-border-hover"]],
  focus: [["background-color", "field-bg-focus"], ["border-color", "field-border-focus"]],
  placeholder: [["color", "field-placeholder"]],
  passenger: [["color", "field-fg"]],
  chevron: [["background-image", "field-chevron"]],
});
function fieldTargetEmissionProblems(ns, targets, genCss, file) {
  const problems = [];
  let checked = 0;
  for (const t of targets) {
    for (const [key, want] of Object.entries(FIELD_TARGET_EMITS)) {
      for (const sel of selectorListOf(t[key])) {
        checked += 1;
        const got = declarationValueMap(genCss, sel);
        const wrong = want.filter(([prop, role]) => got.get(prop) !== `var(--${ns}-${role})`);
        if (wrong.length) {
          problems.push(`${file}: the generated FIELD_TARGETS.${ns} ${t.id}.${key} rule for \`${sel}\` does not paint ${wrong.map(([pr, r]) => `${pr}: var(--${ns}-${r})`).join(", ")} (got ${JSON.stringify(Object.fromEntries(got))}) -- run node docs/theme-surface/tools/sync-all.mjs`);
        }
      }
    }
  }
  return { problems, checked };
}
// (b) The hand half keeps each box's ring (§7.3 `bordered`: the core is the
//     generated focus border, the glow is hand-written) on the entry's own
//     ring selectors (fieldRingSelectors), so ring and frame cannot fire in
//     different states. Returns { missing: [{ id, sels }], checked }.
function fieldRingMissing(ns, targets, handCss) {
  const missing = [];
  let checked = 0;
  for (const t of targets) {
    const sels = fieldRingSelectors(t);
    checked += sels.length;
    const off = sels.filter((sel) => declarationValueMap(handCss, sel).get("box-shadow") !== `var(--${ns}-focus-ring)`);
    if (off.length) missing.push({ id: t.id, sels: off });
  }
  return { missing, checked };
}
// (c) Forced colours (spec §6 item 10, ruling R5): the outlines that restore
//     a value box's focus edge under @media (forced-colors: active), and the
//     outline suppressors that out-rank one of them on the same box.
//     `targetsOf(sel)` maps a selector to what it reaches -- tree nodes on
//     popup / library, value-box kinds on options -- and two selectors meet
//     when they share a target. `outlineSelector` narrows which selectors of
//     an outline rule count (options: :focus-visible only); `requireOffset`
//     demands a declared non-negative outline-offset (popup / library).
//     A suppressor is any outline-removing rule outside `forced-colors: none`
//     that can apply WHILE the outline does (suppressorExcludedBy decides,
//     per outline): a :focus rule, and also a :hover rule (the pointer can
//     rest on a box the keyboard focuses -- spec §2.1, plan review focus 2)
//     or a stateless one. It out-ranks an outline the way the cascade does:
//     !important over a normal declaration outright; otherwise (both or
//     neither important) strictly higher specificity, or equal and later in
//     the file.
//     `required` = [{ label, sel } | { label, target }]: an outline must exist
//     on that exact selector / reach that target. Returns { outlines,
//     missing, outranked }.
const OUTLINE_OFF = Object.freeze({ outline: /^(?:none|0(?:px)?)$/i, "outline-style": /^none$/i, "outline-width": /^0(?:px)?$/ });
// Per compound (subject last): the :not() arguments written on it and its
// positive state pseudo-classes, read at its top level and inside a
// SINGLE-argument :where() / :is() only -- a multi-argument one is an OR, so
// no exclusion is credited from it (the ladder gate's stateTokens flattens
// both; this reader must not).
function compoundStates(sel) {
  return compoundTexts(sel).map((compound) => {
    const nots = [], states = [];
    const walk = (c) => {
      for (const t of pseudoClassTokens(c)) {
        if (t.name === "not" && t.arg !== null) nots.push(...splitSelectorList(t.arg).map(normSel));
        else if ((t.name === "where" || t.name === "is") && t.arg !== null) {
          const args = splitSelectorList(t.arg);
          if (args.length === 1 && compoundTexts(args[0]).length === 1) walk(args[0]);
        } else if (t.arg === null) states.push(t.name);
      }
    };
    walk(compound);
    return { nots, states, attrs: structuralCompound(compound).attrs };
  });
}
// Does the suppressor selector `supSel` provably NOT apply while the outline
// `outlineSel` does? Both reach the same box (the caller pairs them on a
// shared target), so their SUBJECT compounds name the same element. A
// compound left of the subject names an ANCESTOR of the box exactly when the
// combinator right after it is a descendant or child one (final fix wave).
// Read right to left, every element the selector names is the box, an
// ancestor of it, or a preceding sibling of one of those: a ` ` / `>` step
// goes up to an ancestor of the element on its right, and an ancestor of any
// of those contains the box; a `+` / `~` step goes to a preceding sibling,
// which contains nothing of the element beside it. So
// `.row:not(:focus-within) > .label + .field > textarea` names the .row that
// holds the field, while `.fg label:not(:focus-within) ~ textarea` names a
// label beside the textarea, which never contains its focus. Task 7 fix
// round 2: an exclusion only counts for the state the outline actually
// depends on, on the element that holds it -- read from the outline's own
// focus trigger (focusTriggerOf):
//   - trigger :focus / :focus-visible on the outline's subject: the box
//     itself holds focus, so on the suppressor's subject :not(:focus),
//     :not(:focus-within) and (for a :focus-visible trigger)
//     :not(:focus-visible) exclude it;
//   - trigger :focus-within / :has(...) on the outline's subject (a shell --
//     .tags-input-wrap, .vocab-group-unit -- that never takes focus itself):
//     only :not(:focus-within) or the very same :not(:has(...)) on the
//     subject excludes it; :not(:focus) / :not(:focus-visible) there exclude
//     nothing;
//   - a trigger on an ANCESTOR of the outline's subject (popup's
//     .secret-field:focus-within > input): the box may not hold focus at all
//     (the eye can), so nothing on the subject excludes it;
//   - on an ancestor compound of the suppressor only :not(:focus-within)
//     excludes (every ancestor of the box contains the focused element; none
//     of them is focused itself, so :not(:focus) / :not(:focus-visible) there
//     exclude nothing); on a sibling compound nothing does;
//   - a subject that is :disabled / [disabled] never co-applies (a disabled
//     control cannot take focus; a shell never matches :disabled at all).
// Anything else can apply while the outline does: focus rules, hover rules
// (the pointer can rest on a keyboard-focused box), stateless rules.
function suppressorExcludedBy(supSel, outlineSel) {
  const sup = compoundStates(supSel);
  const subject = sup[sup.length - 1];
  if (!subject) return false;
  if (subject.states.includes("disabled") || subject.attrs.some((a) => a.name === "disabled")) return true;
  const combs = structuralParts(supSel).parts.map((p) => p.comb);
  if (combs.length !== sup.length) throw new TypeError(`ui-contract-tests.mjs: suppressorExcludedBy could not align the compounds of \`${supSel}\` with their combinators`);
  if (sup.slice(0, -1).some((c, k) => (combs[k + 1] === " " || combs[k + 1] === ">") && c.nots.includes(":focus-within"))) return true;
  const trigger = focusTriggerOf(outlineSel);
  if (trigger.index < 0 || trigger.index !== compoundTexts(outlineSel).length - 1) return false;
  const excluding = new Set([":focus-within"]);
  if (trigger.text === ":focus" || trigger.text === ":focus-visible") {
    excluding.add(":focus");
    if (trigger.text === ":focus-visible") excluding.add(":focus-visible");
  } else if (trigger.text.startsWith(":has(")) excluding.add(trigger.text);
  return subject.nots.some((a) => excluding.has(a));
}
function forcedOutlineReport(text, { targetsOf, required, outlineSelector = () => true, requireOffset = true }) {
  const rules = parseStyleRules(text);
  const outlines = [];
  for (const r of rules.filter(inForcedColors)) {
    const decls = parseDeclarations(r.body);
    const outline = decls.find((d) => d.property === "outline" && /^1px solid Highlight$/i.test(d.value.trim()));
    if (!outline) continue;
    if (requireOffset) {
      const offset = decls.find((d) => d.property === "outline-offset");
      if (!offset || !(parseFloat(offset.value) >= 0)) continue;
    }
    for (const sel of r.selectors.filter(outlineSelector)) {
      outlines.push({ sel, targets: new Set(targetsOf(sel)), spec: selectorSpecificity(sel), order: r.sourceOrder, important: outline.important });
    }
  }
  const missing = required.filter((q) => !outlines.some((o) => ("sel" in q ? o.sel === q.sel : o.targets.has(q.target)))).map((q) => q.label);
  const outranked = [];
  for (const r of rules.filter((x) => !x.context.some((c) => FORCED_NONE_RE.test(c)))) {
    const off = parseDeclarations(r.body).filter((d) => Object.hasOwn(OUTLINE_OFF, d.property) && OUTLINE_OFF[d.property].test(d.value.trim()));
    if (!off.length) continue;
    const important = off.some((d) => d.important);
    for (const sel of r.selectors) {
      const targets = targetsOf(sel);
      if (!targets.length) continue;
      for (const f of outlines) {
        if (!targets.some((t) => f.targets.has(t)) || suppressorExcludedBy(sel, f.sel)) continue;
        if (f.important && !important) continue;
        const c = cmpSpecificity(selectorSpecificity(sel), f.spec);
        if ((important && !f.important) || c > 0 || (c === 0 && r.sourceOrder > f.order)) outranked.push(`${sel} (line ${r.lineNum}) over ${f.sel}`);
      }
    }
  }
  return { outlines, missing, outranked };
}
// Follow the shadow-only focus recipe, including controls built after load.
// Give runtime buttons their real hosts so theme and ancestor overrides count.
function buttonForcedReport(sheet, html, mounts, required) {
  const nodes = htmlNodes(html);
  const scope = scanScopeOf(nodes);
  for (const [host, fragment] of mounts) {
    const parent = nodes.find(n => n.attrs.id === host || n.tag === host);
    if (!parent) throw new Error("Missing runtime button host: " + host);
    for (const n of htmlNodes(fragment)) {
      if (n.parent.tag === "#root") n.parent = parent;
      n.unplaced = true;
      nodes.push(n);
      for (const cls of n.classes) scope.classes.add(cls);
    }
  }
  const selectors = new Set(required);
  for (const r of parseStyleRules(sheet)) {
    if (inForcedColors(r) || !r.selectors.some(s => s.includes(":focus-visible"))) continue;
    const decls = parseDeclarations(r.body);
    if (!decls.some(d => Object.hasOwn(OUTLINE_OFF, d.property) && OUTLINE_OFF[d.property].test(d.value.trim())) ||
        !decls.some(d => d.property === "box-shadow" && d.value.includes("-focus-ring"))) continue;
    for (const sel of r.selectors) {
      if (sel.includes(":focus-visible") && !acceptsFieldFocusCore(sel)) selectors.add(sel);
    }
  }
  const buttons = nodes.filter(n => n.tag === "button" || n.tag === "a" || n.classes.includes("btn"));
  const targetsOf = sel => buttons.filter(n => selectorReaches(sel, n, scope));
  const report = forcedOutlineReport(sheet, {
    required: [...selectors].map(sel => ({ sel, label: sel })),
    targetsOf, outlineSelector: sel => selectors.has(sel),
  });
  for (const sel of selectors) if (!targetsOf(sel).length) report.missing.push("no target for " + sel);
  return report;
}
for (const [name, html, sheet, mounts] of [
  ["popup", popupHtml, popupCss, [
    ["body", '<div id="jina-md-history-pop"><button class="pp-rh-clear"></button><button class="pp-rh-open"></button><button class="pp-rh-remove"></button></div>'],
    ["offline-queue-list", '<div class="offline-queue-item"><div class="actions"><button class="offline-queue-retry"></button></div></div>'],
  ]],
  ["options", optionsHtml, optionsCss, [
    ["options-search-results", '<button class="options-search-result"></button>'],
    ["connection-health", '<button class="connection-health-row"></button>'],
    ["wayback-log", '<button class="wayback-perm-help"></button>'],
  ]],
  ["library", libraryHtml, libraryCss, [
    ["vocab-ref-result", '<button class="xp-dict-connect"></button><a class="xp-dict-connect"></a>'],
    ["vocab-detail", '<button class="btn btn-sm vocab-detail-status"></button>'],
  ]],
]) {
  const { missing, outranked } = buttonForcedReport(sheet, html, mounts,
    name === "popup" ? [".btn:focus-visible", ".qbtn:focus-visible"] : [".btn:focus-visible"]);
  check(!missing.length && !outranked.length, name + " forced-colour button focus: " + [...missing, ...outranked].join(", "));
}
{
  const report = buttonForcedReport(`
    .dynamic:focus-visible { outline: none; box-shadow: var(--pp-focus-ring); }
    @media (forced-colors: active) { .qbtn:focus-visible { outline: 1px solid Highlight; outline-offset: 2px; } }
    html[data-theme] .qbtn:focus-visible { outline: none; }
  `, '<html><body><button class="qbtn"></button></body></html>',
  [["body", '<button class="dynamic"></button>']], [".qbtn:focus-visible"]);
  check(report.missing.join() === ".dynamic:focus-visible" && report.outranked.length === 1,
    "button focus catches an unprotected runtime control and a theme overriding a static control");
}
// (d) F10 (spec §2.2 / §2.3): a small button's ghost chip inside a value box
//     must stay a visible plane (>= FILL_SEPARATE_MIN, imported from the
//     deriver) against the fill the box ACTUALLY paints beneath it, on every
//     block -- the 14 generated html[data-theme] blocks over the default
//     (the column-0 :root blocks, hand then generated, in file order).
//     `states` = [{ name, chip, fill, pct }]: the chip's `background` value
//     (must be color-mix(in srgb, var(--<ns>-field-fg) <pct>, var(--<ns>-*)))
//     and the box's fill value in that state (a single var(--<ns>-*)); the
//     chip must mix over exactly that fill. color-mix(in srgb, A p%, B) is a
//     per-channel linear sRGB mix quantised to 8 bits at paint, so each
//     channel is Math.round(A*p + B*(1-p)). Returns { failures, measured,
//     lowest, ratios, blocks }; the caller pins the expected measured count.
const THEME_SURFACE_BY_NS = { pp: "popup", opt: "options", lib: "library" };
function fieldThemeBlocks(css, ns) {
  const region = surfaceRegion(css, THEME_SURFACE_BY_NS[ns]);
  const rootVars = {};
  for (const r of parseStyleRules(css)) {
    if (r.context.length !== 0 || !r.selectors.includes(":root")) continue;
    for (const d of parseDeclarations(r.body)) if (d.property.startsWith(`--${ns}-`)) rootVars[d.property] = d.value;
  }
  const blocks = [[":root", rootVars]];
  for (const r of parseStyleRules(region)) {
    if (r.context.length !== 0 || r.selectors.length !== 1) continue;
    const m = /^html\[data-theme="([a-z0-9-]+)"\]$/.exec(r.selectors[0]);
    if (!m) continue;
    const vars = { ...rootVars };
    for (const d of parseDeclarations(r.body)) if (d.property.startsWith(`--${ns}-`)) vars[d.property] = d.value;
    blocks.push([m[1], vars]);
  }
  return blocks;
}
function chipOverFillAcrossBlocks(css, ns, states, { file, what }) {
  const failures = [];
  const MIX_RE = new RegExp(`^color-mix\\(\\s*in srgb\\s*,\\s*var\\((--${ns}-[a-z0-9-]+)\\)\\s+(\\d+(?:\\.\\d+)?)%\\s*,\\s*var\\((--${ns}-[a-z0-9-]+)\\)\\s*\\)$`);
  const VAR_RE = new RegExp(`^var\\((--${ns}-[a-z0-9-]+)\\)$`);
  const parsed = [];
  for (const s of states) {
    const m = MIX_RE.exec((s.chip ?? "").trim()), f = VAR_RE.exec((s.fill ?? "").trim());
    if (!m || !f) {
      failures.push(`${file}: ${s.name}: ${what} (${JSON.stringify(s.chip)}) must be color-mix(in srgb, var(--${ns}-*) N%, var(--${ns}-*)) and the fill beneath it (${JSON.stringify(s.fill)}) a single var(--${ns}-*) -- anything else and this gate cannot compute it`);
      continue;
    }
    const st = { name: s.name, ink: m[1], pct: Number(m[2]) / 100, base: m[3], fillVar: f[1] };
    if (st.base !== st.fillVar) failures.push(`${file}: ${s.name}: ${what} mixes over ${st.base} but the box paints ${st.fillVar} in that state`);
    if (st.ink !== `--${ns}-field-fg` || st.pct !== s.pct) failures.push(`${file}: ${s.name}: ${what} must mix --${ns}-field-fg at ${Math.round(s.pct * 100)}% (spec 2026-09-30 §2.2) -- got ${st.ink} at ${Math.round(st.pct * 100)}%`);
    parsed.push(st);
  }
  const blocks = fieldThemeBlocks(css, ns);
  if (blocks.length !== POPUP_THEME_MAP.length + 1) failures.push(`${file}: the ${what} gate found ${blocks.length} theme blocks, expected all registered interface themes and :root`);
  const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
  let measured = 0;
  const lowest = { r: Infinity, where: "" };
  const ratios = [];
  for (const [id, vars] of blocks) {
    for (const s of parsed) {
      const ink = vars[s.ink], base = vars[s.base], fill = vars[s.fillVar];
      if (![ink, base, fill].every((v) => HEX.test(v ?? ""))) {
        failures.push(`${file} ${id}: ${s.ink}=${ink} / ${s.base}=${base} / ${s.fillVar}=${fill} is not a #rgb / #rrggbb hex -- the ${what} gate cannot compute it`);
        continue;
      }
      const a = hexToRgb(ink), b = hexToRgb(base), under = hexToRgb(fill);
      const chip = a.map((c, i) => Math.round(c * s.pct + b[i] * (1 - s.pct)));
      const r = contrast(chip, under);
      measured += 1;
      ratios.push(`${id}|${s.name}|${r.toFixed(6)}`);
      if (r < lowest.r) Object.assign(lowest, { r, where: `${id} ${s.name}` });
      if (!(r >= FILL_SEPARATE_MIN)) {
        failures.push(`${file} ${id}: ${s.name}: ${what} is ${r.toFixed(3)}:1 against the fill beneath it (${s.fillVar} ${fill}; chip = ${Math.round(s.pct * 100)}% ${s.ink} over ${s.base}) -- floor FILL_SEPARATE_MIN ${FILL_SEPARATE_MIN}`);
      }
    }
  }
  return { failures, measured, lowest, ratios, blocks: blocks.length };
}
// PBP_GATE_DUMP=1: one summary line per shared gate and surface, so a change
// to a helper can be diffed before / after (Task 7 fix round 1 evidence).
const gateDump = (line) => { if (process.env.PBP_GATE_DUMP === "1") console.log(line); };
const ratioHash = (xs) => createHash("sha256").update(xs.join("\n")).digest("hex").slice(0, 16);

// 1. The registry itself, EVERY surface's entries (stage 4 R1 / T6-g; Task 7
//    filled FIELD_TARGETS.lib and this loop covers it unchanged):
//    well-formed, parallel, and a strict specificity ladder rest < hover <
//    focus for EVERY box (spec §2.1: focus must win over hover by
//    specificity, never by source order -- the pointer can sit on a box the
//    keyboard focuses).
check(Object.keys(FIELD_TARGETS).sort().join(",") === "lib,pp" && Object.values(FIELD_TARGETS).every(Array.isArray),
  `ui-components.mjs: FIELD_TARGETS must be { pp: [...], lib: [...] } (options keeps its .fg recipe) -- got ${JSON.stringify(Object.keys(FIELD_TARGETS))}`);
for (const [ns, targets] of Object.entries(FIELD_TARGETS)) {
  check(new Set(targets.map((t) => t.id)).size === targets.length, `ui-components.mjs: FIELD_TARGETS.${ns} has duplicate ids`);
  for (const t of targets) {
    check(Object.keys(t).sort().join(",") === "chevron,focus,hover,id,passenger,placeholder,rest",
      `ui-components.mjs: FIELD_TARGETS.${ns} ${t.id} must carry exactly { id, rest, hover, focus, placeholder, passenger, chevron }`);
    const R = selectorListOf(t.rest), H = selectorListOf(t.hover), F = selectorListOf(t.focus);
    check(R.length > 0 && R.length === H.length && H.length === F.length,
      `ui-components.mjs: FIELD_TARGETS.${ns} ${t.id}: rest / hover / focus must be parallel non-empty lists (got ${R.length} / ${H.length} / ${F.length})`);
    R.forEach((rest, i) => {
      const hover = H[i] ?? "", focus = F[i] ?? "";
      const problems = fieldLadderProblems(rest, hover, focus);
      check(problems.length === 0,
        `ui-components.mjs: FIELD_TARGETS.${ns} ${t.id} box ${i} (\`${rest}\` / \`${hover}\` / \`${focus}\`): ${problems.join("; ")} (spec §2.1, ruling R1)`);
    });
    for (const sel of selectorListOf(t.placeholder)) {
      check(structuralCompound(subjectOf(sel)).pseudoElement === "placeholder",
        `ui-components.mjs: FIELD_TARGETS.${ns} ${t.id} placeholder selector \`${sel}\` does not end in ::placeholder`);
    }
  }
}
// The ladder grammar must discriminate -- on popup's shapes AND on the two
// library shapes Task 7 registered (spec §2.1: the listbox button keeps
// :focus-visible; the group unit's trigger is `:has(> input[type="text"]
// :focus)` and a disabled input takes no hover) -- FIELD_TARGETS.lib uses
// exactly the two passing shapes below. [rest, hover, focus, must pass]
{
  const LADDER_CASES = [
    // popup shapes
    [".tags-input-wrap", ".tags-input-wrap:hover:where(:not(:focus-within, :disabled))", ".tags-input-wrap:focus-within:not(:disabled)", true],
    ['.login-body .secret-field > input[type="password"]', '.login-body .secret-field:hover:where(:not(:focus-within)) > input[type="password"]:where(:not(:disabled))', '.login-body .secret-field:focus-within > input[type="password"]:not(:disabled)', true],
    // a listbox-button-like entry (focus on :focus-visible)
    [".listbox-btn", ".listbox-btn:hover:where(:not(:focus-visible, :disabled))", ".listbox-btn:focus-visible:not(:disabled)", true],
    [".listbox-btn", ".listbox-btn:hover:where(:not(:focus, :disabled))", ".listbox-btn:focus-visible:not(:disabled)", false],
    [".listbox-btn", ".listbox-btn:hover:where(:not(:focus-visible))", ".listbox-btn:focus-visible:not(:disabled)", false],
    [".listbox-btn", ".listbox-btn:where(:hover:not(:focus-visible):not(:disabled))", ".listbox-btn:focus-visible", false],
    // the old `includes` prefix trap: :focus-visible does not excuse :focus
    ['.field > input[type="text"]', '.field > input[type="text"]:hover:where(:not(:focus-visible, :disabled))', '.field > input[type="text"]:focus:not(:disabled)', false],
    // a group-unit-like entry
    [".vocab-group-unit", '.vocab-group-unit:hover:where(:not(:has(> input[type="text"]:focus), :has(> input:disabled)))', '.vocab-group-unit:has(> input[type="text"]:focus):not(:disabled)', true],
    [".vocab-group-unit", '.vocab-group-unit:hover:where(:not(:has(> input:focus), :has(> input:disabled)))', '.vocab-group-unit:has(> input[type="text"]:focus):not(:disabled)', false],
    [".vocab-group-unit", '.vocab-group-unit:hover:where(:not(:has(> input[type="text"]:focus)))', '.vocab-group-unit:has(> input[type="text"]:focus):not(:disabled)', false],
    [".vocab-group-unit", '.vocab-group-unit:where(:hover:not(:has(> input[type="text"]:focus)):not(:has(> input:disabled)))', '.vocab-group-unit:has(> input[type="text"]:focus)', false],
    [".vocab-group-unit", '.vocab-group-unit:hover:where(:not(:has(> input[type="text"]:focus), :has(> input:disabled)))', ".vocab-group-unit:not(:disabled):not(.x)", false],
    // generic: equal specificity, a tie at focus, :hover on the wrong compound
    [".x", ".x:where(:hover:not(:focus, :disabled))", ".x:focus", false],
    [".x", ".x:hover:not(:focus, :disabled)", ".x:focus", false],
    [".s > input", ".s:where(:not(:focus-within)) > input:hover:where(:not(:disabled))", ".s:focus-within > input:not(:disabled)", false],
  ];
  const misjudged = LADDER_CASES.filter(([rest, hover, focus, want]) => (fieldLadderProblems(rest, hover, focus).length === 0) !== want);
  check(misjudged.length === 0,
    "ui-contract-tests.mjs: the FIELD_TARGETS ladder grammar (fieldLadderProblems) no longer discriminates -- misjudged: " + misjudged.map(([rest, hover, focus, want]) => `${want ? "false fail" : "missed"}: ${rest} / ${hover} / ${focus} -> ${JSON.stringify(fieldLadderProblems(rest, hover, focus))}`).join(" | "));
}
{
  const POPUP_NODES = htmlNodes(popupHtml);
  const PP_SCOPE = scanScopeOf(POPUP_NODES);
  const reaches = (sel, node) => selectorReaches(sel, node, PP_SCOPE);
  const PP = FIELD_TARGETS.pp;
  // The tree and the matcher must discriminate, or everything below is blind.
  const byId = (id) => POPUP_NODES.find((n) => n.attrs.id === id);
  const shell = POPUP_NODES.find((n) => n.classes.includes("tags-input-wrap"));
  check(!!byId("token-input") && !!byId("tags-input") && !!byId("description-input") && !!shell && !!PP_SCOPE && PP_SCOPE.classes.has("secret-field") && !PP_SCOPE.classes.has("ac-open") &&
    reaches('.login-body .secret-field > input[type="password"]', byId("token-input")) &&
    !reaches('.login-body .secret-field > input[type="text"]', byId("token-input")) &&
    reaches('.field > input[type="text"]', byId("title-input")) &&
    !reaches('.field > input[type="text"]', byId("tags-input")) &&
    reaches(".tags-input-wrap input", byId("tags-input")) &&
    reaches('html[data-theme] .field > textarea', byId("description-input")) &&
    structuralParts('html[data-theme="terminal"] .field > textarea').themed &&
    !reaches(".field + .field > textarea", byId("description-input")) &&
    // runtime state classes: allowed next to a real anchor, never alone on
    // the subject; a static class the node lacks still fails
    reaches(".tags-input-wrap.ac-open", shell) && !selectorReaches(".tags-input-wrap.ac-open", shell) &&
    !reaches(".tag-item", shell) && !reaches(".tags-input-wrap.hidden", shell) &&
    reaches('.is-busy .field > input[type="text"]', byId("title-input")) &&
    // content attributes only: an untyped <input> is NOT [type="text"]
    (() => {
      const [field, untyped] = htmlNodes('<div class="field"><input id="u" data-x="a b-c" lang="en-US" data-k="A" href="https://ex.com/a.png" hidden></div>');
      const r = (sel) => selectorReaches(sel, untyped);
      const throwsOn = (sel) => { try { r(sel); return false; } catch { return true; } };
      return !!field && !r('.field > input[type="text"]') && r(".field > input") && r("input[hidden]") && !r("input[type]") &&
        r('[data-x~="a"]') && r('[data-x~="b-c"]') && !r('[data-x~="b"]') && !r('[data-x~=""]') &&
        r('[lang|="en"]') && !r('[lang|="e"]') && r('[href^="https"]') && !r('[href^=""]') && r('[href$=".png"]') && !r('[href$=".jpg"]') &&
        r('[href*="ex.com"]') && !r('[href*="xyz"]') && r("[data-k=A]") && !r('[data-k="a"]') && r('[data-k="a" i]') &&
        r('[id="U" i]') && !r('[id="U"]') &&
        throwsOn("[ns|data-x]") && throwsOn('[data-x!="a"]') && throwsOn("[*|data-x]") && throwsOn('[data-x="a" q]');
    })() &&
    // an HTML case-insensitive attribute (type) matches either case unless `s` says otherwise
    (() => {
      const [inp] = htmlNodes('<input type="TEXT" id="t">');
      return selectorReaches('input[type="text"]', inp) && !selectorReaches('input[type="text" s]', inp);
    })() &&
    structuralText('.login-body .secret-field:hover:where(:not(:focus-within)) > input[type="text"]:where(:not(:disabled))') === '.login-body .secret-field > input[type="text"]',
    "ui-contract-tests.mjs: the popup.html tree / structural selector matcher no longer discriminates (the popup value-box model below would be blind)");
  // Scan mode vs strict mode (stage 4 final fix wave): a hand rule reaches a
  // box when the BROWSER can apply it -- runtime attributes on a compound
  // other than the subject (html[data-section] from popup-theme-early.js,
  // :root[data-theme], an aria-* / data-* state) and the sibling combinators
  // `+` / `~` (document order, plus elements a script inserts) included --
  // while strict mode, which the coverage count runs on, still reaches only
  // what the static markup proves. [selector, node id, scan reaches, strict reaches]
  const PP_SCAN_CASES = [
    ['html[data-section="login"] .secret-field > input[type="password"]', "token-input", true, false],
    ["html[data-theme] .field > textarea", "description-input", true, false],
    [':root[data-theme="nord-night"] .field > textarea', "description-input", true, false],
    // aria-busy IS in popup.html (#pinboard-suggest-tags), but it is a state
    // scripts toggle: satisfiable on any ancestor
    ['[aria-busy="true"] .field > textarea', "description-input", true, false],
    ['.row > .label + .field > input[type="text"]', "title-input", true, false],
    [".label ~ .field > textarea", "description-input", true, false],
    ['#tags-display + input[type="text"]', "tags-input", true, false],
    // a runtime-inserted sibling (popup-tags.js adds the chips)
    ['.tag-item ~ input[type="text"]', "tags-input", true, false],
    ['span + input[type="text"]', "tags-input", true, false],
    // must NOT reach: a structural attribute the markup carries stays exact,
    // the subject's attributes stay exact, and a static sibling the markup
    // proves absent stays absent
    ['[role="combobox"] .field > textarea', "description-input", false, false],
    [".field > textarea[data-never]", "description-input", false, false],
    [".field + .field > textarea", "description-input", false, false],
    ["#url-input ~ textarea", "description-input", false, false],
    ['.label + .field > input[type="text"]', "tags-input", false, false],
    ['#tags-autocomplete + input[type="text"]', "tags-input", false, false],
    ['html[data-section="login"] .secret-field > input[type="text"]', "token-input", false, false],
  ];
  const ppScanMisjudged = PP_SCAN_CASES.filter(([sel, id, scan, strict]) => reaches(sel, byId(id)) !== scan || selectorReaches(sel, byId(id)) !== strict);
  check(ppScanMisjudged.length === 0,
    "ui-contract-tests.mjs: the popup scan-mode matcher (runtime attributes off the subject, sibling combinators) or its strict coverage mode no longer discriminates -- misjudged: " +
    ppScanMisjudged.map(([sel, id, scan, strict]) => `${sel} on #${id}: scan ${reaches(sel, byId(id))} (want ${scan}), strict ${selectorReaches(sel, byId(id))} (want ${strict})`).join(" | "));

  for (const t of PP) {
    check(t.chevron === null, `ui-components.mjs: FIELD_TARGETS.pp ${t.id} has a chevron -- popup has no select, and pp emits no --pp-field-chevron (spec §2.2)`);
  }

  // 2. Coverage against popup.html (valueBoxCoverage above): every
  //    text-entry control is painted by exactly ONE registry entry -- as the
  //    box itself, or as the passenger of a shell that is -- and every entry
  //    reaches something.
  const cov = valueBoxCoverage(POPUP_NODES, PP);
  const { boxes: PP_BOX_NODES, passengers: PP_PASSENGER_NODES } = cov;
  check(cov.entries >= 6 && PP_BOX_NODES.size >= 6 && cov.uncovered.length === 0,
    `popup.html / FIELD_TARGETS.pp: every text-entry control must be painted by exactly one registry entry (as its box or as a shell's passenger) -- ${cov.entries} controls, ${PP_BOX_NODES.size} boxes; ${cov.uncovered.join(" | ") || "none uncovered"}`);
  check(cov.dead.length === 0, `ui-components.mjs: FIELD_TARGETS.pp entries whose rest selector reaches nothing in popup.html: ${cov.dead.map((t) => t.id).join(", ")}`);
  // The coverage model must discriminate: an untyped <input> in .field is a
  // text-entry control the typed `.field > input[type="text"]` does NOT
  // paint (it would render as a UA box), so it must come out uncovered.
  {
    const probe = valueBoxCoverage(htmlNodes('<div class="field"><input id="untyped"></div><div class="field"><input type="text" id="typed"></div><div class="tags-input-wrap"><input type="text" id="core"></div>'), PP);
    check(probe.entries === 3 && probe.uncovered.length === 1 && probe.uncovered[0].startsWith("#untyped:") && probe.passengers.size === 1,
      "ui-contract-tests.mjs: the popup coverage model no longer discriminates (an untyped <input> inside .field must be uncovered; a typed one and a shell passenger covered) -- got " + JSON.stringify(probe.uncovered));
    // The coverage count stays strict (final fix wave): an entry that reaches
    // a box only through a runtime attribute or a sibling combinator -- both
    // of which the scans below DO follow -- proves nothing about what the
    // shipped registry paints, so it covers nothing and reads as dead, and the
    // shipped registry's count is the one pinned in the gate dump.
    const scanOnly = [
      { id: "probe-runtime-attr", rest: 'html[data-section="main"] .field > textarea', passenger: null },
      { id: "probe-sibling", rest: '.row > .label + .field > input[type="text"]', passenger: null },
      { id: "probe-state-attr", rest: '[aria-busy="true"] .login-body .secret-field > input[type="password"]', passenger: null },
    ];
    const strictProbe = valueBoxCoverage(POPUP_NODES, scanOnly);
    check(strictProbe.boxes.size === 0 && strictProbe.dead.length === scanOnly.length &&
      scanOnly.every((t) => POPUP_NODES.some((n) => reaches(t.rest, n))),
      `ui-contract-tests.mjs: the popup coverage count must stay strict -- entries reaching a box only through a runtime attribute or a sibling combinator (which scan mode follows) must cover nothing; got ${strictProbe.boxes.size} box(es), dead ${JSON.stringify(strictProbe.dead.map((t) => t.id))}`);
  }
  gateDump(`[gate] coverage popup entries=${cov.entries} boxes=${PP_BOX_NODES.size} passengers=${PP_PASSENGER_NODES.size} uncovered=${cov.uncovered.length} dead=${cov.dead.length}`);
  // The two predicates every scan below uses: a rule on a box / a passenger
  // (pseudo-element subjects excluded -- ::placeholder has its own branch).
  const onNodes = (sel, nodes) => !structuralCompound(subjectOf(sel)).pseudoElement && [...nodes].some((n) => reaches(sel, n));
  const isPpBoxSelector = (sel) => onNodes(sel, PP_BOX_NODES);
  const isPpBoxOrPassengerSelector = (sel) => [...PP_BOX_NODES, ...PP_PASSENGER_NODES].some((n) => reaches(sel, n));

  // 3. The generated half: sync-all wrote every registry field with exactly
  //    the declarations the binding contract names (spec §4).
  const ppGen = surfaceRegion(popupCss, "popup-components");
  const ppEmission = fieldTargetEmissionProblems("pp", PP, ppGen, "popup.css");
  for (const problem of ppEmission.problems) check(false, problem);
  gateDump(`[gate] emission popup selectors=${ppEmission.checked} problems=${JSON.stringify(ppEmission.problems.map((m) => /`([^`]+)`/.exec(m)?.[1]))}`);

  // 4. The hand half keeps each box's ring (§7.3 `bordered`: the core is the
  //    generated focus border, the glow is here) on the entry's own focus
  //    selector (fieldRingSelectors), so ring and frame cannot fire in
  //    different states.
  const ppNoComments = popupCss.replace(/\/\*[\s\S]*?\*\//g, "");
  const ppHand = stripGeneratedRegions(popupCss).replace(/\/\*[\s\S]*?\*\//g, "");
  const ppRing = fieldRingMissing("pp", PP, ppHand);
  for (const { id, sels } of ppRing.missing) {
    check(false, `popup.css: FIELD_TARGETS.pp ${id} has no hand-written ring (box-shadow: var(--pp-focus-ring)) on ${sels.map((sel) => `\`${sel}\``).join(", ")}`);
  }
  gateDump(`[gate] ring popup selectors=${ppRing.checked} missing=${JSON.stringify(ppRing.missing.flatMap((m) => m.sels))}`);

  // 5. The hand-written region paints no colour on a value box, a shell or
  //    a passenger (the generated region sits BEFORE it, so any such
  //    declaration would win a specificity tie by source order -- or out-rank
  //    it outright, as the ten html[data-theme] twins did). A passenger may be
  //    transparent and frameless and paint typed text var(--pp-field-fg); a
  //    placeholder is the registry's alone; no rule may unpaint a box side
  //    (border-width 0 / border-style none|hidden) or re-point a --pp-field-*
  //    role. Forced-colors (active) blocks are exempt: system colours by
  //    design; `forced-colors: none` is ordinary rendering and is scanned.
  const COLOUR_PROP = /^(?:color|-webkit-text-fill-color|background(?:-color)?|border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?)$/;
  const WIDTH_OR_STYLE = /^border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?-(width|style)$/;
  const popupValueBoxOffenders = (css) => {
    const out = [];
    for (const rule of parseStyleRules(css)) {
      for (const d of parseDeclarations(rule.body)) {
        if (d.property.startsWith("--pp-field-")) out.push(`${rule.selectorText} { ${d.property}: ${d.value} } -- re-points a --pp-field-* role (the generated ui-themes blocks own them)`);
      }
      if (inForcedColors(rule)) continue;
      const decls = parseDeclarations(rule.body);
      for (const sel of rule.selectors) {
        const subject = structuralCompound(subjectOf(sel));
        if (subject.pseudoElement && subject.pseudoElement !== "placeholder") continue;
        const onBox = [...PP_BOX_NODES].some((n) => reaches(sel, n));
        const onPassenger = [...PP_PASSENGER_NODES].some((n) => reaches(sel, n));
        if (!onBox && !onPassenger) continue;
        const { themed } = structuralParts(sel);
        for (const d of decls) {
          const v = d.value.trim();
          if (subject.pseudoElement === "placeholder") {
            out.push(`${sel} { ${d.property}: ${v} } -- a hand rule restyles a value box's placeholder (FIELD_TARGETS.pp owns it)`);
            continue;
          }
          if (onPassenger && !onBox) {
            if (/^background(?:-color)?$/.test(d.property) && /^transparent$/i.test(v)) continue;
            if (d.property === "border" && /^(?:none|0)$/i.test(v)) continue;
            if (d.property === "color" && v === "var(--pp-field-fg)") continue;
            if (COLOUR_PROP.test(d.property)) out.push(`${sel} { ${d.property}: ${v} } -- a passenger may only be transparent and frameless, with typed text var(--pp-field-fg)`);
            continue;
          }
          if (COLOUR_PROP.test(d.property)) {
            out.push(`${sel} { ${d.property}: ${v} } -- ${themed ? "an html[data-theme] twin paints" : "a hand-written rule paints"} a popup value box (every colour is FIELD_TARGETS.pp's)`);
            continue;
          }
          const part = WIDTH_OR_STYLE.exec(d.property)?.[1];
          const tokens = v.split(/\s+/);
          if ((part === "width" && tokens.some((x) => /^0(?:\.0*)?(?:px|em|rem|%)?$/i.test(x))) || (part === "style" && tokens.some((x) => /^(?:none|hidden)$/i.test(x)))) {
            out.push(`${sel} { ${d.property}: ${v} } -- unpaints a side of a popup value box (Soft Fill keeps all four, spec §2.1)`);
          }
        }
      }
    }
    return out;
  };
  const ppBad = popupValueBoxOffenders(ppHand);
  check(ppBad.length === 0, "popup.css: the hand-written region paints a popup value box / shell / passenger (spec §3.2 -- colour comes only from FIELD_TARGETS.pp): " + ppBad.join(" | "));
  const PP_BOX_CASES = [
    ['.field > input[type="text"], .field > textarea { background: var(--pp-input-bg); color: var(--pp-fg); }', true],
    ["html[data-theme] .search-field { color: var(--pp-fg); }", true],
    ['html[data-theme] .field > input[type="text"]:focus { border-color: var(--pp-focus-bd); }', true],
    [".tags-input-wrap { border: 1px solid var(--pp-input-bd); }", true],
    ["#token-input:focus { border-color: var(--pp-focus-bd); }", true],
    [".login-body input { border-width: 1px 1px 0; }", true],
    [".search-field { border-style: solid hidden solid solid; }", true],
    [".tags-input-wrap input { color: var(--pp-fg); }", true],
    ["#tags-input { background: var(--pp-bg); }", true],
    [".search-field::placeholder { color: var(--pp-fg-hint); }", true],
    ['.field > input[type="text"]::placeholder { opacity: .5; }', true],
    ["#title-input { --pp-field-bg: #fff; }", true],
    // a runtime state class on a real box, and `forced-colors: none` (the
    // ordinary rendering, not a High Contrast exemption)
    [".tags-input-wrap.ac-open { border-color: var(--pp-focus-bd); }", true],
    ["@media (forced-colors: none) { .search-field { background: var(--pp-bg); } }", true],
    [".tags-input-wrap input { border: 1px solid var(--pp-border); }", true],
    // final fix wave: a sibling combinator and a runtime attribute off the
    // subject both reach a box in the browser (scan mode follows them)
    ['.row > .label + .field > input[type="text"] { background-color: var(--pp-bg2); }', true],
    ['html[data-section="main"] .field > textarea { background-color: var(--pp-bg2); border-bottom-color: red; }', true],
    [':root[data-theme="nord-night"] .search-field { color: var(--pp-fg); }', true],
    ['[aria-busy="true"] .login-body .secret-field > input[type="password"] { background: var(--pp-bg); }', true],
    ['.tag-item ~ input[type="text"] { color: var(--pp-fg); }', true],
    // must stay clean
    [".field + .field > textarea { background-color: var(--pp-bg2); }", false],
    [".tags-input-wrap input { border: none !important; outline: none; background: transparent; }", false],
    [".search-field { width: 100%; border-width: 1px; border-style: solid; border-radius: var(--pp-radius-md); }", false],
    [".tags-input-wrap:focus-within:not(:disabled) { box-shadow: var(--pp-focus-ring); }", false],
    [".tags-input-wrap.ac-open { border-bottom-left-radius: 0; border-bottom-right-radius: 0; }", false],
    ['html[data-theme="terminal"] .field > textarea { font-family: monospace; }', false],
    [".tag-item { background: var(--pp-tag-bg); color: var(--pp-tag-chip-fg); }", false],
    [".login-body .key-toggle { background: none; border: 0; color: var(--pp-field-placeholder); }", false],
    ["@media (forced-colors: active) { .search-field:focus-visible { outline: 1px solid Highlight; border-color: Highlight; } }", false],
    [".ac-item { color: var(--pp-fg); }", false],
  ];
  const ppMisjudged = PP_BOX_CASES.filter(([css, want]) => (popupValueBoxOffenders(css).length > 0) !== want);
  check(ppMisjudged.length === 0,
    "ui-contract-tests.mjs: the popup value-box scan no longer discriminates -- misjudged: " + ppMisjudged.map(([css, want]) => `${want ? "missed" : "false hit"}: ${css}`).join(" | "));

  // 5b. Shape (stage 4 T6-b; the module-level valueBoxShapeOffenders options
  //     runs too): no hand rule draws a popup value box apart from its one
  //     frame colour and one radius -- no bottom-side border property, no
  //     split border-color, no multi-value border-radius or per-corner radius
  //     longhand. The one named exception (spec §2.1): the tags shell squares
  //     its two bottom corners to 0 while its suggestion list is open
  //     (.tags-input-wrap.ac-open), by selector, property and value.
  const PP_SHAPE_EXEMPT = [{ selector: ".tags-input-wrap.ac-open", properties: ["border-bottom-left-radius", "border-bottom-right-radius"], value: "0" }];
  const ppShapeExempt = (sels, d) => PP_SHAPE_EXEMPT.some((e) => sels.every((sel) => sel === e.selector) && e.properties.includes(d.property) && d.value.trim() === e.value);
  const ppShapeOffenders = (css) => valueBoxShapeOffenders(css, isPpBoxSelector, { ns: "pp", exempt: ppShapeExempt });
  const ppShapeBad = ppShapeOffenders(ppHand);
  check(ppShapeBad.length === 0,
    "popup.css: a hand-written value-box rule draws a bottom edge or splits the radius (stage 4: one frame colour on all four sides, one md radius on all four corners; only .tags-input-wrap.ac-open's two bottom corners are exempt): " + ppShapeBad.join(" | "));
  const PP_SHAPE_CASES = [
    [".tags-input-wrap.ac-open { border-bottom-left-radius: 4px; }", true],
    [".tags-input-wrap.ac-open { border-bottom-color: var(--pp-field-border-focus); }", true],
    [".tags-input-wrap { border-bottom-left-radius: 0; }", true],
    [".search-field { border-radius: var(--pp-radius-md) var(--pp-radius-md) 0 0; }", true],
    [".field > textarea { border-bottom: 1px solid var(--pp-field-border); }", true],
    ["#token-input { border-top-left-radius: 0; }", true],
    ['.field > input[type="text"] { border-color: var(--pp-field-border) var(--pp-field-border) var(--pp-field-border-focus); }', true],
    // final fix wave: a runtime attribute off the subject, a sibling combinator
    ['html[data-section="main"] .field > textarea { background-color: var(--pp-bg2); border-bottom-color: red; }', true],
    ['.row > .label + .field > input[type="text"] { border-bottom-color: red; }', true],
    ['html[data-section="login"] .secret-field > input[type="password"] { border-top-left-radius: 0; }', true],
    // must stay clean
    [".field + .field > textarea { border-bottom-color: red; }", false],
    [".tags-input-wrap.ac-open { border-bottom-left-radius: 0; border-bottom-right-radius: 0; }", false],
    [".search-field { border-radius: var(--pp-radius-md); }", false],
    [".tags-input-wrap input { border: none !important; border-radius: 0 var(--pp-radius-sm) 0 0; }", false],
    [".tag-item { border-radius: var(--pp-radius-tag) var(--pp-radius-tag) 0 0; }", false],
    [".autocomplete-dropdown { border-radius: 0 0 var(--pp-radius-md) var(--pp-radius-md); border-top: 0; }", false],
  ];
  const ppShapeMisjudged = PP_SHAPE_CASES.filter(([css, want]) => (ppShapeOffenders(css).length > 0) !== want);
  check(ppShapeMisjudged.length === 0,
    "ui-contract-tests.mjs: the popup value-box shape scan no longer discriminates -- misjudged: " + ppShapeMisjudged.map(([css, want]) => `${want ? "missed" : "false hit"}: ${css}`).join(" | "));

  // 6. A colour literal inside a url() of a value-box / shell / passenger rule
  //    (%23<hex>, #<hex>, rgb(), hsl() -- stage 4 T6-d, Task 4's module-level
  //    valueBoxUrlColourOffenders): the bare hex scan cannot see it (spec
  //    §5.1), and popup has no chevron to excuse one. Whole file, generated
  //    regions included; pseudo-elements count (anything drawn on the box).
  const ppUrlOffenders = (css) => valueBoxUrlColourOffenders(css, isPpBoxOrPassengerSelector);
  check(ppUrlOffenders(ppNoComments).length === 0, "popup.css: a value-box rule carries a colour literal inside url() -- " + ppUrlOffenders(ppNoComments).join(" | "));
  check(ppUrlOffenders('.search-field { background-image: url("data:image/svg+xml,%3Csvg stroke=%22%23888%22/%3E"); }').length === 1 &&
    ppUrlOffenders(".tags-input-wrap > input[type=\"text\"] { background: url(\"data:image/svg+xml,%3Csvg stroke='#888'%3E%3C/svg%3E\") no-repeat; }").length === 1 &&
    // final fix wave: a runtime attribute off the subject, a sibling combinator
    ppUrlOffenders('html[data-section="main"] .field > textarea { background-image: url("data:image/svg+xml,%3Csvg stroke=%22%23888%22/%3E"); }').length === 1 &&
    ppUrlOffenders('.row > .label + .field > input[type="text"] { background-image: url("data:image/svg+xml,%3Csvg stroke=%22%23888%22/%3E"); }').length === 1 &&
    ppUrlOffenders('.stag { background-image: url("data:image/svg+xml,%3Csvg stroke=%22%23888%22/%3E"); }').length === 0 &&
    ppUrlOffenders(".search-field { background-image: var(--pp-field-bg); }").length === 0,
    "ui-contract-tests.mjs: the popup url() colour scan no longer discriminates");

  // 7. The eye paints the field's secondary ink at rest and its typed-text
  //    ink on hover, and its inset ring's core is the field's own focus
  //    border (spec §6 item 6; options' P7) -- on every surface, no twin.
  const eyeInk = parseStyleRules(ppHand).filter((r) => !inForcedColors(r) &&
    r.selectors.some((sel) => { const s = structuralCompound(subjectOf(sel)); return !s.pseudoElement && s.classes.includes("key-toggle"); }))
    .flatMap((r) => parseDeclarations(r.body).filter((d) => d.property === "color").map((d) => ({ r, d })));
  const eyeWrong = eyeInk.filter(({ r, d }) => {
    const hover = r.selectors.every((sel) => /:hover\b/.test(subjectOf(sel)));
    return /^html\[data-theme/.test(r.selectorText) || d.value.trim() !== (hover ? "var(--pp-field-fg)" : "var(--pp-field-placeholder)");
  });
  check(eyeInk.length >= 2 && eyeWrong.length === 0,
    "popup.css: the eye's ink must be var(--pp-field-placeholder) at rest and var(--pp-field-fg) on hover, with no html[data-theme] twin -- " + (eyeWrong.map(({ r, d }) => `${r.selectorText} { color: ${d.value} }`).join(" | ") || `found ${eyeInk.length} eye colour rule(s)`));
  check(declarationValueMap(ppHand, ".login-body .secret-field .key-toggle:focus-visible").get("outline") === "2px solid var(--pp-field-border-focus)",
    "popup.css: the eye's inset focus ring must use --pp-field-border-focus (it sits on the field fill; options' P7)");

  // 8. Chips and the suggestion list (spec §2.2 / §3.2).
  check(declarationValueMap(ppHand, ".tag-item").get("color") === "var(--pp-tag-chip-fg)" &&
    declarationValueMap(ppHand, ".tag-remove").get("color") === "var(--pp-tag-chip-icon)",
    "popup.css: .tag-item text must be var(--pp-tag-chip-fg) and .tag-remove's resting ink var(--pp-tag-chip-icon) (derived against the shell's rest / hover fills and --pp-tag-hover)");
  // The hover ink is derived too (2026-10-02): raw --pp-danger fell under 3:1
  // on a hovered chip in dracula / flexoki-dark / catppuccin-mocha. Every
  // hand-written rule that colours .tag-remove on hover must use the derived
  // role, so a themed override cannot quietly put danger back.
  {
    const hoverInks = parseStyleRules(ppHand)
      .filter((r) => r.selectors.some((sel) => /\.tag-remove:hover\b/.test(sel)))
      .map((r) => [r.selectorText, parseDeclarations(r.body).find((d) => d.property === "color")?.value])
      .filter(([, v]) => v !== undefined);
    check(hoverInks.length >= 1 && hoverInks.every(([, v]) => v === "var(--pp-tag-chip-icon-hover)"),
      `popup.css: .tag-remove:hover must be coloured var(--pp-tag-chip-icon-hover) (>=3:1 on every chip backdrop), got ${JSON.stringify(hoverInks)}`);
  }
  check(declarationValueMap(ppHand, ".autocomplete-dropdown").get("border") === "1px solid var(--pp-field-border-focus)",
    "popup.css: the autocomplete list's frame must be var(--pp-field-border-focus) -- the same token the focused tags shell paints");

  // 9. Retired on popup: the input-bd custom property (no consumer since
  //    stage 4; the pilot key stays the composer's framed-field signal), the
  //    fg-soft literal the eye used to read, and any :has() (spec §2.1).
  check(!/--pp-input-bd\b/.test(ppNoComments), "popup.css: --pp-input-bd is back -- the value boxes paint --pp-field-border (popup-chrome.mjs no longer emits the role)");
  check(!/--pp-fg-soft\b/.test(ppNoComments), "popup.css: --pp-fg-soft is back -- the eye's ink is --pp-field-placeholder");
  check(!/:has\(/.test(ppNoComments), "popup.css: a :has() selector -- popup adds none (spec §2.1; the tags list toggles .ac-open by class to keep :has() off the keystroke path)");

  // 10. Forced colours (spec §6 item 10, ruling R5): the UA drops the
  //     box-shadow ring and remaps the focus frame, so every popup value box
  //     draws `outline: 1px solid Highlight` (a non-negative offset) inside
  //     @media (forced-colors: active) on each of its entry's ring selectors
  //     (fieldRingSelectors -- the shells keep :focus-within), and no
  //     outline-suppressing rule that can apply while the box holds focus --
  //     a focus, hover or stateless rule (suppressorExcludedBy) -- out-ranks it on
  //     the same popup.html box (the shared forcedOutlineReport).
  //     §7.3's forced-colors branch above holds the outline's own shape.
  const ppForcedReport = (text) => forcedOutlineReport(text, {
    targetsOf: (sel) => [...PP_BOX_NODES].filter((n) => reaches(sel, n)),
    required: PP.flatMap((t) => fieldRingSelectors(t).map((sel) => ({ label: `${t.id}: ${sel}`, sel }))),
  });
  const ppForced = ppForcedReport(ppNoComments);
  check(ppForced.missing.length === 0,
    "popup.css: a popup value box has no forced-colors focus outline (1px solid Highlight, non-negative offset, on its registry entry's ring selector) -- spec 2026-09-30 §6 item 10 / R5: " + ppForced.missing.join(" | "));
  check(ppForced.outranked.length === 0,
    "popup.css: an outline-suppressing rule that can apply while the box holds focus out-ranks the forced-colors value-box outline, so High Contrast shows no focus: " + ppForced.outranked.join(" | "));
  const PP_FORCED_CASES = [
    // appended to the shipped file: [rule, must be caught]
    ['html[data-theme] .field > input[type="text"]:focus { outline: none !important; }', true],
    [".tags-input-wrap:focus-within:not(:disabled):not(.x) { outline: none; }", true],
    ["#token-input:focus-visible:not(:disabled):not(.a):not(.b):not(.c) { outline-style: none; }", true],
    ["@media (forced-colors: active) { #search-input:focus { outline: 0; } }", true],
    // Task 7 fix round 1: a hover rule applies while the pointer rests on a
    // keyboard-focused box, a stateless one always -- both can erase the
    // only Highlight edge
    [".field > textarea:hover { outline: none !important; }", true],
    [".field > textarea { outline: none !important; }", true],
    ["#search-input { outline-style: none; }", true],
    // Task 7 fix round 2: a :not(<trigger>) excludes nothing on a shell (it
    // never takes focus itself) or on an ancestor (it contains the focused
    // box, it is not focused)
    [".tags-input-wrap:not(:focus-visible) { outline: none !important; }", true],
    [".tags-input-wrap:not(:focus) { outline: none !important; }", true],
    [".field:not(:focus) > textarea:focus { outline: none !important; }", true],
    // the token field's outline hangs on the SHELL's :focus-within: the eye
    // can hold focus while the input shows the outline, so :not(:focus) on
    // the input excludes nothing either
    ['.login-body .secret-field > input[type="password"]:not(:focus) { outline: none !important; }', true],
    // final fix wave: a sibling combinator and a runtime attribute off the
    // subject reach the box in the browser; a :not(:focus-within) on a
    // SIBLING compound (the label beside the field) excludes nothing -- only
    // an ancestor of the box contains its focus
    ['.row > .label + .field > input[type="text"] { outline: none !important; }', true],
    ['html[data-section="login"] .secret-field > input[type="password"] { outline: none !important; }', true],
    [':root[data-theme] .tags-input-wrap:focus-within { outline: none !important; }', true],
    ['.row > .label:not(:focus-within) + .field > textarea:focus { outline: none !important; }', true],
    ['.label:not(:focus-within) ~ .field > input[type="text"]:focus { outline: none !important; }', true],
    // must stay clean
    // an ancestor linked to the rest by a sibling step further down is still
    // an ancestor (.row contains the .label AND the .field beside it)
    [".row:not(:focus-within) > .label + .field > textarea:focus { outline: none !important; }", false],
    [".field + .field > textarea:focus { outline: none !important; }", false],
    ["@media (forced-colors: none) { .search-field:focus { outline: none !important; } }", false],
    [".tags-input-wrap input:focus { outline: none !important; }", false],
    [".search-field:focus { outline: none; }", false],
    [".search-field { outline: none; }", false],
    [".field > textarea:not(:focus) { outline: none !important; }", false],
    [".field > textarea:disabled { outline: none !important; }", false],
    [".field:not(:focus-within) > textarea { outline: none !important; }", false],
    [".tags-input-wrap:not(:focus-within) { outline: none !important; }", false],
    ['.login-body .secret-field:not(:focus-within) > input[type="password"] { outline: none !important; }', false],
  ];
  const ppForcedMisjudged = PP_FORCED_CASES.filter(([rule, want]) => (ppForcedReport(`${ppNoComments}\n${rule}`).outranked.length > ppForced.outranked.length) !== want);
  const ppForcedNone = ppForcedReport(ppNoComments.replace(/forced-colors\s*:\s*active/g, "forced-colors: none"));
  check(ppForcedMisjudged.length === 0 && ppForcedNone.missing.length === PP.flatMap(fieldRingSelectors).length,
    "ui-contract-tests.mjs: the popup forced-colors value-box focus scan no longer discriminates -- misjudged: " + ppForcedMisjudged.map(([rule, want]) => `${want ? "missed" : "false hit"}: ${rule}`).join(" | ") +
    ` (with every forced-colors block flipped to none, ${ppForcedNone.missing.length}/${PP.flatMap(fieldRingSelectors).length} ring selectors reported missing)`);
  gateDump(`[gate] forced popup missing=${JSON.stringify(ppForced.missing)} outranked=${JSON.stringify(ppForced.outranked)} none-missing=${ppForcedNone.missing.length}`);
  for (const [rule] of PP_FORCED_CASES) gateDump(`[gate] forced popup case ${ppForcedReport(`${ppNoComments}\n${rule}`).outranked.length > ppForced.outranked.length ? "CAUGHT" : "clean "} ${rule}`);
}

check(/\.wayback-log-row:focus-within\s+\.wayback-perm-tip/.test(optionsCss) &&
  /@media \(hover: hover\) and \(pointer: fine\) \{\s*\.wayback-log-row:hover\s+\.wayback-perm-tip/.test(optionsCss) &&
  optionsCss.includes("background: var(--opt-panel)") &&
  optionsCss.includes("color: var(--opt-fg)"),
  "options.css: archive permission guidance lacks themed focus disclosure, or its hover half escaped the fine-pointer gate");
// options' .confirm-yes clause was dropped from this list (Task 10,
// COMPONENTS.md §4.2/C14b): the generated ui-components region now emits
// ".confirm-popover .confirm-yes"/":hover" with no theme gate and no
// fallback at all (var(--opt-danger)/var(--opt-on-danger) directly), and
// recipe-lint's solidDangerScope/dangerPaired [static] checks pin
// dangerRules() to emitting exactly one self-paired .confirm-yes rule -- so
// the CURRENT source has no hardcoded default left for a themed override to
// out-rank. That is not the same as "can never regress": recipe-lint only
// looks at ui-components.mjs's own recipe source/output, and
// css-region-audit only diffs the generated region against it -- neither
// one scans the HAND-WRITTEN area of options.css for someone re-adding a
// literal `html[data-theme] .confirm-popover .confirm-yes { background:
// #c00 }` override by hand later (a new selector there is legal content as
// far as both gates are concerned). Low risk, not zero risk -- and that
// residual risk is what the class-level `.confirm-yes` paint gate at the
// bottom of this file now closes, for all three surfaces at once.
//
// popup's .confirm-yes clause left this list for the same reason options'
// did (campaign C3a): the solid tier is emitted for pp too now, and the
// themed warn-family override it used to pin here is deleted. The surviving
// .confirm-no clause moved from --pp-warn-bg to --pp-btn-hover in the same
// commit -- what this line guards is "a per-theme token, not a literal",
// and the popover is a neutral card now rather than a warning-coloured one.
check(popupCss.includes("html[data-theme] .confirm-popover .confirm-no:hover { background: var(--pp-btn-hover)") &&
  optionsCss.includes("html[data-theme] .theme-name-popover .tnp-save:hover { background: var(--opt-fg)"),
  "custom themed popovers can fall back to hardcoded hover backgrounds with unreadable foregrounds");
{
  const failed = jsDeclCode(mdTranslateJs, "_pbpTrMarkFailed", "md-translate.js _pbpTrMarkFailed");
  const partial = jsDeclCode(mdTranslateJs, "_pbpTrMarkPartial", "md-translate.js _pbpTrMarkPartial");
  // Both pills write their reason + accessible name through one helper (which
  // also keeps the visible label at the front of the name, WCAG 2.5.3). The
  // reason is printed in the pill (.pb-tr-err-reason); the old hover/focus
  // ::after bubble is gone for good -- the reading view opens no overlay on
  // hover (user ruling), and touch never reached it.
  const setTip = jsDeclCode(mdTranslateJs, "_pbpTrSetErrTip", "md-translate.js _pbpTrSetErrTip");
  check(setTip.includes("card.dataset.tip") && setTip.includes('"aria-describedby"') && !setTip.includes('"aria-label"') &&
    failed.includes("_pbpTrSetErrTip(card,") && partial.includes("_pbpTrSetErrTip(card,") &&
    !failed.includes("btn.title") && !partial.includes("btn.title") &&
    setTip.includes('"pb-tr-err-reason"') && setTip.includes("reason.textContent = shown || tip") &&
    mdCss.includes(".pb-tr-err-reason {") && !mdCss.includes(".pb-tr-err::after") && !mdCss.includes("content: attr(data-tip)"),
    "translation failure reasons are not printed in the pill, depend on native title tooltips, or came back as a hover bubble");
}
{
  const upsert = jsDeclCode(popupAiJs, "upsertSummary", "popup-ai.js upsertSummary");
  const setupAi = jsDeclCode(popupAiJs, "setupAIFeatures", "popup-ai.js setupAIFeatures");
  // The box's input listener hands every edit to _aiTrackSummaryEdit (G24
  // named it so the linkding Description and Notes share one tracker).
  const trackEdit = jsDeclCode(popupAiJs, "_aiTrackSummaryEdit", "popup-ai.js _aiTrackSummaryEdit");
  check(!popupAiJs.includes('const AI_SUMMARY_TAG = "[AI Summary]"') &&
    !upsert.includes("AI_SUMMARY_TAG") &&
    popupAiJs.includes("function pbpAiTrackSummaryRange") &&
    popupAiJs.includes("function pbpAiRemoveSummaryRange") &&
    setupAi.includes("_aiTrackSummaryEdit(") &&
    trackEdit.includes("pbpAiTrackSummaryRange") &&
    trackEdit.includes("_aiResetSummaryActions()") &&
    trackEdit.includes("t(_aiSummaryMergedKey())") &&
    sharedJs.includes("const _AI_BQ_REGEX_SHARED") &&
    sharedJs.includes("legacy"),
    "popup AI summary ownership still writes a marker, lacks fail-closed range tracking, or dropped legacy recognition");
}

{
  const optDoc = parseHtmlDoc(optionsHtml);
  const tabsEl = optDoc.nodes.find((n) => n.tag === "div" && n.classes.includes("tabs"));
  const tabElChildren = tabsEl ? htmlDescendants(tabsEl) : [];
  const tabBtnCount = tabElChildren.filter((n) => n.classes.includes("tab-btn")).length;
  check(tabBtnCount >= 13,
    `options.html: balanced .tabs extent only has ${tabBtnCount} .tab-btn (expected >= 13) -- the extent may be truncated again`);
  check(!!tabsEl && !tabElChildren.some((n) => n.id === "reset-panel-btn") && !!optDoc.byId("mobile-tab-select"),
    "options.html: reset action remains inside tablist or mobile category select is missing");
}
check(/mobileTabSelect\.value = btn\.dataset\.panel/.test(optionsJs) &&
  /mobileTabSelect\?\.addEventListener\("change"/.test(optionsJs),
  "options.js: desktop tabs and mobile category select can drift");

// K114 (a11y self-certifying fixture retirement, 2026-09): the options
// tablist's ARIA shape and roving-tabindex + arrow-key contract, and the
// popup Recent-row edit/delete controls' accessible-name contract, used to
// be pinned only by hand-built fixtures in tests/a11y-tests.html that never
// loaded this source (G1 there had already drifted from shipped popup.js --
// popup.js ships native <button>s, the fixture built a role=button span --
// and stayed green regardless). These check the shipped source text
// directly; tests/a11y-tests.html keeps the behavioural shape snapshots for
// what can't be checked statically (G2/G3/G4), now honestly labelled as such.
check(/<div class="tabs" role="tablist" aria-orientation="vertical">/.test(optionsHtml),
  "options.html: .tabs lost role=tablist or aria-orientation=vertical");
{
  const optDoc = parseHtmlDoc(optionsHtml);
  const tabBtns = optDoc.byTag("button").filter((n) => n.classes.includes("tab-btn"));
  check(tabBtns.length > 0, "options.html: found no .tab-btn buttons");
  const offenders = tabBtns.filter((btn) => {
    const controls = btn.attrs["aria-controls"];
    return btn.attrs.role !== "tab" || !controls || !optDoc.byId(controls);
  }).map((btn) => btn.id || btn.attrs["data-panel"] || "<tab-btn>");
  check(offenders.length === 0,
    "options.html: a .tab-btn lost role=tab or points aria-controls at a panel id that doesn't exist -> " + offenders.join(", "));
}
check(/btn\.tabIndex = btn\.classList\.contains\("active"\) \? 0 : -1;/.test(optionsJs),
  "options.js: tab button roving-tabindex init is missing (btn.tabIndex = ...active ? 0 : -1)");
{
  const kdFn = jsListenerNode(optionsJs, "btn", "keydown");
  const kdBody = kdFn ? optionsJs.slice(kdFn.range[0], kdFn.range[1]) : "";
  check(/"ArrowDown"/.test(kdBody) && /"ArrowUp"/.test(kdBody) &&
    /activateTab\(target\)/.test(kdBody) && /target\.focus\(\)/.test(kdBody) && /!b\.hidden/.test(kdBody),
    "options.js: tab keydown handler lost the ArrowDown/ArrowUp roving-focus branches");
}
{
  // Lexical write-epoch check via eslint-scope on pbpBookmarkEditButton's edit
  // and fetchRecentBookmarks' del <button> elements.
  const { ast: popAst, identToVar, parentMap } = analyzeJsScope(popupJs);
  const checkBtnAccessiblePair = (varName, classToken) => {
    const decl = astFirst(popAst, (n) => {
      if (n.type !== "VariableDeclarator" || n.id?.name !== varName) return false;
      const call = unchainAst(n.init);
      if (call?.type !== "CallExpression" || memberPropAst(call.callee) !== "createElement" || staticStrAst(call.arguments[0]) !== "button") return false;
      const v = identToVar.get(n.id);
      if (!v) return false;
      return jsVariableEpochRefs(v, n.range[0]).some((r) => {
        const p1 = parentMap.get(r.identifier), p2 = p1 && parentMap.get(p1);
        return p1?.type === "MemberExpression" && memberPropAst(p1) === "className" &&
          p2?.type === "AssignmentExpression" && staticStrAst(p2.right) === classToken;
      });
    });
    if (!decl) return { created: false, hasTitle: false, hasAria: false };
    const refs = jsVariableEpochRefs(identToVar.get(decl.id), decl.range[0]);
    let hasTitle = false, hasAria = false;
    for (const ref of refs) {
      if (!ref.isRead()) continue;
      const p1 = parentMap.get(ref.identifier), p2 = p1 && parentMap.get(p1);
      if (p1?.type === "MemberExpression" && p1.object === ref.identifier) {
        const pn = memberPropAst(p1);
        if (pn === "title" && p2?.type === "AssignmentExpression" && p2.left === p1) hasTitle = true;
        if (pn === "setAttribute" && p2?.type === "CallExpression" && p2.callee === p1 && staticStrAst(p2.arguments[0]) === "aria-label") hasAria = true;
      }
    }
    return { created: true, hasTitle, hasAria };
  };
  const editBtn = checkBtnAccessiblePair("edit", "recent-bm-edit");
  const delBtn = checkBtnAccessiblePair("del", "recent-bm-del");
  check(editBtn.created && delBtn.created,
    "popup.js: recent-row edit/delete controls are no longer built as <button> elements");
  check(editBtn.hasTitle && editBtn.hasAria,
    "popup.js: recent-row edit button lost its title/aria-label pair");
  check(delBtn.hasTitle && delBtn.hasAria,
    "popup.js: recent-row delete button lost its title/aria-label pair");
}

// K72 (2026-09, opt-wave C): the popup save form's two keyboard affordances.
// 甲 -- Alt+P/R/A must reach the checkboxes through .click(), because that is
// the only path that runs their change listeners (_archiveUserTouched, and the
// web.archive.org host request that needs this keydown's user activation); a
// `.checked = !checked` refactor would look identical on screen and silently
// break both. 乙 -- the chip groups are one Tab stop each, held by the
// CONTAINER: pinning the stop to a chip would drop the whole group out of the
// keyboard order the moment the user adopts that chip (the #88 root cause).
{
  const popDocK72 = parseHtmlDoc(popupHtml);
  for (const [id, keys] of [["private-check", "Alt+P"], ["readlater-check", "Alt+R"], ["archive-check", "Alt+A"]]) {
    const el = popDocK72.byId(id);
    check(el?.tag === "input" && el.attrs["aria-keyshortcuts"] === keys,
      `popup.html: #${id} no longer announces ${keys} via aria-keyshortcuts`);
  }
}
check(/const PBP_ALT_CHECKBOX_CODES = \{ KeyP: "private-check", KeyR: "readlater-check", KeyA: "archive-check" \};/.test(popupJs) &&
  /PBP_ALT_CHECKBOX_LETTERS\[String\(e\.key\)\.toLowerCase\(\)\]/.test(popupJs),
  "popup.js: the Alt+P/R/A table lost its e.code or its e.key half -- one of macOS (composed Alt+letter) or AZERTY/Dvorak (physical key) loses the shortcut");
{
  const altHandlerNode = astFirst(parseJsAst(popupJs), (n) =>
    n.type === "CallExpression" && memberPropAst(n.callee) === "addEventListener" &&
    n.callee?.object?.name === "document" && staticStrAst(n.arguments[0]) === "keydown" &&
    isJsFnNode(n.arguments[1]) && !!astFirst(n.arguments[1], (c) => c.type === "Identifier" && c.name === "PBP_ALT_CHECKBOX_CODES"));
  check(!!altHandlerNode,
    "popup.js: the Alt hotkey keydown handler was not found -- the K72 甲 gates below have nothing to inspect");
  const altBody = altHandlerNode ? popupJs.slice(altHandlerNode.arguments[1].range[0], altHandlerNode.arguments[1].range[1]) : "";
  check(/\bbox\.click\(\);/.test(altBody) && !/\bbox\.checked\s*=/.test(altBody),
    "popup.js: the Alt+P/R/A handler stopped routing through box.click() -- the checkboxes' own change listeners would no longer run");
  check(/mainSection\.classList\.contains\("hidden"\)/.test(altBody) && /mainSection\.classList\.contains\("unsupported-url"\)/.test(altBody),
    "popup.js: the Alt+P/R/A handler lost a visibility gate -- it would toggle checkboxes the user cannot see");
}
{
  const syncSug = jsDeclCode(popupTagsJs, "syncSuggestTagStates", "popup-tags.js syncSuggestTagStates");
  const rov = jsDeclCode(popupTagsJs, "pbpSyncRovingToolbars", "popup-tags.js pbpSyncRovingToolbars");
  check(syncSug.includes("pbpSyncRovingToolbars();"),
    "popup-tags.js: syncSuggestTagStates no longer drives the roving-toolbar maintenance -- a chip rebuild would leave chips in the tab sequence");
  check(/c\.addEventListener\("(?:focusin|focusout|keydown)"/.test(rov) &&
    !/document\.addEventListener\(\s*"(?:focusin|focusout|keydown)"/.test(rov),
    "popup-tags.js: a roving listener moved onto document -- it would race the #tags-input ArrowUp/Down autocomplete handler");
  check(/c\.setAttribute\("role", "toolbar"\)/.test(rov) && !/"listbox"/.test(rov),
    "popup-tags.js: the chip groups must be role=toolbar; listbox belongs to #tags-autocomplete (#tags-input aria-controls it)");
  check(/c\.removeAttribute\("tabindex"\)/.test(rov),
    "popup-tags.js: a chip group with no chips would keep a dead tab stop");
  check(/el\.tabIndex = -1;/.test(rov),
    "popup-tags.js: chips/Add all are no longer pushed out of the tab sequence");
}
// K72 fix round 1: the cache-hit AI render appends two .regen-link anchors
// INSIDE the already-role=toolbar #ai-suggest-tags, after the chips. Two ways
// that silently re-adds tab stops, so both are pinned: the ring's selector has
// to name .regen-link, and renderAITags' single pbpAssignAltNumBadges() call
// has to run AFTER the fromCache branch has appended them.
check(/const PBP_ROVING_EXTRA_ITEMS = "\.add-all-link, \.regen-link";/.test(popupTagsJs),
  "popup-tags.js: the roving ring's non-chip members no longer include .regen-link -- the cached-AI state goes back to three tab stops for one group");
{
  const renderNode = jsDeclNode(popupAiJs, "renderAITags");
  const cacheIf = astFirst(renderNode, (n) => n.type === "IfStatement" && n.test?.type === "Identifier" && n.test.name === "fromCache");
  const badgeCallAfterCache = cacheIf ? astFirst(renderNode, (n) =>
    n.type === "CallExpression" && n.callee?.name === "pbpAssignAltNumBadges" && n.range[0] > cacheIf.consequent.range[1] - 1) : null;
  check(!!renderNode && !!cacheIf && !!badgeCallAfterCache,
    "popup-ai.js: renderAITags re-slots Alt+N / the roving toolbar BEFORE its fromCache branch appends the regen links -- they would keep their native tabindex");
}
{
  const assignBadgesNode = jsDeclNode(popupTagsJs, "pbpAssignAltNumBadges");
  const firstStmt = assignBadgesNode?.body?.body?.[0];
  check(firstStmt?.type === "ExpressionStatement" &&
    firstStmt.expression?.type === "CallExpression" &&
    firstStmt.expression.callee?.name === "syncSuggestTagStates",
    "popup-tags.js: pbpAssignAltNumBadges no longer opens with syncSuggestTagStates() -- the second rebuild single point would stop re-applying the roving state");
}
{
  const popDocRov = parseHtmlDoc(popupHtml);
  for (const id of ["tag-presets", "ai-suggest-tags", "pinboard-suggest-tags"]) {
    const el = popDocRov.byId(id);
    check(el?.tag === "div" && Boolean(el.attrs["data-i18n-aria"]),
      `popup.html: #${id} lost its localized accessible name -- role=toolbar with no name announces as an unlabelled group`);
  }
}

check(/result && typeof result\.catch === "function"\) result\.catch\(reportConfirmError\)/.test(sharedJs),
  "shared.js: asynchronous confirm failures can become unhandled rejections");
// Leading-edge alignment: the popover is routinely far wider than its anchor, so
// aligning trailing edges walks it left over the sidebar nav instead. The flip
// bound is the nearest .panel's right edge (falling back to the viewport) --
// on wide windows the settings card ends far left of the viewport, and a
// row-trailing anchor used to jut the popover past the card border.
check(/let left = anchorRect\.left/.test(sharedJs) &&
  /if \(left \+ popRect\.width > rightBound\) left = anchorRect\.right - popRect\.width/.test(sharedJs),
  "shared.js: the confirm popover went back to trailing-edge alignment (it then covers whatever sits left of the anchor)");
check(/anchor\.closest\("\.panel"\)/.test(sharedJs),
  "shared.js: the confirm popover lost its panel right-edge clamp (wide windows let it jut past the card border)");
check(/<input type="password" id="token-input"/.test(popupHtml) && /data-target="token-input"/.test(popupHtml),
  "popup.html: Pinboard token is not masked with a reveal control");
check(/<input type="password" id="opt-pinboard-token"/.test(optionsHtml) && /data-target="opt-pinboard-token"/.test(optionsHtml),
  "options.html: Pinboard token is not masked with a reveal control");
check(/<button[^>]+id="import-settings"/.test(optionsHtml) && /id="import-status"[^>]+role="status"/.test(optionsHtml),
  "options.html: settings import is not a keyboard button with live status");
// A select that is its section's only control borrows the <h2> as its
// accessible name via aria-labelledby (settings batch E); language and theme
// now share the Extension Appearance section, so each borrows its own field
// label instead.
for (const [id, label, heading, tag] of [["opt-lang", "secLanguage", "opt-lang-label", "label"], ["opt-ai-provider", "secAiProvider", "sec-ai-provider", "h2"], ["opt-theme", "secTheme", "opt-theme-label", "label"]]) {
  check(new RegExp(`<${tag}[^>]+id="${heading}"[^>]+data-i18n="${label}"`).test(optionsHtml) &&
    new RegExp(`<select id="${id}"[^>]+aria-labelledby="${heading}"`).test(optionsHtml),
    `options.html: ${id} lacks its section heading as accessible name`);
}

// Settings schema single-source sync, DOM reset/checkbox coverage, HTML static
// defaults, and AST gate (replaces the hand-sliced Reset-map coverage gate and
// K79 Default-value equality gate with scripts/settings-schema.mjs).
{
  const schemaSync = checkSettingsSchemaSync(root);
  check(schemaSync.ok,
    "Settings schema single-source drift, DOM coverage gap, or hand-written copy detected -> " + schemaSync.problems.join("; "));
}

// Provider single-source sync & no-second-copy AST gate (replaces K81's
// multi-copy slice-anchor parity checks). All built-in AI providers come from
// scripts/ai-providers-source.mjs into @generated:ai-providers regions.
{
  const providerSync = checkAiProviderSync(root);
  check(providerSync.ok,
    "AI provider single-source drift or hand-written copy detected -> " + providerSync.problems.join("; "));
}

// Embedded-frame extraction (2026-08-25/26): the candidate rule lives as a
// pure, unit-tested function in shared.js (pbpPickDominantFrame), but the two
// page-context detectors are injected as standalone functions and inline the
// same rule -- keep every guard present in BOTH copies, and keep the Service
// Worker's grant binding in order: permissions.contains for the exact origin
// BEFORE extractForPreview, a per-frame origin probe BEFORE any Defuddle
// injection, and a strict origin match on the picked result (no fallback).
{
  const backgroundJs = read("background.js");
  const popupJs = read("popup.js");
  // Source-shape checks (comments are stripped first so a guard cannot survive
  // in a comment); the detectors' BEHAVIOUR is exercised on a real DOM by
  // tests/frame-candidate-tests.html, which evaluates these very function
  // bodies against iframe fixtures.
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const guards = ['f.hasAttribute("srcdoc")', 'allow-same-origin', 'cs.display === "none"', 'cs.visibility === "hidden"', 'Number(cs.opacity) === 0', 'n = n.parentElement', 'bestArea >= 0.4 * vw * vh', '/^https:\\/\\//.test(origin)', 'origin === location.origin', 'Math.min(r.right, vw)', 'Math.min(r.bottom, vh)'];
  for (const [name, src] of [["background.js", backgroundJs], ["popup.js", popupJs]]) {
    const body = stripComments(jsDeclCode(src, "dominantFrameOrigin", `${name} dominantFrameOrigin`));
    check(body && guards.every((g) => body.includes(g)),
      `${name}: the embedded-frame detector lost one of its guards (${guards.filter((g) => !body.includes(g)).join(", ") || "none"})`);
  }
  const predGuards = ['/<(img|picture|video|audio|svg|canvas|object|embed|math)\\b/i', 'replace(/<[^>]*>/g, " ")', '&(nbsp|#160|#xa0);'];
  const predBodies = {};
  for (const [name, src] of [["background.js", backgroundJs], ["popup.js", popupJs]]) {
    const body = stripComments(jsDeclCode(src, "extractionLooksEmpty", `${name} extractionLooksEmpty`));
    predBodies[name] = body.replace(/^\s+/gm, "");
    check(body && predGuards.every((g) => body.includes(g)),
      `${name}: extractionLooksEmpty is missing or lost a guard (${predGuards.filter((g) => !body.includes(g)).join(", ") || "not found"})`);
    check(stripComments(src).includes('if (!result?.content || extractionLooksEmpty(result.content)) return { error: "No content extracted", frameOrigin: dominantFrameOrigin() };'),
      `${name}: the no-content gate must call extractionLooksEmpty(result.content) and still surface the frame candidate`);
  }
  check(predBodies["background.js"] && predBodies["background.js"] === predBodies["popup.js"],
    "background.js and popup.js carry the same extractionLooksEmpty predicate (isolated-context twins must not drift)");
  const bgAst = parseJsAst(backgroundJs);
  const reextractIf = astFirst(bgAst, (n) =>
    n.type === "IfStatement" && n.test?.type === "BinaryExpression" &&
    memberPropAst(n.test.left) === "type" && staticStrAst(n.test.right) === "reextractMarkdown");
  const handler = reextractIf ? stripComments(backgroundJs.slice(reextractIf.range[0], reextractIf.range[1])) : "";
  const frameGuardIf = astFirst(reextractIf, (n) => n.type === "IfStatement" && n.test?.type === "Identifier" && n.test.name === "frame");
  const containsAt = astPos(frameGuardIf, (n) =>
    n.type === "AssignmentExpression" && n.left?.name === "held" &&
    n.right?.type === "AwaitExpression" && memberPropAst(n.right.argument?.callee) === "contains" &&
    backgroundJs.slice(n.right.range[0], n.right.range[1]).includes('frameOrigin + "/*"'));
  const refuseAt = astPos(frameGuardIf, (n) =>
    n.type === "IfStatement" && n.test?.type === "UnaryExpression" && n.test.argument?.name === "held" &&
    backgroundJs.slice(n.consequent.range[0], n.consequent.range[1]).includes('"host_permission"'));
  const extractAt = astPos(reextractIf, (n) =>
    n.type === "AwaitExpression" && n.argument?.type === "CallExpression" && n.argument.callee?.name === "extractForPreview");
  check(!!reextractIf && containsAt >= 0 && refuseAt > containsAt && extractAt > refuseAt &&
    handler.includes('u.protocol === "https:" && u.origin === message.frameOrigin') &&
    handler.includes("frame, frameOrigin });"),
    "background.js: the frame pass must URL-parse the origin, hold an exact-origin permissions.contains grant, refuse with host_permission otherwise, and only then extract");
  const extractNode = jsDeclNode(backgroundJs, "extractForPreview");
  const extract = extractNode ? stripComments(backgroundJs.slice(extractNode.range[0], extractNode.range[1])) : "";
  const probeAt = astPos(extractNode, (n) =>
    n.type === "Property" && n.key?.name === "func" && isJsFnNode(n.value) &&
    backgroundJs.slice(n.value.range[0], n.value.range[1]).includes("location.origin"));
  const targetAt = astPos(extractNode, (n) =>
    n.type === "AssignmentExpression" && n.left?.name === "target" &&
    backgroundJs.slice(n.right.range[0], n.right.range[1]).includes("frameIds"));
  const defuddleAt = astPos(extractNode, (n) =>
    n.type === "Property" && n.key?.name === "files" && n.value?.type === "ArrayExpression" &&
    n.value.elements.some((el) => staticStrAst(el) === "vendor/defuddle.js"));
  const branchIf = astFirst(extractNode, (n) =>
    n.type === "IfStatement" && backgroundJs.slice(n.test.range[0], n.test.range[1]) === "frame === true && Array.isArray(results)");
  const branch = branchIf ? stripComments(backgroundJs.slice(branchIf.consequent.range[0], branchIf.consequent.range[1])) : "";
  check(!!extractNode && probeAt >= 0 && targetAt > probeAt && defuddleAt > targetAt &&
    extract.includes("r.result === frameOrigin).map((r) => r.frameId)") &&
    branch.includes("new URL(u).origin === frameOrigin") &&
    branch.includes("out = pick ? pick.result : null") &&
    !/results\[0\]|\.at\(0\)|framed\[0\]|=\s*top\b/.test(branch),
    "background.js: the frame pass must probe frame origins, inject only into the equal-origin frameIds, take only an equal-origin result, and never fall back to another frame");
}
check(/id="translate-target-lang-custom"[^>]+aria-labelledby="translate-target-lang-label"/.test(optionsHtml),
  "options.html: custom translation language lacks an accessible name");
check(/id="tag-gov-progress-bar"[^>]+role="progressbar"[^>]+aria-labelledby="tag-gov-progress-text"[^>]+aria-valuenow="0"/.test(optionsHtml) &&
  /id="tag-gov-progress-text"[^>]+role="status"[^>]+aria-live="polite"/.test(optionsHtml),
  "options.html: tag governance progress lacks its accessible name/value or live status");
{
  const tagGovHelperNode = jsDeclNode(optionsJs, "_tagGovSetProgress");
  const tagGovProgressHelper = tagGovHelperNode ? optionsJs.slice(tagGovHelperNode.range[0], tagGovHelperNode.range[1]) : "";
  const fillCallsOutside = astAll(parseJsAst(optionsJs), (n) =>
    n.type === "CallExpression" && n.callee?.name === "$id" && staticStrAst(n.arguments[0]) === "tag-gov-progress-fill" &&
    (!tagGovHelperNode || n.range[0] < tagGovHelperNode.range[0] || n.range[1] > tagGovHelperNode.range[1]));
  check(!!tagGovHelperNode && /fill\.style\.width = percent \+ "%"/.test(tagGovProgressHelper) &&
    /bar\.setAttribute\("aria-valuenow", String\(percent\)\)/.test(tagGovProgressHelper) &&
    fillCallsOutside.length === 0,
    "options.js: tag governance visual and ARIA progress can drift");
}
check(/id="tags-input"[^>]+role="combobox"[^>]+aria-controls="tags-autocomplete"[^>]+aria-expanded="false"/.test(popupHtml) &&
  /id="tags-autocomplete"[^>]+role="listbox"/.test(popupHtml),
  "popup.html: tag autocomplete lacks combobox/listbox semantics");
check(/setAttribute\("role", "option"\)/.test(popupTagsJs) &&
  /aria-activedescendant/.test(popupTagsJs) && /aria-selected/.test(popupTagsJs) &&
  /scrollIntoView\(\{ block: "nearest" \}\)/.test(popupTagsJs),
  "popup-tags.js: tag options do not expose active selection semantics");
check(/finally\s*\{\s*container\.setAttribute\("aria-busy", "false"\)/.test(popupTagsJs),
  "popup-tags.js: suggested tags remain permanently busy after completion");
check(/const btn = document\.createElement\("button"\);[\s\S]{0,80}btn\.type = "button";[\s\S]{0,100}btn\.className = "preset-btn";/.test(popupBatchJs),
  "popup-batch.js: tag presets are not native buttons");
check(/btn\.disabled = true;\s*\$id\("tags-input"\)\?\.focus\(\)/.test(popupBatchJs),
  "popup-batch.js: used tag preset drops focus on a disabled button");
// K73: presets must stay a one-way "already inserted" marker (never gain a
// currentTags-derived disable path -- that would re-break the a11y focus
// contract just asserted above), but renderTags must reset them once the
// tag list is cleared to zero, so Clear all/loadBookmarkForEdit/deleting
// down to none don't leave a preset permanently unusable.
check(/btn\.disabled = true;\s*\$id\("tags-input"\)\?\.focus\(\)/.test(popupBatchJs) &&
  /if \(!currentTags\.length\) \{\s*document\.querySelectorAll\("#tag-presets \.preset-btn\.used"\)\.forEach\(\(b\) => \{\s*b\.classList\.remove\("used"\);\s*b\.disabled = false;\s*\}\);\s*\}/.test(popupTagsJs),
  "popup-tags.js: renderTags does not reset presets once tags are cleared to zero");
{
  const cleanHintNode = jsDeclNode(popupJs, "_renderCleanHint");
  const undoClickFn = astFirst(cleanHintNode, (n) =>
    n.type === "CallExpression" && memberPropAst(n.callee) === "addEventListener" &&
    unchainAst(n.callee)?.object?.name === "undo" && staticStrAst(n.arguments[0]) === "click" &&
    isJsFnNode(n.arguments[1]))?.arguments[1] || null;
  const hideAt = astPos(undoClickFn?.body, (n) =>
    n.type === "CallExpression" && memberPropAst(n.callee) === "add" &&
    staticStrAst(n.arguments[0]) === "hidden" && memberPropAst(n.callee?.object) === "classList" &&
    unchainAst(n.callee?.object)?.object?.name === "hint", { sameFunction: true });
  const focusAt = astPos(undoClickFn?.body, (n) =>
    n.type === "CallExpression" && memberPropAst(n.callee) === "focus" && unchainAst(n.callee)?.object?.name === "urlInput",
    { sameFunction: true });
  check(!!undoClickFn && hideAt >= 0 && hideAt < focusAt,
    "popup.js: URL-clean undo hides its focused button without returning focus");
}

check(manifest.host_permissions.join(",") === "https://api.pinboard.in/*,https://pinboard.in/*",
  "manifest.json: required hosts are not limited to core Pinboard access");
// Roadmap #33: the ceiling is https-anywhere plus literal-loopback http only —
// the exact set the endpoint validator enforces. Any wildcard-http regression
// (or a lost loopback pattern breaking local Ollama/AnkiConnect) fails here.
check(manifest.optional_host_permissions.join(",") ===
  "https://*/*,http://localhost/*,http://127.0.0.1/*,http://[::1]/*",
  "manifest.json: optional host ceiling must be https + literal-loopback http");

for (const [name, html] of [["popup.html", popupHtml], ["options.html", optionsHtml], ["md-preview.html", mdHtml]]) {
  for (const a of parseHtmlDoc(html).byTag("a")) {
    if (a.attrs.target !== "_blank") continue;
    const relTokens = (a.attrs.rel || "").split(/\s+/).filter(Boolean);
    check(relTokens.includes("noopener"), `${name}: target=_blank missing rel=noopener -> ${a.attrs.href || a.id || "<a>"}`);
  }
}

// One collapsible-section primitive (2026-09-05): every collapsible section is
// a native <details class="disclosure"> whose first child is its <summary>.
// The custom JS accordion this replaced (a second mechanism with its own
// motion, persistence branch and body indent) must not come back.
for (const [file, text] of [["options.html", optionsHtml], ["options.css", optionsCss], ["options.js", optionsJs]]) {
  check(!/accordion-(?:section|header|body|arrow)|\.accordion|class="accordion/.test(text),
    `${file}: the retired custom accordion idiom is back (use details.disclosure)`);
}
for (const det of parseHtmlDoc(optionsHtml).byTag("details").filter((n) => n.classes.includes("disclosure"))) {
  const firstTag = det.children[0]?.tag || "none";
  check(firstTag === "summary", `options.html: a .disclosure does not start with its <summary> (found <${firstTag}>)`);
}
// Destination primitive/variant checks run on the actual builder below,
// rather than requiring an exact className assignment in its source.

// batch4 T3: the Send-to enable ×5 toggle (options.js renderExportTargets) is
// the one dynamically-built checkbox the static .switch census (D4) couldn't
// see through options.html -- pin its DOM shape the same way the .stag
// builder check above pins popup-tags.js: input FIRST (so collectExportTargets()'s
// `el.type === "checkbox" ? el.checked : ...` and the generic
// `input[type="checkbox"]` autosave binding keep working unchanged), then the
// copy span, then the drawn track, appended to the label in that order. A
// target's "how to set up" ? goes between copy and track (Ruling 36, options
// critique 6 U8); the runtime harvest below checks that DOM.
check(/enableLabel\.className = "switch";[\s\S]{0,200}cb\.type = "checkbox";[\s\S]{0,300}sp\.className = "switch-text";[\s\S]{0,300}track\.className = "switch-track";[\s\S]{0,200}enableLabel\.appendChild\(cb\); enableLabel\.appendChild\(sp\);[\s\S]{0,2000}?enableLabel\.appendChild\(track\);/.test(optionsJs),
  "options.js: Send-to enable toggle is not rendered as label.switch > input + span.switch-text + span.switch-track");
// Options critique 5 (2026-10-21): a .switch is announced as a switch, not a
// checkbox -- every static one and the Send-to builder's.
for (const lbl of parseHtmlDoc(optionsHtml).byTag("label").filter((n) => n.attrs.class === "switch")) {
  const inp = lbl.children[0];
  if (inp?.tag === "input") {
    check(inp.attrs.role === "switch", `options.html: a .switch checkbox lacks role="switch" -> #${inp.id || "<input>"}`);
  }
}
check(/cb\.type = "checkbox";\s*cb\.setAttribute\("role", "switch"\);/.test(optionsJs),
  'options.js: the Send-to enable toggle lacks role="switch"');

const permissionHelpers = Function(
  [
    "pbpExactOriginPermissionSnapshot",
    "pbpRevokeLegacyAllSitesPermission",
  ].map((name) => {
    const d = jsDeclNode(optionsJs, name);
    check(!!d, `options.js: missing ${name} declaration for legacy revoke contract`);
    return d ? optionsJs.slice(d.range[0], d.range[1]) : "";
  }).join("\n") + "\nreturn { pbpExactOriginPermissionSnapshot, pbpRevokeLegacyAllSitesPermission };"
)();
check(permissionHelpers.pbpExactOriginPermissionSnapshot([
  "*://*/*",
  "https://api.pinboard.in/*",
  "https://custom.example:8443/*",
  "https://*.example.com/*",
  "http://localhost:*/*",
  "not a pattern",
  "https://api.pinboard.in/*"
]).join(",") === "https://api.pinboard.in/*,https://custom.example:8443/*",
"options.js: legacy revoke snapshot is not limited to unique exact origins");

{
  const wildcard = "*://*/*";
  const exact = ["https://api.pinboard.in/*", "https://custom.example:8443/*"];
  const active = new Set([wildcard, ...exact]);
  const calls = [];
  const result = await permissionHelpers.pbpRevokeLegacyAllSitesPermission({
    async getAll() { calls.push("getAll"); return { origins: [...active] }; },
    async remove({ origins }) { calls.push("remove:" + origins.join(",")); active.delete(wildcard); return true; },
    async request({ origins }) { calls.push("request:" + origins.join(",")); return true; },
    async contains({ origins }) { calls.push("contains:" + origins[0]); return active.has(origins[0]); }
  });
  check(result.ok && calls.join("|") === [
    "getAll",
    "remove:*://*/*",
    "request:" + exact.join(","),
    "contains:" + exact[0],
    "contains:" + exact[1],
    "contains:*://*/*"
  ].join("|"), "options.js: legacy revoke does not restore/verify the exact snapshot in order");
}

{
  const wildcard = "*://*/*";
  const exact = "https://custom.example/*";
  const active = new Set([wildcard, exact]);
  const result = await permissionHelpers.pbpRevokeLegacyAllSitesPermission({
    async getAll() { return { origins: [...active] }; },
    async remove() { active.clear(); return true; },
    async request() { return false; },
    async contains({ origins }) { return active.has(origins[0]); }
  });
  check(!result.ok && result.wildcardAbsent && result.missing.includes(exact),
    "options.js: partial exact-origin restoration can be reported as success");
}

check(optionsJs.includes("btn.disabled = result.wildcardAbsent"),
  "options.js: partial legacy revoke failure can be retried into a false success");

{
  const sendRuntime = jsDeclCode(mdExportSendJs, "pbpSendToTarget", "md-export-send.js pbpSendToTarget");
  check(sendRuntime.length > 0 && /permissions\.contains/.test(sendRuntime) && !/permissions\.request/.test(sendRuntime),
    "md-export-send.js: execution layer must contain-check without requesting");
  const doSendNode = jsDeclNode(mdPreviewJs, "doSend");
  const doSendAwaits = astAll(doSendNode?.body, (n) => n.type === "AwaitExpression", { sameFunction: true });
  const reqPermAt = doSendAwaits.findIndex((a) => a.argument?.type === "CallExpression" && a.argument.callee?.name === "pbpRequestTargetPermission");
  const setLastAt = doSendAwaits.findIndex((a) => a.argument?.type === "CallExpression" && a.argument.callee?.name === "pbpSetLastTarget");
  check(!!doSendNode && reqPermAt === 0 && setLastAt > reqPermAt,
    "md-preview.js: Send-to permission request is not the first await before last-target storage");
  const errorIfs = astAll(doSendNode?.body, (n) =>
    n.type === "IfStatement" &&
    !!astFirst(n.test, (t) => t.type === "MemberExpression" && t.object?.name === "res" && memberPropAst(t) === "error") &&
    astAll(n.consequent, (c) => c.type === "CallExpression" && c.callee?.name === "showSendStatus").length > 0,
    { sameFunction: true });
  check(errorIfs.length >= 6,
    "md-preview.js: the Send-to failure ladder no longer parses as res.error branches -- re-derive this check before trusting it");
  let tailElse = errorIfs[0] || null;
  while (tailElse?.type === "IfStatement") tailElse = tailElse.alternate;
  const doSendCatch = astFirst(doSendNode?.body, (n) => n.type === "TryStatement" && !!n.handler, { sameFunction: true })?.handler?.body || null;
  const allCallsTrue = (block) => {
    const calls = astAll(block, (c) => c.type === "CallExpression" && c.callee?.name === "showSendStatus", { sameFunction: true });
    return calls.length > 0 && calls.every((c) => c.arguments[1]?.type === "Literal" && c.arguments[1].value === true);
  };
  check(errorIfs.every((ifNode) => allCallsTrue(ifNode.consequent)) &&
    !!tailElse && allCallsTrue(tailElse) && !!doSendCatch && allCallsTrue(doSendCatch),
    "md-preview.js: a Send-to failure branch (res.error ladder, fallback else, or catch) paints its status without isError=true -- nothing was sent, so .send-status would keep its default success stripe");
  const showSendNode = jsDeclNode(mdPreviewJs, "showSendStatus");
  const { parentMap: mdParentMap } = analyzeJsScope(mdPreviewJs);
  const topAndTerms = (expr) => expr?.type === "LogicalExpression" && expr.operator === "&&"
    ? [...topAndTerms(expr.left), ...topAndTerms(expr.right)] : [expr];
  const sendTimeouts = astAll(showSendNode?.body, (n) => n.type === "CallExpression" && n.callee?.name === "setTimeout");
  const timerGuarded = sendTimeouts.length === 1 && (() => {
    let cur = sendTimeouts[0];
    while (cur && cur !== showSendNode.body) {
      const p = mdParentMap.get(cur);
      if (p?.type === "IfStatement" && p.consequent === cur &&
          topAndTerms(p.test).some((t) => t?.type === "UnaryExpression" && t.operator === "!" &&
            t.argument?.type === "Identifier" && t.argument.name === "isError")) {
        return true;
      }
      cur = p;
    }
    return false;
  })();
  check(timerGuarded,
    "md-preview.js: showSendStatus arms its 6s auto-hide without a top-level !isError conjunction guard (or arms an extra timer)");
}
// Engine segments express structural unavailability with aria-disabled, never
// the disabled property: a disabled control receives no pointer events in
// Chromium (so its explanatory title never renders) and leaves the tab order
// (so a screen-reader user cannot reach the explanation either). Same choice
// md-preview.js's img-fix button and md-reader.js's typo steps already state.
{
  const applyFn = jsDeclCode(mdPreviewJs, "applyAvailability", "md-preview.js applyAvailability");
  check(applyFn.length > 0 && !/seg\.disabled = unavail/.test(applyFn) && applyFn.includes('seg.setAttribute("aria-disabled", "true")'),
    "md-preview.js: applyAvailability marks an unavailable engine segment with the disabled property -- the mdEngineTabGone title it sets in the same breath can then never be shown or focused");
  check(!/\|\|\s*seg\.disabled\)/.test(mdPreviewJs),
    "md-preview.js: an engine-segment click guard still reads seg.disabled -- availability now lives in aria-disabled, so the guard would let a click through");
}
// The three download exits share one re-entrancy gate plus a busy indicator.
// With imagePolicy=embed a download runs a host-permission prompt and a
// budgeted image-fetch round, seconds to tens of seconds with the page still:
// an ungated second click starts a second full pass and lands a second file.
for (const [id, msg] of [
  ["btn-dl-md", "an embed export is silent for seconds, so the second click a user makes runs a whole second export"],
  ["btn-dl-html", "an embed export is silent for seconds, so the second click a user makes runs a whole second export"],
  ["btn-dl-epub", "an embed export is silent for seconds, so the second click a user makes runs a whole second export"],
  ["btn-copy-html", "the reader gets no feedback until copyToClipboard finally flashes, so a second click on that silence runs a second full pipeline and writes the clipboard twice"],
]) {
  const fn = jsListenerNode(mdPreviewJs, `document.getElementById("${id}")`, "click");
  const gateAt = astPos(fn?.body, (n) => n.type === "IfStatement" && n.test?.name === "_exporting" &&
    (n.consequent?.type === "ReturnStatement" || n.consequent?.body?.[0]?.type === "ReturnStatement"), { sameFunction: true });
  const busyAt = astPos(fn?.body, (n) => n.type === "CallExpression" && n.callee?.name === "setExportBusy" &&
    n.arguments[0]?.type === "Literal" && n.arguments[0].value === true, { sameFunction: true });
  const firstAwait = astFirst(fn?.body, (n) => n.type === "AwaitExpression", { sameFunction: true });
  const awaitAt = firstAwait ? firstAwait.range[0] : -1;
  check(!!fn && gateAt >= 0 && busyAt > gateAt && awaitAt > busyAt,
    `md-preview.js: #${id} has no re-entrancy gate or no busy indicator before its first await -- ${msg}`);
}
// TOC current-section state must exist for assistive tech, not only as a
// colour: aria-current is this project's established "you are here" carrier
// (library-notes.js, library-vocab.js, md-video.js's caption cursor).
{
  const setActiveFn = jsDeclCode(mdPreviewJs, "setActive", "md-preview.js setActive");
  check(setActiveFn.length > 0 && setActiveFn.includes('removeAttribute("aria-current")')
    && /setAttribute\("aria-current", "location"\)/.test(setActiveFn),
    "md-preview.js: the scroll-spy marks the current TOC entry with .active alone -- the current section is invisible to a screen reader, and a stale aria-current on the previous entry is worse than none");
}

check(/const PBP_JINA_ORIGIN_PATTERN = "https:\/\/r\.jina\.ai\/\*";/.test(sharedJs) &&
  !/const\s+JINA_ORIGIN_PATTERN/.test(jinaJs) && /PBP_JINA_ORIGIN_PATTERN/.test(jinaJs),
  "Jina exact-origin pattern is not shared by preview and Service Worker paths");
{
  const retryExtractNode = jsDeclNode(mdPreviewJs, "retryExtract");
  const jinaRetry = retryExtractNode ? mdPreviewJs.slice(retryExtractNode.range[0], retryExtractNode.range[1]) : "";
  const inFlightOnAt = astPos(retryExtractNode?.body, (n) => n.type === "AssignmentExpression" && n.left?.name === "inFlight" && n.right?.value === true, { sameFunction: true });
  const permReqAt = astPos(retryExtractNode?.body, (n) => n.type === "AwaitExpression" && n.argument?.callee?.name === "pbpRequestEngineHostPermission", { sameFunction: true });
  const attemptAt = astPos(retryExtractNode?.body, (n) => n.type === "AwaitExpression" && n.argument?.callee?.name === "attemptExtract", { sameFunction: true });
  check(!!retryExtractNode && inFlightOnAt >= 0 && permReqAt > inFlightOnAt && attemptAt > permReqAt &&
    /finally\s*\{\s*inFlight = false;/.test(jinaRetry),
    "md-preview.js: remote-engine retry is not guarded before its exact-origin request");

  const switchSegFn = astFirst(parseJsAst(mdPreviewJs), (n) =>
    n.type === "CallExpression" && memberPropAst(n.callee) === "addEventListener" &&
    n.callee?.object?.name === "seg" && staticStrAst(n.arguments[0]) === "click" &&
    isJsFnNode(n.arguments[1]) && n.arguments[1].async === true)?.arguments[1] || null;
  const switchRetry = switchSegFn ? mdPreviewJs.slice(switchSegFn.range[0], switchSegFn.range[1]) : "";
  const switchOnAt = astPos(switchSegFn?.body, (n) => n.type === "AssignmentExpression" && n.left?.name === "switching" && n.right?.value === true, { sameFunction: true });
  const switchPermAt = astPos(switchSegFn?.body, (n) => n.type === "AwaitExpression" && n.argument?.callee?.name === "pbpRequestEngineHostPermission", { sameFunction: true });
  const switchMsgAt = astPos(switchSegFn?.body, (n) => n.type === "CallExpression" && memberPropAst(n.callee) === "sendMessage", { sameFunction: true });
  check(!!switchSegFn && switchOnAt >= 0 && switchPermAt > switchOnAt && switchMsgAt > switchPermAt &&
    /if \(!await pbpRequestEngineHostPermission\(e\)\) \{[\s\S]*?switching = false;[\s\S]*?applyAvailability\(curEngine\);[\s\S]*?return;/.test(switchRetry),
    "md-preview.js: remote-engine switch retry is not guarded before its permission request");

  const renderErrNode = jsDeclNode(mdPreviewJs, "renderErrorState");
  const renderErrorState = renderErrNode ? mdPreviewJs.slice(renderErrNode.range[0], renderErrNode.range[1]) : "";
  const errBtnClickFn = astFirst(renderErrNode, (n) =>
    n.type === "CallExpression" && memberPropAst(n.callee) === "addEventListener" &&
    unchainAst(n.callee)?.object?.name === "btn" && staticStrAst(n.arguments[0]) === "click" &&
    isJsFnNode(n.arguments[1]))?.arguments[1] || null;
  const ariaDisTrueAt = astPos(errBtnClickFn?.body, (n) =>
    n.type === "CallExpression" && memberPropAst(n.callee) === "setAttribute" &&
    unchainAst(n.callee)?.object?.name === "btn" &&
    staticStrAst(n.arguments[0]) === "aria-disabled" && staticStrAst(n.arguments[1]) === "true", { sameFunction: true });
  const retryCallAt = astPos(errBtnClickFn?.body, (n) =>
    n.type === "AwaitExpression" && n.argument?.type === "CallExpression" && n.argument.callee?.name === "retryFn", { sameFunction: true });
  const errBtnTry = astFirst(errBtnClickFn?.body, (n) => n.type === "TryStatement" && !!n.finalizer, { sameFunction: true });
  const ariaDisFalseInFinally = !!astFirst(errBtnTry?.finalizer, (n) =>
    n.type === "CallExpression" && memberPropAst(n.callee) === "setAttribute" &&
    unchainAst(n.callee)?.object?.name === "btn" &&
    staticStrAst(n.arguments[0]) === "aria-disabled" && staticStrAst(n.arguments[1]) === "false", { sameFunction: true });
  check(!!renderErrNode && !!errBtnClickFn &&
    renderErrorState.includes('btn.textContent = t(permissionRequired ? "aiGrantRetry" : "askErrRetry")') &&
    ariaDisTrueAt >= 0 && retryCallAt > ariaDisTrueAt && !!errBtnTry && errBtnTry.range[0] > ariaDisTrueAt && ariaDisFalseInFinally &&
    !/\.disabled\s*=/.test(renderErrorState) &&
    mdPreviewJs.includes('pr && pr.error === "host_permission"'),
    "md-preview.js: Jina permission retry lacks grant copy or synchronous button guard");
}

{
  const aiRecoveryNode = jsDeclNode(mdAiCoreJs, "pbpAiRetryWithPermission");
  const reqAt = astPos(aiRecoveryNode?.body, (n) => n.type === "AwaitExpression" && n.argument?.callee?.name === "requestAIHostPermissions", { sameFunction: true });
  const retryAt = astPos(aiRecoveryNode?.body, (n) => n.type === "AwaitExpression" && n.argument?.callee?.name === "retry", { sameFunction: true });
  check(!!aiRecoveryNode && reqAt >= 0 && reqAt < retryAt,
    "md-ai-core.js: retry callback can run before the provider permission request");
  check((mdAskJs.match(/pbpAiRetryWithPermission\(/g) || []).length >= 2,
    "md-ask.js: Ask and Explain do not both use permission-aware retry");

  const skimRegenNode = jsDeclNode(mdSkimJs, "_pbpSkimRegen");
  const skimRegen = jsDeclCode(mdSkimJs, "_pbpSkimRegen", "md-skim.js _pbpSkimRegen");
  const skimRunAt = astPos(skimRegenNode?.body, (n) => n.type === "AssignmentExpression" && n.left?.object?.name === "st" && memberPropAst(n.left) === "running" && n.right?.value === true, { sameFunction: true });
  const skimDisAt = astPos(skimRegenNode?.body, (n) => n.type === "AssignmentExpression" && n.left?.object?.name === "retry" && memberPropAst(n.left) === "disabled" && n.right?.value === true, { sameFunction: true });
  const skimRetryAt = astPos(skimRegenNode?.body, (n) => n.type === "AwaitExpression" && n.argument?.callee?.name === "pbpAiRetryWithPermission", { sameFunction: true });
  const skimClearAt = astPos(skimRegenNode?.body, (n) => n.type === "CallExpression" && n.callee?.object?.name === "body" && memberPropAst(n.callee) === "replaceChildren", { sameFunction: true });
  check(!!skimRegenNode && skimRetryAt >= 0 && skimRunAt >= 0 && skimDisAt >= 0 &&
    skimRunAt < skimRetryAt && skimDisAt < skimRetryAt && skimRetryAt < skimClearAt &&
    /finally\s*\{[\s\S]*?st\.running = false;[\s\S]*?retry\.disabled = false;/.test(skimRegen),
    "md-skim.js: regenerate is not guarded before permission recovery");

  const explainRetryFn = astFirst(jsDeclNode(mdAskJs, "_pbpExplainRun"), (n) =>
    n.type === "CallExpression" && memberPropAst(n.callee) === "addEventListener" &&
    n.callee?.object?.name === "retry" && staticStrAst(n.arguments[0]) === "click" &&
    isJsFnNode(n.arguments[1]) && n.arguments[1].async === true &&
    !!astFirst(n.arguments[1], (c) => c.type === "CallExpression" && c.callee?.name === "pbpAiRetryWithPermission"))?.arguments[1] || null;
  const expDisOnAt = astPos(explainRetryFn?.body, (n) => n.type === "AssignmentExpression" && n.left?.object?.name === "retry" && memberPropAst(n.left) === "disabled" && n.right?.value === true, { sameFunction: true });
  const expPermAt = astPos(explainRetryFn?.body, (n) => n.type === "AwaitExpression" && n.argument?.callee?.name === "pbpAiRetryWithPermission", { sameFunction: true });
  const expDisOffCount = astAll(explainRetryFn?.body, (n) => n.type === "AssignmentExpression" && n.left?.object?.name === "retry" && memberPropAst(n.left) === "disabled" && n.right?.value === false, { sameFunction: true }).length;
  check(!!explainRetryFn && expDisOnAt >= 0 && expDisOnAt < expPermAt && expDisOffCount === 2,
    "md-ask.js: Explain permission retry lacks a synchronous button guard");

  const trStartNode = jsDeclNode(mdTranslateJs, "_pbpTrStart");
  const trPermAt = astPos(trStartNode?.body, (n) => n.type === "AwaitExpression" && n.argument?.callee?.name === "pbpAiRetryWithPermission", { sameFunction: true });
  const trWorkAt = astPos(trStartNode?.body, (n) => n.type === "AwaitExpression" && memberPropAst(n.argument) === "workReady", { sameFunction: true });
  check(!!trStartNode && trPermAt >= 0 && trPermAt < trWorkAt,
    "md-translate.js: Continue does work before permission recovery");
}


let waybackLoad = "";
walkJsAst(parseJsAst(optionsJs), (n) => {
  if (n.type !== "CallExpression" || !/FunctionExpression$/.test(n.callee?.type || "")) return;
  const code = optionsJs.slice(n.range[0], n.range[1]);
  if (code.includes("s.waybackArchiveEnabled") && code.includes("wayback-perm-status")) waybackLoad = code;
});
const waybackToggle = jsListenerCode(optionsJs, '$id("opt-wayback-enabled")', "change", "options.js opt-wayback-enabled change");
check(waybackLoad.length > 0 &&
  !/checked\s*=\s*false|waybackArchiveEnabled\s*=\s*false|getSettingsStorage\(\)/.test(waybackLoad),
  "options.js: Wayback load-time permission failure disables the saved setting");
check(waybackToggle.length > 0 &&
  !/checked\s*=\s*false|dispatchEvent\(/.test(waybackToggle),
  "options.js: Wayback permission denial disables the user's choice");
check(/result\.missing\.join\(", "\)/.test(optionsJs) && !/result\.ok[\s\S]{0,300}batchPermNone/.test(optionsJs),
  "options.js: legacy revoke restoration failure is not reported explicitly");

{
  const popupRetryNode = jsListenerNode(popupAiJs, '$id("ai-error-retry")', "click");
  const popupRetry = jsListenerCode(popupAiJs, '$id("ai-error-retry")', "click", "popup-ai.js ai-error-retry click");
  const prAwaits = astAll(popupRetryNode?.body, (n) => n.type === "AwaitExpression", { sameFunction: true });
  const prDisOn = astPos(popupRetryNode?.body, (n) => n.type === "AssignmentExpression" && n.left?.object?.name === "retryBtn" && memberPropAst(n.left) === "disabled" && n.right?.value === true, { sameFunction: true });
  const prDisOff = astPos(popupRetryNode?.body, (n) => n.type === "AssignmentExpression" && n.left?.object?.name === "retryBtn" && memberPropAst(n.left) === "disabled" && n.right?.value === false, { sameFunction: true });
  const prFirstIsReq = prAwaits[0]?.argument?.type === "CallExpression" &&
    prAwaits[0].argument.callee?.name === "requestAIHostPermissions" &&
    prAwaits[0].argument.arguments.length === 2;
  check(!!popupRetryNode && prFirstIsReq && prDisOn >= 0 && prDisOn < prAwaits[0].range[0] && prDisOff > prAwaits[0].range[0] &&
    popupRetry.includes("recovery.origins.filter") && !popupRetry.includes("PBP_JINA_ORIGIN_PATTERN") &&
    !popupRetry.includes("aiContentSource"),
    "popup-ai.js: permission retry recomputes destinations instead of using the failed-stage origins");
}
check(/err\.permissionStage = "extracting";[\s\S]{0,100}err\.permissionOrigins = origins;/.test(popupAiJs) &&
  (popupAiJs.match(/e\.permissionStage = "calling";/g) || []).length === 2 &&
  (popupAiJs.match(/e\.permissionOrigins = _aiRequiredOriginPatterns\(s\);/g) || []).length === 2,
  "popup-ai.js: extraction and provider permission failures do not record their actual stage/origins");

{
  const popupWaybackNode = jsListenerNode(popupJs, '$id("archive-check")', "change");
  const popupWayback = jsListenerCode(popupJs, '$id("archive-check")', "change", "popup.js archive-check change");
  const wbAwaits = astAll(popupWaybackNode?.body, (n) => n.type === "AwaitExpression", { sameFunction: true });
  check(!!popupWaybackNode && wbAwaits.length > 0 &&
    popupJs.slice(wbAwaits[0].range[0], wbAwaits[0].range[1]) === 'await chrome.permissions.request({ origins: ["https://web.archive.org/*"] })' &&
    !popupWayback.includes("permissions.contains"),
    "popup.js: Wayback grant is not the first await in the checkbox gesture");
}

{
  const mdClickNode = jsListenerNode(popupJs, "extractMarkdownButton", "click");
  const markdownClick = jsListenerCode(popupJs, "extractMarkdownButton", "click", "popup.js extractMarkdownButton click");
  const mdAwaits = astAll(mdClickNode?.body, (n) => n.type === "AwaitExpression", { sameFunction: true });
  const mdDisOn = astPos(mdClickNode?.body, (n) => n.type === "AssignmentExpression" && n.left?.object?.name === "extractMarkdownButton" && memberPropAst(n.left) === "disabled" && n.right?.value === true, { sameFunction: true });
  const mdDisOff = astPos(mdClickNode?.body, (n) => n.type === "AssignmentExpression" && n.left?.object?.name === "extractMarkdownButton" && memberPropAst(n.left) === "disabled" && n.right?.value === false, { sameFunction: true });
  check(!!mdClickNode && mdAwaits.length > 0 &&
    popupJs.slice(mdAwaits[0].range[0], mdAwaits[0].range[1]) === "await chrome.permissions.request({ origins: [remoteGrantPattern] })" &&
    mdDisOn >= 0 && mdDisOn < mdAwaits[0].range[0] && mdDisOff > mdAwaits[0].range[0] &&
    markdownClick.includes('result.code === "host_permission"') && markdownClick.includes('t("aiGrantRetry")'),
    "popup.js: Markdown host-permission recovery is not an exact-origin first-await grant and retry");
  check(
    markdownClick.includes('result.code !== "host_permission"') &&
    markdownClick.includes("const localResult = await extractLocalMarkdown(tab.id)") &&
    markdownClick.includes('actualEngine = "local"') &&
    markdownClick.includes("source: actualEngine") &&
    markdownClick.includes("deepseekFallbackNotice"),
    "popup.js: DeepSeek Fetch Reader flow must fall back to local extraction on non-permission errors and attribute actualEngine");
}

{
  const tagGovClickNode = jsListenerNode(optionsJs, '$id("tag-gov-ai-btn")', "click");
  const tagGovClick = jsListenerCode(optionsJs, '$id("tag-gov-ai-btn")', "click", "options.js tag-gov-ai-btn click");
  const tgAwaits = astAll(tagGovClickNode?.body, (n) => n.type === "AwaitExpression", { sameFunction: true });
  const tgDisOn = astPos(tagGovClickNode?.body, (n) => n.type === "AssignmentExpression" && n.left?.object?.name === "btn" && memberPropAst(n.left) === "disabled" && n.right?.value === true, { sameFunction: true });
  const tgTry = astFirst(tagGovClickNode?.body, (n) => n.type === "TryStatement" && !!n.finalizer, { sameFunction: true });
  const tgFinallyCode = tgTry ? optionsJs.slice(tgTry.finalizer.range[0], tgTry.finalizer.range[1]) : "";
  check(!!tagGovClickNode && tgAwaits.length > 0 &&
    optionsJs.slice(tgAwaits[0].range[0], tgAwaits[0].range[1]) === "await requestAIHostPermissions(pending)" &&
    tgDisOn >= 0 && tgDisOn < tgAwaits[0].range[0] &&
    tgFinallyCode.includes('btn.disabled = !$id("panel-tags")?.dataset.tagGovHasData') &&
    tagGovClick.includes("tagGovAiPendingSettings !== pending") &&
    tagGovClick.includes("await runTagGovAi(pending)"),
    "options.js: tag-governance grant click does not request before retrying the saved settings snapshot");
  const providerChangeClearsPending = astAll(parseJsAst(optionsJs), (n) => {
    if (n.type !== "CallExpression") return false;
    const cal = unchainAst(n.callee);
    if (cal?.type !== "MemberExpression" || memberPropAst(cal) !== "addEventListener") return false;
    if (staticStrAst(n.arguments[0]) !== "change" || !isJsFnNode(n.arguments[1])) return false;
    if (optionsJs.slice(cal.object.range[0], cal.object.range[1]) !== '$id("opt-ai-provider")') return false;
    return !!astFirst(n.arguments[1], (c) => c.type === "AssignmentExpression" && c.left?.name === "tagGovAiPendingSettings" && c.right?.value === null);
  }).length > 0;
  check(providerChangeClearsPending,
    "options.js: tag-governance pending permission retry is not cleared when provider changes");
  const liveSnapAt = astPos(tagGovClickNode?.body, (n) => n.type === "VariableDeclarator" && n.id?.name === "live" && n.init?.callee?.name === "pbpLiveAiSettingsSnapshot", { sameFunction: true });
  const sNowReadAt = astPos(tagGovClickNode?.body, (n) => n.type === "VariableDeclarator" && n.id?.name === "sNow" && n.init?.type === "AwaitExpression", { sameFunction: true });
  check(/function pbpLiveAiSettingsSnapshot\(provider\)/.test(optionsConnectivityJs) &&
    /const cs = pbpLiveAiSettingsSnapshot\(provider\);/.test(optionsConnectivityJs) &&
    (optionsConnectivityJs.match(/geminiApiKey: getOptVal/g) || []).length === 1 &&
    liveSnapAt >= 0 && liveSnapAt < sNowReadAt &&
    tagGovClick.includes("sNow = { ...sNow, ...live"),
    "Options connectivity and tag governance do not share one live provider form snapshot");
}

check(/@media \(max-width: 720px\)[\s\S]*\.container\s*{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)/.test(optionsCss), "options.css: mobile column must shrink below intrinsic translated widths");
check(/@media \(max-width: 720px\)[\s\S]*\.options-nav\s*{[\s\S]*position:\s*static/.test(optionsCss) &&
  /@media \(max-width: 720px\)[\s\S]*\.tabs\s*{\s*display:\s*none/.test(optionsCss),
  "options.css: mobile category select does not replace the desktop tablist");

// The UA's `[hidden] { display: none }` is a NORMAL declaration, so any author
// `display` beats it by origin -- and options.html hands the bare attribute to
// controls that carry .btn (inline-flex) or .vocab-drive-actions (flex).
// options-vocab.js drives eight of them purely through the hidden property,
// including the three mutually exclusive Drive buttons, so the global fallback
// is load-bearing rather than tidiness. Counted from the markup so the check
// survives new hidden controls instead of enumerating today's eight.
{
  const globalHidden = /(^|\n)\s*\[hidden\]\s*\{[^}]*display:\s*none\s*!important/;
  const hiddenAttrs = (optionsHtml.match(/<[a-zA-Z][^>]*\shidden(?=[\s/>=])[^>]*>/g) || []).length;
  check(hiddenAttrs > 0 && globalHidden.test(optionsCss),
    `options.css: ${hiddenAttrs} element(s) in options.html ship the bare hidden attribute but options.css has no global [hidden] { display: none !important } fallback -- author display declarations outrank the UA rule by origin, so every hidden = true assignment is a visual no-op`);
  // library.css must stay out of this: .vocab-note-save[hidden] deliberately
  // keeps its layout slot via visibility:hidden (asserted above), and a global
  // display:none would take the reserved box away again.
  check(!globalHidden.test(libraryCss),
    "library.css: a global [hidden] { display: none !important } rule landed here -- it overrides .vocab-note-save[hidden]'s deliberate visibility:hidden and the note textarea jumps again");
}

// .options-nav is position:sticky and roughly 700px tall (search + 13 tabs + 5
// group labels + Reset This Tab). A sticky box has no inner scroll and the page
// scroll cannot move it, so on a viewport shorter than its own height the tail
// of the list is permanently below the fold. Accepts either escape hatch: drop
// sticky on a height breakpoint, or cap the height and scroll inside.
check(/@media[^{]*\(max-height:[^)]*\)\s*\{[\s\S]*?\.options-nav\s*\{[^}]*position:\s*static/.test(optionsCss)
  || /(^|\n)\.options-nav\s*\{[^}]*max-height:/.test(optionsCss),
  "options.css: .options-nav is sticky with no height escape hatch -- on a viewport shorter than the sidebar (1080p at 150% zoom is ~633px) the last tabs and Reset This Tab are unreachable");

// Disabled checkboxes had no visual state on this page: :disabled was only ever
// styled on the .btn family. Stage-3b Task 2 moved backup-section-picker's and
// storage-cats' disabled rows onto the .pick.pick-box primitive (COMPONENTS.md
// §6.4 exception 3): its own composer rule dims both the text AND the mark via
// `color` (not the older opacity-on-adjacent-span trick), so both containers
// now share one selector. The selector must sit in a rule that actually dims
// (declares color/opacity), not just be present in the file (the backup
// picker's selector once survived here while sharing a list with the
// #storage-cats margin rule, i.e. present and never dimmed).
check(/\.pick\s*>\s*input:disabled\s*~\s*\.pick-text[^{}]*\{[^}]*color\s*:/.test(optionsCss),
  "options.css: .pick disabled checkbox rows (backup-section-picker, storage-cats) keep full-contrast text -- the user cannot tick them and the page never says why");

function runOptionsEarly({ mode = "auto", preset = "", dark = false, follow = true, syncMirror, chrome } = {}) {
  // dataset is a Proxy that counts real mutations (K33): the write-only-on-
  // change guard is the actual product of the options-theme-early.js fix,
  // so tests need to see how many times dataset.theme was actually touched,
  // not just its end state (a naive "delete then re-set" and the fixed
  // "write only on diff" produce the same end state for every input).
  const datasetStore = { theme: "stale" };
  let datasetWrites = 0;
  const dataset = new Proxy(datasetStore, {
    set(target, prop, value) { datasetWrites++; target[prop] = value; return true; },
    deleteProperty(target, prop) {
      if (prop in target) datasetWrites++;
      delete target[prop];
      return true;
    },
  });
  const root = { dataset };
  const values = new Map([["pp-theme", mode], ["pp-theme-preset", preset], ["pp-theme-follow", follow === false ? "0" : "1"]]);
  // task-7/K5: "pp-sync-enabled" is only seeded when a test explicitly asks
  // for it, so the pre-existing tests above (which pass no syncMirror) keep
  // exercising the two-hop fallback path unchanged.
  if (syncMirror !== undefined) values.set("pp-sync-enabled", syncMirror);
  const timers = [];
  const context = {
    document: { documentElement: root, addEventListener() {}, getElementById() { return null; } },
    window: { matchMedia: () => ({ matches: dark }) },
    localStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
    },
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
  };
  if (chrome) context.chrome = chrome;
  runInNewContext(optionsThemeEarlyJs, context);
  return {
    root, values, timers, context,
    datasetWrites: () => datasetWrites,
    resetDatasetWrites: () => { datasetWrites = 0; },
  };
}

for (const [preset, expected] of [
  ["flexoki", "flexoki-dark"],
  ["solarized", "solarized-dark"],
  ["catppuccin", "catppuccin-mocha"],
  ["platinum", "platinum-dark"],
]) {
  const run = runOptionsEarly({ mode: "auto", preset, dark: true });
  check(run.root.dataset.theme === expected, `options-theme-early.js: ${preset} did not follow dark matchMedia without chrome`);
}
{
  const ptLight = runOptionsEarly({ mode: "light", preset: "platinum", dark: false });
  check(ptLight.root.dataset.theme === "platinum-light" && ptLight.root.dataset.density === "compact",
    "options-theme-early.js: platinum light did not resolve to platinum-light + compact density");
}
for (const preset of ["__proto__", "constructor"]) {
  const run = runOptionsEarly({ mode: "dark", preset });
  check(run.root.dataset.theme === preset, `options-theme-early.js: inherited key ${preset} interrupted theme bootstrap`);
}
const earlyLight = runOptionsEarly({ mode: "light", dark: true });
check(!("theme" in earlyLight.root.dataset),
  "options-theme-early.js: light/no-preset did not clear a stale theme without chrome");
check(earlyLight.timers.length === 1 && earlyLight.timers[0].ms === 3000, "options-theme-early.js: 3s fail-open timer is missing");
earlyLight.timers[0]?.fn();
check(earlyLight.root.dataset.optionsReady === "fallback", "options-theme-early.js: fail-open did not release the gate");
const earlyReady = runOptionsEarly();
earlyReady.root.dataset.optionsReady = "1";
earlyReady.timers[0]?.fn();
check(earlyReady.root.dataset.optionsReady === "1", "options-theme-early.js: fail-open overwrote authoritative readiness");

const sourceLocal = { get: defaults => Promise.resolve("optSyncEnabled" in defaults
  ? { optSyncEnabled: false } : { optTheme: "light", themePresetKey: "" }) };
const corrected = runOptionsEarly({ mode: "dark", preset: "dracula", chrome: { storage: { local: sourceLocal } } });
await new Promise(resolve => setImmediate(resolve));
check(corrected.values.get("pp-theme") === "light" && corrected.values.get("pp-theme-preset") === "" &&
  !("theme" in corrected.root.dataset), "options-theme-early.js: authoritative storage did not correct mirror and theme");

// pbpApplyOptionsEarlyTheme is called up to three times per cold Options/
// Library boot (mirror apply, authoritative re-read, onChanged) -- the K33
// fix's whole point is that a repeat call with the SAME resolved target
// must not touch dataset.theme again (popup-theme-early.js:76-103 shape).
{
  // (a) same target as what's already on dataset.theme -> zero writes.
  const same = runOptionsEarly({ mode: "auto", preset: "flexoki", dark: true });
  check(same.root.dataset.theme === "flexoki-dark", "options-theme-early.js: precondition for the repeat-call test failed");
  same.resetDatasetWrites();
  same.context.pbpApplyOptionsEarlyTheme("auto", "flexoki", true);
  check(same.datasetWrites() === 0,
    "options-theme-early.js: re-applying an unchanged theme still wrote to dataset.theme (delete-then-reset regressed)");

  // (b) target stays empty and dataset.theme is already absent -> no delete.
  const noTheme = runOptionsEarly({ mode: "light", preset: "", dark: false });
  check(!("theme" in noTheme.root.dataset), "options-theme-early.js: precondition for the no-theme repeat test failed");
  noTheme.resetDatasetWrites();
  noTheme.context.pbpApplyOptionsEarlyTheme("light", "", true);
  check(noTheme.datasetWrites() === 0,
    "options-theme-early.js: re-applying an unchanged no-theme state deleted a dataset.theme that was not there");

  // (c) a real change still writes -- exactly once, not zero.
  const changed = runOptionsEarly({ mode: "auto", preset: "flexoki", dark: true });
  changed.resetDatasetWrites();
  changed.context.pbpApplyOptionsEarlyTheme("auto", "solarized", true);
  check(changed.datasetWrites() === 1,
    "options-theme-early.js: switching preset did not write dataset.theme exactly once");
}

// K33: three runtime copies of the (mode, presetKey) -> [light, dark] preset
// map (shared.js's ADAPTIVE_THEME_MAP is authoritative; popup-theme-early.js
// and options-theme-early.js each hand-copy it). This asserts value-SET
// equality between the three copies by parsing each file's own source text
// -- it does NOT import ADAPTIVE_THEME_MAP from shared.js and treat it as
// the expectation, which would just be diffing two copies against a third
// copy instead of an independent source of truth. scripts/ui-render-audit.mjs
// carries a fourth, deliberately hand-copied oracle (its own comment says
// "not imported") that AGENTS.md's theme-factory rule says must stay
// independent of the implementation -- it is intentionally excluded here.
// pinboard-style.js's PBP_ADAPTIVE_THEME_MAP and md-preview-theme-early.js
// are excluded too: they resolve a different (adaptive -> CSS variant /
// colorScheme) shape, not this (mode, presetKey, follow, prefersDark) ->
// data-theme lookup.
{
  function extractAdaptiveMapLiteral(source, varName) {
    const decl = jsDeclNode(source, varName);
    const obj = decl?.init?.type === "CallExpression" ? decl.init.arguments[0] : decl?.init;
    return evalObjectExprAst(obj);
  }
  const adaptiveMapCopies = {
    "shared.js": extractAdaptiveMapLiteral(sharedJs, "ADAPTIVE_THEME_MAP"),
    "popup-theme-early.js": extractAdaptiveMapLiteral(popupThemeEarlyJs, "PBP_POPUP_ADAPTIVE_MAP"),
    "options-theme-early.js": extractAdaptiveMapLiteral(optionsThemeEarlyJs, "PBP_OPTIONS_ADAPTIVE_MAP"),
  };
  const tupleSet = (map) => map && typeof map === "object"
    ? new Set(Object.keys(map).sort().map((k) => JSON.stringify([k, ...map[k]])))
    : null;
  const [refFile, ...otherFiles] = Object.keys(adaptiveMapCopies);
  const refSet = tupleSet(adaptiveMapCopies[refFile]);
  check(refSet !== null, `${refFile}: ADAPTIVE_THEME_MAP literal not found/parseable for the K33 value-set comparison`);
  for (const file of otherFiles) {
    const set = tupleSet(adaptiveMapCopies[file]);
    check(set !== null, `${file}: adaptive theme map literal not found/parseable for the K33 value-set comparison`);
    if (refSet && set) {
      const missing = [...refSet].filter((t) => !set.has(t));
      const extra = [...set].filter((t) => !refSet.has(t));
      check(missing.length === 0 && extra.length === 0,
        `K33: adaptive theme map value-set mismatch between ${refFile} and ${file} -- missing ${JSON.stringify(missing)}, extra ${JSON.stringify(extra)}`);
    }
  }
}

// ============ md-preview-theme-early.js: runReaderEarly (K27) ============
// Twin of runOptionsEarly above, over the reader's own anti-FOUC bootstrap.
// Unlike options-theme-early.js this file had ZERO test/script coverage
// (rg across tests/ and scripts/ for "md-preview-theme-early" was empty)
// even though rules/md-preview.md names its resolveReader() a "verbatim
// twin" of pbpResolveReaderScheme (md-preview.js:705-711) that must be kept
// in sync by hand. Asserts the OBSERVABLE product of the first-frame branch
// -- documentElement.style.colorScheme and the two hljs <link> media
// attributes (md-preview.html:8-9 / md-preview-theme-early.js:15-18) --
// against expectations hand-written from md-preview.js:705-711 and 680-683's
// stated rules, not against the twin's own source (a self-referential
// "diff the two copies" check would pass even if both sides drifted the
// same way).
function runReaderEarly({ optTheme = "auto", override = "auto", videoDark = false, search = "", preset = "", follow = true, width, font, leading, defaultZen, syncMirror, chrome } = {}) {
  const styleProps = new Map();
  const root = {
    style: {
      setProperty: (k, v) => styleProps.set(k, String(v)),
      removeProperty: (k) => styleProps.delete(k),
      getPropertyValue: (k) => styleProps.get(k) || "",
    },
    dataset: {},
  };
  const links = {
    "hljs-light-link": { media: "(prefers-color-scheme: light)" },
    "hljs-dark-link": { media: "(prefers-color-scheme: dark)" },
  };
  // Seeded directly under SHARED_THEME_KEY / SCHEME_KEY / VIDEO_KEY
  // (md-preview-theme-early.js:23/26/29) so the MIRROR_KEY fallback branch
  // never needs exercising here, same choice runOptionsEarly makes for
  // "pp-theme".
  const values = new Map([
    ["pp-theme", optTheme],
    ["md-preview-scheme", override],
    ["md-preview-video-dark", videoDark ? "1" : "0"],
    ["pp-theme-preset", preset],
    ["pp-theme-follow", follow === false ? "0" : "1"],
  ]);
  if (width !== undefined) values.set("md-preview-width", String(width));
  if (font !== undefined) values.set("md-preview-font", String(font));
  if (leading !== undefined) values.set("md-preview-leading", String(leading));
  if (defaultZen !== undefined) values.set("md-preview-default-zen", defaultZen ? "1" : "0");
  // task-7/K5: only seeded when a test asks for it, so every pre-existing
  // caller above (no syncMirror) keeps exercising the two-hop fallback.
  if (syncMirror !== undefined) values.set("pp-sync-enabled", syncMirror);
  const context = {
    // videoMode (line 33) is read from location.search at parse time, not a
    // constructor argument -- this is the one input runOptionsEarly's
    // "preset" axis has no analogue for.
    location: { search },
    document: {
      documentElement: root,
      getElementById: (id) => links[id] || null,
    },
    localStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
    },
    // chrome intentionally omitted unless passed: typeof chrome ===
    // "undefined" is true for an identifier never declared in this vm
    // context, so the async source-of-truth tail (md-preview-theme-early.js:71)
    // short-circuits at its own early return and only the synchronous
    // first-frame branch runs -- same trick runOptionsEarly uses.
  };
  if (chrome) context.chrome = chrome;
  runInNewContext(mdPreviewThemeEarlyJs, context);
  return { root, links, values };
}

// The rule restated independently of either implementation (same shape as
// the pbpResolveReaderScheme "full matrix" test at
// tests/md-ai-tests.html:5359-5360): an explicit override wins; otherwise a
// video page with the checkbox on is dark; otherwise the global theme
// passes through unless it is not one of light/dark, in which case "auto".
function expectedReaderMode(optTheme, override, videoMode, videoDark) {
  if (override === "light" || override === "dark") return override;
  if (videoMode && videoDark) return "dark";
  return optTheme === "light" || optTheme === "dark" ? optTheme : "auto";
}
// md-preview.js:680-683's pbpResolveColorScheme mapping (md-preview-theme-early.js's
// resolve(), lines 35-39, is a verbatim copy of it).
function expectedReaderResolve(mode) {
  if (mode === "dark") return { colorScheme: "dark", lightMedia: "not all", darkMedia: "all" };
  if (mode === "light") return { colorScheme: "light", lightMedia: "all", darkMedia: "not all" };
  return { colorScheme: "", lightMedia: "(prefers-color-scheme: light)", darkMedia: "(prefers-color-scheme: dark)" };
}

// resolveReader() has no map indexed by a settings-derived string key (no
// ADAPTIVE_THEME_MAP-style lookup the way options-theme-early.js's preset
// is), so there is no __proto__/constructor analogue to add here -- the
// only string inputs (optTheme/override) are compared with ===, never used
// as object keys.
{
  let combos = 0;
  for (const optTheme of ["auto", "light", "dark"]) {
    for (const override of ["auto", "light", "dark", "bogus"]) {
      for (const search of ["", "?video=1"]) {
        for (const videoDark of [false, true]) {
          combos++;
          const videoMode = search === "?video=1";
          const run = runReaderEarly({ optTheme, override, videoDark, search });
          const mode = expectedReaderMode(optTheme, override, videoMode, videoDark);
          const expected = expectedReaderResolve(mode);
          const label = `optTheme=${optTheme} override=${override} search=${JSON.stringify(search)} videoDark=${videoDark} (expected mode ${mode})`;
          check(run.root.style.colorScheme === expected.colorScheme,
            `md-preview-theme-early.js: colorScheme mismatch for ${label}`);
          check(run.links["hljs-light-link"].media === expected.lightMedia,
            `md-preview-theme-early.js: hljs-light-link media mismatch for ${label}`);
          check(run.links["hljs-dark-link"].media === expected.darkMedia,
            `md-preview-theme-early.js: hljs-dark-link media mismatch for ${label}`);
        }
      }
    }
  }
  check(combos === 48, "md-preview-theme-early.js: runReaderEarly matrix size (3 optTheme x 4 override x 2 search x 2 videoDark)");
}

// The async source-of-truth branch (chrome.storage read, lines 71-85) is a
// second call into the same resolve()/apply() pair fed from chrome.storage
// instead of localStorage. One case confirms it actually corrects a stale
// mirror and re-applies -- mirroring runOptionsEarly's `corrected` case
// above rather than re-running the full matrix through it.
{
  const chromeLocal = {
    get: (defaults) => Promise.resolve("optSyncEnabled" in defaults
      ? { optSyncEnabled: false, pbp_color_scheme: "dark" }
      : { optTheme: "light", mdVideoDarkScheme: false }),
  };
  const readerCorrected = runReaderEarly({
    optTheme: "auto", override: "auto", videoDark: false, search: "",
    chrome: { storage: { local: chromeLocal } },
  });
  await new Promise(resolve => setImmediate(resolve));
  check(readerCorrected.values.get("md-preview-theme") === "light" &&
    readerCorrected.values.get("md-preview-scheme") === "dark" &&
    readerCorrected.values.get("md-preview-video-dark") === "0" &&
    readerCorrected.root.style.colorScheme === "dark" &&
    readerCorrected.links["hljs-light-link"].media === "not all" &&
    readerCorrected.links["hljs-dark-link"].media === "all",
    "md-preview-theme-early.js: chrome.storage correction (override=dark) did not re-seed the mirrors and re-apply the resolved scheme");
}

// ============ task-7/K5: "pp-sync-enabled" one-hop mirror merge ============
// All three theme-early scripts read the localStorage mirror shared.js keeps
// current on every authoritative settings read/write (shared.js:
// getSettingsStorage's sync fast-path, its onChanged invalidation listener,
// and pbpReadSettingsWithSecrets -- the last one refreshes it on every popup/
// options/library open, so the mirror is hit in steady state). A hit lets
// each script's optSyncEnabled hop collapse: popup and options skip the
// local.get({optSyncEnabled}) round trip outright and read the routed area
// directly; the reader (which also needs the local-only pbp_color_scheme key
// in the same hop) instead fires its local + routed-area reads CONCURRENTLY
// once the mirror picks the area. A miss (first run / cleared site data)
// must fall back to today's two-hop chain byte-for-byte.
//
// countingArea/countingLocalDual wrap a storage.get so a test can assert not
// just the end VALUE (already covered above) but the CALL SHAPE -- how many
// times, and with which defaults, chrome.storage.{local,sync}.get fired --
// which is the actual product of this task (AGENTS.md: assertions must
// question the category, and "was this hop skipped" can only be answered
// from what the code actually called, not from the value it settled on).
function countingArea(response) {
  let calls = 0;
  return { get: () => { calls++; return Promise.resolve(response); }, count: () => calls };
}
function countingLocalDual(syncEnabledResponse, themeResponse) {
  let calls = 0;
  return {
    get: (defaults) => {
      calls++;
      return Promise.resolve(Object.prototype.hasOwnProperty.call(defaults, "optSyncEnabled")
        ? syncEnabledResponse : themeResponse);
    },
    count: () => calls,
  };
}

// Twin of runOptionsEarly/runReaderEarly above: popup-theme-early.js had no
// VM harness at all before this task (only extractAdaptiveMapLiteral's
// static text parse). Only exercises the async tail (section 41-107 of the
// file) relevant to the mirror merge; applyTabMirror's DOMContentLoaded path
// is inert here (no "pp-last-tab" seeded, same abstinence runOptionsEarly
// shows toward fields it does not need).
function runPopupEarly({ mode = "auto", preset = "", follow = true, dark = false, syncMirror, chrome } = {}) {
  const datasetStore = {};
  const dataset = new Proxy(datasetStore, {
    set(target, prop, value) { target[prop] = value; return true; },
    deleteProperty(target, prop) { delete target[prop]; return true; },
  });
  const styleProps = {};
  const root = { dataset, style: { setProperty(k, v) { styleProps[k] = v; } } };
  const values = new Map([["pp-theme", mode], ["pp-theme-preset", preset], ["pp-theme-follow", follow === false ? "0" : "1"]]);
  if (syncMirror !== undefined) values.set("pp-sync-enabled", syncMirror);
  const context = {
    document: { documentElement: root, addEventListener() {}, getElementById() { return null; } },
    window: { matchMedia: () => ({ matches: dark }) },
    localStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
    },
    chrome,
  };
  runInNewContext(popupThemeEarlyJs, context);
  return { root, values, styleProps };
}

// Adaptive Platinum resolves synchronously from mirrors and updates cleanly
// when authoritative storage switches preset or disables follow-theme.
for (const boot of [runPopupEarly, runOptionsEarly]) {
  const sync = countingArea({ optTheme: "dark", themePresetKey: "dracula", optPopupFollowTheme: true });
  const run = boot({ mode: "light", preset: "platinum", follow: true, syncMirror: "1", chrome: { storage: { sync, local: countingArea({}) } } });
  check(run.root.dataset.theme === "platinum-light",
    boot.name + ": cached Platinum light must paint synchronously before storage resolves");
  await new Promise(resolve => setImmediate(resolve));
  check(run.root.dataset.theme === "dracula" && run.values.get("pp-theme-preset") === "dracula",
    boot.name + ": authoritative preset replaces cached Platinum and refreshes the mirror");

  const ptDarkSync = countingArea({ optTheme: "dark", themePresetKey: "platinum", optPopupFollowTheme: true });
  const ptDarkRun = boot({ mode: "light", preset: "", follow: true, syncMirror: "1", chrome: { storage: { sync: ptDarkSync, local: countingArea({}) } } });
  await new Promise(resolve => setImmediate(resolve));
  check(ptDarkRun.root.dataset.theme === "platinum-dark",
    boot.name + ": authoritative Platinum in dark mode must resolve to platinum-dark");
}

// Reader Platinum mode: active iff preset === "platinum" and follow !== false.
{
  const rOn = runReaderEarly({ optTheme: "auto", preset: "platinum", follow: true });
  check(rOn.root.dataset.readerTheme === "platinum",
    'md-preview-theme-early.js: preset="platinum" with follow=true did not set data-reader-theme="platinum"');
  const rOff = runReaderEarly({ optTheme: "auto", preset: "platinum", follow: false });
  check(!("readerTheme" in rOff.root.dataset),
    'md-preview-theme-early.js: preset="platinum" with follow=false still set data-reader-theme');
  const rOther = runReaderEarly({ optTheme: "auto", preset: "dracula", follow: true });
  check(!("readerTheme" in rOther.root.dataset),
    'md-preview-theme-early.js: non-platinum preset set data-reader-theme');
  const rW880 = runReaderEarly({ width: "880" });
  const rW1080 = runReaderEarly({ width: "1080" });
  const rW720 = runReaderEarly({ width: "720" });
  check(rW880.root.style.getPropertyValue("--pbp-width") === "880px" &&
    rW1080.root.style.getPropertyValue("--pbp-width") === "1080px" &&
    rW720.root.style.getPropertyValue("--pbp-width") === "",
    "md-preview-theme-early.js: pre-paint md-preview-width mirror must apply 880px/1080px on :root and leave 720px on CSS fallback");
}

// Platinum listbox open-hover contrast guard & systemic CSS first-principles invariants
// across the surface stylesheets and both Platinum layers.
{
  const ptSheets = ["platinum-controls.css", "platinum-responsive.css"].map(file => [file, read(file)]);
  const ptControlsCss = ptSheets.map(([, css]) => css).join("\n");
  // Inferring the popup from a descendant makes unrelated reader mutations
  // invalidate scrollbar styles throughout very long articles.
  const isPopup = html => parseHtmlDoc(html).nodes.some(el => el.tag === "body" && Object.hasOwn(el.attrs, "data-popup"));
  const scrollbars = parseStyleRules(ptControlsCss).flatMap(r => r.selectors).filter(s => s.includes("::-webkit-scrollbar"));
  check(isPopup(popupHtml) && ![mdHtml, libraryHtml, optionsHtml].some(isPopup)
    && !scrollbars.some(s => /body:has\(/.test(s))
    && ["", "-thumb", "-thumb:horizontal", "-thumb:hover", "-thumb:active"].every(suffix =>
      scrollbars.some(s => s.endsWith("body[data-popup] ::-webkit-scrollbar" + suffix))),
    "Platinum compact scrollbars must be scoped directly to the popup");
  check(/\.listbox-btn[\s\S]{0,120}:hover:enabled:not\(\[aria-expanded="true"\]/.test(ptControlsCss) &&
    /\[aria-expanded="true"\],\s*\[aria-expanded="true"\]:hover/.test(ptControlsCss),
    "platinum-controls.css: .listbox-btn hover must exclude [aria-expanded=\"true\"] and lock expanded+hover to paired dark sunken fill + white text");

  // Chromium may reserve a scrollbar for any viewport-size query in
  // action popup CSS, even when its selectors belong to a different page.
  for (const [file, css] of [["popup.css", popupCss], ptSheets[0]]) {
    const queries = parseStyleRules(css).flatMap(rule => rule.context)
      .filter(at => /^@media\b.*\b(?:width|height)\b/i.test(at));
    check(!queries.length, file + ": keep viewport queries out of the action popup: " + [...new Set(queries)].join(", "));
  }

  // Both layers must reach the same layout, edit-time and commit-time checks.
  const layoutLintSrc = read("docs/theme-surface/tools/layout-lint.mjs");
  const govRegex = jsDeclNode(read("scripts/ui-consumer-lint.mjs"), "GOVERNED")?.init?.regex;
  const governed = new RegExp(govRegex.pattern, govRegex.flags);
  const uiCommit = new RegExp(read("scripts/pre-commit-hook.sh").match(/^UI_HTML_RE='([^']+)'$/m)[1]);
  for (const [file] of ptSheets) {
    check(layoutLintSrc.includes(JSON.stringify(file)), "layout-lint.mjs TARGETS must include " + file);
    check(governed.test(file), "scripts/ui-consumer-lint.mjs GOVERNED must include " + file);
    check(uiCommit.test(file), "scripts/pre-commit-hook.sh UI_HTML_RE must include " + file);
  }

  // Helper: split top-level comma-separated CSS values (respecting parentheses and quotes).
  const splitTopLevelComma = (value) => {
    const parts = [];
    let depth = 0;
    let quote = "";
    let start = 0;
    for (let i = 0; i < value.length; i++) {
      const ch = value[i];
      if (quote) {
        if (ch === "\\") { i++; continue; }
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === "(") depth++;
      else if (ch === ")" && depth > 0) depth--;
      else if (ch === "," && depth === 0) {
        parts.push(value.slice(start, i).trim());
        start = i + 1;
      }
    }
    const tail = value.slice(start).trim();
    if (tail) parts.push(tail);
    return parts;
  };

  // 1) box-shadow Z-order bevel occlusion gate:
  //    In CSS, earlier shadows in a comma list paint ON TOP of later shadows.
  //    An `inset 0 0 0 <S>px` ring placed before `inset <dx> <dy> 0 [spread2]`
  //    with max(|dx|, |dy|) + max(0, spread2) <= S completely covers and erases
  //    the inner highlight/bevel (turning a 3D chip/button into a flat box).
  const parseInsetLayer = (layer) => {
    const stripped = layer.replace(/\b(?:rgba?|hsla?|color-mix|light-dark)\([^()]*\)/gi, " ").trim();
    const tokens = stripped.split(/\s+/).filter(Boolean);
    if (!tokens.includes("inset")) return null;
    const nums = [];
    for (const tok of tokens) {
      if (tok === "0") nums.push(0);
      else if (/^-?\d+(?:\.\d+)?px$/i.test(tok)) nums.push(parseFloat(tok));
    }
    if (nums.length < 2) return null;
    const [dx, dy, blur = 0, spread = 0] = nums;
    return { dx, dy, blur, spread };
  };
  const scanShadowOcclusions = (sheets) => {
    const hits = [];
    for (const [file, css] of sheets) {
      const rules = parseStyleRules(css);
      const customProps = new Map();
      for (const r of rules) {
        for (const d of parseDeclarations(r.body)) {
          if (d.property.startsWith("--")) customProps.set(d.property, d.value);
        }
      }
      const expandVars = (val, depth = 0) => {
        if (depth > 2 || !val.includes("var(")) return val;
        return val.replace(/var\(\s*(--[A-Za-z0-9_-]+)\s*\)/g, (full, name) =>
          customProps.has(name) ? expandVars(customProps.get(name), depth + 1) : full);
      };
      for (const r of rules) {
        for (const d of parseDeclarations(r.body)) {
          if (d.property !== "box-shadow") continue;
          const expanded = expandVars(d.value);
          if (expanded === "none") continue;
          const layers = splitTopLevelComma(expanded).map(parseInsetLayer);
          for (let i = 0; i < layers.length; i++) {
            const top = layers[i];
            if (!top || top.dx !== 0 || top.dy !== 0 || top.blur !== 0 || top.spread <= 0) continue;
            for (let j = i + 1; j < layers.length; j++) {
              const under = layers[j];
              if (!under || under.blur !== 0) continue;
              const reach = Math.max(Math.abs(under.dx), Math.abs(under.dy)) + Math.max(0, under.spread);
              if (reach > 0 && reach <= top.spread) {
                hits.push(`${file} (${r.selectors[0]}): layer ${i + 1} (inset 0 0 0 ${top.spread}px) occludes layer ${j + 1}`);
              }
            }
          }
        }
      }
    }
    return hits;
  };
  check(scanShadowOcclusions([["bad.css", ".chip { box-shadow: inset 0 0 0 1px #000, inset 1px 1px 0 #fff; }"]]).length === 1 &&
    scanShadowOcclusions([["bad-var.css", ":root { --b: inset 1px 1px 0 #fff; } .btn { box-shadow: inset 0 0 0 1px #000, var(--b); }"]]).length === 1 &&
    scanShadowOcclusions([["ok-tbox.css", ".tbox::after { box-shadow: inset 1px 1px 0 #000, inset 0 0 0 2px #000, inset 3px 3px 0 #fff; }"]]).length === 0,
    "ui-contract: scanShadowOcclusions self-test regressed");

  const surfaceSheets = [
    ["popup.css", read("popup.css")],
    ["options.css", read("options.css")],
    ["library.css", read("library.css")],
    ["md-preview.css", read("md-preview.css")],
    ...ptSheets,
  ];
  const shadowOcclusions = scanShadowOcclusions(surfaceSheets);
  check(shadowOcclusions.length === 0,
    `box-shadow bevel occlusion detected (earlier inset spread ring covers later bevel): [${shadowOcclusions.join("; ")}]`);

  // 2) Bordered sized ::before / ::after box-sizing gate:
  //    `* { box-sizing: border-box }` in popup.css / options.css does NOT match ::before or ::after.
  //    Any ::before / ::after rule in a sheet without a universal pseudo border-box reset that sets
  //    both positive width/height and a 4-sided border must declare box-sizing explicitly.
  const scanPseudoBoxSizing = (sheets) => {
    const hits = [];
    for (const [file, css] of sheets) {
      const rules = parseStyleRules(css);
      const hasPseudoReset = rules.some((r) =>
        r.context.length === 0 &&
        r.selectors.some((s) => s === "*::before" || s === "*:before") &&
        r.selectors.some((s) => s === "*::after" || s === "*:after") &&
        parseDeclarations(r.body).some((d) => d.property === "box-sizing" && d.value === "border-box"));
      if (hasPseudoReset) continue;
      for (const r of rules) {
        if (!r.selectors.some((s) => /::?(?:before|after)$/.test(s))) continue;
        const declMap = new Map(parseDeclarations(r.body).map((d) => [d.property, d.value.trim()]));
        const hasPositiveSize = ["width", "height"].some((p) => {
          const v = declMap.get(p);
          return v && v !== "0" && v !== "0px" && v !== "auto" && v !== "100%";
        });
        const borderVal = declMap.get("border");
        const hasFourSidedBorder = Boolean(borderVal && !/^(?:0|none)\b/.test(borderVal) &&
          !(declMap.has("border-width") && /\b0(?:px)?\b/.test(declMap.get("border-width"))));
        if (hasPositiveSize && hasFourSidedBorder && !declMap.has("box-sizing")) {
          hits.push(`${file} (${r.selectors[0]})`);
        }
      }
    }
    return hits;
  };
  check(scanPseudoBoxSizing([["bad.css", ".switch-track::before { width: 12px; height: 12px; border: 1px solid #000; }"]]).length === 1 &&
    scanPseudoBoxSizing([["ok.css", ".switch-track::before { box-sizing: border-box; width: 12px; height: 12px; border: 1px solid #000; }"]]).length === 0 &&
    scanPseudoBoxSizing([["tick.css", ".chk::after { width: 3px; height: 7px; border: solid #fff; border-width: 0 2px 2px 0; }"]]).length === 0,
    "ui-contract: scanPseudoBoxSizing self-test regressed");
  const pseudoBoxHits = scanPseudoBoxSizing(surfaceSheets);
  check(pseudoBoxHits.length === 0,
    `bordered ::before/::after without explicit box-sizing (defaults to content-box and overflows by 2px): [${pseudoBoxHits.join("; ")}]`);

  // 3) Icon-only button symmetric padding & non-polluted border gate:
  //    Icon-only toolbar/popover buttons must not use asymmetric horizontal padding or
  //    single-side border-left/border-right group dividers on the button element itself.
  const ICON_BTN_SEL_RE = /(?:\.pb-hl-(?:note|quote|explain|dict|seek)-btn|\.header-ic|\.ask-ic|\.skim-ic|\.action-btn\.icon-only|\.xp-(?:resize-grip|dock|pin|close))(?![A-Za-z0-9_-])/;
  const scanIconButtonTraps = (sheets) => {
    const hits = [];
    for (const [file, css] of sheets) {
      for (const r of parseStyleRules(css)) {
        const iconSels = r.selectors.filter((s) => ICON_BTN_SEL_RE.test(s) && !/::?(?:before|after)$/.test(s));
        if (!iconSels.length) continue;
        const declMap = new Map(parseDeclarations(r.body).map((d) => [d.property, d.value.trim()]));
        const pad = declMap.get("padding");
        if (pad) {
          const parts = pad.split(/\s+/);
          if (parts.length === 4 && parts[1] !== parts[3]) {
            hits.push(`${file} (${iconSels[0]}): asymmetric horizontal padding "${pad}"`);
          }
        }
        const pl = declMap.get("padding-left") ?? declMap.get("padding-inline-start");
        const pr = declMap.get("padding-right") ?? declMap.get("padding-inline-end");
        if ((pl !== undefined || pr !== undefined) && pl !== pr) {
          hits.push(`${file} (${iconSels[0]}): unmatched directional inline padding (${pl ?? "unset"} vs ${pr ?? "unset"})`);
        }
        for (const side of ["border-left", "border-right", "border-inline-start", "border-inline-end"]) {
          const bv = declMap.get(side);
          if (bv && !/^(?:0|none)\b/.test(bv) && !declMap.has("border")) {
            hits.push(`${file} (${iconSels[0]}): single-side separator "${side}: ${bv}" on button box`);
          }
        }
      }
    }
    return hits;
  };
  check(scanIconButtonTraps([["bad1.css", ".pb-hl-dict-btn { padding: 0 4px 0 8px; }"]]).length === 1 &&
    scanIconButtonTraps([["bad2.css", ".pb-hl-note-btn + .pb-hl-explain-btn { border-left: 1px solid var(--border); }"]]).length === 1 &&
    scanIconButtonTraps([["ok.css", ".pb-hl-dict-btn { width: 22px; height: 22px; padding: 0; }"]]).length === 0,
    "ui-contract: scanIconButtonTraps self-test regressed");
  const iconTrapHits = scanIconButtonTraps(surfaceSheets);
  check(iconTrapHits.length === 0,
    `icon-only button geometry/separator violation: [${iconTrapHits.join("; ")}]`);

  // 4) Platinum full-height listbox cap & switch copy-only anchor contracts:
  const ptListboxBtn = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) .listbox-btn');
  const ptListboxIc = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) .listbox-btn > .btn-ic');
  check(ptListboxBtn.get("grid-template-rows") === "minmax(0, 1fr)" &&
    ptListboxBtn.get("align-content") === "stretch" &&
    ptListboxIc.get("box-shadow") === "none",
    "platinum-controls.css: .listbox-btn must stretch its single grid row track (grid-template-rows: minmax(0, 1fr); align-content: stretch) and keep .btn-ic free of competing box-shadow");
  check(!optionsCss.includes("--pbp-switch-answer") && optionsCss.includes("--pbp-switch-copy-bottom"),
    "options.css: .switch-track must anchor to static copy line-box edges (--pbp-switch-copy-bottom), never to nodes inside details::details-content");

  // 5) Unified <details> > <summary> disclosure contract across all surfaces:
  //    (a) no legacy 0x0 border-wedge triangles on summary::before/::after;
  //    (b) every interactive non-help `> summary` rule setting cursor:pointer must suppress
  //        the UA marker via list-style:none + ::-webkit-details-marker { display: none }.
  const scanDisclosureSummaries = (sheets) => {
    const hits = [];
    for (const [file, css] of sheets) {
      const rules = parseStyleRules(css);
      const listNonePrefixes = new Set();
      const webkitMarkerPrefixes = new Set();
      const normSummarySel = (s) => s.trim().replace(/^details(?=[.#\[])/, "");
      for (const r of rules) {
        const decls = new Map(parseDeclarations(r.body).map((d) => [d.property, d.value.trim()]));
        for (const sel of r.selectors) {
          if (/summary::?(?:before|after)$/.test(sel)) {
            if (decls.get("width") === "0" && decls.get("height") === "0" &&
                [...decls.entries()].some(([k, v]) => k.startsWith("border-") && /\bsolid\b/.test(v))) {
              hits.push(`${file} (${sel}): legacy 0x0 border-wedge triangle (use rotating chevron family)`);
            }
          }
          if (/> *\bsummary::-webkit-details-marker$/.test(sel) && decls.get("display") === "none") {
            webkitMarkerPrefixes.add(normSummarySel(sel.replace(/::-webkit-details-marker$/, "")));
          }
          if (/> *\bsummary$/.test(sel) && decls.get("list-style") === "none") {
            listNonePrefixes.add(normSummarySel(sel));
          }
        }
      }
      for (const r of rules) {
        const decls = new Map(parseDeclarations(r.body).map((d) => [d.property, d.value.trim()]));
        if (decls.get("cursor") !== "pointer") continue;
        for (const sel of r.selectors) {
          if (!/> *\bsummary$/.test(sel) || /\.context-help\b/.test(sel)) continue;
          const key = normSummarySel(sel);
          if (!listNonePrefixes.has(key) || !webkitMarkerPrefixes.has(key)) {
            hits.push(`${file} (${key}): interactive > summary missing list-style:none or ::-webkit-details-marker { display: none }`);
          }
        }
      }
    }
    return hits;
  };
  check(
    scanDisclosureSummaries([["bad-tri.css", ".more > summary { cursor: pointer; list-style: none; } .more > summary::-webkit-details-marker { display: none; } .more > summary::before { width: 0; height: 0; border-left: 5px solid currentColor; }"]]).length === 1 &&
    scanDisclosureSummaries([["bad-ua.css", "#desc > summary { cursor: pointer; color: inherit; }"]]).length === 1 &&
    scanDisclosureSummaries([["ok.css", ".disc > summary { cursor: pointer; list-style: none; } .disc > summary::-webkit-details-marker { display: none; } .disc > summary::after { width: 6px; height: 6px; border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor; }"]]).length === 0,
    "ui-contract: scanDisclosureSummaries self-test regressed");
  const summaryHits = scanDisclosureSummaries(surfaceSheets);
  check(summaryHits.length === 0,
    `disclosure <summary> contract violation: [${summaryHits.join("; ")}]`);

  // 6) setBtnIcon(btn, icon, "") empty-span flex-gap immunity across all 4 surfaces
  // (while preserving CSS-border triangles .send-tri and .rail-sec-tri inside Reader buttons):
  for (const [file, css] of [["popup.css", popupCss], ["options.css", optionsCss], ["library.css", libraryCss]]) {
    check(declarationValueMap(css, ".btn > span:empty:not(.btn-ic)").get("display") === "none",
      `${file}: missing .btn > span:empty:not(.btn-ic) { display: none } (setBtnIcon empty label shifts icon-only buttons off-center via flex gap)`);
  }
  check(declarationValueMap(surfaceSheets[3][1], ".action-btn > span:empty:not(.btn-ic, .send-tri, .rail-sec-tri)").get("display") === "none",
    "md-preview.css: missing .action-btn > span:empty:not(.btn-ic, .send-tri, .rail-sec-tri) { display: none } (must suppress empty labels without hiding .send-tri dropdown carets)");

  // 7) Theme preset row layout, Platinum first in Adaptive with Apple icon, & no unselected swatch dots:
  check(!optionsCss.includes("--variant-swatch") &&
    declarationValueMap(optionsCss, ".theme-preset-btn::before").size === 0 &&
    declarationValueMap(optionsCss, ".theme-preset-btn.active::before").has("content") &&
    declarationValueMap(optionsCss, ".theme-preset-groups > .theme-presets-group > .fg-actions:only-child").get("grid-column") === "1 / -1" &&
    /<span id="theme-group-adaptive"[\s\S]{0,240}<div class="fg-actions">\s*<button class="btn btn-sm theme-preset-btn" data-theme="platinum" aria-pressed="false"><span class="btn-ic" data-ic="apple"><\/span><span>Platinum<\/span><\/button>/.test(optionsHtml) &&
    sharedJs.includes("apple: '<svg viewBox=\"0 0 24 24\""),
    "options.css/options.html: theme preset pills must not draw unselected swatch dots, must keep .active::before check, span 'No preset' across 1 / -1, and place Platinum first in Adaptive with PBP_ICONS.apple");

  // 8) Platinum systemic architecture & live-#id verification gate:
  const ptRules = parseStyleRules(ptControlsCss);
  // 8a) Every #id selector in platinum-controls.css must exist in shipped HTML/JS (catches #search-input-box typos).
  const shippedDomSources = readdirSync(root)
    .filter((f) => f.endsWith(".html") || f.endsWith(".js"))
    .map((f) => read(f));
  const hasShippedId = (id) => {
    const base = id.replace(/-(?:btn|pop)$/, "");
    return shippedDomSources.some((src) =>
      src.includes(`id="${id}"`) || src.includes(`id='${id}'`) ||
      src.includes(`.id = "${id}"`) || src.includes(`.id = '${id}'`) ||
      src.includes(`"#${id}"`) || src.includes(`'#${id}'`) ||
      src.includes(`id="${base}"`) || src.includes(`.id = "${base}"`));
  };
  check(!hasShippedId("search-input-box") && hasShippedId("search-input"),
    "ui-contract: hasShippedId self-test regressed");
  const ptIds = new Set();
  for (const r of ptRules) {
    for (const sel of r.selectors) {
      for (const m of sel.matchAll(/#([A-Za-z_-][A-Za-z0-9_-]*)/g)) ptIds.add(m[1]);
    }
  }
  const deadPtIds = [...ptIds].filter((id) => !hasShippedId(id)).map((id) => `#${id}`);
  check(deadPtIds.length === 0,
    `platinum-controls.css references non-existent DOM #id(s) (typo/stale selector): [${deadPtIds.join("; ")}]`);

  // 8b) Window-local --opt-bg / --lib-bg rebinding & sticky .vocab-ref-foot bottom sync:
  const ptPanelActive = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) .panel.active');
  const ptListPane = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) :is(.vocab-list-pane, .notes-list-pane, .ask-library-index)');
  const ptDetailPane = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) :is(.vocab-detail-pane, .notes-detail-pane, .ask-library-pane)');
  const ptRefFoot = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) .vocab-ref-foot');
  const padParts = (ptDetailPane.get("padding") || "").trim().split(/\s+/);
  const detailPadBottom = ptDetailPane.get("padding-bottom") || (padParts.length === 3 ? padParts[2] : padParts.length === 4 ? padParts[2] : "");
  check(ptPanelActive.get("--opt-bg") === "var(--pt-paper)" &&
    ptListPane.get("--lib-bg") === "var(--pt-win)" &&
    ptDetailPane.get("--lib-bg") === "var(--pt-paper)" &&
    detailPadBottom && ptRefFoot.get("bottom") === `-${detailPadBottom}`,
    `platinum-controls.css: window panes must locally rebind --opt-bg/--lib-bg and sync .vocab-ref-foot bottom (${ptRefFoot.get("bottom")}) to -padding-bottom (-${detailPadBottom})`);

  // 8c) Boolean .btn partition completeness, .vocab-group-step passenger exclusion, optical-hang reset & Reader --danger bridge:
  const ptReaderRoot = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"]');
  const ptHangStart = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) :is(.lib-hang-start, .vocab-manage-row > .vocab-manage-groups:not([hidden]) + .vocab-edit-groups)');
  const ptHangDictMore = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) #vocab-ref-result .xp-dict-more');
  const ptHangEnd = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) .lib-hang-end');
  const hasDangerGhostExclusionHole = ptRules.some((r) => r.selectors.some((s) => /\.btn\.danger:not\([^)]*\.ghost/.test(s)));
  const excludesGroupStepPassenger = ptRules.some((r) => r.selectors.some((s) => /\.btn:not\([^)]*\.vocab-group-step/.test(s)));
  check(ptReaderRoot.has("--danger") &&
    ptHangStart.get("margin-inline-start") === "0" &&
    ptHangDictMore.get("margin-inline-start") === "0" &&
    ptHangEnd.get("margin-inline-end") === "0" &&
    !hasDangerGhostExclusionHole &&
    excludesGroupStepPassenger,
    "platinum-controls.css: must bridge Reader --danger, zero .lib-hang-start/.lib-hang-end/#vocab-ref-result .xp-dict-more margins, cover .btn.danger.ghost without exclusion holes, and exclude .vocab-group-step from standalone .btn bevels");

  // 8d) Promoted link-button bevel clearance, #export-summary group-shadow exclusion, & sunken list-row exclusion gate:
  // Any text button whose flat-surface base rule resets `padding: 0` must restore >=6px horizontal
  // padding + `text-decoration: none` when promoted to a 3D Platinum button, #export-summary must
  // never inherit .msg-bar's white group box-shadow ring, and sunken history list-row triggers
  // (.pp-rh-open, .rh-open) must never be lumped into raised bevel buttons.
  const ptActionLink = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) button.action-link');
  const ptReaderMore = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] .xp-dict-more');
  const ptPopupUtil = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) :is(button.add-all-link, button.regen-link, button.clear-all-link, button.offline-clear)');
  const ptImgFixBtn = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] .pbp-img-fix-btn');
  const ptMsgBarPlain = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] .msg-bar');
  const ptMsgBarScoped = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] .msg-bar:not(:where(#export-summary))');
  const readerExportSummary = declarationValueMap(surfaceSheets[3][1], "#export-summary");
  const readerExpScope = declarationValueMap(surfaceSheets[3][1], ".exp-scope");
  const minHorizPadPx = (map) => {
    const raw = (map.get("padding-inline") || map.get("padding") || "").trim().split(/\s+/);
    const h = raw.length >= 2 ? raw[1] : raw[0] || "";
    return h.endsWith("px") ? parseFloat(h) : 0;
  };
  const bevelLeaksListRowOpen = ptRules.some((r) =>
    r.body.includes("--pt-mini-bevel") && r.selectors.some((s) => s.includes(".pp-rh-open") || s.includes(".rh-open")));
  check(minHorizPadPx(ptActionLink) >= 8 && ptActionLink.get("text-decoration") === "none" &&
    minHorizPadPx(ptReaderMore) >= 8 && ptReaderMore.get("text-decoration") === "none" &&
    minHorizPadPx(ptPopupUtil) >= 6 && ptPopupUtil.get("text-decoration") === "none" &&
    minHorizPadPx(ptImgFixBtn) >= 6 && ptImgFixBtn.get("text-decoration") === "none" &&
    ptMsgBarPlain.size === 0 && ptMsgBarScoped.has("box-shadow") &&
    readerExportSummary.get("box-shadow") === "none" &&
    readerExpScope.get("margin-bottom") === "var(--sp-2)" &&
    !bevelLeaksListRowOpen,
    "platinum-controls.css / md-preview.css: promoted link buttons (.action-link, .xp-dict-more, .add-all-link/.regen-link/.clear-all-link/.offline-clear, .pbp-img-fix-btn) must restore >=6..8px padding + text-decoration:none, #export-summary must exclude .msg-bar group-shadow, .exp-scope must keep margin-bottom, and .pp-rh-open/.rh-open must stay list rows");

  // 8e) Pinboard.in shared (classic-list-v2.mjs) & Platinum (_patterns.mjs) composer invariants:
  const classicComposerSrc = readFileSync(resolve(root, "docs/theme-surface/composers/classic-list-v2.mjs"), "utf8");
  const patternsComposerSrc = readFileSync(resolve(root, "docs/theme-surface/composers/_patterns.mjs"), "utf8");
  check(
    classicComposerSrc.includes("#top_next_prev, #bottom_next_prev") &&
    classicComposerSrc.includes("display: flow-root !important") &&
    classicComposerSrc.includes("#right_bar, #search_right_bar") &&
    classicComposerSrc.includes(".bookmark > #edit_bookmark_form { flex: 1 1 0% !important;") &&
    classicComposerSrc.includes("#profile_left_column > div:first-child:not(.service_box)") &&
    patternsComposerSrc.includes('select:not([hidden]):not([multiple]):not([size]), select:not([hidden]):not([multiple])[size="0"], select:not([hidden]):not([multiple])[size="00"], select:not([hidden]):not([multiple])[size="1"], select:not([hidden]):not([multiple])[size="01"]') &&
    patternsComposerSrc.includes("background-position: right 6px center, right 17px center !important") &&
    patternsComposerSrc.includes("@supports selector(::picker(select))") &&
    patternsComposerSrc.includes(':is(:open, :open:hover):not(:disabled, [aria-disabled="true"])') &&
    patternsComposerSrc.includes('input[type="checkbox"]:not([hidden]), input[type="radio"]:not([hidden])') &&
    patternsComposerSrc.includes('input[type="checkbox"]:not([hidden]):indeterminate::after') &&
    patternsComposerSrc.includes("@media (forced-colors: active)") &&
    patternsComposerSrc.includes("scrollbar-color: auto !important") &&
    patternsComposerSrc.includes("background-clip: content-box, content-box, border-box") &&
    patternsComposerSrc.includes("inset 0 0 0 1px ${chipBorder}, inset 2px 2px 0 ${chipGlint}") &&
    patternsComposerSrc.includes("#search_right_bar::before") &&
    patternsComposerSrc.includes("#profile_left_column > div:first-child:not(.service_box)::before") &&
    patternsComposerSrc.includes(".bookmark > #edit_bookmark_form { flex: 1 1 0% !important;"),
    "composers (classic-list-v2.mjs / _patterns.mjs): must clear #top_next_prev float gap, style #search_right_bar & #profile_left_column card, flex-fit .bookmark > #edit_bookmark_form, reset scrollbar-color:auto, guard [hidden]/multi-select, and keep Platinum forced-colors & 4-7-4 controls intact");

  // 8f) Platinum Reader .doc-body must preserve video-mode dual-column workspace width:
  const ptVideoDocBody = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] body.video-mode:not(.raw-active) .doc-body');
  check(ptVideoDocBody.get("max-width") === "min(2160px, 100%)",
    'platinum-controls.css: html[data-reader-theme="platinum"] body.video-mode:not(.raw-active) .doc-body must keep max-width: min(2160px, 100%)');

  // 8g) Platinum 5-surface Gray ::selection parity, 20x20 compact icon-button tier + ::before (-3px) hit box,
  //     lightweight #reader-bookmark-section > .bookmark-badge (no .rail-ident a.bookmark-badge),
  //     squared highlight swatches, quiet .hl-item-del, & #kbd-help-pop uncapped viewport height:
  const ptSelLight = declarationValueMap(ptControlsCss, 'html[data-theme="platinum-light"] ::selection');
  const ptSelDark = declarationValueMap(ptControlsCss, 'html[data-theme="platinum-dark"] ::selection');
  const ptSelReader = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] ::selection');
  const ptBookmarkBadge = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] #reader-bookmark-section > .bookmark-badge');
  const readerBookmarkBadge = declarationValueMap(surfaceSheets[3][1], "#reader-bookmark-section > .bookmark-badge");
  const readerBookmarkIc = declarationValueMap(surfaceSheets[3][1], ".reader-bookmark-ic.action-btn");
  const readerBookmarkIcBefore = declarationValueMap(surfaceSheets[3][1], ".reader-bookmark-ic::before");
  const railSecOpen = declarationValueMap(surfaceSheets[3][1], ".rail-sec-open");
  const railSecOpenBefore = declarationValueMap(surfaceSheets[3][1], ".rail-sec-open::before");
  const hlCardAiBtn = declarationValueMap(surfaceSheets[3][1], ".hl-card-ai-explain");
  const askIc = declarationValueMap(surfaceSheets[3][1], ".ask-ic");
  const skimIc = declarationValueMap(surfaceSheets[3][1], ".skim-ic");
  const popupHeaderIc = declarationValueMap(surfaceSheets[0][1], ".header-bar .header-ic");
  const popupHeaderIcBefore = declarationValueMap(surfaceSheets[0][1], ".header-bar .header-ic::before");
  const ptPopupHeaderIc = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) .header-bar .header-ic');
  const ptHlBarDot = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] #pb-hl-bar .pb-hl-dot');
  const ptHlCardDot = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] #pb-hl-card .hl-card-dot');
  const ptHlList = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] .hl-list:not(:empty)');
  const ptHlItemDelRest = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] .hl-item-del');
  const hlCardNote = declarationValueMap(surfaceSheets[3][1], ".hl-card-note");
  const kbdHelpPop = declarationValueMap(surfaceSheets[3][1], "#kbd-help-pop");
  check(
    ptSelLight.get("background") === "#b8b8b8" && ptSelLight.get("color") === "#111111" &&
    ptSelDark.get("background") === "#383838" && ptSelDark.get("color") === "#ffffff" &&
    ptReaderRoot.get("--selection") === "light-dark(#b8b8b8, #383838)" &&
    ptSelReader.get("background") === "var(--selection)" &&
    !surfaceSheets[3][1].includes(".rail-ident a.bookmark-badge") &&
    !ptControlsCss.includes(".rail-ident a.bookmark-badge") &&
    ptBookmarkBadge.get("box-shadow") === "none" &&
    readerBookmarkBadge.get("height") === "20px" &&
    readerBookmarkIc.get("width") === "20px" && readerBookmarkIcBefore.get("inset") === "-3px" &&
    railSecOpen.get("width") === "20px" && railSecOpenBefore.get("inset") === "-3px" &&
    hlCardAiBtn.get("width") === "20px" && askIc.get("width") === "20px" && skimIc.get("width") === "20px" &&
    popupHeaderIc.get("width") === "var(--pp-control-h-sm)" && popupHeaderIc.get("height") === "var(--pp-control-h-sm)" &&
    popupHeaderIcBefore.get("inset") === "-3px" &&
    ptPopupHeaderIc.get("box-shadow") === "var(--pt-mini-bevel)" &&
    ptHlBarDot.get("border-radius") === "2px" && ptHlCardDot.get("border-radius") === "2px" &&
    ptHlList.get("background") === "var(--pt-paper)" &&
    ptHlItemDelRest.get("box-shadow") === "none" &&
    hlCardNote.get("field-sizing") === "content" && hlCardNote.has("max-height") &&
    kbdHelpPop.get("max-height") === "calc(100dvh - 2 * var(--sp-4))",
    "platinum-controls.css / md-preview.css / popup.css: compact secondary icon buttons must unify on 20x20 (+ ::before -3px & Platinum --pt-mini-bevel), .bookmark-badge must live inside #reader-bookmark-section without .rail-ident duplication, and Platinum Gray ::selection / highlight / #kbd-help-pop invariants must hold");

  // 8h) Systemic retrospective guardrails:
  //   (i)   POPUP_THEME_MAP <-> render-audit-checklist.mjs THEMES completeness (only platinum-light/dark may opt out as windowed 3D exception);
  //   (ii)  All site pilots' selection-bg must be perceptually distinct (> 1.02:1) from BOTH bg and bg-surface in every mode;
  //   (iii) Platinum's .btn push-button :is(...) selector must carry 0 ID specificity (no un-:where()'d #id inflating .btn above #submit-btn.saved-success/.save-error) and must exclude .saved-success & .save-error;
  //   (iv)  Platinum Library scrollable panes with sticky ::before titlebars must set scroll-padding-top so Tab/scrollIntoView never hides controls under the bar.
  const WINDOWED_THEME_EXCEPTIONS = new Set(["platinum-light", "platinum-dark"]);
  const renderAuditSet = new Set(RENDER_AUDIT_THEMES.filter(Boolean));
  const popupThemeKeys = POPUP_THEME_MAP.map((entry) => entry.id);
  const popupThemeSet = new Set(popupThemeKeys);
  const missingInRenderAudit = popupThemeKeys.filter((k) => !renderAuditSet.has(k) && !WINDOWED_THEME_EXCEPTIONS.has(k));
  const unknownInRenderAudit = [...renderAuditSet].filter((k) => !popupThemeSet.has(k));
  check(missingInRenderAudit.length === 0 && unknownInRenderAudit.length === 0,
    `render-audit-checklist.mjs THEMES drifted from POPUP_THEME_MAP: missing=[${missingInRenderAudit.join(", ")}], unknown=[${unknownInRenderAudit.join(", ")}]`);

  const resolveSelOnHost = (raw, hostRgb) => {
    if (/^#[0-9a-fA-F]{6}$/.test(raw)) return hexToRgb(raw);
    if (/^#[0-9a-fA-F]{8}$/.test(raw)) {
      const fgRgb = hexToRgb(raw.slice(0, 7));
      const alpha = parseInt(raw.slice(7, 9), 16) / 255;
      return fgRgb.map((c, i) => Math.round(c * alpha + hostRgb[i] * (1 - alpha)));
    }
    return null;
  };
  const pilotDir = resolve(root, "docs/theme-surface/pilots");
  const selectionViolations = [];
  for (const name of readdirSync(pilotDir).filter((f) => f.endsWith(".tokens.json")).sort()) {
    const pilot = JSON.parse(readFileSync(resolve(pilotDir, name), "utf8"));
    const modesToCheck = [["base", pilot.palette]];
    if (pilot.modes?.dark?.palette) modesToCheck.push(["dark", { ...pilot.palette, ...pilot.modes.dark.palette }]);
    for (const [label, pal] of modesToCheck) {
      if (!pal?.["selection-bg"] || !pal["selection-bg"].startsWith("#")) continue;
      const bgRgb = hexToRgb(pal.bg);
      const surfRgb = hexToRgb(pal["bg-surface"]);
      const selOnBg = resolveSelOnHost(pal["selection-bg"], bgRgb);
      const selOnSurf = resolveSelOnHost(pal["selection-bg"], surfRgb);
      if (selOnBg && contrast(selOnBg, bgRgb) <= 1.02) {
        selectionViolations.push(`${name} (${label}): selection-bg ${pal["selection-bg"]} is indistinguishable from bg ${pal.bg}`);
      }
      if (selOnSurf && contrast(selOnSurf, surfRgb) <= 1.02) {
        selectionViolations.push(`${name} (${label}): selection-bg ${pal["selection-bg"]} is indistinguishable from bg-surface ${pal["bg-surface"]}`);
      }
    }
  }
  check(selectionViolations.length === 0, `site pilot ::selection visibility failure: [${selectionViolations.join("; ")}]`);

  const ptBtnRules = parseStyleRules(ptControlsCss).filter((r) =>
    r.context.length === 0 && r.selectors.some((s) => s.includes(".btn:not(") && s.includes(".action-btn:not(")));
  check(ptBtnRules.length === 4, `platinum-controls.css: expected 4 .btn/.action-btn push-button rules (rest/hover/active/disabled), found ${ptBtnRules.length}`);
  for (const r of ptBtnRules) {
    const btnBranch = r.selectors.find((s) => s.includes(".btn:not("));
    const spec = selectorSpecificity(btnBranch);
    check(spec[0] === 0 && btnBranch.includes(".saved-success") && btnBranch.includes(".save-error"),
      `platinum-controls.css:${r.lineNum}: .btn push-button selector must have 0 ID specificity (got (${spec.join(",")})) and exclude .saved-success/.save-error so #submit-btn state feedback is never overwritten`);
  }

  const ptLibScrollPad = declarationValueMap(
    read("platinum-responsive.css"),
    'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) :is(.vocab-detail-pane, .notes-detail-pane, .ask-library-pane, .vocab-list-pane, .notes-list-pane, .ask-library-index)',
    { context: ["@media (min-width: 861px)"] },
  );
  check(parseInt(ptLibScrollPad.get("scroll-padding-top") || "0", 10) >= 24,
    "platinum-responsive.css: Library panes with sticky ::before titlebars must set scroll-padding-top >= 24px at min-width: 861px");

  // 8i) Self-contained platinum-ui static anti-trap & Gray zero-purple gates:
  //   (1) Zero purple/lavender across platinum-controls.css, platinum-{light,dark}.tokens.json,
  //       composePatterns() output, and shipped PINBOARD_THEMES["platinum-*"].css (string-aware comment stripping);
  //   (2) R=G=B neutral lock on Platinum pilot neutral palette & ui.popup keys;
  //   (3) Recursive :is()/:not() un-:where()'d #id specificity guard across all rules in platinum-controls.css;
  //   (4) ::before/::after box-sizing: border-box guard when setting width/height/inset;
  //   (5) box-shadow bevel occlusion guard (including var() indirection);
  //   (6) Reader & Library prose/video polish (.pbv-play 3px bevel, framed 1px tables + 6px/10px padding, sunken pre + opaque .pb-copy-code).
  const FORBIDDEN_PURPLE_RE = /#(?:9999ff|ccccff|dcdcff|333399|3d3dad|4b4bb8|5c5c9e|9e9eff|9494ff|a9a9ff|b3b3ff|32325c|2b2b4e|6666aa|8585cc|b4b4ff|282831|353540|2b2b34|1f1f26|2a2a33)\b/i;
  const stripCssCommentsSafe = (cssText) => {
    let out = "";
    let i = 0;
    let quote = null;
    while (i < cssText.length) {
      const ch = cssText[i];
      if (quote) {
        out += ch;
        if (ch === "\\" && i + 1 < cssText.length) out += cssText[++i];
        else if (ch === quote) quote = null;
        i++;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        out += ch;
        i++;
      } else if (ch === "/" && cssText[i + 1] === "*") {
        out += "  ";
        i += 2;
        while (i < cssText.length && !(cssText[i] === "*" && cssText[i + 1] === "/")) {
          out += cssText[i] === "\n" ? "\n" : " ";
          i++;
        }
        if (i < cssText.length) {
          out += "  ";
          i += 2;
        }
      } else {
        out += ch;
        i++;
      }
    }
    return out;
  };
  const ptLightPilotRaw = read("docs/theme-surface/pilots/platinum-light.tokens.json");
  const ptDarkPilotRaw = read("docs/theme-surface/pilots/platinum-dark.tokens.json");
  const ptLightPilot = JSON.parse(ptLightPilotRaw);
  const ptDarkPilot = JSON.parse(ptDarkPilotRaw);
  const shippedSiteThemes = runInNewContext(`${read("pinboard-themes.js")}; PINBOARD_THEMES`);
  const purpleSources = [
    ...ptSheets.map(([file, css]) => [file, stripCssCommentsSafe(css)]),
    ["platinum-light.tokens.json", ptLightPilotRaw],
    ["platinum-dark.tokens.json", ptDarkPilotRaw],
    ["patternsLayer(platinum-light)", stripCssCommentsSafe(patternsLayer(ptLightPilot))],
    ["patternsLayer(platinum-dark)", stripCssCommentsSafe(patternsLayer(ptDarkPilot))],
    ["pinboard-themes.js#platinum-light", stripCssCommentsSafe(shippedSiteThemes["platinum-light"].css)],
    ["pinboard-themes.js#platinum-dark", stripCssCommentsSafe(shippedSiteThemes["platinum-dark"].css)],
  ];
  const purpleHits = [];
  for (const [label, src] of purpleSources) {
    if (FORBIDDEN_PURPLE_RE.test(src)) purpleHits.push(label);
  }
  check(
    FORBIDDEN_PURPLE_RE.test("#ccccff") &&
    FORBIDDEN_PURPLE_RE.test("#333399") &&
    FORBIDDEN_PURPLE_RE.test(stripCssCommentsSafe('.a::before{content:"/*"}.b{color:#ccccff}.c::before{content:"*/"}')) &&
    !FORBIDDEN_PURPLE_RE.test(stripCssCommentsSafe('/* #ccccff */ .a { color: #1d4496; }')) &&
    purpleHits.length === 0,
    `Platinum Gray zero-purple ban violated in: [${purpleHits.join("; ")}]`);

  const NEUTRAL_PILOT_KEYS = [
    "bg", "bg-surface", "fg", "fg-strong", "muted", "muted-soft", "metadata-fg",
    "border", "border-subtle", "btn-bg", "btn-bg-hover", "btn-fg",
    "sidebar-btn-bg", "sidebar-btn-hover", "sidebar-tag-fg", "sidebar-tag-hover",
    "tag-fg", "selection-bg", "selection-fg", "scrollbar-track", "scrollbar-thumb", "scrollbar-thumb-hover",
  ];
  const nonNeutralPilotHits = [];
  for (const [label, pilot] of [["platinum-light", ptLightPilot], ["platinum-dark", ptDarkPilot]]) {
    for (const k of NEUTRAL_PILOT_KEYS) {
      const hex = pilot.palette?.[k];
      if (!hex || !/^#[0-9a-fA-F]{6}$/.test(hex)) continue;
      const [r, g, b] = hexToRgb(hex);
      if (r !== g || g !== b) nonNeutralPilotHits.push(`${label}.palette.${k}=${hex}`);
    }
    for (const [mode, overrides] of Object.entries(pilot.ui?.popup || {})) {
      for (const [k, hex] of Object.entries(overrides || {})) {
        if (k === "accent" || k === "on-accent" || k === "link" || !/^#[0-9a-fA-F]{6}$/.test(hex)) continue;
        const [r, g, b] = hexToRgb(hex);
        if (r !== g || g !== b) nonNeutralPilotHits.push(`${label}.ui.popup.${mode}.${k}=${hex}`);
      }
    }
  }
  check(nonNeutralPilotHits.length === 0,
    `Platinum pilot R=G=B neutral chassis lock violated: [${nonNeutralPilotHits.join("; ")}]`);

  const stripWhereBlocks = (sel) => {
    let out = "";
    for (let i = 0; i < sel.length;) {
      if (sel.slice(i, i + 7).toLowerCase() === ":where(") {
        i = closeOfBracket(sel, i + 6) + 1;
      } else {
        out += sel[i++];
      }
    }
    return out;
  };
  const hasUnwrappedIdInIsOrNot = (sel) => {
    const clean = stripWhereBlocks(sel);
    for (let i = 0; i < clean.length; i++) {
      if (clean[i] !== ":") continue;
      const m = /^:(?:is|not)\(/i.exec(clean.slice(i));
      if (!m) continue;
      const open = i + m[0].length - 1;
      const close = closeOfBracket(clean, open);
      const inner = clean.slice(open + 1, close);
      // Skip attribute selectors [href="#fn:"] before checking #id tokens
      let scrubbed = "";
      for (let j = 0; j < inner.length;) {
        if (inner[j] === "[") j = closeOfBracket(inner, j) + 1;
        else scrubbed += inner[j++];
      }
      if (/#[A-Za-z_-]/.test(scrubbed)) return true;
    }
    return false;
  };
  const resolveStaticCssVarsAll = (val, propCandidates, localDecls, depth = 0) => {
    if (!val || depth > 5 || !val.includes("var(")) return [val];
    for (let i = 0; i < val.length; i++) {
      if (val.slice(i, i + 4).toLowerCase() === "var(") {
        const close = closeOfBracket(val, i + 3);
        const inner = val.slice(i + 4, close);
        const parts = splitTopLevelComma(inner);
        const name = (parts[0] || "").trim();
        const fb = parts.slice(1).join(", ").trim();
        const prefix = val.slice(0, i);
        const suffix = val.slice(close + 1);
        const cands = localDecls?.has(name)
          ? [localDecls.get(name)]
          : (propCandidates.get(name)?.size ? [...propCandidates.get(name)] : (fb ? [fb] : []));
        if (!cands.length) return [val];
        const out = new Set();
        for (const c of cands) {
          for (const exp of resolveStaticCssVarsAll(`${prefix}${c}${suffix}`, propCandidates, localDecls, depth + 1)) {
            out.add(exp);
          }
        }
        return [...out];
      }
    }
    return [val];
  };
  const scanPtStaticAntiTraps = (cssText) => {
    const issues = [];
    const stripped = stripCssCommentsSafe(cssText);
    let braceDepth = 0;
    let parenDepth = 0;
    let quote = null;
    for (let i = 0; i < stripped.length; i++) {
      const ch = stripped[i];
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "{") braceDepth++;
      else if (ch === "}") { braceDepth--; if (braceDepth < 0) { issues.push("unbalanced closing '}'"); break; } }
      else if (ch === "(") parenDepth++;
      else if (ch === ")") { parenDepth--; if (parenDepth < 0) { issues.push("unbalanced closing ')'"); break; } }
    }
    if (braceDepth > 0) issues.push(`${braceDepth} unclosed '{'`);
    if (parenDepth > 0) issues.push(`${parenDepth} unclosed '('`);

    const parsedRules = parseStyleRules(cssText);
    const classifyThemeScope = (r) => {
      const ctxStr = r.context.join(" ");
      const selStr = r.selectors.join(", ");
      const mentionsLight = selStr.includes("platinum-light") || ctxStr.includes("prefers-color-scheme: light");
      const mentionsDark = selStr.includes("platinum-dark") || ctxStr.includes("prefers-color-scheme: dark");
      if (mentionsLight && !mentionsDark) return { light: true, dark: false };
      if (mentionsDark && !mentionsLight) return { light: false, dark: true };
      return { light: true, dark: true };
    };
    const lightPropCandidates = new Map();
    const darkPropCandidates = new Map();
    for (const r of parsedRules) {
      const sc = classifyThemeScope(r);
      for (const d of parseDeclarations(r.body)) {
        if (d.property.startsWith("--") && d.value.trim() && d.value.trim() !== "initial") {
          const v = d.value.trim();
          if (sc.light) {
            if (!lightPropCandidates.has(d.property)) lightPropCandidates.set(d.property, new Set());
            lightPropCandidates.get(d.property).add(v);
          }
          if (sc.dark) {
            if (!darkPropCandidates.has(d.property)) darkPropCandidates.set(d.property, new Set());
            darkPropCandidates.get(d.property).add(v);
          }
        }
      }
    }
    for (const r of parsedRules) {
      const decls = new Map(parseDeclarations(r.body).map((d) => [d.property, d.value.trim()]));
      const rawBoxShadow = decls.get("box-shadow");
      const sc = classifyThemeScope(r);
      const expandedSet = new Set();
      if (rawBoxShadow) {
        if (sc.light) for (const s of resolveStaticCssVarsAll(rawBoxShadow, lightPropCandidates, decls)) expandedSet.add(s);
        if (sc.dark) for (const s of resolveStaticCssVarsAll(rawBoxShadow, darkPropCandidates, decls)) expandedSet.add(s);
      }
      const expandedShadows = [...expandedSet];
      for (const boxShadow of expandedShadows) {
        if (boxShadow && boxShadow.includes("inset")) {
          const layers = splitTopLevelComma(boxShadow);
          const rings = layers.map((l, idx) => {
            const m = /^inset\s+0(?:px)?\s+0(?:px)?\s+0(?:px)?\s+([1-9]\d*(?:\.\d+)?)px\b/.exec(l);
            return m ? { idx, w: parseFloat(m[1]) } : null;
          }).filter(Boolean);
          const bevels = layers.map((l, idx) => {
            const m = /^inset\s+-?([12])px\s+-?[12]px\b/.exec(l);
            return m ? { idx, w: parseFloat(m[1]) } : null;
          }).filter(Boolean);
          if (rings.some((rg) => bevels.some((bv) => bv.idx > rg.idx && bv.w <= rg.w))) {
            issues.push(`line ${r.lineNum}: box-shadow places solid inset ring before inner bevel (${rawBoxShadow})`);
            break;
          }
        }
      }
      const sizesPseudo = decls.has("width") || decls.has("height") || decls.has("inset");
      for (const sel of r.selectors) {
        if (hasUnwrappedIdInIsOrNot(sel)) {
          issues.push(`line ${r.lineNum} (${sel}): un-:where()'d #id inside :is()/:not() inflates specificity`);
        }
        if (/::(?:before|after)\b/.test(sel) && sizesPseudo && decls.get("box-sizing") !== "border-box") {
          issues.push(`line ${r.lineNum} (${sel}): sized ::before/::after missing box-sizing: border-box`);
        }
      }
    }
    return issues;
  };
  check(
    scanPtStaticAntiTraps(".x:is(.a, #b) { color: #222; }").length === 1 &&
    scanPtStaticAntiTraps(".x:is(.a, .b:not(#c)) { color: #222; }").length === 1 &&
    scanPtStaticAntiTraps(".x::before { width: 12px; height: 12px; }").length === 1 &&
    scanPtStaticAntiTraps(".bad { box-shadow: inset 0 0 0 1px #000, inset 1px 1px 0 #fff; }").length === 1 &&
    scanPtStaticAntiTraps(":root { --r: inset 0 0 0 2px #000; --b: inset 1px 1px 0 #fff; } .bad { box-shadow: var(--r), var(--b); }").length === 1 &&
    scanPtStaticAntiTraps('html[data-theme="platinum-light"] { --s: inset 0 0 0 2px #000; } html[data-theme="platinum-dark"] { --s: inset 1px 1px 0 #444; } .bad { box-shadow: var(--s), inset 1px 1px 0 #fff; }').length === 1 &&
    scanPtStaticAntiTraps('html[data-theme="platinum-dark"] { --s: inset 1px 1px 0 #444; } html[data-theme="platinum-light"] { --s: inset 0 0 0 2px #000; } .bad { box-shadow: var(--s), inset 1px 1px 0 #fff; }').length === 1 &&
    scanPtStaticAntiTraps('html[data-theme="platinum-light"] { --a: inset 0 0 0 2px #000; --b: inset 0 0 0 1px #333; } html[data-theme="platinum-dark"] { --a: inset 1px 1px 0 #fff; --b: inset -1px -1px 0 #000; } .clean { box-shadow: var(--a), var(--b); }').length === 0 &&
    scanPtStaticAntiTraps(".bad)::picker-icon { display: none; }").length >= 1 &&
    scanPtStaticAntiTraps(".ok-chip { box-shadow: inset 0 0 0 1px #000, inset 2px 2px 0 #fff; }").length === 0 &&
    scanPtStaticAntiTraps("#c :is(.a, :where(#d), a[href^=\"#fn:\"])::before { width: 12px; box-sizing: border-box; }").length === 0,
    "ui-contract: scanPtStaticAntiTraps self-test regressed");
  const ptAntiTrapHits = scanPtStaticAntiTraps(ptControlsCss);
  check(ptAntiTrapHits.length === 0,
    `platinum-controls.css static anti-trap violations: [${ptAntiTrapHits.join("; ")}]`);

  const ptPbvPlay = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] .pbv-play');
  const ptReaderPre = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] #rendered-view pre');
  const ptCopyCode = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] .pb-copy-code');
  const ptReaderTbl = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] #rendered-view table');
  const ptAskTbl = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] #ask-thread table');
  const ptLibAskTbl = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) .ask-library-answer table');
  const ptReaderCells = declarationValueMap(ptControlsCss, 'html[data-reader-theme="platinum"] #rendered-view :is(th, td, :is(th, td):is(:first-child, :last-child))');
  const ptLibAskCells = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) .ask-library-answer :is(th, td, :is(th, td):is(:first-child, :last-child))');
  check(
    ptPbvPlay.get("border-radius") === "3px" && (ptPbvPlay.get("box-shadow") || "").includes("var(--pt-btn-shadow)") &&
    ptReaderPre.get("border-radius") === "0" && ptReaderPre.get("box-shadow") === "var(--pt-well-shadow)" &&
    ptCopyCode.get("opacity") === "1" &&
    ptReaderTbl.get("border-radius") === "0" && ptAskTbl.get("border-radius") === "0" && ptLibAskTbl.get("border-radius") === "0" &&
    ptReaderCells.get("padding") === "6px 10px" && ptLibAskCells.get("padding") === "6px 10px",
    "platinum-controls.css: .pbv-play must be a 3px beveled button, #rendered-view pre must be a 0px sunken well with opaque .pb-copy-code, and Reader/Library tables must be 0px framed grids with 6px 10px cell padding");

  const ptSwitchTrack = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) .switch-track');
  const ptSwitchThumb = declarationValueMap(ptControlsCss, 'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) .switch-track::before');
  const ptSwitchCheckedTrack = declarationValueMap(
    ptControlsCss,
    'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) .switch > input:checked:not(:disabled, [aria-disabled="true"]) ~ .switch-track',
  );
  const ptSwitchCheckedThumb = declarationValueMap(
    ptControlsCss,
    'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) .switch > input:checked ~ .switch-track::before',
  );
  const ptSwitchFocusTrack = declarationValueMap(
    ptControlsCss,
    'html:is([data-theme="platinum-light"], [data-theme="platinum-dark"]) .switch > input:focus-visible ~ .switch-track',
  );
  check(
    ptSwitchTrack.get("box-sizing") === "border-box" &&
    ptSwitchTrack.get("width") === "28px" &&
    ptSwitchTrack.get("height") === "16px" &&
    ptSwitchTrack.get("border-radius") === "0" &&
    ptSwitchTrack.get("border") === "1px solid var(--pt-frame)" &&
    ptSwitchTrack.get("background") === "var(--pt-win)" &&
    ptSwitchTrack.get("box-shadow") === "var(--pt-bevel-sunken)" &&
    ptSwitchThumb.get("box-sizing") === "border-box" &&
    ptSwitchThumb.get("top") === "1px" &&
    ptSwitchThumb.get("left") === "1px" &&
    ptSwitchThumb.get("width") === "12px" &&
    ptSwitchThumb.get("height") === "12px" &&
    ptSwitchThumb.get("border-radius") === "0" &&
    ptSwitchThumb.get("background") === "var(--pt-face)" &&
    ptSwitchThumb.get("border") === "1px solid var(--pt-frame)" &&
    ptSwitchThumb.get("box-shadow") === "var(--pt-mini-bevel)" &&
    ptSwitchCheckedTrack.get("background") === "var(--pt-pressed-bg)" &&
    ptSwitchCheckedTrack.get("box-shadow") === "var(--pt-bevel-sunken)" &&
    ptSwitchCheckedThumb.get("transform") === "translateX(12px)" &&
    !ptSwitchCheckedThumb.has("border-left") &&
    !ptSwitchCheckedThumb.has("border-right") &&
    ptSwitchFocusTrack.get("outline") === "2px solid var(--pt-focus)" &&
    ptSwitchFocusTrack.get("outline-offset") === "2px" &&
    ptSwitchFocusTrack.get("box-shadow") === "var(--pt-bevel-sunken)",
    "platinum-controls.css: .switch must match platinum-ui .pt-switch 1:1 (28x16 sunken trough with --pt-win/--pt-pressed-bg + --pt-bevel-sunken and 12x12 4-sided framed thumb inset 1px)");
}

// --- popup-theme-early.js: mirror "1" picks sync directly, zero local.get calls ---
{
  const syncArea = countingArea({ optTheme: "dark", themePresetKey: "", optPopupFollowTheme: true, popupWidth: 600 });
  const localSpy = countingArea({});
  const run = runPopupEarly({ syncMirror: "1", chrome: { storage: { sync: syncArea, local: localSpy } } });
  await new Promise(resolve => setImmediate(resolve));
  check(localSpy.count() === 0,
    'popup-theme-early.js: pp-sync-enabled mirror "1" still called chrome.storage.local.get (the optSyncEnabled hop was not skipped)');
  check(syncArea.count() === 1,
    'popup-theme-early.js: pp-sync-enabled mirror "1" did not read the sync area in exactly one hop');
  check(run.values.get("pp-theme") === "dark" && run.root.dataset.theme === "flexoki-dark",
    'popup-theme-early.js: pp-sync-enabled mirror "1" did not apply/mirror the sync-area theme correctly');
}

// --- popup-theme-early.js: mirror "0" picks local directly, exactly one hop ---
{
  const localArea = countingArea({ optTheme: "light", themePresetKey: "dracula", optPopupFollowTheme: true, popupWidth: 480 });
  const run = runPopupEarly({ syncMirror: "0", chrome: { storage: { local: localArea, sync: countingArea({}) } } });
  await new Promise(resolve => setImmediate(resolve));
  check(localArea.count() === 1,
    'popup-theme-early.js: pp-sync-enabled mirror "0" did not read the local area in exactly one hop');
  check(run.values.get("pp-theme") === "light" && run.root.dataset.theme === "dracula",
    'popup-theme-early.js: pp-sync-enabled mirror "0" did not apply/mirror the local-area theme correctly');
}

// --- popup-theme-early.js: missing mirror falls back to the original two-hop chain ---
{
  const localDual = countingLocalDual({ optSyncEnabled: false },
    { optTheme: "auto", themePresetKey: "", optPopupFollowTheme: true, popupWidth: 550 });
  const syncSpy = countingArea({});
  runPopupEarly({ chrome: { storage: { local: localDual, sync: syncSpy } } });
  await new Promise(resolve => setImmediate(resolve));
  check(localDual.count() === 2 && syncSpy.count() === 0,
    "popup-theme-early.js: a missing pp-sync-enabled mirror did not fall back to the original two-hop local-only chain");
}

// --- options-theme-early.js: same three cases over its boot-time hop ---
{
  const syncArea = countingArea({ optTheme: "dark", themePresetKey: "flexoki", optPopupFollowTheme: true });
  const localSpy = countingArea({});
  const run = runOptionsEarly({ syncMirror: "1", dark: true, chrome: { storage: { sync: syncArea, local: localSpy } } });
  await new Promise(resolve => setImmediate(resolve));
  check(localSpy.count() === 0,
    'options-theme-early.js: pp-sync-enabled mirror "1" still called chrome.storage.local.get on boot (the optSyncEnabled hop was not skipped)');
  check(syncArea.count() === 1,
    'options-theme-early.js: pp-sync-enabled mirror "1" did not read the sync area in exactly one hop on boot');
  check(run.root.dataset.theme === "flexoki-dark",
    'options-theme-early.js: pp-sync-enabled mirror "1" did not apply the sync-area theme correctly on boot');
}
{
  const localArea = countingArea({ optTheme: "light", themePresetKey: "dracula", optPopupFollowTheme: true });
  const run = runOptionsEarly({ syncMirror: "0", chrome: { storage: { local: localArea, sync: countingArea({}) } } });
  await new Promise(resolve => setImmediate(resolve));
  check(localArea.count() === 1,
    'options-theme-early.js: pp-sync-enabled mirror "0" did not read the local area in exactly one hop on boot');
  check(run.root.dataset.theme === "dracula",
    'options-theme-early.js: pp-sync-enabled mirror "0" did not apply the local-area theme correctly on boot');
}
{
  const localDual = countingLocalDual({ optSyncEnabled: false },
    { optTheme: "auto", themePresetKey: "", optPopupFollowTheme: true });
  const syncSpy = countingArea({});
  runOptionsEarly({ chrome: { storage: { local: localDual, sync: syncSpy } } });
  await new Promise(resolve => setImmediate(resolve));
  check(localDual.count() === 2 && syncSpy.count() === 0,
    "options-theme-early.js: a missing pp-sync-enabled mirror did not fall back to the original two-hop chain on boot");
}

// --- md-preview-theme-early.js: mirror "1" fires local(pbp_color_scheme) + sync(theme) concurrently ---
{
  const localArea = countingArea({ pbp_color_scheme: "dark" });
  const syncArea = countingArea({ optTheme: "light", mdVideoDarkScheme: false });
  const run = runReaderEarly({ syncMirror: "1", chrome: { storage: { local: localArea, sync: syncArea } } });
  await new Promise(resolve => setImmediate(resolve));
  check(localArea.count() === 1 && syncArea.count() === 1,
    'md-preview-theme-early.js: pp-sync-enabled mirror "1" did not read local(pbp_color_scheme) and sync(theme keys) exactly once each');
  check(run.values.get("md-preview-theme") === "light" && run.values.get("md-preview-scheme") === "dark",
    'md-preview-theme-early.js: pp-sync-enabled mirror "1" did not re-seed the mirrors from the concurrent reads');
}

// --- md-preview-theme-early.js: mirror "0" folds pbp_color_scheme + theme keys into ONE local.get ---
{
  const localArea = countingArea({ pbp_color_scheme: "light", optTheme: "dark", mdVideoDarkScheme: true });
  const run = runReaderEarly({ syncMirror: "0", chrome: { storage: { local: localArea, sync: countingArea({}) } } });
  await new Promise(resolve => setImmediate(resolve));
  check(localArea.count() === 1,
    'md-preview-theme-early.js: pp-sync-enabled mirror "0" did not fold pbp_color_scheme and the theme keys into a single chrome.storage.local.get call');
  check(run.values.get("md-preview-theme") === "dark" && run.values.get("md-preview-scheme") === "light" &&
    run.values.get("md-preview-video-dark") === "1",
    'md-preview-theme-early.js: pp-sync-enabled mirror "0" did not re-seed the mirrors from the merged local read');
}

// --- md-preview-theme-early.js: missing mirror falls back to the original two-hop chain ---
{
  const localDual = countingLocalDual({ optSyncEnabled: false, pbp_color_scheme: "auto" },
    { optTheme: "auto", mdVideoDarkScheme: false });
  const syncSpy = countingArea({});
  runReaderEarly({ chrome: { storage: { local: localDual, sync: syncSpy } } });
  await new Promise(resolve => setImmediate(resolve));
  check(localDual.count() === 2 && syncSpy.count() === 0,
    "md-preview-theme-early.js: a missing pp-sync-enabled mirror did not fall back to the original two-hop local-only chain");
}

// --- md-preview-theme-early.js: font/leading/default-zen pre-paint mirrors + legacy/sync priority ---
{
  const articleRun = runReaderEarly({ font: "serif", leading: 1, defaultZen: true, search: "" });
  check(articleRun.root.dataset.readerFont === "serif" &&
    articleRun.root.style.getPropertyValue("--pbp-prose-leading") === "1.9" &&
    articleRun.root.dataset.readerPreZen === "1",
    "md-preview-theme-early.js: pre-paint mirrors did not apply serif, 1.9 leading, and readerPreZen on an ordinary article URL");

  const videoRun = runReaderEarly({ font: "serif", leading: -1, defaultZen: true, search: "?video=1" });
  check(videoRun.root.style.getPropertyValue("--pbp-prose-leading") === "1.6" &&
    !("readerPreZen" in videoRun.root.dataset),
    "md-preview-theme-early.js: video=1 URL must exempt readerPreZen while preserving typography mirrors");

  const ocrRun = runReaderEarly({ defaultZen: true, search: "?import=ocr" });
  check(!("readerPreZen" in ocrRun.root.dataset),
    "md-preview-theme-early.js: import=ocr URL must exempt readerPreZen before an article is extracted");

  // Unset synced keys (null) adopt legacy local pbp_font_family / pbp_leading_tier in one concurrent hop.
  const legacyLocal = countingArea({ pbp_color_scheme: "auto", pbp_zen_width: 880, pbp_font_family: "serif", pbp_leading_tier: -1 });
  const unsetSync = countingArea({ optTheme: "auto", mdVideoDarkScheme: false, mdFontFamily: null, mdLeadingTier: null, mdDefaultZen: true });
  const legacyRun = runReaderEarly({ syncMirror: "1", chrome: { storage: { local: legacyLocal, sync: unsetSync } } });
  await new Promise(resolve => setImmediate(resolve));
  check(legacyLocal.count() === 1 && unsetSync.count() === 1 &&
    legacyRun.root.dataset.readerFont === "serif" &&
    legacyRun.root.style.getPropertyValue("--pbp-prose-leading") === "1.6" &&
    legacyRun.root.dataset.readerPreZen === "1" &&
    legacyRun.values.get("md-preview-font") === "serif" &&
    legacyRun.values.get("md-preview-leading") === "-1" &&
    legacyRun.values.get("md-preview-default-zen") === "1",
    "md-preview-theme-early.js: null synced typography keys did not fall back to legacy local values and seed mirrors");

  // Explicit synced defaults ("sans" / 0 / false) override stale legacy local values.
  const staleLocal = countingArea({ pbp_color_scheme: "auto", pbp_font_family: "serif", pbp_leading_tier: 1 });
  const explicitSync = countingArea({ optTheme: "auto", mdVideoDarkScheme: false, mdFontFamily: "sans", mdLeadingTier: 0, mdDefaultZen: false });
  const explicitRun = runReaderEarly({
    font: "serif", leading: 1, defaultZen: true, syncMirror: "1",
    chrome: { storage: { local: staleLocal, sync: explicitSync } },
  });
  await new Promise(resolve => setImmediate(resolve));
  check(!("readerFont" in explicitRun.root.dataset) &&
    explicitRun.root.style.getPropertyValue("--pbp-prose-leading") === "" &&
    !("readerPreZen" in explicitRun.root.dataset) &&
    explicitRun.values.get("md-preview-font") === "sans" &&
    explicitRun.values.get("md-preview-leading") === "0" &&
    explicitRun.values.get("md-preview-default-zen") === "0",
    "md-preview-theme-early.js: explicit synced defaults did not override stale legacy local values and mirrors");
}

{
  const optDocHead = parseHtmlDoc(optionsHtml);
  const headEl = optDocHead.byTag("head")[0];
  const allEarlyScripts = optDocHead.byTag("script").filter((s) => (s.attrs.src || "").includes("options-theme-early.js"));
  const headEarly = headEl?.children.find((c) => c.tag === "script" && c.attrs.src === "options-theme-early.js" &&
    !Object.hasOwn(c.attrs, "defer") && !Object.hasOwn(c.attrs, "async") && (c.attrs.type || "").toLowerCase() !== "module");
  const headCss = headEl?.children.find((c) => c.tag === "link" && c.attrs.rel === "stylesheet" && c.attrs.href === "options.css");
  check(!!headEarly && !!headCss && headEarly.order < headCss.order && allEarlyScripts.length === 1,
    "options.html: theme bootstrap is not one synchronous head script before options.css");
}
check(/\.container\s*{[\s\S]{0,100}visibility:\s*hidden/.test(optionsCss) &&
  /html\[data-options-ready\]\s+\.container\s*{\s*visibility:\s*visible/.test(optionsCss),
  "options.css: stable first-frame gate is missing");
const optionsThemeApply = jsDeclCode(optionsJs, "applyOptionsPageTheme", "options.js applyOptionsPageTheme");
check(optionsThemeApply.includes('pbpApplyOptionsEarlyTheme(themeMode, presetKey, $id("opt-popup-follow-theme").checked)') &&
  !optionsThemeApply.includes("pbpStoreOptionsThemeMirror"),
  "options.js: visual theme apply also mutates the persisted mirror");
check(astSpanOrder(optionsJs, parseJsAst(optionsJs), [
  "Object.entries(fieldMap)",
  "el.value = val",
  "Object.entries(checkMap)",
  "el.checked = val",
  "syncKeysToggle.checked = syncApiKeys",
  "applyOptionsPageTheme(currentPresetKey, s.optTheme);",
  "pbpStoreOptionsThemeMirror(s.optTheme, currentPresetKey, s.optPopupFollowTheme !== false);",
  'document.documentElement.dataset.optionsReady = "1";',
  (n) => n.type === "CallExpression" && memberPropAst(n.callee) === "addEventListener" &&
    optionsJs.slice(n.callee.object.range[0], n.callee.object.range[1]) === '$id("opt-lang")' &&
    staticStrAst(n.arguments[0]) === "change",
]), "options.js: General values, authoritative theme/mirror, and ready gate are out of order");
{
  const optionsSnapshotNode = jsDeclNode(optionsJs, "pbpSaveOptionsSnapshot");
  const optionsSaveAll = jsDeclCode(optionsJs, "saveAll", "options.js saveAll");
  check(!!optionsSnapshotNode && astSpanOrder(optionsJs, optionsSnapshotNode, [
    (n) => n.type === "AwaitExpression" && n.argument?.callee?.name === "persist" && n.argument.arguments[0]?.name === "settingsDelta",
    (n) => n.type === "IfStatement" && optionsJs.slice(n.test.range[0], n.test.range[1]) === "!res.ok",
    "if (onSettingsSaved) onSettingsSaved(settingsDelta);",
    "overlay = await saveOverlay(overlayValue)",
  ]) &&
    /onSettingsSaved\(settingsDelta\)[\s\S]*pbpStoreOptionsThemeMirror\(data\.optTheme, data\.themePresetKey, data\.optPopupFollowTheme !== false\)/.test(optionsSaveAll),
    "options.js: theme mirror is updated before settings persistence succeeds or after overlay work");
}

check(/const el = document\.createElement\("button"\);[\s\S]{0,240}el\.className = "stag";/.test(popupTagsJs), "popup-tags.js: suggested tag is not a button");
check(/const aa = document\.createElement\("button"\);[\s\S]{0,240}aa\.className = "add-all-link";/.test(popupTagsJs), "popup-tags.js: add-all is not a button");
check(/const rm = document\.createElement\("button"\);[\s\S]{0,240}rm\.className = "tag-remove";/.test(popupTagsJs), "popup-tags.js: tag remove is not a button");
check(/<button\b(?=[^>]*id="tags-last-used")(?=[^>]*type="button")[^>]*>/.test(popupHtml), "popup.html: #tags-last-used is not a button");

check(/<section\b(?=[^>]*id="batch-permission")(?=[^>]*aria-labelledby="batch-permission-title")[^>]*>/.test(popupHtml) &&
  /<ul\b[^>]*id="batch-permission-list"[^>]*>/.test(popupHtml),
  "popup.html: Batch permission disclosure lacks labelled section/list semantics");
check(["batch-permission-grant", "batch-permission-cancel"].every(id =>
  new RegExp(`<button\\b(?=[^>]*id="${id}")(?=[^>]*type="button")[^>]*>`).test(popupHtml)),
  "popup.html: Batch permission actions are not real buttons");
{
  const batchGrantNode = jsListenerNode(popupBatchJs, "grantBtn", "click");
  const bgAwaits = astAll(batchGrantNode?.body, (n) => n.type === "AwaitExpression", { sameFunction: true });
  const dispatchIdx = bgAwaits.findIndex((a) => a.argument?.callee?.name === "dispatchBatchSave");
  check(!!batchGrantNode && bgAwaits.length > 0 &&
    popupBatchJs.slice(bgAwaits[0].range[0], bgAwaits[0].range[1]) === "await chrome.permissions.request({ origins: pending.origins })" &&
    dispatchIdx > 0,
    "popup-batch.js: Grant does not request the disclosed origins as its first await before starting Batch");
}
check(!/\bconfirm\s*\(/.test(popupBatchJs) && !popupBatchJs.includes("BATCH_PERMISSION_DISCLOSE_LIMIT") &&
  !popupBatchJs.includes("batchPermMore") && !popupBatchJs.includes("*://*/*"),
  "popup-batch.js: native confirm, truncated disclosure, or broad wildcard remains");
// Destructive micro-actions use the anchored confirm popover everywhere,
// options' Chrome Sync conflict and credential-sync disable included (they
// were the last sanctioned native dialogs until 2026-10-15).
check(!/\bconfirm\s*\(/.test(popupJs),
  "popup.js: a native confirm() dialog crept back in (use showConfirmPopover)");
check(!/\bconfirm\s*\(/.test(read("library-notes.js")),
  "library-notes.js: a native confirm() dialog crept back in (use showConfirmPopover)");
check(!/(^|[^.\w])confirm\s*\(/m.test(optionsJs),
  "options.js: a native confirm() dialog crept back in (use showConfirmPopover / pbpAskConfirmChoice)");
check(/\.batch-permission-list\s*\{[\s\S]*?max-height:\s*92px;[\s\S]*?overflow:\s*auto;/.test(popupCss),
  "popup.css: complete Batch permission list is not bounded with scrolling");

check(/<aside\b(?=[^>]*id="rail")(?=[^>]*aria-labelledby="preview-title")[^>]*>/.test(mdHtml),
  "md-preview.html: mobile drawer is not labelled by the document title");
{
  const drawerSetupNode = jsDeclNode(mdPreviewJs, "setupDrawer");
  const drawerSetup = jsDeclCode(mdPreviewJs, "setupDrawer", "md-preview.js setupDrawer");
  const drawerClose = jsDeclCode(mdPreviewJs, "pbpRailDrawerClose", "md-preview.js pbpRailDrawerClose");
  check(drawerSetup.length > 0 && drawerSetup.includes("main.inert = true") &&
    drawerSetup.includes('rail.setAttribute("aria-modal", "true")') &&
    drawerSetup.includes("requestAnimationFrame(() =>") &&
    drawerSetup.includes('document.getElementById("btn-rendered")') &&
    drawerSetup.includes('window.matchMedia("(max-width: 1000px)").addEventListener("change"') &&
    drawerSetup.includes("if (!e.matches) pbpRailDrawerClose()"),
  "md-preview.js: drawer open/breakpoint state does not manage modal inertness");
  const openBranch = astFirst(drawerSetupNode, (n) =>
    n.type === "IfStatement" && !!astFirst(n.consequent, (c) =>
      c.type === "AssignmentExpression" && c.left?.object?.name === "main" && memberPropAst(c.left) === "inert" && c.right?.value === true));
  const drawerOpenFocus = openBranch ? mdPreviewJs.slice(openBranch.consequent.range[0], openBranch.consequent.range[1]) : "";
  check(drawerOpenFocus.includes("offsetParent !== null") && drawerOpenFocus.includes("focusables()"),
    "md-preview.js: the drawer's open focus handoff is not visibility-gated -- a hidden landing element (body.md-shell hides the Raw/Rendered pair on the error shell) makes focus() a no-op, so the modal drawer opens with focus stranded outside it");
  check(drawerClose.includes('document.body.classList.remove("rail-open")') &&
    drawerClose.includes("scrim.hidden = true") && drawerClose.includes('rail.removeAttribute("aria-modal")') &&
    drawerClose.includes("main.inert = false"),
  "md-preview.js: shared drawer close does not clear every modal state");
}
const focusTarget = jsDeclCode(mdPreviewJs, "pbpFocusArticleTarget", "md-preview.js pbpFocusArticleTarget");
check(focusTarget.includes("pbpRailDrawerClose()") && focusTarget.includes("target.focus({ preventScroll: true })") &&
  mdPreviewJs.includes("pbpFocusArticleTarget(target);") &&
  mdAskJs.includes("pbpFocusArticleTarget(target);") &&
  (mdHighlightJs.match(/pbpFocusArticleTarget\(/g) || []).length >= 2,
"md-preview: TOC, Ask citations, and Notebook do not share visible-target focus recovery");

const askOpen = jsDeclCode(mdAskJs, "_pbpAskSetOpen", "md-ask.js _pbpAskSetOpen");
check(askOpen.includes("drawerWasOpen") && askOpen.includes("pbpRailDrawerClose()") &&
  askOpen.includes('document.getElementById("rail-toggle")') && askOpen.includes("getBoundingClientRect()") &&
  askOpen.includes('document.getElementById("ask-open")') && askOpen.includes(".find(isVisible)"),
"md-ask.js: opening Ask from the drawer leaves a hidden opener/focus target");
{
  const focusBeforeEmptyMutateInBody = (bodyNode, focusObj, mutObj, mutMethod) => {
    const fNodes = astAll(bodyNode, (n) => n.type === "CallExpression" && unchainAst(n.callee)?.object?.name === focusObj && memberPropAst(n.callee) === "focus", { sameFunction: true });
    const mAt = astPos(bodyNode, (n) => n.type === "CallExpression" && unchainAst(n.callee)?.object?.name === mutObj && memberPropAst(n.callee) === mutMethod && n.arguments.length === 0, { sameFunction: true });
    return !!bodyNode && fNodes.length > 0 && mAt >= 0 && fNodes.every((f) => f.range[0] < mAt);
  };
  const askErrNode = jsDeclNode(mdAskJs, "_pbpAskErrorUi");
  const askErrRetryCb = astFirst(askErrNode, (n) => n.type === "CallExpression" && n.callee?.name === "pbpAiRetryWithPermission" && isJsFnNode(n.arguments[2]))?.arguments[2] || null;
  check(focusBeforeEmptyMutateInBody(askErrRetryCb?.body, "aEl", "aEl", "replaceChildren"),
    "md-ask.js: Ask retry removes its focused button before focus handoff");

  const clearConfirmNode = jsDeclNode(mdAskJs, "_pbpAskShowClearConfirm");
  const yesClickCb = astFirst(clearConfirmNode, (n) => n.type === "CallExpression" && memberPropAst(n.callee) === "addEventListener" && unchainAst(n.callee)?.object?.name === "yes" && staticStrAst(n.arguments[0]) === "click" && isJsFnNode(n.arguments[1]))?.arguments[1] || null;
  const noClickCb = astFirst(clearConfirmNode, (n) => n.type === "CallExpression" && memberPropAst(n.callee) === "addEventListener" && unchainAst(n.callee)?.object?.name === "no" && staticStrAst(n.arguments[0]) === "click" && isJsFnNode(n.arguments[1]))?.arguments[1] || null;
  check(focusBeforeEmptyMutateInBody(yesClickCb?.body, "input", "strip", "remove") &&
    focusBeforeEmptyMutateInBody(noClickCb?.body, "clearBtn", "strip", "remove") &&
    focusBeforeEmptyMutateInBody(noClickCb?.body, "input", "strip", "remove"),
    "md-ask.js: clear confirmation removes the focused action before focus handoff");

  check(focusBeforeEmptyMutateInBody(jsDeclNode(mdAskJs, "_pbpAskRegenerate")?.body, "el", "el", "replaceChildren"),
    "md-ask.js: regenerate removes its focused button before focus handoff");
  check(focusBeforeEmptyMutateInBody(jsDeclNode(mdSkimJs, "_pbpSkimRegen")?.body, "body", "body", "replaceChildren"),
    "md-skim.js: retry removes its focused button before focus handoff");
  check(focusBeforeEmptyMutateInBody(jsDeclNode(mdAskJs, "_pbpExplainRun")?.body, "body", "body", "replaceChildren"),
    "md-ask.js: Explain retry removes its focused button before focus handoff");
}
const explainRun = jsDeclCode(mdAskJs, "_pbpExplainRun", "md-ask.js _pbpExplainRun");
const explainShell = [
  "PBP_EXPLAIN_DIALOG_LABELS",
  "pbpExplainClampPosition",
  "_pbpExplainPlace",
  "_pbpExplainInitResize",
  "_pbpExplainSetPinned",
  "_pbpExplainSyncActButtons",
  "_pbpExplainEnsurePop",
].map((name) => jsDeclCode(mdAskJs, name, `md-ask.js ${name}`)).join("\n");
check(explainShell.includes('pop.setAttribute("popover", "manual")') &&
  explainShell.includes("PBP_EXPLAIN_PIN_SVG") && explainShell.includes("PBP_EXPLAIN_CLOSE_SVG") &&
  explainShell.includes('pin.className = "xp-pin"') && explainShell.includes('close.className = "xp-close"') &&
  explainShell.includes('pin.setAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight")') &&
  explainShell.includes('pin.setAttribute("aria-pressed"') && explainShell.includes('pin.setAttribute("aria-label", label)') &&
  explainShell.includes('close.setAttribute("aria-label", t("explainClose"))'),
"md-ask.js: explain-pop is not a manual popover with native pin/close SVG controls");
{
  const ensurePopNode = jsDeclNode(mdAskJs, "_pbpExplainEnsurePop");
  const appendHeadAt = astPos(ensurePopNode, (n) => n.type === "CallExpression" && n.callee?.object?.name === "pop" && memberPropAst(n.callee) === "appendChild" && n.arguments[0]?.name === "head");
  const setPinnedAt = astPos(ensurePopNode, (n) => n.type === "CallExpression" && n.callee?.name === "_pbpExplainSetPinned" && n.arguments[0]?.name === "pop" && n.arguments[1]?.value === false);
  check(!!ensurePopNode && appendHeadAt >= 0 && setPinnedAt > appendHeadAt,
    "md-ask.js: explain pin is initialized before it becomes a popover descendant");
}
check(explainShell.includes("setPointerCapture") && explainShell.includes('addEventListener("pointermove"') &&
  explainShell.includes('addEventListener("pointercancel"') && explainShell.includes('addEventListener("resize"') &&
  explainShell.includes("new ResizeObserver") && explainShell.includes('matches(":popover-open")') &&
  explainShell.includes("e.altKey") && explainShell.includes("pbpExplainClampPosition") &&
  explainShell.includes('dragZone.className = "xp-drag-zone"') && explainShell.includes("!e.isPrimary"),
"md-ask.js: explain-pop lacks pointer capture, viewport clamping, resize handling, or Alt+Arrow movement");
check(explainShell.includes('document.querySelectorAll(":popover-open")') &&
  explainShell.includes("some((el) => el !== pop)"),
"md-ask.js: pinned explain-pop consumes Escape before a visually upper transient popover");
check(explainRun.includes("if (_pbpExplainAbort === ctrl) body.removeAttribute(\"aria-busy\")"),
"md-ask.js: a superseded Explain run can clear the active run's busy state");
check(explainShell.includes("explainTranslateSelection") && explainShell.includes("dictLookupSelection") &&
  explainRun.includes("explainTranslateLoading") && explainRun.includes("dictLoading") &&
  explainRun.includes("explainAiNotConfigured") && explainRun.includes("explainTranslateAiNotConfigured"),
"md-ask.js: dialog names, loading states, or no-AI messages are not action-specific");
const explainOpen = jsDeclCode(mdAskJs, "_pbpExplainOpenPop", "md-ask.js _pbpExplainOpenPop");
const explainLayout = jsDeclCode(mdAskJs, "_pbpExplainLayout", "md-ask.js _pbpExplainLayout");
check(explainOpen.includes('if (!pop.matches(":popover-open")) pop.showPopover()') &&
  explainOpen.includes("if (!wasOpen) _pbpExplainLayout(pop)") &&
  /if \(_pbpExplainPinned \|\|[^{}]+\{[^{}]*_pbpExplainReclamp\(pop\);\s*return;/.test(explainLayout),
"md-ask.js: pinned explain re-entry can hide/show or re-anchor the popover");
check(mdReaderJsSource.includes("_pbpReaderKeepPopover") &&
  (mdReaderJsSource.match(/_pbpReaderHideOtherPopovers\(/g) || []).length >= 5 &&
  mdHighlightJs.includes("pbpExplainDismissIfUnpinned"),
"reader/highlight popover mutual exclusion does not preserve a pinned explain-pop");
check(mdCss.includes(".xp-window-actions") && mdCss.includes(".xp-pin") && mdCss.includes(".xp-close") &&
  mdCss.includes(".xp-dragging") && mdCss.includes(".xp-drag-zone") &&
  !/\.xp-(?:pin|close)[^\n]*[📌📍✕×]/u.test(mdCss),
"md-preview.css: explain window controls or drag state are missing, or use literal symbol glyphs");
// The header reflow used to hang off a `@media (max-width: 420px)` breakpoint,
// which keyed on the VIEWPORT while the card is a fixed 420px -- so on any
// desktop it never fired and the title was squeezed to a few characters. The
// two-row layout is now unconditional, which is what the breakpoint was reaching
// for anyway. Pinned structurally so nobody folds it back behind a query.
check(/\.xp-head \{[^}]*flex-wrap: wrap;/.test(mdCss) &&
  /\.xp-act-group \{[^}]*flex: 1 0 100%;/.test(mdCss) &&
  /\.xp-term \{[^}]*flex: 1 1 48px;/.test(mdCss),
"md-preview.css: the explain header stopped giving the action group its own row and the title the rest");
// The drag zone must not grow. Once the title started taking free space, a
// growing drag zone split it and cut German to 40% of the card.
check(/\.xp-drag-zone \{[\s\S]{0,400}?flex: 0 0 12px;/.test(mdCss),
"md-preview.css: the drag zone grows again and competes with the title for width");
check(mdDictJs.includes("dictMatchedHeadword") && mdDictJs.includes("dictPermissionDenied") &&
  mdDictJs.includes("dictConnectRetry") && mdDictJs.includes("dictUpdateVocab") &&
  mdDictJs.includes("Intl.DisplayNames") && libraryVocabJs.includes("pbpDictLanguageLabel"),
"dictionary UI does not disclose fallback headwords, permission denial, saved-word updates, or localized language names");

{
  const renderArticleFn = jsDeclNode(mdPreviewJs, "renderArticleContent");
  const renderStatsDecl = jsDeclNode(mdPreviewJs, "renderStats");
  let articleInjectPos = -1;
  let firstProgressQueuePos = -1;
  let renderStatsEnclosingFn = null;
  let hasEarlyStatsSchedule = false;
  const walkWithFnScope = (node, curFn = null) => {
    if (!node || typeof node.type !== "string") return;
    const nextFn = /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(node.type) ? node : curFn;
    if (node === renderStatsDecl) renderStatsEnclosingFn = curFn;
    if (renderArticleFn && node.range[0] >= renderArticleFn.range[0] && node.range[1] <= renderArticleFn.range[1]) {
      if (node.type === "AssignmentExpression" && node.left?.type === "MemberExpression" &&
          node.left.object?.name === "renderedView" && node.left.property?.name === "innerHTML" &&
          node.right?.name === "renderedHtml" && articleInjectPos < 0) {
        articleInjectPos = node.range[0];
      } else if (node.type === "CallExpression" && node.callee?.type === "Identifier" &&
          node.callee.name === "queueReadingStats" && articleInjectPos >= 0 &&
          node.range[0] > articleInjectPos && firstProgressQueuePos < 0) {
        firstProgressQueuePos = node.range[0];
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "parent" || key === "loc" || key === "range") continue;
      const v = node[key];
      if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === "string") walkWithFnScope(c, nextFn); }
      else if (v && typeof v.type === "string") walkWithFnScope(v, nextFn);
    }
  };
  walkWithFnScope(parseJsAst(mdPreviewJs));
  const EARLY_STATS_CALLEES = new Set(["renderStats", "queueStats", "queueReadingStats", "refreshReadingStats"]);
  const checkEarlyBootCalls = (node, curFn = null) => {
    if (!node || typeof node.type !== "string") return;
    const nextFn = /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(node.type) ? node : curFn;
    if (node.type === "CallExpression" && curFn === renderStatsEnclosingFn &&
        (articleInjectPos < 0 || node.range[0] < articleInjectPos)) {
      if (node.callee?.type === "Identifier" && EARLY_STATS_CALLEES.has(node.callee.name)) {
        hasEarlyStatsSchedule = true;
      } else if (node.callee?.type === "Identifier" && node.callee.name === "requestAnimationFrame" &&
          node.arguments[0]?.type === "Identifier" && EARLY_STATS_CALLEES.has(node.arguments[0].name)) {
        hasEarlyStatsSchedule = true;
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "parent" || key === "loc" || key === "range") continue;
      const v = node[key];
      if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === "string") checkEarlyBootCalls(c, nextFn); }
      else if (v && typeof v.type === "string") checkEarlyBootCalls(v, nextFn);
    }
  };
  checkEarlyBootCalls(parseJsAst(mdPreviewJs));
  check(!!renderArticleFn && !!renderStatsEnclosingFn && articleInjectPos >= 0 &&
    firstProgressQueuePos > articleInjectPos && !hasEarlyStatsSchedule &&
    mdPreviewJs.includes("new ResizeObserver(queueReadingStats).observe(renderedView)"),
    "md-preview.js: reading progress is measured before article layout or not refreshed after layout changes");
}

// i18n substitutions ride t()/getMessage() ARGS, never a manual replace on
// the result: for any messages.json key carrying a "placeholders" block,
// chrome.i18n.getMessage (the t() fallback in auto-language mode) consumes
// $NAME$ placeholders BEFORE a manual replace could see them -- the value
// silently rendered empty (mdEmbedPartial counts and the reading-progress
// percent shipped blank for every auto-language user until 2026-07). The
// pattern bans ANY literal $NAME$ manual replace/replaceAll in root JS
// (Codex cross-audit: anchoring on the t(...) call missed nested-paren args,
// a variable between call and replace, and replaceAll); $NAME$ syntax exists
// only for i18n placeholders here, and the safe {name}-token replaces on
// placeholder-less keys don't match.
for (const f of readdirSync(root).filter((n) => n.endsWith(".js"))) {
  const src = read(f);
  const hit = astFirst(parseJsAst(src), (n) => {
    if (n.type !== "CallExpression") return false;
    const mName = memberPropAst(n.callee);
    if (mName !== "replace" && mName !== "replaceAll") return false;
    const arg0 = staticStrAst(n.arguments[0]);
    return typeof arg0 === "string" && /^\$[A-Za-z_]\w*\$$/.test(arg0);
  });
  check(!hit, `${f}: literal $NAME$ manual replace -- pass substitutions as t() args instead -> ${hit && src.slice(hit.range[0], hit.range[1])}`);
}
// applyI18n (i18n.js) can never supply substitutions, so a placeholders key
// wired to a data-i18n* attribute renders empty (auto mode) or as a literal
// $NAME$ (manual language) -- the intersection must stay empty.
// Plus a HEURISTIC dead-key smoke check: every placeholders key's string
// literal must appear somewhere in root JS/HTML (batchSavedNotify survived
// the batch-to-SW migration by a year). Heuristic by design: a comment can
// satisfy it and it doesn't verify arg counts -- the runtime audit for that
// was done by hand (Codex-verified, 2026-07); this just catches key deletions
// and renames going stale.
{
  const enMessages = JSON.parse(read("_locales/en/messages.json"));
  const phKeys = Object.entries(enMessages).filter(([, d]) => d && d.placeholders).map(([k]) => k);
  const htmlSrc = readdirSync(root).filter((n) => n.endsWith(".html")).map(read).join("\n");
  const allSrc = readdirSync(root).filter((n) => n.endsWith(".js")).map(read).join("\n") + htmlSrc;
  for (const key of phKeys) {
    check(!new RegExp(`data-i18n[a-z-]*="${key}"`).test(htmlSrc),
      `md/popup/options HTML: placeholders key "${key}" bound via data-i18n* (applyI18n cannot pass substitutions)`);
    check(allSrc.includes(`"${key}"`), `_locales/en: placeholders key "${key}" has no call site in any root JS/HTML (dead key across 9 locales?)`);
  }
}

// ---- Reader typography invariants (plan B, the four defects Codex acceptance
// reproduced live -- each check encodes one so it cannot silently return;
// .qa-scan/typo-export-probe.mjs is the manual behavioral deep-probe, this is
// the per-verify gate). ----
const mdReaderJs = read("md-reader.js");
// (1) Load race: the tier maps/apply MUST live in shared.js (loaded before
// md-preview.js), never in the later md-reader.js defer script; and the
// pre-render read in md-preview.js must fetch the tier keys with the payload.
check(sharedJs.includes("function pbpTypoApplyVars") && sharedJs.includes("PBP_TYPO_FONT_SCALES"),
  "shared.js: typography tier maps/apply moved out (md-preview.js pre-render apply would race again)");
check(!mdReaderJs.includes("function pbpTypoApplyVars") && !mdReaderJs.includes("PBP_TYPO_FONT_SCALES ="),
  "md-reader.js: re-defines typography maps/apply (load-order race: it loads AFTER md-preview.js)");
{
  const mdAst = parseJsAst(mdPreviewJs);
  const applyAt = astPos(mdAst, (n) => n.type === "CallExpression" && n.callee?.name === "pbpTypoApplyVars");
  const renderAt = astPos(mdAst, (n) => n.type === "AssignmentExpression" && n.left?.object?.name === "renderedView" &&
    memberPropAst(n.left) === "innerHTML" && n.right?.name === "renderedHtml");
  const preReadCall = astFirst(mdAst, (n) =>
    n.type === "CallExpression" && memberPropAst(n.callee) === "get" &&
    n.arguments[0]?.type === "ArrayExpression" && n.arguments[0].elements[0]?.name === "MP_KEY");
  const preReadKeys = new Set((preReadCall?.arguments[0]?.elements || []).map(staticStrAst).filter(Boolean));
  check(preReadKeys.has("pbp_font_tier") && preReadKeys.has("pbp_leading_tier") &&
    applyAt >= 0 && renderAt >= 0 && applyAt < renderAt,
    "md-preview.js: typography tiers not applied before the first render (rode the MP_KEY read)");
  const widthAt = astPos(mdAst, (n) =>
    n.type === "CallExpression" && memberPropAst(n.callee) === "setProperty" &&
    staticStrAst(n.arguments[0]) === "--pbp-width" && mdPreviewJs.slice(n.callee.object.range[0], n.callee.object.range[1]) === "document.body.style");
  check(preReadKeys.has("pbp_zen_width") && widthAt >= 0 && widthAt < renderAt &&
    mdPreviewJs.includes("window._pbpZenWidthStored = { width: data.pbp_zen_width }"),
    "md-preview.js: the stored reading width no longer rides the pre-paint read (or no longer hands md-reader.js the raw value), so an off-default width paints at the CSS fallback and re-lays the article out after the first render");
  const widthsDecl = jsDeclNode(mdReaderJs, "PBP_ZEN_WIDTHS");
  const steps = (widthsDecl?.init?.type === "ArrayExpression" ? widthsDecl.init.elements : [])
    .filter((e) => e?.type === "Literal" && typeof e.value === "number").map((e) => e.value);
  const dfltDecl = jsDeclNode(mdReaderJs, "PBP_ZEN_DEFAULT_WIDTH");
  const dflt = dfltDecl?.init?.type === "Literal" ? Number(dfltDecl.init.value) : NaN;
  const docBodyMaxW = declarationValueMap(mdCss, ".doc-body").get("max-width") || "";
  const cssFallback = Number((/^var\(--pbp-width,\s*(\d+)px\)/.exec(docBodyMaxW) || [])[1]);
  const whitelistIf = astFirst(mdAst, (n) =>
    n.type === "IfStatement" && !!astFirst(n.test, (t) =>
      t.type === "BinaryExpression" && t.operator === "===" &&
      t.left?.object?.name === "data" && memberPropAst(t.left) === "pbp_zen_width"));
  const whitelisted = astAll(whitelistIf?.test, (n) =>
    n.type === "BinaryExpression" && n.operator === "===" && n.right?.type === "Literal" && typeof n.right.value === "number")
    .map((n) => n.right.value).sort((x, y) => x - y);
  check(steps.includes(dflt) && cssFallback === dflt,
    `md-reader.js default width ${dflt} is not a step of [${steps}] or disagrees with .doc-body's CSS fallback ${cssFallback}`);
  check(JSON.stringify(whitelisted) === JSON.stringify(steps.filter((w) => w !== dflt).sort((x, y) => x - y)),
    `md-preview.js pre-paint width whitelist [${whitelisted}] must be exactly the non-default steps of [${steps}] (default ${dflt})`);
}
// (2) Scroll grab: tier changes settle the anchor SYNCHRONOUSLY. No reader
// path has a delayed second settle any more (2026-11-05: the width path's
// 300ms two-phase settle was removed with it; md-reader.js settles once).
{
  const typoSet = jsDeclCode(mdReaderJs, "_pbpTypoSet", "md-reader.js _pbpTypoSet");
  check(typoSet.includes("_pbpZenSettleAnchor(anchor)") && !typoSet.includes("_pbpZenSettleAfterLayout"),
    "md-reader.js: _pbpTypoSet uses the delayed two-phase settle (drags a user scroll back within 300ms)");
  check(mdReaderJs.includes("if (window.scrollY === 0) return null;"),
    "md-reader.js: _pbpZenCaptureAnchor lost the scrollY=0 guard (layout change at page top scrolls the reader)");
}
// (3) h4-h6 stay pinned while p/li follow the leading tier.
{
  // Voice round 2026-07 split the combined h4-h6 rule into three (distinct
  // sizes/colours); the PIN contract survives per-level: each heading rule
  // must carry its own literal line-height so none follows the leading tier.
  for (const h of ["h4", "h5", "h6"]) {
    check(new RegExp("#rendered-view " + h + " \\{[^}]*line-height: 1\\.75;").test(mdCss),
      "md-preview.css: " + h + " lost its pinned line-height (it would follow the prose leading tier)");
  }
  check((mdCss.match(/line-height: var\(--pbp-prose-leading, 1\.75\)/g) || []).length >= 3,
    "md-preview.css: the prose leading var no longer covers container+p+li");
}
// (4) Print: every base ':popover-open' rule that paints a non-none display
// must have an equal-specificity @media print 'display: none' rule AFTER it in
// source order (media queries add no specificity -- source order decides).
{
  const mdRules = parseStyleRules(mdCss);
  const openPopDisplay = [];
  for (const r of mdRules) {
    if (r.context.some((c) => /^@media\s+(?:screen|print)\b|forced-colors/i.test(c))) continue;
    const displayDecl = [...parseDeclarations(r.body)].reverse().find((d) => d.property === "display");
    if (!displayDecl || displayDecl.value === "none") continue;
    for (const sel of r.selectors) {
      if (/:popover-open\b/.test(stripPseudoArgs(subjectOf(sel), { keepArgs: true }))) {
        openPopDisplay.push({ sel, sourceOrder: r.sourceOrder, important: displayDecl.important });
      }
    }
  }
  const printHideMap = new Map();
  for (const r of mdRules) {
    if (r.context.length !== 1 || !/^@media\s+print\s*$/i.test(r.context[0])) continue;
    const hideDecl = [...parseDeclarations(r.body)].reverse().find((d) => d.property === "display" && d.value === "none");
    if (!hideDecl) continue;
    for (const sel of r.selectors) {
      const prev = printHideMap.get(sel);
      if (!prev || r.sourceOrder > prev.sourceOrder || (hideDecl.important && !prev.important)) {
        printHideMap.set(sel, { sourceOrder: r.sourceOrder, important: hideDecl.important || Boolean(prev?.important) });
      }
    }
  }
  check(openPopDisplay.length >= 14,
    `md-preview.css: expected >=14 open-popover display rules, found ${openPopDisplay.length}`);
  for (const { sel, sourceOrder, important } of openPopDisplay) {
    const hide = printHideMap.get(sel);
    check(!!hide && hide.sourceOrder > sourceOrder && (!important || hide.important),
      `md-preview.css: open-popover rule "${sel}" (order ${sourceOrder}, important=${important}) lacks a later unconditional @media print { display: none } rule -- open popovers print on paper`);
  }
}
// text-autospace must keep exempting the character grid.
check(mdCss.includes("text-autospace: normal") && /#rendered-view :is\(pre, code, kbd, samp\) \{\s*\n\s*text-autospace: no-autospace;/.test(mdCss),
  "md-preview.css: text-autospace code/pre exemption lost (autospace widens code glyph runs next to CJK)");

// ---- A4: export reuse of the preview fix cache (Codex-adjudicated). Scoped
// to the resolveEmbed function body, not the whole file. ----
{
  const embedFnNode = jsDeclNode(mdPreviewJs, "resolveEmbed");
  const embedFn = jsDeclCode(mdPreviewJs, "resolveEmbed", "md-preview.js resolveEmbed");
  const partAt = astPos(embedFnNode, (n) => n.type === "CallExpression" && n.callee?.name === "pbpEmbedCacheEntryValid");
  const permAt = astPos(embedFnNode, (n) => n.type === "CallExpression" && memberPropAst(n.callee) === "request" && memberPropAst(n.callee?.object) === "permissions");
  check(!!embedFnNode && partAt >= 0 && permAt >= 0 && partAt < permAt,
    "md-preview.js: resolveEmbed cache partition missing or moved after the permission prompt (first-await gesture invariant)");
  // The hotlink retry draws failures from the NETWORK list only: cache hits
  // and budget-dropped entries must never reach the DNR retry round.
  check(embedFn.includes("toFetch.filter((u) => !fetched.has(u))") &&
    !embedFn.includes("scan.candidates.filter((u) => !fetched.has(u))"),
    "md-preview.js: resolveEmbed retry round no longer scoped to the network list (cache/budget-dropped urls would refetch)");
}

// ---- Reduced motion ----
// scrollIntoView() only consults the `scroll-behavior` property when `behavior`
// is "auto" or omitted, so a `scroll-behavior: auto` inside a
// prefers-reduced-motion block cannot reach a call that passes "smooth".
// Whole-viewport travel is the most vestibular motion in the product, so every
// smooth scroll must route through pbpScrollIntoView, which checks the media
// query at the call site.
{
  const scrollOwners = {
    "shared.js": sharedJs, "popup.js": popupJs, "options.js": optionsJs,
    "md-preview.js": mdPreviewJs, "md-reader.js": mdReaderJs,
    "md-highlight.js": mdHighlightJs, "md-ask.js": mdAskJs,
    "md-translate.js": mdTranslateJs, "popup-tags.js": popupTagsJs,
  };
  for (const [name, src] of Object.entries(scrollOwners)) {
    const raw = astAll(parseJsAst(src), (n) => {
      if (n.type !== "CallExpression" || memberPropAst(n.callee) !== "scrollIntoView") return false;
      const arg = n.arguments[0];
      if (!arg || arg.type !== "ObjectExpression") return false;
      return arg.properties.some((p) =>
        p.type === "Property" && (p.key?.name === "behavior" || staticStrAst(p.key) === "behavior") &&
        staticStrAst(p.value) === "smooth");
    }).map((n) => src.slice(n.range[0], n.range[1]));
    check(raw.length === 0,
      `${name}: smooth scrollIntoView bypasses pbpScrollIntoView, so prefers-reduced-motion cannot reach it (${raw.join(" | ")})`);
  }
  check(/function pbpScrollIntoView\([\s\S]{0,240}pbpPrefersReducedMotion\(\)[\s\S]{0,80}behavior: "instant"/.test(sharedJs),
    "shared.js: pbpScrollIntoView no longer downgrades to instant under prefers-reduced-motion");
  // A reduced-motion preference must not cost the user a status channel. The
  // busy dot stays visible as a static mark; indicators whose animation is
  // their status channel still restate the base duration. Actual reduced-motion
  // visibility of the busy dot is also exercised in qa-drive's options tour.
  const isReducedMotionRule = (r) => r.context.some((c) => c.includes("prefers-reduced-motion: reduce"));
  const statusMotion = [
    ["popup.css", popupCss, ".tag-skel", "the AI tag skeleton"],
    ["popup.css", popupCss, ".offline-queue-retry.loading svg", "the offline retry spinner"],
    ["popup.css", popupCss, ".auto-close-bar", "the auto-close countdown, the only warning before the popup self-closes"],
    ["options.css", optionsCss, ".tab-btn.tab-busy::after", "the tab busy dot", "static"],
    ["md-preview.css", mdCss, ".preview-spinner", "the page loading spinner"],
    ["md-preview.css", mdCss, ".xp-skel", "the streaming answer skeleton"],
    ["md-preview.css", mdCss, ".src-seg.loading::after", "the extraction spinner"],
  ];
  for (const [cssName, cssSrc, sel, what, mode] of statusMotion) {
    const rules = parseStyleRules(cssSrc);
    let base = null, override = null;
    for (const r of rules) {
      if (!r.selectors.includes(sel)) continue;
      if (!isReducedMotionRule(r)) {
        for (const d of parseDeclarations(r.body)) {
          if (d.property === "animation") {
            const m = /^[\w-]+\s+([\d.]+m?s)\b/.exec(d.value);
            if (m) base = m[1];
          }
        }
      } else {
        for (const d of parseDeclarations(r.body)) {
          if (mode === "static" && d.property === "animation" && d.important && d.value === "none") override = "none";
          else if (mode !== "static" && d.property === "animation-duration" && d.important) override = d.value;
        }
      }
    }
    check(base !== null, `${cssName}: cannot find the base animation for ${sel} — the status-motion contract has drifted`);
    check(override === (mode === "static" ? "none" : base),
      `${cssName}: reduced motion no longer keeps ${what} ${mode === "static" ? "static" : "running at its own rate"} (base ${base}, override ${override})`);
  }
  // The zen bar's positional half is vestibular; its idle fade is not. Killing
  // both turned the fade into a repeated hard brightness cut.
  let zenReduce = null, zenReduceImp = false;
  for (const r of parseStyleRules(mdCss)) {
    if (!isReducedMotionRule(r) || !r.selectors.includes("#zen-bar")) continue;
    for (const d of parseDeclarations(r.body)) {
      if (d.property === "transition") { zenReduce = d.value; zenReduceImp = d.important; }
    }
  }
  check(zenReduce !== null && zenReduceImp && /opacity/.test(zenReduce) && !/\bright\b/.test(zenReduce),
    `md-preview.css: the reduced-motion zen bar override no longer keeps opacity-only (${zenReduce})`);
  // The dead declaration is what made this bug invisible for so long: it read as
  // though reduced-motion scrolling were handled. It must not come back.
  for (const [name, src] of [["popup.css", popupCss], ["options.css", optionsCss], ["md-preview.css", mdCss]]) {
    const hasReducedScrollBehavior = parseStyleRules(src).some((r) =>
      r.context.some((c) => c.includes("prefers-reduced-motion: reduce")) &&
      parseDeclarations(r.body).some((d) => d.property === "scroll-behavior"));
    check(!hasReducedScrollBehavior,
      `${name}: a reduced-motion block declares scroll-behavior again — it cannot reach scrollIntoView() and reads as false coverage`);
  }
}

// ---- Custom properties read from JS must exist in the stylesheet ----
// getPropertyValue() on a missing custom property returns "", so a `|| fallback`
// turns a deleted token into a silent downgrade rather than an error. That is
// exactly how retiring --motion-ease left the rail fold running on the weak
// built-in curve while every CSS-side check still passed.
{
  const surfaces = [
    { css: ["md-preview.css", mdCss], js: [["md-preview.js", mdPreviewJs], ["md-reader.js", mdReaderJs],
      ["md-ask.js", mdAskJs], ["md-highlight.js", mdHighlightJs], ["md-skim.js", mdSkimJs]] },
    { css: ["popup.css", popupCss], js: [["popup.js", popupJs], ["popup-ai.js", popupAiJs], ["popup-batch.js", popupBatchJs]] },
    { css: ["options.css", optionsCss], js: [["options.js", optionsJs], ["options-connectivity.js", optionsConnectivityJs]] },
  ];
  for (const { css: [cssName, cssSrc], js } of surfaces) {
    const definedTokens = new Set();
    for (const rule of parseStyleRules(cssSrc)) {
      for (const d of parseDeclarations(rule.body)) {
        if (d.property.startsWith("--")) definedTokens.add(d.property);
      }
    }
    for (const [jsName, jsSrc] of js) {
      for (const call of astAll(parseJsAst(jsSrc), (n) => n.type === "CallExpression" && memberPropAst(n.callee) === "getPropertyValue")) {
        const token = staticStrAst(call.arguments[0]);
        if (!token || !/^--[a-z0-9-]+$/.test(token)) continue;
        check(definedTokens.has(token),
          `${jsName} reads ${token} but ${cssName} does not define it — getPropertyValue returns "" and the fallback silently takes over`);
      }
    }
  }
}

// ---- Auto-close: cancelled by interaction, never merely paused ----
// The bar must never depict a countdown that is not running, which is what the
// old CSS-only `body:hover { animation-play-state: paused }` did while the
// setTimeout kept going. Reaching for the popup now cancels outright -- but the
// popup opens under a cursor already resting on the toolbar button, so the move
// that lands there must not count, or the feature would never fire for anyone.
{
  const autoCloseIf = astFirst(parseJsAst(popupJs), (n) =>
    n.type === "IfStatement" && !!astFirst(n.consequent, (c) =>
      c.type === "AssignmentExpression" && memberPropAst(c.left) === "className" && staticStrAst(c.right) === "auto-close-bar"));
  const block = autoCloseIf ? popupJs.slice(autoCloseIf.consequent.range[0], autoCloseIf.consequent.range[1]) : "";
  check(!/^[^/*\n]*animation-play-state\s*:\s*paused/m.test(popupCss),
    "popup.css: the auto-close bar can be frozen again while its timer keeps running");
  check(/Math\.abs\(e\.clientX - moveOrigin\.x\) < 8 && Math\.abs\(e\.clientY - moveOrigin\.y\) < 8/.test(block),
    "popup.js: the auto-close pointer cancel lost its distance threshold, so the cursor the popup opens under cancels it immediately");
  check(block.includes('document.addEventListener("pointermove", onAutoCloseMove)') &&
    block.includes('document.addEventListener("mousedown", cancelAutoClose, { once: true })'),
    "popup.js: the auto-close is no longer cancelled by both pointer movement and a click");
  check((block.match(/removeEventListener\("pointermove", onAutoCloseMove\)/g) || []).length >= 2,
    "popup.js: the auto-close pointermove listener outlives the countdown on at least one path");
  // Escape is a third way to cancel. It has to run the same cancel the pointer
  // paths run: clearing only the timer left " · closing" in the status line
  // for a close that never came (critique 2026-10-19).
  check(block.includes("cancelPendingAutoClose = cancelAutoClose;") &&
    /e\.key === "Escape"[\s\S]{0,1200}if \(autoCloseTimer\) \{ if \(cancelPendingAutoClose\) cancelPendingAutoClose\(\);/.test(popupJs),
    "popup.js: Escape cancels the auto-close timer without the bar/status-note/listener cleanup the pointer paths run");
}

// ---- Tag reorder handle: visible while the tags are being edited ----
{
  check(/\.tags-display:hover \.tag-drag-handle,\s*\n\s*\.tags-input-wrap:focus-within \.tag-drag-handle \{ opacity: 0\.5; \}/.test(popupCss),
    "popup.css: the tag drag handle is hover-only again, so reordering is undiscoverable while you are typing tags");
  // Reordering is HTML5 drag-and-drop, which touch does not deliver. Revealing
  // the handle there would advertise a control that cannot be used.
  check(!/@media \(hover: none\)[\s\S]{0,200}\.tag-drag-handle/.test(popupCss) &&
    !/@media \(pointer: coarse\)[\s\S]{0,200}\.tag-drag-handle/.test(popupCss),
    "popup.css: the tag drag handle is revealed on coarse pointers, where HTML5 drag-and-drop cannot reorder anything");
}

// ---- Explain popover: the drag must not commit on a plain press ----
{
  const downFn = jsListenerNode(mdAskJs, "head", "pointerdown");
  const moveFn = jsListenerNode(mdAskJs, "head", "pointermove");
  const downHandler = downFn ? mdAskJs.slice(downFn.range[0], downFn.range[1]) : "";
  const moveHandler = moveFn ? mdAskJs.slice(moveFn.range[0], moveFn.range[1]) : "";
  // Pinning takes the card out of light-dismiss, so pinning on pointerdown made
  // a press that only meant to grab the card silently change how it closes.
  check(!downHandler.includes("_pbpExplainSetPinned") && !downHandler.includes('classList.add("xp-dragging")'),
    "md-ask.js: the explain popover pins (and leaves light-dismiss) on pointerdown, before the pointer has moved");
  check(moveHandler.includes("drag.moved") &&
    /Math\.abs\(e\.clientX - drag\.x\) < 4 && Math\.abs\(e\.clientY - drag\.y\) < 4/.test(moveHandler) &&
    moveHandler.includes("_pbpExplainSetPinned(pop, true)"),
    "md-ask.js: the explain popover drag lost its movement threshold, so a press commits a drag");
  // Placement must come from the SPACE available, never from a height measured
  // before _pbpExplainRun fills the body on the very next line. Measuring the
  // shell made the card crawl as the answer streamed; budgeting to the card's
  // max height instead flung short cards to the far edge.
  // The reader panel's icons are one family: Feather, 24x24, stroke 2, round caps
// and joins. The gear, pin and close were already drawn that way, so a
// hand-drawn set beside them read as a different toolkit even though the stroke
// width matched -- that is exactly how the foot actions went wrong. Pinned here
// so the next icon cannot drift, since nothing else would catch it.
{
  // Two families are allowed and nothing else. Feather 24 is the reader panel;
  // the 16-box set is deliberate and separate, because those are badges rendered
  // at 11-14px where Feather's geometry is too coarse. Skipping unknown
  // viewBoxes instead of rejecting them would let a drifting icon escape simply
  // by changing its box -- which is how the first version of this check passed a
  // deliberately broken icon.
  const FEATHER_24 = ['viewBox="0 0 24 24"', 'fill="none"', 'stroke="currentColor"',
    'stroke-width="2"', 'stroke-linecap="round"', 'stroke-linejoin="round"'];
  // The 16-box family had no pin at all, and drifted to four stroke widths
  // (1.3 / 1.4 / 1.5 / 1.6 / 1.8) across five files before this existed.
  const BOX_16 = ['viewBox="0 0 16 16"', 'fill="none"', 'stroke="currentColor"',
    'stroke-width="1.5"', 'stroke-linecap="round"', 'stroke-linejoin="round"'];
  const surfaces = {
    "md-ask.js": mdAskJs, "md-dict.js": mdDictJs, "md-translate.js": mdTranslateJs,
    "md-reader.js": mdReaderJs, "md-preview.js": mdPreviewJs, "shared.js": sharedJs,
    "pinboard-sort.js": read("pinboard-sort.js"),
  };
  const staticStrConcatAst = (node) => {
    const s = staticStrAst(node);
    if (s !== null) return s;
    if (node?.type === "BinaryExpression" && node.operator === "+") {
      const l = staticStrConcatAst(node.left), r = staticStrConcatAst(node.right);
      return l !== null && r !== null ? l + r : null;
    }
    return null;
  };
  const svgHitsByFile = new Map();
  let box16Hits = 0;
  const offenders = [];
  const classify = (file, name, tag) => {
    svgHitsByFile.set(file, (svgHitsByFile.get(file) || 0) + 1);
    const is16 = tag.includes('viewBox="0 0 16 16"');
    if (is16) box16Hits++;
    const family = is16 ? BOX_16
      : tag.includes('viewBox="0 0 24 24"') ? FEATHER_24 : null;
    if (!family) { offenders.push(`${file}:${name} (foreign viewBox)`); return; }
    const missing = family.filter((attr) => !tag.includes(attr));
    if (missing.length) offenders.push(`${file}:${name} (${missing.join(" ")})`);
  };
  for (const [file, src] of Object.entries(surfaces)) {
    const emptyIllus = file === "shared.js" ? jsDeclNode(src, "EMPTY_STATE_SVG") : null;
    walkJsAst(parseJsAst(src), (n, parent) => {
      if (emptyIllus && n.range[0] >= emptyIllus.range[0] && n.range[1] <= emptyIllus.range[1]) return;
      if (parent?.type === "BinaryExpression" && parent.operator === "+") return;
      let name = null, val = null;
      if (n.type === "VariableDeclarator" && n.id?.type === "Identifier") {
        name = n.id.name;
        val = staticStrConcatAst(n.init);
      } else if (n.type === "Property" && !n.computed && (n.key?.type === "Identifier" || staticStrAst(n.key))) {
        name = n.key?.name || staticStrAst(n.key);
        val = staticStrConcatAst(n.value);
      } else if (n.type === "AssignmentExpression" && n.operator === "=") {
        name = memberPropAst(n.left) || n.left?.name || "assign";
        val = staticStrConcatAst(n.right);
      }
      if (name && typeof val === "string" && val.trimStart().startsWith("<svg")) {
        const trimmed = val.trimStart();
        const end = trimmed.indexOf(">");
        if (end !== -1) classify(file, name, trimmed.slice(0, end + 1));
      }
    });
  }
  check((svgHitsByFile.get("pinboard-sort.js") || 0) >= 1 && box16Hits >= 2,
    `ui-contract: inline SVG scan lost coverage of pinboard-sort.js (${svgHitsByFile.get("pinboard-sort.js") || 0}) or 16-box icons (${box16Hits})`);
  // The reader's own markup carries six icons directly. They were the family
  // the JS ones are measured against, so leaving them unpinned would mean the
  // reference itself could drift.
  const mdPreviewSvgs = parseHtmlDoc(read("md-preview.html")).byTag("svg");
  mdPreviewSvgs.forEach((el, i) => {
    const synthTag = `<svg ${Object.entries(el.attrs).map(([k, v]) => `${k === "viewbox" ? "viewBox" : k}="${v}"`).join(" ")}>`;
    classify("md-preview.html", `svg#${i + 1}`, synthTag);
  });
  check(offenders.length === 0,
    `inline icons left their family: ${offenders.join(", ")}`);
}

// Foot actions are icon-only. Any textContent assignment to one of them wipes
  // the SVG and leaves a blank square, which is how the vocabulary button broke
  // the first time. Names must come from title AND aria-label, never from text.
  check(!/\b(?:save|vocab|vocabBtn|openVocab|ask)\.textContent\s*=/.test(mdAskJs),
    "md-ask.js: a foot action is assigned textContent, which erases its icon");
  // (shortLabel: the saved word's visible "Update" beside its state; the full
  // name still goes to title and aria-label.)
  check(/function _pbpExplainIconBtn\(btn, svg, label(?:, shortLabel)?\)[\s\S]{0,200}btn\.title = label;[\s\S]{0,120}aria-label", label/.test(mdAskJs),
    "md-ask.js: the foot-action helper stopped setting both the tooltip and the accessible name");
  // Either a literal inline <svg> or a guarded alias of a shared PBP_ICONS
  // member (the Lucide family) -- both are SVG; the contract's target is
  // emoji/dingbat text sneaking back in, not the sourcing of the paths.
  check(["PBP_EXPLAIN_NOTE_SVG", "PBP_EXPLAIN_VOCAB_ADD_SVG", "PBP_EXPLAIN_VOCAB_OPEN_SVG", "PBP_EXPLAIN_ASK_SVG"]
    .every((name) => new RegExp(`const ${name} = (?:'<svg|typeof PBP_ICONS !== "undefined" \\? PBP_ICONS\\.[A-Za-z]+ : "")`).test(mdAskJs)),
    "md-ask.js: a foot-action icon is no longer an SVG constant (literal or PBP_ICONS alias)");

  // The side choice now lives in a pure helper so it can be unit-tested; this
  // only pins that placement still asks it, and that the threshold is the
  // comfort one. MIN_CARD alone let a selection near the foot of the window open
  // into a 160px sliver with a screenful of unused space above it.
  check(/const openDown = pbpExplainOpensDown\(below, above, _pbpDictWindowSize \? pop\.offsetHeight : undefined\);/.test(mdAskJs) &&
    /function pbpExplainOpensDown\(below, above, preferred = PBP_EXPLAIN_COMFORT_CARD\)/.test(mdAskJs) &&
    /b >= preferred \|\| b >= a/.test(mdAskJs),
    "md-ask.js: the explain popover side choice left its tested helper or dropped the comfort threshold");
  check(/const room = openDown \? below : above;/.test(mdAskJs) &&
    /pop\.style\.maxHeight = Math\.floor\(Math\.min\(.*, room\)\) \+ "px";/.test(mdAskJs),
    "md-ask.js: the explain popover height budget can exceed the room on the side it was placed on, so it overflows and gets clawed back");
  // Opening upward has to keep the BOTTOM edge pinned to the selection, or the
  // card grows down over the very text it is explaining.
  check(/_pbpExplainAnchorBottom = rect\.top - edge;/.test(mdAskJs) &&
    /_pbpExplainAnchorBottom === null \? pop\.offsetTop : _pbpExplainAnchorBottom - pop\.offsetHeight/.test(mdAskJs),
    "md-ask.js: an upward-opening explain popover is no longer bottom-anchored, so streamed content grows back over the selection");
  // Natural-height budgets are per-open; a deliberately resized popover
  // keeps its geometry through exit across all actions (covered by md-explain-layout).
  const closeExplain = jsDeclCode(mdAskJs, "_pbpExplainClose", "md-ask.js _pbpExplainClose");
  check(closeExplain.includes("_pbpExplainAnchorBottom = null;") && closeExplain.includes("_pbpExplainResizeEnd();") &&
    closeExplain.includes('if (!_pbpDictWindowSize) pop.style.removeProperty("max-height");'),
    "md-ask.js: closing Explain must clear the selection anchor and natural height budget, while retaining explicit window size through exit");
  check(/#explain-pop \{[\s\S]{0,400}max-height: min\(480px, calc\(100vh - 32px\)\);/.test(mdCss),
    "md-preview.css: #explain-pop lost the max-height that md-ask.js reads back for placement");
  // The value must be derived from the skeleton and expressed in em, so it tracks
  // the typography tier the skeleton bars are also sized in. A round px number is
  // the tell that it was guessed again.
  check(/\.xp-body \{[\s\S]{0,700}min-height: calc\([\d.]+em \+ \d+px\);/.test(mdCss),
    "md-preview.css: .xp-body min-height is no longer derived from the skeleton in em, so the card shrinks then re-grows on the first token");
}

// ---- Connectivity tests: one run per target, and no cross-run status wipe ----
{
  {
    const fnNode = jsDeclNode(optionsConnectivityJs, "testAIProvider");
    // The lock is per provider. Native disabled would drop keyboard focus
    // and cannot represent multiple entries sharing one custom button.
    const inflightCall = method => n => n.type === "CallExpression" &&
      n.callee?.object?.name === "pbpAiTestInflight" && memberPropAst(n.callee) === method &&
      n.arguments[0]?.name === "provider";
    const guardAt = astPos(fnNode?.body, inflightCall("has"), { sameFunction: true });
    const lockAt = astPos(fnNode?.body, inflightCall("set"), { sameFunction: true });
    const tryNode = astFirst(fnNode?.body, (n) => n.type === "TryStatement" && !!n.finalizer, { sameFunction: true });
    check(guardAt >= 0 && lockAt > guardAt && tryNode?.range[0] > lockAt &&
      !!astFirst(tryNode.finalizer, inflightCall("delete"), { sameFunction: true }),
      "options-connectivity.js: guard each provider before testing and release its lock in finally");
  }
  // Anonymous clear timers let a finished run erase the next run's real result.
  check(!/setTimeout\(\(\) => \{ statusEl\.textContent = ""/.test(optionsConnectivityJs),
    "options-connectivity.js: a status clear timer is unkeyed again — a finished run will wipe the next run's result off screen");
  check(optionsConnectivityJs.includes("const _testClearTimers = new Map();") &&
    /function scheduleStatusClear\(key, statusEl, ms(?:, live)?\) \{\s*\n\s*cancelStatusClear\(key\);/.test(optionsConnectivityJs),
    "options-connectivity.js: the per-target status clear timers are gone");
}

// ---- Site-theme cloak: paint the themed background, never the white canvas ----
{
  const styleJs = read("pinboard-style.js");
  // The cloak must hide the BODY and paint the root, not just zero the root's
  // opacity: opacity on the root is not a reliable way to keep the propagated
  // canvas background painted, and the canvas is exactly what shows for the
  // up-to-400ms the theme takes to load.
  check(/html \{ background: \$\{_pbpCloakBg\} !important; \} html > \* \{ opacity: 0 !important; \}/.test(styleJs),
    "pinboard-style.js: cloak no longer paints the cached background under every rendered child, so themed loads flash the browser's white canvas");
  check(styleJs.includes('_pbpCloak.textContent = _pbpCloakBg'),
    "pinboard-style.js: cloak stopped branching on a cached background");
  // The cached value comes out of pinboard.in's own localStorage and goes into
  // a <style> element. It must be validated on the way in, every time.
  const reDecl = jsDeclNode(styleJs, "PBP_CLOAK_BG_RE");
  const reLit = reDecl?.init?.type === "Literal" && reDecl.init.regex ? reDecl.init.regex : null;
  check(!!reLit, "pinboard-style.js: PBP_CLOAK_BG_RE is gone — the cached colour would reach <style> unvalidated");
  if (reLit) {
    check(/PBP_CLOAK_BG_RE\.test\(cached\)/.test(styleJs) && /PBP_CLOAK_BG_RE\.test\(bg\)/.test(styleJs),
      "pinboard-style.js: the cloak colour is validated on only one of the read/write paths");
    const re = new RegExp(reLit.pattern, reLit.flags);
    for (const good of ["rgb(28, 27, 26)", "rgba(28, 27, 26, 0.5)", "rgb(255,255,255)", "rgba(0, 0, 0, 1)"]) {
      check(re.test(good), `pinboard-style.js: PBP_CLOAK_BG_RE rejects a legitimate computed colour ${good}`);
    }
    for (const bad of [
      "red",
      "rgb(28, 27, 26); } body { display: none",
      "url(javascript:alert(1))",
      "var(--x)",
      "rgb(28, 27, 26) !important",
      "expression(alert(1))",
      "",
    ]) {
      check(!re.test(bad), `pinboard-style.js: PBP_CLOAK_BG_RE accepts "${bad}" — that string would be injected into a <style> element`);
    }
  }
  // Sampling the background at document_start would read the UA default,
  // because the page's own stylesheet has not been applied yet.
  check(/if \(document\.readyState === "complete"\) cacheCloakBg\(\);\s*\n\s*else window\.addEventListener\("load", cacheCloakBg, \{ once: true \}\);/.test(styleJs),
    "pinboard-style.js: the cloak colour is sampled before load, so it would cache the UA default instead of the theme");
  check(/if \(!_pbpThemed\) \{\s*\n\s*localStorage\.removeItem\(pbpCloakBgKey\(true\)\);\s*\n\s*localStorage\.removeItem\(pbpCloakBgKey\(false\)\);/.test(styleJs),
    "pinboard-style.js: removing the theme leaves a stale cloak colour cached");
  // One key per resolved mode: the OS can flip light/dark between navigations
  // with no user action, and a single key would then paint the light background
  // over a dark render -- the very flash this is here to stop.
  check(/const pbpCloakBgKey = \(isDark\) => \(isDark \? "pbp_cloak_bg_d" : "pbp_cloak_bg_l"\);/.test(styleJs) &&
    /localStorage\.setItem\(pbpCloakBgKey\(isDark\), bg\)/.test(styleJs) &&
    /for \(const key of \[pbpCloakBgKey\(osDark\), pbpCloakBgKey\(!osDark\)\]\)/.test(styleJs),
    "pinboard-style.js: the cloak colour is no longer cached per light/dark mode, so an OS theme flip repaints the wrong shade");
}

// ---- hardcoded-color gate: popup.css / options.css / library.css. The
// var()-first color migration (design-uplift tasks 5/12/13) finished for
// popup.css and options.css -- both now sit at zero bare hex AND zero
// qualifying rgba() in the hand-maintained region, so this is a permanent
// RED (zero-tolerance) assertion for those two, not a movable ratchet: the
// tests/hex-ratchet-baseline.json ceiling file this gate used to read is
// gone (deleted design-uplift Task 13 step 4), and any future bare hex/rgba
// literal here is a straight regression, no baseline bump possible.
// library.css's hex is fully migrated too (own zero-tolerance assertion
// below). Its final bare rgba() belonged to the per-row delete X, retired
// 2026-10-07. Keep the ratchet at zero so that debt cannot return.
{
  const LIBRARY_RGBA_CEILING = 0;
  for (const [file, css] of [["popup.css", popupCss], ["options.css", optionsCss]]) {
    check(countBareHex(css) === 0,
      `${file}: bare hex colors leaked outside var() fallbacks in the hand-maintained region (must stay at zero)`);
    check(countQualifyingRgba(css) === 0,
      `${file}: bare rgba() colors leaked outside var() fallbacks in the hand-maintained region (must stay at zero) -- migrate the new literal(s) to a var(--…) token instead of hardcoding a color`);
  }
  check(countBareHex(libraryCss) === 0,
    "library.css: bare hex colors leaked outside var() fallbacks in the hand-maintained region (must stay at zero)");
  const libRgba = countQualifyingRgba(libraryCss);
  check(libRgba <= LIBRARY_RGBA_CEILING,
    `library.css: bare rgba() colors in the hand-maintained region grew from the ceiling of ${LIBRARY_RGBA_CEILING} to ${libRgba} -- migrate the new literal(s) to a var(--…) token instead of hardcoding a color`);
  if (libRgba < LIBRARY_RGBA_CEILING) {
    console.log(`rgba-ratchet: library.css improved to ${libRgba} bare rgba (ceiling ${LIBRARY_RGBA_CEILING}) -- lower LIBRARY_RGBA_CEILING in tests/ui-contract-tests.mjs in this commit`);
  }
}

// ---- chip-bg must never be a literal "transparent" (vocab-group-inspect-
// report.md 2026-08-05 Finding 2): options-chrome.mjs / library-chrome.mjs
// used to copy their pilot's `tag-bg` role into `--{ns}-chip-bg` verbatim,
// and 9 of 13 pilots declare tag-bg as the literal CSS keyword
// "transparent" -- shipping `--lib-chip-bg: transparent;` straight into the
// generated region, which made .vocab-group-chip (and options'
// .tag-gov-chip-face, same derivation) render with NO pill background at
// all in those themes (dracula caught live: floating text, no pill).
// contrast-audit.mjs's chip-fg-vs-chip-bg pair can't catch a regression back
// to this shape -- it treats a non-hex chip-bg as "composite onto panel"
// and still finds AA against that reconstructed value, the same silent
// pass-through that let the original bug ship unnoticed. This is therefore
// a DIRECT text scan of the generated region, not a derived contrast check:
// grep the actual `--{ns}-chip-bg:` declarations verbatim and fail if any of
// them is the bare word "transparent" (the render oracle's textContrast also
// can't catch this shape -- it composites through an ancestor when the
// probed element's own background resolves transparent, so a chip that
// silently borrowed its panel's contrast would keep passing that check too).
{
  const chipBgLiteralTransparent = (css, ns) => {
    const prop = `--${ns}-chip-bg`;
    const offenders = [];
    for (const r of parseStyleRules(css)) {
      for (const d of parseDeclarations(r.body)) {
        if (d.property === prop && d.value.trim() === "transparent") {
          offenders.push(`${r.selectorText} { ${prop}: ${d.value} }`);
        }
      }
    }
    return offenders;
  };
  // popup.css joined this scan (Task 4, taste-uplift-batch3, D9): popup-
  // chrome.mjs's chipMode switched from "verbatim" (chip-bg = raw tag-bg,
  // literal "transparent" on 8/15 blocks) to "tinted" -- the same
  // resolveChipBg -> fillSeparate -> fillDistinct path options/library
  // already used, so .stag now gets the same never-invisible guarantee.
  for (const [file, css, ns] of [["options.css", optionsCss, "opt"], ["library.css", libraryCss, "lib"], ["popup.css", popupCss, "pp"]]) {
    const offenders = chipBgLiteralTransparent(css, ns);
    check(offenders.length === 0,
      `${file}: --${ns}-chip-bg is the literal "transparent" for ${offenders.length} theme(s) -- .vocab-group-chip/.tag-gov-kind-badge would render with no pill background at all (${offenders.join(", ")})`);
  }
}

// ---- single-default-per-token gate (all three *-chrome surfaces,
// design-uplift Task 12 review round 3 + Task 13 review): a var(--{ns}-X,
// <literal>) fallback is only ever safe as a stand-in for a missing :root
// default IF every call site agrees on what that literal should be.
// options.css round 1/2 both shipped this exact bug -- --opt-save/
// --opt-warn/--opt-danger-bg each had 2-3 DIFFERENT fallback texts for the
// same token, each individually looking reasonable, silently drifted apart
// across call sites written at different times -- and the hex/rgba ratchet
// above cannot see it (the literal is inside a var() call, stripVarCalls
// already removes it from that scan by design). Generalized from
// options.css-only to all three namespaces (Task 13 review) turned up the
// identical bug class in library.css -- --lib-save/--lib-danger/--lib-bg/
// --lib-fg/--lib-fg-muted/--lib-btn-hover each had 2-3 drifted literals,
// none of which even matched library.css's own live :root default (fixed
// by stripping the dead fallback text since the token is never actually
// missing -- --lib-btn-hover's two remaining nested var() fallbacks,
// var(--lib-btn-bg)/var(--lib-code-bg), are the legitimate different shape
// this function already excludes). This walks the hand-maintained region
// for var(--{ns}-X, ...) pairs (skipping a fallback that is itself another
// var() call -- that's the legitimate nested-fallback shape, e.g.
// --opt-fg-hint, var(--opt-fg-muted))) and fails if any --{ns}-X shows up
// with more than one distinct fallback literal.
function walkCssVarFallbacks(value, onVar) {
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '"' || ch === "'") {
      i++;
      while (i < value.length && value[i] !== ch) {
        if (value[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (value.startsWith("var(", i) && (i === 0 || !/[-\w]/.test(value[i - 1]))) {
      const close = closeOfBracket(value, i + 3);
      if (close < 0 || value[close] !== ")") break;
      const inner = value.slice(i + 4, close);
      let depth = 0, comma = -1;
      for (let j = 0; j < inner.length; j++) {
        const ic = inner[j];
        if (ic === '"' || ic === "'") {
          j++;
          while (j < inner.length && inner[j] !== ic) {
            if (inner[j] === "\\") j++;
            j++;
          }
          continue;
        }
        if (ic === "(") depth++;
        else if (ic === ")" && depth > 0) depth--;
        else if (ic === "," && depth === 0) { comma = j; break; }
      }
      if (comma >= 0) {
        const token = inner.slice(0, comma).trim();
        const fallback = inner.slice(comma + 1).trim();
        if (/^--(?:opt|pp|lib)-[a-zA-Z0-9-]+$/.test(token)) onVar(token, fallback);
        walkCssVarFallbacks(fallback, onVar);
      }
      i = close;
    }
  }
}
function findInconsistentVarFallbacks(css) {
  const byToken = new Map();
  const consumed = new Set();
  for (const rule of parseStyleRules(stripGeneratedRegions(css))) {
    for (const d of parseDeclarations(rule.body)) {
      walkCssVarFallbacks(d.value, (token, fallback) => {
        consumed.add(token);
        if (fallback.startsWith("var(")) return; // nested var() fallback -- legitimate shape
        if (!byToken.has(token)) byToken.set(token, new Set());
        byToken.get(token).add(fallback);
      });
    }
  }
  const offenders = [];
  for (const [token, fallbacks] of byToken) {
    if (fallbacks.size > 1) offenders.push(`${token}: ${[...fallbacks].join(" vs ")}`);
  }

  // ---- undefined-token gate (design-uplift final-fix I1): every var(--X,
  // fallback) consumer at any nesting depth must have a real definition in
  // the stylesheet (hand-maintained or generated).
  const defined = new Set();
  for (const rule of parseStyleRules(css)) {
    for (const d of parseDeclarations(rule.body)) {
      if (/^--(?:opt|pp|lib)-[a-zA-Z0-9-]+$/.test(d.property)) defined.add(d.property);
    }
  }
  for (const token of consumed) {
    if (!defined.has(token)) offenders.push(`${token}: consumed with a var(..., fallback) but never defined anywhere in this file (hand-maintained or generated) -- the fallback is the only value that will ever render`);
  }
  return offenders;
}
for (const [file, css] of [["popup.css", popupCss], ["options.css", optionsCss], ["library.css", libraryCss]]) {
  const offenders = findInconsistentVarFallbacks(css);
  check(offenders.length === 0,
    `${file}: var(--X, literal) fallback text disagrees across call sites for the same token -- pick one value (add/fix the :root default and consume bare, or align every fallback) -- ${offenders.join("; ")}`);
}

// COMPONENTS.md §4.2 solid-danger tier, file-wide: the confirm popover's
// confirm button is the ONE place a full-strength --{ns}-danger fill is
// allowed, and on all three surfaces its paint is owned by the
// @generated:ui-components recipe.
const SOLID_DANGER_PROPS = new Set(["background", "background-color", "color", "border-color"]);
const SOLID_DANGER_BORDER_VALUE = /(?:var\(|#[0-9a-fA-F]{3}|rgba?\(|color-mix\()/;
// Last compound = everything after the final descendant/child/sibling combinator.
const lastCompound = (sel) => sel.split(/\s*[>+~]\s*|\s+/).filter(Boolean).pop() || "";
function paintsConfirmYes(selector) {
  if (!selector.includes(".confirm-popover") && !selector.includes(".confirm-yes")) return false;
  const tail = lastCompound(selector);
  if (!/:not\(/.test(tail) && /\.confirm-(no|msg)\b/.test(tail)) return false;
  return /\.confirm-yes\b/.test(tail) || /(^|[^-\w.])button\b/.test(tail) || /(^|[^-\w.])\*/.test(tail);
}
for (const [file, css] of [["popup.css", popupCss], ["options.css", optionsCss], ["library.css", libraryCss]]) {
  const offenders = [];
  for (const r of parseStyleRules(stripGeneratedRegions(css))) {
    // A selector list is only as safe as its worst branch.
    if (!r.selectors.some(paintsConfirmYes)) continue;
    const paints = parseDeclarations(r.body).some((d) =>
      SOLID_DANGER_PROPS.has(d.property) ||
      (d.property === "border" && SOLID_DANGER_BORDER_VALUE.test(d.value)));
    if (paints) offenders.push(r.selectorText);
  }
  check(offenders.length === 0,
    `${file}: hand-written rule(s) can paint the confirm popover's confirm button -- the solid-danger tier belongs to the @generated:ui-components recipe (COMPONENTS.md §4.2); an element-selector or themed override outranks it silently. Offenders: ${offenders.join(" | ")}`);
}

// A1/A2 table-scroll CSS contract (final-review fix batch, 2026-08-20): pin
// the two literal declarations that make wide tables behave -- overflow-wrap
// on th/td (A1: lowers min-content contribution so a long unbreakable token
// can't drag the whole table into horizontal scroll) and the scroll-driven
// edge-fade timeline on .pb-table-wrap (A2) -- so a refactor can't silently
// drop either without this test noticing.
check(/#rendered-view th, #rendered-view td \{ overflow-wrap: anywhere; \}/.test(mdCss),
  "md-preview.css: th/td lost overflow-wrap: anywhere (A1 -- a long unbroken table cell token drags the table into horizontal scroll again)");
check(mdCss.includes("animation-timeline: scroll(self inline);"),
  "md-preview.css: .pb-table-wrap lost animation-timeline: scroll(self inline) (A2 -- the edge-fade scroll affordance stops tracking horizontal scroll)");

// ---- md-preview article-render pipeline invariants (in-place-replace
// campaign, T2). The first-render pipeline was extracted into re-callable
// functions (renderArticleContent / rebuildToc / setupScrollSpy's dispose /
// refreshReadingStats / syncRawView) so a later task can swap the article in
// place instead of reloading the page. Several of the properties that makes
// SAFE are structural and have no other gate in this repo: nothing under
// tests/ or scripts/ covers md-preview.js, and the render oracle has zero
// md-preview references, so a JS-only commit here passes through no automated
// check at all. Behavioural coverage of an actual SECOND render is Task 8's
// job -- the four closure-scoped functions are unreachable until a caller
// exists -- but the shape they depend on can be pinned now.
//
// Character scanner, not a line/regex filter. A naive version of this is
// wrong on JS source in (at least) two specific ways that both showed up on
// the first run against md-preview.js: `o + "/*"` (the permission-origin
// suffix, three sites -- background.js:3020's `frameOrigin + "/*"` is
// another live instance) reads as the start of a block comment and swallows
// the rest of the file, and `/^https?:\/\//i` (engine/URL guards) contains a
// literal `//` that reads as a line comment and truncates its line. So
// quotes, template literals and regex literals are all tracked, and newlines
// are always emitted so slice anchors that pin indentation still match.
// Module-scoped (not block-local): every check below that needs a
// comment-stripped copy of a JS file -- the md-preview.js invariants block
// right after this, and the K25 pbp-hl: writer-set gate far below -- shares
// this one scanner instead of each rolling its own weaker stripper (a
// regex-based `/\*[\s\S]*?\*\//` stripper doesn't track string boundaries at
// all, so it can't tell `frameOrigin + "/*"` from a real block-comment
// opener either).
const REGEX_CAN_FOLLOW = "(,=:[!&|?{};+-*%~^";
function stripJsComments(input) {
  let out = "";
  let i = 0;
  const prevSignificant = () => {
    for (let k = out.length - 1; k >= 0; k--) {
      if (out[k] !== " " && out[k] !== "\t" && out[k] !== "\n") return out[k];
    }
    return "";
  };
  while (i < input.length) {
    const c = input[i], d = input[i + 1];
    if (c === "/" && d === "/") {                       // line comment
      while (i < input.length && input[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && d === "*") {                       // block comment
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
        if (input[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {           // string / template
      out += c; i++;
      while (i < input.length) {
        if (input[i] === "\\") { out += input.slice(i, i + 2); i += 2; continue; }
        out += input[i];
        const done = input[i] === c;
        i++;
        if (done) break;
      }
      continue;
    }
    // Indexing the growing output flattens V8's string rope. Only a slash
    // needs this look-behind; doing it for every character makes the scan
    // quadratic even for plain source without comments or regex literals.
    const prev = c === "/" ? prevSignificant() : "";
    if (c === "/" && (prev === "" || REGEX_CAN_FOLLOW.includes(prev))) { // regex literal
      out += c; i++;
      let inClass = false;
      while (i < input.length) {
        if (input[i] === "\\") { out += input.slice(i, i + 2); i += 2; continue; }
        if (input[i] === "[") inClass = true;
        else if (input[i] === "]") inClass = false;
        out += input[i];
        const done = input[i] === "/" && !inClass;
        i++;
        if (done) break;
      }
      continue;
    }
    out += c; i++;
  }
  return out;
}

// Everything below runs on a COMMENT-STRIPPED copy of the source. This repo's
// own rule is that a "has this been handled" judgement must not be satisfiable
// by prose, and md-preview.js's comments name every symbol these checks look
// for -- an unstripped scan would go green on a deleted guard sitting next to
// a comment that still describes it.
{
  const src = stripJsComments(mdPreviewJs);
  // Self-test the stripper before trusting it. A stripper that returned its
  // input would make every check below satisfiable by prose again; one that
  // over-stripped would make them all vacuously fail somewhere confusing. Both
  // hazards named above are pinned here as regression cases, along with
  // landmarks from the start, middle and end of the file so a runaway state
  // machine that ate a whole region cannot go unnoticed.
  check(!src.includes("Lazy-load images / async decode") &&
    !src.includes("leave $...$ source visible on failure") &&
    src.includes("renderMarkdown(markdown)") &&
    src.includes("function detectArticleLang(text)") &&
    src.includes("function cssEscape(s)") &&
    src.includes('o + "/*"') &&
    src.includes("i.test(srcUrlForSwitch)"),
    "ui-contract: the md-preview.js comment stripper is broken -- it must remove line AND block comments while preserving string literals like `o + \"/*\"` and regex literals like /^https?:\\/\\//i; until it is correct, every invariant in this block is unverified");
  const scannerCases = [
    ["const a = 1; // hidden\nnext();", "const a = 1; \nnext();"],
    ["x /* hidden\n\n */ / 2;", "x \n\n / 2;"],
    ['const a = "/*"; const b = \'//\'; `/* ${x} */`;', 'const a = "/*"; const b = \'//\'; `/* ${x} */`;'],
    [String.raw`const re = /https?:\/\/a[/*]b/g; /* hidden */done();`, String.raw`const re = /https?:\/\/a[/*]b/g; done();`],
    [String.raw`value = /* hidden */ /[/*]\/\//g; // hidden`, String.raw`value =  /[/*]\/\//g; `],
    ["a\r/2;\t/*x*/ b / c;", "a\r/2;\t b / c;"],
  ];
  for (const [input, expected] of scannerCases) {
    check(stripJsComments(input) === expected,
      `ui-contract: comment scanner changed a string/regex/division boundary in ${JSON.stringify(input)}`);
  }

  const srcAst = parseJsAst(src);
  const renderNode = jsDeclNode(src, "renderArticleContent");
  const tocNode = jsDeclNode(src, "rebuildToc");
  const spyNode = jsDeclNode(src, "setupScrollSpy");
  const imgResetNode = jsDeclNode(src, "imgFixResetForNewArticle");
  const rawSyncNode = jsDeclNode(src, "syncRawView");
  const render = renderNode ? src.slice(renderNode.range[0], renderNode.range[1]) : "";
  const toc = tocNode ? src.slice(tocNode.range[0], tocNode.range[1]) : "";
  const spy = spyNode ? src.slice(spyNode.range[0], spyNode.range[1]) : "";
  const imgReset = imgResetNode ? src.slice(imgResetNode.range[0], imgResetNode.range[1]) : "";
  const rawSync = rawSyncNode ? src.slice(rawSyncNode.range[0], rawSyncNode.range[1]) : "";
  check(render.includes("renderMarkdown(") && toc.includes("tocList.replaceChildren()") &&
    spy.includes("IntersectionObserver") && imgReset.includes("imgFixFailed") && rawSync.includes("getMarkdown()"),
    "ui-contract: an md-preview.js declaration came back without its landmark");

  // --- Revision fence
  const revDecls = astAll(renderNode, (n) => n.type === "VariableDeclarator" && n.id?.name === "rev" && n.init?.name === "_articleRevision");
  check(revDecls.length === 1,
    "md-preview.js: renderArticleContent must capture the article revision exactly once, as `const rev = _articleRevision;`");
  const capAt = revDecls[0] ? revDecls[0].range[0] : -1;
  const deferCalls = astAll(renderNode, (n) =>
    n.type === "CallExpression" && (n.callee?.name === "requestAnimationFrame" || memberPropAst(n.callee) === "then"));
  check(capAt >= 0 && deferCalls.length > 0 && capAt < deferCalls[0].range[0],
    "md-preview.js: renderArticleContent captures the revision AFTER its first deferred continuation -- a fence captured that late cannot fence anything");
  check(deferCalls.length >= 5,
    `md-preview.js: renderArticleContent has ${deferCalls.length} deferred continuations, expected at least 5 (hljs rAF + its .then, mermaid rAF, KaTeX rAF + its .then) -- the enhancer set changed, so re-check by hand that every new continuation carries the revision fence, then update this count`);
  const unfenced = deferCalls.filter((c) => {
    const cb = c.arguments[0];
    return !cb || !astFirst(cb, (n) => n.type === "Identifier" && n.name === "_articleRevision");
  });
  check(unfenced.length === 0,
    `md-preview.js: ${unfenced.length} deferred continuation(s) in renderArticleContent do not re-check _articleRevision -- a late hljs/mermaid/KaTeX callback can paint into a newer article`);

  // --- lang/dir cleared before pbpReaderArticleLang
  const detectAt = astPos(renderNode, (n) => n.type === "CallExpression" && n.callee?.name === "pbpReaderArticleLang");
  const langRmAt = astPos(renderNode, (n) => n.type === "CallExpression" && memberPropAst(n.callee) === "removeAttribute" && staticStrAst(n.arguments[0]) === "lang");
  const dirRmAt = astPos(renderNode, (n) => n.type === "CallExpression" && memberPropAst(n.callee) === "removeAttribute" && staticStrAst(n.arguments[0]) === "dir");
  const scriptRmAt = astPos(renderNode, (n) => n.type === "UnaryExpression" && n.operator === "delete" && memberPropAst(n.argument) === "pbScriptLang");
  check(langRmAt >= 0 && dirRmAt >= 0 && scriptRmAt >= 0 && detectAt > langRmAt && detectAt > dirRmAt && detectAt > scriptRmAt,
    "md-preview.js: renderArticleContent must clear lang, dir AND data-pb-script-lang before pbpReaderArticleLang -- otherwise language/direction detection is not idempotent across renders");

  // --- Per-article image-fix accounting reset before DOM swap
  const resetAt = astPos(renderNode, (n) => n.type === "CallExpression" && n.callee?.name === "imgFixResetForNewArticle");
  const injectAt = astPos(renderNode, (n) => n.type === "AssignmentExpression" && n.left?.object?.name === "renderedView" && memberPropAst(n.left) === "innerHTML");
  check(resetAt >= 0 && injectAt > resetAt,
    "md-preview.js: renderArticleContent must reset the per-article image-fix state before swapping #rendered-view's children (else the sr-only note sums counts across two articles and old broken URLs leak into the new article's exports)");
  for (const stmt of ["imgFixFailed.clear()", "imgFixTried.clear()", "imgFixObserved.clear()", "imgFixFixed = 0", "imgFixStranded = 0", "clearTimeout(imgFixTimer)"]) {
    check(imgReset.includes(stmt), `md-preview.js: imgFixResetForNewArticle no longer does \`${stmt}\` -- that state survives an article swap and describes the previous document`);
  }
  check(!/imgFixBudget|imgFixOriginsSeen|imgFixCache\.clear|imgFixRunning\s*=|imgFixRerun\s*=/.test(imgReset),
    "md-preview.js: imgFixResetForNewArticle clears page-lifetime state (byte budget / origins seen / data-URI cache) or live run state -- those must survive a replacement, or every swap refunds the page's network ceiling");

  // --- TOC listener & rebuild order
  check((src.match(/tocList\.addEventListener\(/g) || []).length === 1,
    "md-preview.js: #toc-list must carry exactly one click listener (delegated) -- a second binding makes every TOC jump fire twice");
  check(!/addEventListener\(/.test(toc),
    "md-preview.js: rebuildToc() binds an event listener -- listeners must live outside the rebuild or each rebuild stacks another handler on the same container");
  const bindAt = astPos(srcAst, (n) => n.type === "CallExpression" && n.callee?.object?.name === "tocList" && memberPropAst(n.callee) === "addEventListener" && staticStrAst(n.arguments[0]) === "click");
  const rebuildAt = tocNode ? tocNode.range[0] : -1;
  check(bindAt >= 0 && rebuildAt > bindAt,
    "md-preview.js: the delegated TOC click listener must be bound before/outside rebuildToc()");
  const clearAt = astPos(tocNode, (n) => n.type === "CallExpression" && n.callee?.object?.name === "tocList" && memberPropAst(n.callee) === "replaceChildren");
  const appendAt = astPos(tocNode, (n) => n.type === "CallExpression" && n.callee?.object?.name === "tocList" && memberPropAst(n.callee) === "appendChild");
  check(clearAt >= 0 && appendAt > clearAt,
    "md-preview.js: rebuildToc() appends without calling tocList.replaceChildren() first -- a second build would append to the first one's items");
  check(toc.includes("tocNav.hidden = true"),
    "md-preview.js: rebuildToc() no longer re-hides #toc on the no-headings path -- replacing an article with a headingless one would leave an empty TOC on screen");

  // --- Scroll spy top-level returns & dispose
  const topLevelReturns = astAll(spyNode?.body, (n) => n.type === "ReturnStatement", { sameFunction: true });
  check(topLevelReturns.length === 3,
    `md-preview.js: setupScrollSpy has ${topLevelReturns.length} top-level returns, expected 3 (two early no-ops + the dispose) -- a new exit path must also hand back a callable`);
  check(topLevelReturns.every((r) => r.argument !== null),
    "md-preview.js: setupScrollSpy has a bare `return;` at its top level -- every exit must hand back a callable dispose so callers can store and invoke it unconditionally");
  check(topLevelReturns.filter((r) => r.argument?.type === "Identifier" && r.argument.name === "noop").length === 2,
    "md-preview.js: setupScrollSpy's two early-exit paths must both return the no-op dispose");
  const disposeFnNode = topLevelReturns.find((r) => isJsFnNode(r.argument))?.argument || null;
  const dispose = disposeFnNode ? src.slice(disposeFnNode.range[0], disposeFnNode.range[1]) : "";
  check(dispose.includes("observer.disconnect()") &&
    dispose.includes('removeEventListener("scroll", onSpyScroll)') &&
    dispose.includes("cancelAnimationFrame(spyRaf)"),
    "md-preview.js: setupScrollSpy's dispose must disconnect the observer, remove the named scroll listener, AND cancel a pending rAF -- a surviving frame runs runFallback() against the old headings after teardown");
  check((src.match(/_scrollSpyDispose = setupScrollSpy\(/g) || []).length === 1,
    "md-preview.js: the scroll-spy dispose must be stored in the module-level holder at its single install site");
  const disposeCallAt = astPos(tocNode, (n) => n.type === "CallExpression" && n.callee?.name === "_scrollSpyDispose");
  check(disposeCallAt >= 0 && clearAt > disposeCallAt,
    "md-preview.js: rebuildToc() must dispose the old scroll spy BEFORE clearing the list -- otherwise the observer briefly holds links already detached from the document");

  // --- Raw view sync & scroll restoration order
  check(rawSync.includes("_rawFilled") && rawSync.includes("rawView.textContent = getMarkdown()"),
    "md-preview.js: syncRawView must be gated on _rawFilled and write the current canonical markdown");
  const rawWriteAt = astPos(rawSyncNode, (n) => n.type === "AssignmentExpression" && n.left?.object?.name === "rawView" && memberPropAst(n.left) === "textContent");
  const rawTopRestoreAt = astPos(rawSyncNode, (n) => n.type === "AssignmentExpression" && n.left?.object?.name === "rawView" && memberPropAst(n.left) === "scrollTop");
  const rawWinRestoreAt = astPos(rawSyncNode, (n) => n.type === "CallExpression" && n.callee?.object?.name === "window" && memberPropAst(n.callee) === "scrollTo");
  check(rawWriteAt >= 0 && rawTopRestoreAt > rawWriteAt && rawWinRestoreAt > rawWriteAt,
    "md-preview.js: syncRawView must restore reading position (rawView.scrollTop AND the window offset) AFTER rewriting the <pre> -- writing textContent rebuilds the box and dumps the reader at the top, which is the same felt regression as the reload this campaign removes");

  // ---- Commit transaction (pbpVideoCommitTranscript & in-place _applyArticleCommit)
  const commitAssign = astFirst(srcAst, (n) =>
    n.type === "AssignmentExpression" && n.left?.object?.name === "window" &&
    memberPropAst(n.left) === "pbpVideoCommitTranscript" && isJsFnNode(n.right));
  const commitFnNode = commitAssign?.right || null;
  const applierAssigns = astAll(srcAst, (n) =>
    n.type === "AssignmentExpression" && n.left?.type === "Identifier" && n.left.name === "_applyArticleCommit" && isJsFnNode(n.right));
  const applierNode = applierAssigns.find((a) => a.right.params.length >= 2)?.right || null;
  const commitFn = commitFnNode ? src.slice(commitFnNode.range[0], commitFnNode.range[1]) : "";
  const applier = applierNode ? src.slice(applierNode.range[0], applierNode.range[1]) : "";
  check(!!commitFnNode && !!applierNode &&
    commitFn.includes("chrome.storage.local.set") && commitFn.includes("return true;") &&
    !commitFn.includes("_applyArticleCommit = ") && !commitFn.includes("renderArticleContent(") &&
    applier.includes("renderArticleContent(") && applier.includes("rebuildToc()") &&
    !applier.includes("chrome.storage.local.set"),
    "ui-contract: could not locate pbpVideoCommitTranscript / in-place _applyArticleCommit AST functions");

  check(!/location\.reload\(/.test(commitFn),
    "md-preview.js: pbpVideoCommitTranscript reloads the page -- removing exactly that is the point of the in-place replacement campaign; a shell that cannot replace in place must install a reload applier instead");
  check(!/location\.reload\(/.test(applier),
    "md-preview.js: the in-place commit applier reloads the page -- it exists precisely to avoid that");
  const reloadAppliers = applierAssigns.filter((a) => a.right.params.length === 0 &&
    !!astFirst(a.right, (c) => c.type === "CallExpression" && c.callee?.object?.name === "location" && memberPropAst(c.callee) === "reload"));
  check(reloadAppliers.length === 2,
    "md-preview.js: expected exactly 2 reload appliers (the pending/error shell and the empty-content guard, both of which return before the article runtime is built)");

  check((src.match(/CustomEvent\("pbp:rendered"/g) || []).length === 1,
    "md-preview.js: pbp:rendered is dispatched more than once -- the in-place replacement path must announce itself with pbp:article-will-replace / pbp:article-replaced, never by re-firing the first-render event");
  check(!commitFn.includes("pbp:rendered") && !applier.includes("pbp:rendered"),
    "md-preview.js: the commit path dispatches pbp:rendered -- that event is the first render's, and re-firing it re-runs every one-shot md-ai init");

  const probeAt = astPos(commitFnNode, (n) => n.type === "CallExpression" && n.callee?.name === "renderMarkdown");
  const setAt = astPos(commitFnNode, (n) => n.type === "CallExpression" && memberPropAst(n.callee) === "set" && memberPropAst(n.callee?.object) === "local");
  const applyAt = astPos(commitFnNode, (n) => n.type === "CallExpression" && n.callee?.name === "_applyArticleCommit");
  check(probeAt >= 0 && setAt > probeAt && applyAt > setAt,
    "md-preview.js: pbpVideoCommitTranscript must pre-render (renderMarkdown) BEFORE the storage write and swap the article only AFTER it -- any other order can leave storage, memory and the DOM disagreeing");
  const lockGuardAt = astPos(commitFnNode?.body, (n) => n.type === "IfStatement" && n.test?.name === "_commitInFlight", { sameFunction: true });
  const lockSetAt = astPos(commitFnNode?.body, (n) => n.type === "AssignmentExpression" && n.left?.name === "_commitInFlight" && n.right?.value === true, { sameFunction: true });
  const commitTry = astFirst(commitFnNode?.body, (n) => n.type === "TryStatement" && !!n.finalizer, { sameFunction: true });
  const lockClearedInFinally = !!astFirst(commitTry?.finalizer, (n) => n.type === "AssignmentExpression" && n.left?.name === "_commitInFlight" && n.right?.value === false, { sameFunction: true });
  check(lockGuardAt >= 0 && lockSetAt > lockGuardAt && !!commitTry && commitTry.range[0] > lockSetAt && lockClearedInFinally,
    "md-preview.js: pbpVideoCommitTranscript must refuse a re-entrant commit and release its lock in a finally -- a lock leaked on a throw refuses every later commit for the life of the page");

  const bumpAt = astPos(applierNode, (n) => n.type === "UpdateExpression" && n.argument?.name === "_articleRevision");
  const willAt = astPos(applierNode, (n) => n.type === "NewExpression" && n.callee?.name === "CustomEvent" && staticStrAst(n.arguments[0]) === "pbp:article-will-replace");
  const canonAt = astPos(applierNode, (n) => n.type === "AssignmentExpression" && n.left?.name === "canonicalMarkdown" && n.right?.name === "markdown");
  const renderAt = astPos(applierNode, (n) => n.type === "CallExpression" && n.callee?.name === "renderArticleContent" && n.arguments[0]?.name === "canonicalMarkdown");
  const tocAt = astPos(applierNode, (n) => n.type === "CallExpression" && n.callee?.name === "rebuildToc");
  const statsAt = astPos(applierNode, (n) => n.type === "CallExpression" && n.callee?.name === "refreshReadingStats");
  const rawAt = astPos(applierNode, (n) => n.type === "CallExpression" && n.callee?.name === "syncRawView");
  const indexAt = astPos(applierNode, (n) => n.type === "CallExpression" && n.callee?.name === "pbpAiIndexBlocks" && n.arguments[0]?.name === "renderedView");
  const replacedAt = astPos(applierNode, (n) => n.type === "NewExpression" && n.callee?.name === "CustomEvent" && staticStrAst(n.arguments[0]) === "pbp:article-replaced");
  check([bumpAt, willAt, canonAt, renderAt, tocAt, statsAt, rawAt, indexAt, replacedAt].every((i) => i >= 0),
    "md-preview.js: the in-place applier is missing one of its steps (revision bump / will-replace / canonical assignment / renderArticleContent / rebuildToc / refreshReadingStats / syncRawView / pbpAiIndexBlocks / article-replaced)");
  check(bumpAt < willAt && willAt < canonAt,
    "md-preview.js: the in-place applier must bump _articleRevision and dispatch pbp:article-will-replace BEFORE assigning canonicalMarkdown -- a listener that learns about the swap after the text changed cannot snapshot or abort anything");
  check(canonAt < renderAt && renderAt < tocAt && tocAt < indexAt && indexAt < replacedAt,
    "md-preview.js: the in-place applier's order must be canonical -> render -> TOC -> AI block index -> pbp:article-replaced; pbpAiIndexBlocks after the announcement means the first listener reads the OLD article's detached blocks");
  check(rawAt > canonAt && statsAt > canonAt,
    "md-preview.js: the in-place applier must refresh the reading stats and the raw view AFTER canonicalMarkdown is reassigned -- both read it through getMarkdown() and would otherwise repeat the previous article's text");
  const applierTry = astFirst(applierNode?.body, (n) => n.type === "TryStatement" && !!n.finalizer, { sameFunction: true });
  check(!!astFirst(applierTry?.finalizer, (n) => n.type === "NewExpression" && n.callee?.name === "CustomEvent" && staticStrAst(n.arguments[0]) === "pbp:article-replaced"),
    "md-preview.js: pbp:article-replaced must be dispatched from INSIDE a finally block -- a throw mid-swap would otherwise leave every will-replace subscriber torn down for the session");
  check(!applierNode?.async && astAll(applierNode, (n) => n.type === "AwaitExpression").length === 0,
    "md-preview.js: the in-place applier awaits -- (1) the scroll-spy teardown inside rebuildToc runs after the DOM swap and is only safe while both happen in one synchronous task; (2) every article-replacement subscriber assumes will-replace and article-replaced arrive back-to-back in ONE task");
  check(applierAssigns.every((a) => !a.right.async),
    "md-preview.js: an _applyArticleCommit implementation is async -- the applier must run start to finish in one task");
  const detailDecl = astFirst(applierNode, (n) => n.type === "VariableDeclarator" && n.id?.name === "detail");
  const detailObj = detailDecl?.init?.type === "CallExpression" ? detailDecl.init.arguments[0] : detailDecl?.init;
  const detailKeys = new Set((detailObj?.properties || []).filter((p) => p.type === "Property").map((p) => p.key?.name || staticStrAst(p.key)));
  for (const key of ["revision", "reason", "url", "title", "forum", "account"]) {
    check(detailKeys.has(key),
      `md-preview.js: the article-replacement event detail no longer carries \`${key}\` -- md-video/md-ask/md-highlight listeners fence and re-anchor on that detail`);
  }
  const reasonsNode = jsDeclNode(src, "VIDEO_COMMIT_REASONS");
  const reasonVals = new Set((reasonsNode?.init?.arguments?.[0]?.elements || []).map(staticStrAst).filter(Boolean));
  for (const r of ["video-track-switch", "video-ai-punctuation", "video-promotion", "legacy"]) {
    check(reasonVals.has(r),
      `md-preview.js: the commit reason "${r}" left VIDEO_COMMIT_REASONS -- unknown reasons collapse to "legacy", which silently disables the per-reason behaviour keyed on it`);
  }
  check(commitFn.includes("VIDEO_COMMIT_REASONS.has(o.reason)") && commitFn.includes('aiPunct: opts === true'),
    "md-preview.js: pbpVideoCommitTranscript must validate opts.reason against the enum and keep the legacy third-argument mapping");

  // --- Payload/restore-record parity via ObjectExpression AST properties
  const extractObjKeys = (objExpr) => (objExpr?.properties || [])
    .filter((p) => p.type === "Property" && !p.computed)
    .map((p) => p.key?.name || staticStrAst(p.key))
    .filter(Boolean);
  const extractObjSpreads = (objExpr) => (objExpr?.properties || [])
    .filter((p) => p.type === "SpreadElement")
    .map((p) => src.slice(p.argument.range[0], p.argument.range[1]));
  const mpKeyProp = astFirst(commitFnNode, (n) => n.type === "Property" && n.computed && n.key?.name === "MP_KEY" && n.value?.type === "ObjectExpression");
  const restoreDecl = jsDeclNode(src, "_restoreRecord");
  const restoreVideoObj = restoreDecl?.init?.type === "ConditionalExpression" ? restoreDecl.init.consequent : null;
  const payloadKeys = extractObjKeys(mpKeyProp?.value);
  const restoreKeys = extractObjKeys(restoreVideoObj);
  const payloadSpreads = extractObjSpreads(mpKeyProp?.value);
  const restoreSpreads = extractObjSpreads(restoreVideoObj);
  check(payloadKeys.length >= 12 && restoreKeys.length >= 12,
    `ui-contract: could not read the commit payload / restore record object literals (${payloadKeys.length} and ${restoreKeys.length} keys) -- the parity check below is UNVERIFIED`);
  const missingInRestore = payloadKeys.filter((key) => !restoreKeys.includes(key));
  const missingInPayload = restoreKeys.filter((key) => !payloadKeys.includes(key));
  check(missingInRestore.length === 0 && missingInPayload.length === 0 &&
    JSON.stringify(payloadSpreads) === JSON.stringify(restoreSpreads),
    `md-preview.js: the commit payload and the committed-transcript restore record disagree -- only in the payload: [${missingInRestore.join(", ")}]; only in the restore record: [${missingInPayload.join(", ")}]`);
  const bootFnNode = astFirst(jsDeclNode(src, "_pbpReaderBoot"), isJsFnNode);
  const articleMetaKeys = astAll(bootFnNode?.body, (n) =>
    n.type === "VariableDeclarator" && n.id?.type === "Identifier" &&
    n.init?.type === "LogicalExpression" && n.init.operator === "||" &&
    staticStrAst(n.init.right) === "" &&
    n.init.left?.type === "MemberExpression" && n.init.left.object?.name === "info" &&
    memberPropAst(n.init.left) === n.id.name, { sameFunction: true }).map((n) => n.id.name);
  if (/\binfo && info\.lang\b/.test(src)) articleMetaKeys.push("lang");
  check(articleMetaKeys.length >= 5,
    `ui-contract: could not read the article metadata the reader takes off its payload (${articleMetaKeys.join(", ")}) -- the forward check below is UNVERIFIED`);
  const metaMissing = articleMetaKeys.filter((key) => !payloadKeys.includes(key) || !restoreKeys.includes(key));
  check(metaMissing.length === 0,
    `md-preview.js: the committed-transcript records drop article metadata the handoff carried: [${metaMissing.join(", ")}] -- the reload after a commit exports without it`);

  // --- Shared boot-flow AST segmentation for G8b lazy video load order & G6a video-mode settle
  const bootStmts = bootFnNode?.body?.body || [];
  const dataReadIdx = bootStmts.findIndex((s) =>
    s.type === "VariableDeclaration" && s.declarations.some((d) => d.id?.name === "data" && d.init?.type === "AwaitExpression"));
  const shellIfIdx = bootStmts.findIndex((s, idx) => idx > dataReadIdx &&
    s.type === "IfStatement" && s.test?.type === "LogicalExpression" && s.test.operator === "||" &&
    memberPropAst(s.test.left) === "pending" && memberPropAst(s.test.right) === "restore");
  const restoreDeclIdx = bootStmts.findIndex((s, idx) => idx > shellIfIdx &&
    s.type === "VariableDeclaration" && s.declarations.some((d) => d.id?.name === "_restoreRecord"));
  const noInfoStmts = dataReadIdx >= 0 && shellIfIdx > dataReadIdx ? bootStmts.slice(dataReadIdx, shellIfIdx) : [];
  const shellIfNode = shellIfIdx >= 0 ? bootStmts[shellIfIdx] : null;
  const articleStmts = shellIfIdx >= 0 && restoreDeclIdx > shellIfIdx ? bootStmts.slice(shellIfIdx + 1, restoreDeclIdx) : [];

  {
    const videoAst = parseJsAst(read("md-video.js"));
    const videoGlobals = new Set();
    for (const s of videoAst.body) {
      if (s.type === "FunctionDeclaration" && s.id?.name?.startsWith("pbp")) videoGlobals.add(s.id.name);
    }
    walkJsAst(videoAst, (n) => {
      if (n.type === "AssignmentExpression" && n.operator === "=" && n.left?.object?.name === "window") {
        const pn = memberPropAst(n.left);
        if (pn?.startsWith("pbp")) videoGlobals.add(pn);
      }
    });
    const consumers = new Set(videoGlobals);
    for (const s of srcAst.body) {
      if (s.type === "FunctionDeclaration" && s.id?.name && s.id.name !== "ensureVideoModule") {
        if (astFirst(s.body, (n) => n.type === "Identifier" && videoGlobals.has(n.name))) {
          consumers.add(s.id.name);
        }
      }
    }
    check(videoGlobals.has("pbpVideoStateValidate") && videoGlobals.has("pbpVideoEscapeMdText") && videoGlobals.has("pbpVideoSession") && consumers.has("pbpVideoHydrationAccept"),
      `ui-contract: could not read md-video.js's globals (${videoGlobals.size}) or their md-preview.js consumers -- the lazy-load order check below is UNVERIFIED`);
    check(!!shellIfNode && !!astFirst(shellIfNode, (n) => n.type === "CallExpression" && n.callee?.name === "attemptExtract") && articleStmts.length > 0,
      "ui-contract: could not segment md-preview.js's boot flow into the shell branch and the article path -- the lazy-load order check below is UNVERIFIED");
    const segments = [
      ["the pending/restore shell branch", shellIfNode ? [shellIfNode.consequent] : []],
      ["the article path", articleStmts],
    ];
    let probes = 0;
    for (const [label, nodes] of segments) {
      let firstAwaitPos = -1;
      for (const rootN of nodes) {
        const hit = astFirst(rootN, (n) => n.type === "AwaitExpression" && n.argument?.type === "CallExpression" && n.argument.callee?.name === "ensureVideoModule");
        if (hit && (firstAwaitPos < 0 || hit.range[0] < firstAwaitPos)) firstAwaitPos = hit.range[0];
      }
      for (const rootN of nodes) {
        for (const idNode of astAll(rootN, (n, parent) =>
          n.type === "Identifier" && consumers.has(n.name) &&
          !(parent?.type === "MemberExpression" && parent.property === n && !parent.computed && parent.object?.name !== "window"))) {
          probes++;
          check(firstAwaitPos >= 0 && firstAwaitPos < idNode.range[0],
            `md-preview.js: ${label} uses md-video.js's ${idNode.name} before any \`await ensureVideoModule()\` on that branch`);
        }
      }
    }
    check(probes >= 8, `ui-contract: only ${probes} md-video.js probes found in md-preview.js's boot flow -- the lazy-load order check is not looking at the real code`);
  }

  {
    const earlyAst = parseJsAst(read("md-preview-theme-early.js"));
    const earlyVar = astFirst(earlyAst, (n) => n.type === "VariableDeclarator" && n.id?.name === "videoMode");
    const earlyRegex = earlyVar?.init?.type === "CallExpression" && earlyVar.init.callee?.object?.regex ? earlyVar.init.callee.object.regex : null;
    const schemeDecl = jsDeclNode(src, "_pbpScheme");
    const hintProp = astFirst(schemeDecl, (n) => n.type === "Property" && n.key?.name === "videoHint");
    const hintRegex = hintProp?.value?.type === "CallExpression" && hintProp.value.callee?.object?.regex ? hintProp.value.callee.object.regex : null;
    const earlyMark = earlyRegex ? `/${earlyRegex.pattern}/${earlyRegex.flags}` : "";
    const hintMark = hintRegex ? `/${hintRegex.pattern}/${hintRegex.flags}` : "";
    check(!!earlyMark && earlyMark === hintMark,
      `md-preview.js: _pbpScheme.videoHint must test location.search with the exact video=1 pattern md-preview-theme-early.js uses (early ${earlyMark}, reader ${hintMark})`);
    const applyBody = jsDeclCode(src, "pbpReaderSchemeApply", "md-preview.js pbpReaderSchemeApply");
    check(/videoMode: document\.body\.classList\.contains\("video-mode"\) \|\| _pbpScheme\.videoHint\b/.test(applyBody),
      "md-preview.js: pbpReaderSchemeApply must treat the URL video hint as video-mode until the payload is judged");
    for (const [label, nodes] of [
      ["the missing-payload exit", noInfoStmts],
      ["the pending/restore shell branch", shellIfNode ? [shellIfNode.consequent] : []],
      ["the article path", articleStmts],
    ]) {
      let settleAt = -1, firstVideoMode = -1;
      for (const rootN of nodes) {
        const sHit = astFirst(rootN, (n) => n.type === "CallExpression" && n.callee?.name === "pbpReaderSchemeVideoSettled");
        if (sHit && (settleAt < 0 || sHit.range[0] < settleAt)) settleAt = sHit.range[0];
        const vHit = astFirst(rootN, (n) => n.type === "CallExpression" && memberPropAst(n.callee) === "add" &&
          memberPropAst(n.callee?.object) === "classList" && staticStrAst(n.arguments[0]) === "video-mode");
        if (vHit && (firstVideoMode < 0 || vHit.range[0] < firstVideoMode)) firstVideoMode = vHit.range[0];
      }
      check(settleAt >= 0 && (firstVideoMode < 0 || firstVideoMode < settleAt),
        `md-preview.js: ${label} must call pbpReaderSchemeVideoSettled() once it has judged the payload, after its first video-mode add`);
    }
  }
}

// Rescue-tier traces are expected outcomes ("video has no caption tracks"),
// not defects: chrome://extensions lists console.warn in its Errors panel, so
// every `[pbp-video] ... trace` line reports at info (device 2026-08-26: the
// DOM tier's line was the one left at warn and surfaced as three "errors").
{
  const mdVideoJs = read("md-video.js");
  check(mdVideoJs.includes('console.info("[pbp-video] dom transcript:", r.trace)') &&
    mdVideoJs.includes('console.info("[pbp-video] player capture:", r.trace)') &&
    !/console\.warn\("\[pbp-video\] (dom transcript|player capture):", r\.trace\)/.test(mdVideoJs),
    "md-video.js: a rescue-tier trace line reports at warn (it lands in the chrome://extensions Errors list); expected info");
}

// Incomplete batches leave a diagnostic for manual retry. They are not
// unhandled faults: chrome://extensions collects console.warn into its Errors
// panel and stringifies object arguments to "[object Object]".
{
  check(mdTranslateJs.includes('"[pbp-tr] batch incomplete: chars="') &&
    /console\.info\(\s*"\[pbp-tr\] batch incomplete:/.test(mdTranslateJs) &&
    !/console\.warn\([^\n]*\[pbp-tr\]\s*batch/.test(mdTranslateJs),
    "md-translate.js: batch incomplete breadcrumb must log via console.info with a scalar string, never console.warn");
}

// The reader's page-wide `[hidden] { display: none !important; }` fallback is
// an AUTHOR important declaration: it beats every normal display rule in the
// file no matter how specific. Two contracts follow from that, and both were
// broken silently for a month.
//
// (1) #rail-toggle must express its visibility in CSS ALONE. Below 1000px the
// rail is an off-canvas drawer (transform: translateX(-100%)) whose only
// opener is that button, and the markup shipped a static `hidden` attribute
// that nothing ever removes -- so the media query's `display: inline-flex`
// lost to the fallback, and export / TOC / engine switch / Ask / zen were
// unreachable at any width the media query covers. A source check, not a
// render check: the attribute is the whole defect.
{
  const toggleBtn = parseHtmlDoc(mdHtml).byId("rail-toggle");
  check(toggleBtn?.tag === "button", "md-preview.html: #rail-toggle button markup not found");
  check(!!toggleBtn && !Object.hasOwn(toggleBtn.attrs, "hidden"),
    "md-preview.html: #rail-toggle carries a `hidden` attribute again -- the page-wide `[hidden]{display:none!important}` rule outranks the <=1000px `.rail-toggle{display:inline-flex}` reveal, so the off-canvas rail loses its only opener and every rail control (export, TOC, engine switch, Ask, zen) becomes unreachable on a narrow window. Visibility for this button lives in md-preview.css and nowhere else");
}
// (1a) Export distill (critique 2026-10-20 #3): the expanded section keeps at
// most three resident actions; every other control sits one native
// disclosure down. A split button's caret is part of its primary action, not
// a fourth one. Content-scope toggles and Include Q&A configure the export;
// they are not output exits. Every other resident control still counts.
{
  const exportSec = parseHtmlDoc(mdHtml).byId("export-section");
  check(!!exportSec, "md-preview.html: #export-section markup not found");
  const exportDesc = exportSec ? htmlDescendants(exportSec) : [];
  const detailsNodes = exportDesc.filter((n) => n.tag === "details");
  const scopeToggleIds = new Set(["exp-scope-article", "exp-scope-ask"]);
  const residentActions = exportDesc.filter((node) => {
    if (htmlAncestor(node, (p) => p !== exportSec && p.tag === "details")) return false;
    if (!["button", "select", "input", "textarea"].includes(node.tag) || node.classes.includes("send-caret")) return false;
    if (node.attrs.id === "exp-include-ask") return false;
    if (scopeToggleIds.has(node.attrs.id) && htmlAncestor(node, (p) => p !== exportSec && p.classes.includes("exp-scope"))) return false;
    return true;
  });
  check(residentActions.length >= 1 && residentActions.length <= 3,
    `md-preview.html: #export-section shows ${residentActions.length} resident action(s); keep 1-3 (Copy Markdown + Send to) and move the rest into its .rail-disclosure`);
  const folded = detailsNodes.filter((d) => htmlDescendants(d).some((c) => ["button", "select", "input", "textarea"].includes(c.tag)));
  check(folded.length === 1, `md-preview.html: #export-section should fold its other formats and options into exactly one <details>, found ${folded.length}`);
  for (const d of folded) {
    check(d.classes.includes("rail-disclosure"), "md-preview.html: the export disclosure must use the .rail-disclosure family");
    check(!Object.hasOwn(d.attrs, "open"), "md-preview.html: the export disclosure must start closed");
    const sum = d.children[0];
    check(sum?.tag === "summary", "md-preview.html: the export disclosure's first child must be its <summary> (native keyboard toggle + expanded state)");
    check(!!sum && sum.attrs.tabindex !== "-1" && !Object.hasOwn(sum.attrs, "inert"), "md-preview.html: the export summary must stay keyboard-reachable");
    const key = sum?.attrs["data-i18n"];
    check(!!key, "md-preview.html: the export summary needs a data-i18n label");
    for (const loc of readdirSync(resolve(root, "_locales"))) {
      const msgs = JSON.parse(read(`_locales/${loc}/messages.json`));
      check(!!key && !!(msgs[key] && msgs[key].message), `_locales/${loc}: missing ${key} for the export disclosure summary`);
    }
  }
}
// (1b) Any render path that SHOWS the hamburger must also wire it. The error
// shell drops body.md-empty (md-preview.js renderErrorState) so the toggle
// paints below 1000px, and that branch returns before the fully-rendered
// path's setupDrawer() call -- an unwired toggle there is a lit no-op.
{
  const mdAst = parseJsAst(mdPreviewJs);
  const earlyAttempt = astFirst(mdAst, (n) =>
    n.type === "AwaitExpression" && n.argument?.type === "CallExpression" &&
    n.argument.callee?.name === "attemptExtract" &&
    n.argument.arguments[0]?.object?.name === "info" && memberPropAst(n.argument.arguments[0]) === "engine");
  const drawerCalls = astAll(mdAst, (n) => n.type === "CallExpression" && n.callee?.name === "setupDrawer");
  check(!!earlyAttempt && drawerCalls.some((c) => c.range[0] > earlyAttempt.range[0]),
    "md-preview.js: the pending-extraction branch anchor moved -- re-derive this check before trusting it");
  check(!!earlyAttempt && drawerCalls.some((c) => c.range[0] < earlyAttempt.range[0]),
    "md-preview.js: the error-shell early-return path no longer calls setupDrawer() -- renderErrorState removes body.md-empty, so below 1000px the drawer hamburger paints with no click/Esc listener and the rail stays off-canvas (a lit no-op control)");
}
// (1c) The shell hides the Raw/Rendered pair because it is wired only after
// the branch returns. The hide selector must name the pair's REAL parent: it
// moved into "Source and extraction tools" and the old `.rail > .view-toggle`
// silently stopped matching, so the dead pair was back on the failure page
// (2026-10-21). Same for the token pill, written only on the full path.
{
  const bare = mdCss.replace(/\/\*[\s\S]*?\*\//g, "");
  const sourceDetails = parseHtmlDoc(mdHtml).byId("reader-source-details");
  check(!!sourceDetails && sourceDetails.children.some((c) => c.classes.includes("view-toggle")),
    "md-preview.html: the static Raw/Rendered .view-toggle is no longer a direct child of #reader-source-details -- re-point the body.md-shell hide rule at its real parent");
  check(/body\.md-shell #reader-source-details > \.view-toggle[^{]*\{[^}]*display:\s*none/.test(bare),
    "md-preview.css: the extraction shell no longer hides the unwired Raw/Rendered pair (body.md-shell #reader-source-details > .view-toggle)");
  check(/\.token-badge:empty\s*\{[^}]*display:\s*none/.test(bare),
    "md-preview.css: an empty .token-badge paints as a bare pill on the extraction shell");
}
// (2) #ask-panel INVERTS the meaning of [hidden]: it stays display:flex while
// closed and hides with transform+visibility, because a transform cannot
// animate across display:none. Restating display for that rule therefore
// needs the same weight as the fallback, in the base rule and again in the
// print hide that has to beat it back down.
{
  const bare = mdCss.replace(/\/\*[\s\S]*?\*\//g, "");
  check(/#ask-panel\[hidden\]\s*\{[^}]*display:\s*flex\s*!important/.test(bare),
    "md-preview.css: the closed #ask-panel no longer restates `display: flex !important` -- the page-wide `[hidden]{display:none!important}` fallback wins instead, the panel computes display:none while closed, and both 200ms slides (side panel and narrow bottom sheet) collapse into a hard cut");
  const hasPrintAskHide = parseStyleRules(mdCss).some((r) =>
    r.context.some((c) => /^@media\s+print\b/.test(c)) &&
    r.selectors.includes("#ask-panel[hidden]") &&
    parseDeclarations(r.body).some((d) => d.property === "display" && d.value === "none" && d.important));
  check(hasPrintAskHide,
    "md-preview.css: the print hide for a CLOSED #ask-panel lost its !important -- the base rule is important now, so a normal `display: none` here loses and the panel prints as an off-canvas flex column");
}
// The reader is the one surface that does not go through the theme factory,
// so nothing derives an on-danger foreground for it. A literal foreground on
// a themed --danger fill is exactly the shape that passes review in one
// colour scheme and fails AA in the other (white on the dark branch's coral
// measured 2.82:1). Asked as a category, not as a .confirm-yes special case.
{
  const offenders = [];
  for (const r of parseStyleRules(mdCss)) {
    const decls = parseDeclarations(r.body);
    if (!decls.some((d) => /^background(?:-color)?$/.test(d.property) && d.value.includes("var(--danger)"))) continue;
    if (decls.some((d) => d.property === "color" && /^(?:#|rgba?\(|hsla?\(|white\b|black\b)/i.test(d.value))) {
      offenders.push(r.selectorText);
    }
  }
  check(offenders.length === 0,
    `md-preview.css: a solid var(--danger) fill pairs with a hardcoded foreground -- pair it with var(--on-danger), the role this file names for exactly that (white is 2.82:1 over the dark branch's --danger). Offenders: ${offenders.join(" | ")}`);
  check(/--on-danger:\s*light-dark\(/.test(mdCss),
    "md-preview.css: --on-danger is gone from the token block -- the confirm popover's destructive button has no scheme-aware foreground left");
}
// The video toolbar paints its own background/color, which overrides the UA's
// greying for a disabled control -- and md-video.js disables members of that
// family for long stretches (follow in the reading view, the track select and
// the AI button during a batch, the AI button permanently once a pass is
// done) without ever clearing aria-pressed. Without a disabled state a lit
// toggle that does nothing is the result, hover tint included.
{
  const rules = parseStyleRules(mdCss);
  const family = (sel) => /\.pbv-(bar|copy-group)\s*>/.test(sel);
  const hovers = rules.flatMap((r) => r.selectors).filter((sel) => family(sel) && sel.includes(":hover"));
  const count = (str, needle) => str.split(needle).length - 1;
  check(hovers.length > 0 && hovers.every((sel) => count(sel, ":not(:disabled)") >= count(sel, ":hover")),
    "md-preview.css: a .pbv-bar hover rule no longer excludes :disabled -- a disabled toolbar control lights up under the pointer as if it were live");
  const hasDisabledState = rules.some((r) =>
    r.selectors.some((sel) => family(sel) && sel.includes(":disabled")) &&
    (() => {
      const m = new Map(parseDeclarations(r.body).map((d) => [d.property, d.value]));
      return /^0?\.\d/.test(m.get("opacity") || "") && m.get("cursor") === "not-allowed";
    })());
  check(hasDisabledState,
    "md-preview.css: the .pbv-bar control family lost its :disabled state (opacity + not-allowed, same recipe as .src-seg:disabled) -- the family's own background/color mask the UA greying, so a disabled control is pixel-identical to a live one");
}

// .pop-panel (COMPONENTS.md §10.2): the reader popovers take their chrome
// from the primitive; an id rule no longer paints a fill or a border, so a
// creator that forgets the class ships a transparent, borderless popover.
for (const [src, file, v, id] of [
  [mdReaderJsSource, "md-reader.js", "pop", "fn-pop"], [mdReaderJsSource, "md-reader.js", "pop", "search-pop"],
  [mdReaderJsSource, "md-reader.js", "pop", "kbd-help-pop"], [mdReaderJsSource, "md-reader.js", "pop", "typo-pop"],
  [mdPreviewJs, "md-preview.js", "pop", "rail-history-pop"],
  [mdHighlightJs, "md-highlight.js", "card", "pb-hl-card"],
]) {
  check(new RegExp(`${v}\\.id = "${id}";\\s*\\n\\s*${v}\\.className = "pop-panel";`).test(src),
    `${file}: #${id} is created without class="pop-panel" -- its chrome lives on the primitive, not on the id`);
}
check(/^\.pop-panel \{[\s\S]*?\}/m.test(mdCss) && !/#pb-hl-card \{[^}]*box-shadow/.test(mdCss) && !/#fn-pop \{[^}]*box-shadow/.test(mdCss),
  "md-preview.css: .pop-panel must exist and the popover id rules must not restate the panel shadow");

// The render sweep measures the video workbench through window.pbpVideoFixture
// (md-video.js prepareVideoSession): the fixture check must sit BEFORE the
// origin check, or the sweep silently falls back to the poster card and the
// bar / view toggle / cue list leave the gate again.
{
  const mdVideoJs = read("md-video.js");
  const prepNode = jsDeclNode(mdVideoJs, "prepareVideoSession");
  const fixtureAt = astPos(prepNode, (n) => n.type === "MemberExpression" && n.object?.name === "window" && memberPropAst(n) === "pbpVideoFixture");
  const containsAt = astPos(prepNode, (n) => n.type === "MemberExpression" && memberPropAst(n.object) === "permissions" && memberPropAst(n) === "contains");
  check(!!prepNode && fixtureAt >= 0 && containsAt > fixtureAt && /if \(window\.pbpVideoFixture\) return true;/.test(mdVideoJs),
    "md-video.js: prepareVideoSession must build a session from window.pbpVideoFixture before it checks the origin grant, and requestVideoOrigin must honour it -- the render sweep's video leg depends on it");
}

// ===================== K113: icon-only button accessible name =====================
// rules/ui-fonts-icons.md's icon contract requires every icon-only button to carry BOTH a
// title and an aria-label (plus >=24px hit area, which ui-render-audit
// family 4 already measures via its sweepProbe). Only three ids had a
// regression pin for the name half (the #vocab-lookup-narrow checks above);
// a newly added icon-only button was not covered at all. This walks every
// <button> in the four surface HTML files with a general content-shape
// classifier -- not a new regex per id -- so a future icon-only button is
// covered for free, plus the JS-constructed ones this codebase actually has
// (setBtnIcon call sites are always followed by a .title/.setAttribute
// aria-label pair already -- library-vocab.js:596-600 is representative --
// so the one JS-authored family that was NOT self-disciplined, the shared
// "×" dismiss/cancel/delete buttons built via createElement, is what this
// re-derives instead of pinning by file:line).
//
// "Icon-only" is decided from the three decorative/icon markup shapes this
// codebase actually renders inline -- <svg>, a `.btn-ic` span (hydrated at
// load by the repeated `.btn-ic[data-ic]` one-liner in library.js/popup.js/
// options.js), and any `aria-hidden="true"` element (CSS-drawn shapes like
// .send-tri) -- stripped away, then:
//   - if a tag still remains after that, the button is out of scope: a
//     leftover element is either a real text label (#dict-pack-open) or an
//     empty placeholder a JS routine fills with real text later
//     (#offline-queue-toggle's #offline-queue-text span). Neither is
//     icon-only even once rendered. This is exactly the generalization the
//     "any button with no text node" version (considered and rejected, see
//     the K113 brief) gets wrong: it misfires on #tags-last-used /
//     #ai-error-fallback / #offline-queue-toggle / #vocab-stat-learning /
//     #vocab-stat-known / #tag-gov-progress-btn -- six buttons that are
//     genuinely empty until JS fills them from scratch, where none of the
//     three recognized shapes are present statically to say so.
//   - otherwise, if what is left (with any literal "×" stripped) is empty,
//     the button is icon-only and needs a name.
//
// Known limitation, not exercised by any of the four surfaces today (none
// of them put an sr-only text span *inside* a button as its accessible
// name -- every sr-only usage in this codebase is a standalone label/status
// element): this classifier only reads title/aria-label/aria-labelledby
// attributes on the <button> itself. A button naming itself via a nested
// visually-hidden text node would be a real accessible name that this gate
// cannot see and would misreport as missing -- if that pattern is ever
// introduced, iconOnlyButtonInner needs a "does a stripped child still
// carry non-empty text" branch that treats it as already-named rather than
// out of scope.
function iconOnlyButtonNode(btn) {
  let hadIconMarkup = false;
  for (const child of btn.children) {
    if (child.tag === "svg" || child.attrs["aria-hidden"] === "true" || child.classes.includes("btn-ic")) {
      hadIconMarkup = true;
      continue;
    }
    return false; // a non-decorative element remains -- not our concern
  }
  const text = btn.directText.replace(/\u00a0/g, " ").trim();
  if (!hadIconMarkup && text === "") return false; // nothing renders statically at all -- JS fills it from scratch
  return text.replace(/×/g, "").trim() === ""; // empty (or only the × glyph) once the icon shapes are gone
}

// #vocab-remove-group's title legitimately lives at runtime:
// _pbpVocabSyncSelectionUi (library-vocab.js) swaps it between
// vocabRemoveFromGroup and vocabRemoveGroupNoMatch by selection state, so a
// static data-i18n-title would be overwritten by applyI18n on every locale
// refresh and permanently hide the "selection and group don't overlap"
// message. The gate still requires its aria-label statically (that half
// never changes) and cross-checks the JS ownership is really still there --
// an allowlist entry that stops verifying itself is worse than no entry.
const ICON_BUTTON_RUNTIME_TITLE_OWNERS = {
  "vocab-remove-group": () => {
    const fn = fnBodyChecked(libraryVocabJs, "function _pbpVocabSyncSelectionUi() {");
    return fn.includes('$id("vocab-remove-group")') && /removeBtn\.title\s*=/.test(fn);
  },
};

// K113: buttons that render statically empty (no <svg>/.btn-ic/aria-hidden
// shape at all) but are hydrated with an icon by a known JS routine -- not
// "a JS routine fills it with real text" -- must still be in scope for this
// gate, not routed to iconOnlyButtonNode's "JS fills with text -> out of
// scope" branch. Today that's setupSecretToggles() (options.js): the 21
// `.key-toggle` show/hide buttons across popup.html/options.html ship with
// no children at all and get an eye/eyeOff SVG injected at runtime by
// data-target. An entry here forces the button into scope regardless of
// what iconOnlyButtonNode's static read says.
const JS_ICON_CLASSES = new Set(["key-toggle"]);

for (const [file, html] of [["popup.html", popupHtml], ["options.html", optionsHtml], ["library.html", libraryHtml], ["md-preview.html", mdHtml]]) {
  for (const btn of parseHtmlDoc(html).byTag("button")) {
    const jsHydratedIcon = btn.classes.some((c) => JS_ICON_CLASSES.has(c));
    if (!jsHydratedIcon && !iconOnlyButtonNode(btn)) continue;
    const id = btn.id;
    const label = id ? `#${id}` : `(${Object.entries(btn.attrs).map(([k, v]) => `${k}="${v}"`).join(" ").slice(0, 60)})`;
    const hasName = Boolean(btn.attrs["aria-label"]) || Boolean(btn.attrs["data-i18n-aria"]) || Boolean(btn.attrs["aria-labelledby"]);
    check(hasName, `${file}: icon-only button ${label} has no aria-label/data-i18n-aria/aria-labelledby -- icon-only buttons must carry an accessible name (rules/ui-fonts-icons.md icon contract)`);
    const owner = id && ICON_BUTTON_RUNTIME_TITLE_OWNERS[id];
    if (owner) {
      check(owner(), `${file}: #${id} is allowlisted as a runtime-owned title, but the JS that is supposed to own it no longer matches that shape -- either restore the ownership or give it a static data-i18n-title and drop the allowlist entry`);
      continue;
    }
    // A literal title="" with no data-i18n-title to hydrate it is not a
    // title -- it is dead weight from a copy-pasted attribute list.
    const hasTitle = Boolean(btn.attrs.title) || Boolean(btn.attrs["data-i18n-title"]);
    check(hasTitle, `${file}: icon-only button ${label} has no title/data-i18n-title -- icon-only buttons must carry both a title and an aria-label (rules/ui-fonts-icons.md icon contract)`);
  }
}

// The lone "×" glyph is rules/ui-fonts-icons.md's one literal-character exception for an
// icon-only close/cancel/delete button. Every JS-constructed button setting
// textContent = "×" (including "\u00d7") must set BOTH .title and aria-label
// within the same lexical variable write-epoch (espree + eslint-scope), so
// reassigned `let` bindings and shadowed inner variables cannot lend their
// accessible name across buttons.
function checkCrossButtonsInJsSource(file, src) {
  const { ast, identToVar, parentMap } = analyzeJsScope(src);
  const errs = [];
  for (const assign of astAll(ast, (n) => n.type === "AssignmentExpression" && n.operator === "=")) {
    const lhs = unchainAst(assign.left);
    if (lhs?.type !== "MemberExpression" || memberPropAst(lhs) !== "textContent") continue;
    if (staticStrAst(assign.right) !== "×") continue;
    if (lhs.object?.type !== "Identifier") {
      errs.push(`${file}: non-identifier × textContent receiver cannot be verified for title/aria-label`);
      continue;
    }
    const variable = identToVar.get(lhs.object);
    if (!variable || variable.scope.type === "global") {
      errs.push(`${file}: cannot resolve lexical scope for × button "${lhs.object.name}"`);
      continue;
    }
    const writeRefs = variable.references.filter((r) => r.isWrite());
    if (writeRefs.length > 1 || (variable.defs.some((d) => d.node?.type === "VariableDeclarator" && !d.node.init) && writeRefs.length > 0)) {
      errs.push(`${file}: × button "${lhs.object.name}" uses a reassigned or multi-branch binding -- bind it to its own const so accessible names cannot cross branches`);
      continue;
    }
    const refs = jsVariableEpochRefs(variable, assign.range[0]);
    let hasTitle = false, hasAria = false;
    for (const ref of refs) {
      if (!ref.isRead()) continue;
      const p1 = parentMap.get(ref.identifier), p2 = p1 && parentMap.get(p1);
      if (p1?.type === "MemberExpression" && p1.object === ref.identifier) {
        const pn = memberPropAst(p1);
        if (pn === "title" && p2?.type === "AssignmentExpression" && p2.left === p1) hasTitle = true;
        else if (pn === "ariaLabel" && p2?.type === "AssignmentExpression" && p2.left === p1) hasAria = true;
        else if (pn === "setAttribute" && p2?.type === "CallExpression" && p2.callee === p1 &&
          staticStrAst(p2.arguments[0]) === "aria-label" && p2.arguments.length >= 2) hasAria = true;
      }
    }
    if (!hasTitle) errs.push(`${file}: a JS-constructed "×" button ("${lhs.object.name}") has no ${lhs.object.name}.title assignment in its own scope`);
    if (!hasAria) errs.push(`${file}: a JS-constructed "×" button ("${lhs.object.name}") has no aria-label in its own scope`);
  }
  return errs;
}
for (const f of readdirSync(root).filter((n) => n.endsWith(".js"))) {
  for (const err of checkCrossButtonsInJsSource(f, read(f))) check(false, err);
}
check(
  checkCrossButtonsInJsSource("syn.js", `function f(){ const b = document.createElement("button"); b.textContent = "×"; b.title = "Close"; b.setAttribute("aria-label", "Close"); }`).length === 0 &&
  checkCrossButtonsInJsSource("syn.js", `function f(){ let b = document.createElement("button"); b.textContent = "×"; b = document.createElement("button"); b.title = "Other"; b.setAttribute("aria-label", "Other"); }`).length >= 1 &&
  checkCrossButtonsInJsSource("syn.js", `function f(){ let b; if (c) { b = document.createElement("button"); } else { b = document.createElement("button"); b.title = "Other"; b.setAttribute("aria-label", "Other"); } b.textContent = "×"; }`).length >= 1 &&
  checkCrossButtonsInJsSource("syn.js", `function f(){ const b = document.createElement("button"); b.title = "Outer"; b.setAttribute("aria-label", "Outer"); { const b = document.createElement("button"); b.textContent = "\\u00d7"; } }`).length === 2,
  "ui-contract-tests.mjs: × button lexical write-epoch check no longer rejects reassigned, branch-joined, or shadowed bindings");

// K25: the pbp-hl:<key> Web Lock prefix has four resident writers
// (md-highlight.js's reader commit path, library-notes.js's delete path,
// options-backup.js's backup restore, notes-sync.js's sync store) that
// coordinate purely by each independently producing the SAME string
// literal. The writer contract comments document this set; this gate makes
// the set of files doing so machine-checked rather than relying on comments.
// Comments are stripped first, using the module-scope
// character-scanning stripJsComments defined above (NOT a regex stripper --
// fix round 1: a first cut here used
// `s.replace(/\/\*[\s\S]*?\*\//g, "")`, which does not track string
// boundaries and so reads `x + "/*"` -- background.js:3020's
// `frameOrigin + "/*"` is a live instance of exactly this idiom -- as an
// opened block comment; if a REAL comment closes somewhere later in the
// file, the regex greedily swallows everything in between, including a
// genuine "pbp-hl:" literal sitting between the two. It happened to pass
// today only because background.js:3020 sits AFTER its "pbp-hl:" literal at
// :1820 -- pure line-order luck, not a property the gate can rely on) so an
// explanatory mention of "pbp-hl:" inside a comment cannot masquerade as a
// writer, and the scan only counts the literal quoted exactly as "pbp-hl:"
// or 'pbp-hl:' (covers both the bare assignment and the "pbp-hl:" + key
// concatenation form) in the remaining, non-comment code.
{
  // Self-test the shared scanner against exactly the string-boundary hazard
  // this gate depends on it handling, before trusting it (same discipline as
  // the md-preview.js self-check above stripJsComments's first use). Three
  // cases: (1) the safe idiom `x + "/*"` followed by a real comment BEFORE
  // the literal must still leave the literal intact (count 1) -- a stripper
  // that treats the string's "/*" as an opener and the real comment's "*/"
  // as its closer would eat the literal too if it came later, so this alone
  // doesn't fully clear the stripper, hence case 3; (2) the literal sitting
  // INSIDE a real block comment must be stripped (count 0); (3) the actual
  // danger case -- `x + "/*"` followed by the "pbp-hl:" literal and THEN an
  // unrelated real comment -- must still leave the literal intact (count 1).
  // A regex stripper fails case 3 specifically: it treats the string's "/*"
  // as opening a comment that only closes at the unrelated comment's "*/",
  // silently eating the literal sitting between them (reproduces the exact
  // background.js:3020/:1820 ordering hazard in isolation, so this check
  // does not depend on that file's current line order to catch a regression).
  const countPbpHl = (s) => (stripJsComments(s).match(/["']pbp-hl:["']/g) || []).length;
  const selfCheckSafe = 'const o = x + "/*"; /* real */ const k = "pbp-hl:" + key;';
  const selfCheckHidden = 'const o = x + "/*"; /* contains "pbp-hl:" in a real comment */ const k = 1;';
  const selfCheckDanger = 'const o = x + "/*"; const k = "pbp-hl:" + key; /* unrelated */ done();';
  check(countPbpHl(selfCheckSafe) === 1,
    'ui-contract: the pbp-hl: writer-set gate\'s comment stripper lost a "pbp-hl:" literal that follows a `x + "/*"` string and a real comment -- this gate is UNVERIFIED until the stripper is fixed');
  check(countPbpHl(selfCheckHidden) === 0,
    'ui-contract: the pbp-hl: writer-set gate\'s comment stripper failed to remove a "pbp-hl:" mention sitting inside a REAL block comment -- a stray comment mention would masquerade as a writer');
  check(countPbpHl(selfCheckDanger) === 1,
    'ui-contract: the pbp-hl: writer-set gate\'s comment stripper is broken on the `x + "/*"` string-boundary hazard -- it swallowed a real "pbp-hl:" literal that sits between that string and a later unrelated block comment (this is the exact background.js:3020/:1820 shape, reproduced in isolation so it does not depend on that file\'s current line order); a regex-based stripper without string tracking fails this case, which is why this gate must reuse the character-scanning stripJsComments defined above instead of rolling its own');

  const PBP_HL_LOCK_PREFIX_WRITERS = ["library-notes.js", "md-highlight.js", "notes-sync.js", "options-backup.js"];
  const pbpHlLiteralRe = /["']pbp-hl:["']/;
  const detected = readdirSync(root)
    .filter((n) => n.endsWith(".js"))
    .filter((n) => pbpHlLiteralRe.test(stripJsComments(read(n))))
    .sort();
  const registered = [...PBP_HL_LOCK_PREFIX_WRITERS].sort();
  const extra = detected.filter((n) => !registered.includes(n));
  const missing = registered.filter((n) => !detected.includes(n));
  check(extra.length === 0 && missing.length === 0,
    `pbp-hl: record lock writer set drifted (registered=${JSON.stringify(registered)}, detected=${JSON.stringify(detected)})` +
    (extra.length ? ` -- an unregistered writer of the pbp-hl: record lock appeared (${extra.join(", ")})` : "") +
    (missing.length ? ` -- a registered writer stopped using the prefix (${missing.join(", ")})` : "") +
    ` -- update the registered set (PBP_HL_LOCK_PREFIX_WRITERS in tests/ui-contract-tests.mjs) and the contract comments in all writers.`);
}

// Ruling 22 (T1 review NOTE A, taste-uplift batch3): tests/md-preview-contrast-tests.mjs
// pins the pressed-state text/btn-hover contrast ratio at the TOKEN level --
// reverting a single CSS site's `color` does not move `--link`/`--link-hover`
// so that gate does not trip. This is the selector-level companion: every
// md-preview.css rule whose selector list contains "[aria-pressed", ".active"
// or ":checked" AND whose declarations paint a raised fill
// (`background: var(--btn-hover)` or `var(--border-light)`) must also paint
// `color: var(--link-on-raised)` -- the :root token documented above
// .toggle-btn.active (2026-10-21: the recipe became a token, and the active
// TOC row on --border-light joined the gate after measuring 3.97:1 dark).
{
  const rules = parseStyleRules(mdCss);
  const offenders = [];
  const matchedSelectors = [];
  for (const rule of rules) {
    const isPressedFamily = rule.selectors.some((sel) =>
      sel.includes("[aria-pressed") || sel.includes(".active") || sel.includes(":checked"));
    if (!isPressedFamily) continue;
    const decls = parseDeclarations(rule.body);
    // Ruling 24 (T5 first commit, taste-uplift batch3): match `background` OR
    // `background-color`, and match the token appearing ANYWHERE in the
    // value (not just as the whole value) -- a future consumer painting
    // `background-color: var(--btn-hover)` or combining it with another
    // layer must not silently fall outside this gate.
    const bg = decls.find((d) =>
      (d.property === "background" || d.property === "background-color") &&
      (d.value.includes("var(--btn-hover)") || d.value.includes("var(--border-light)")));
    if (!bg) continue;
    matchedSelectors.push(rule.selectorText);
    const color = decls.find((d) => d.property === "color");
    if (!color || color.value !== "var(--link-on-raised)") {
      offenders.push(`${rule.selectorText} (md-preview.css:${rule.lineNum})`);
    }
  }
  check(offenders.length === 0,
    "md-preview.css: a pressed-state rule (selector matches [aria-pressed]/.active/:checked, paints background:var(--btn-hover) or var(--border-light)) does not pair it with color: var(--link-on-raised) -- offenders: " + offenders.join(", "));
  // Expected matches today: the ten pressed-state consumers named in that
  // comment -- .toggle-btn.active, .src-seg.active, .src-seg[aria-pressed="true"],
  // .exp-tgl[aria-pressed="true"], ".exp-img-row option:checked, .xp-dict-lang
  // option:checked", .xp-pin[aria-pressed="true"], .xp-act[aria-pressed="true"],
  // #ask-scope-near[aria-pressed="true"], .srch-regex[aria-pressed="true"],
  // .typo-seg-btn[aria-pressed="true"], and the grouped four-selector rule
  // ".pbv-follow/.pbv-loop/.pbv-autopause/.pbv-estimate[aria-pressed=\"true\"]"
  // -- eleven CSS rules (.src-seg alone contributes two declarations,
  // .active and [aria-pressed="true"], for one control family, which is why
  // "ten consumers" and "eleven rules" are both correct at once) -- plus
  // .toc-list a.active on --border-light: twelve; export content scope
  // .exp-scope > .action-btn[aria-pressed="true"] adds the thirteenth;
  // reader bookmark actions (saved/read-later grouped rule) and the editor's
  // native checked input bring the count to fifteen.
  // Expected non-match, which
  // correctly stays OUT of this gate: .hl-card-dot.active (no background
  // declared at all). The contrast numbers themselves, including non-pressed
  // hover rules, live in tests/md-preview-contrast-tests.mjs's rule scan.
  check(matchedSelectors.length === 15,
    `md-preview.css: pressed-state raised-fill rule count drifted from the expected 15 (found ${matchedSelectors.length}) -- a consumer was added, removed, or changed its fill; update this gate's comment and expectation once the drift is intentional`);
}

// T3 (D5, taste-uplift batch3): browsers synthesize an oblique for CJK glyphs
// (no true italic face exists in any CJK typeface most users have), so
// `font-style: italic` on text that can ever contain CJK reads as a
// rendering glitch, not emphasis -- the same reasoning that upright-ed
// options.css's .tag-gov-reason earlier (~:2674, "CJK has no true italic").
// This batch removed it from every remaining CJK-capable site across the
// four UI surface CSS files. What is left MUST be on this allowlist, each
// with a one-line reason the selector's text can never contain CJK (or, for
// #rendered-view em, is author emphasis rather than synthesized UI chrome):
// anything else declaring font-style: italic|oblique is either a missed
// site from this batch or a future regression re-introducing one.
{
  const ITALIC_ALLOWLIST = {
    // library.css has none since the redesign's dictionary column (T7a):
    // its part-of-speech and sense tags are upright muted text there.
    "md-preview.css": {
      ".xp-dict-sense-tag": "sense tags are English-normalised by the API across query languages (sampled ja/ko); local packs write them empty (dict-pack.js:75,388)",
      "#rendered-view em": "author's own emphasis in article/translation content (D5, user ruling), not synthesized UI chrome",
    },
  };
  for (const reasons of Object.values(ITALIC_ALLOWLIST)) {
    for (const [sel, reason] of Object.entries(reasons)) {
      check(typeof reason === "string" && reason.length > 0,
        `tests/ui-contract-tests.mjs: ITALIC_ALLOWLIST entry "${sel}" has no reason string`);
    }
  }

  // Ruling 24 (T5 first commit, taste-uplift batch3): also catch the `font`
  // shorthand -- `font: italic 12px sans-serif` sets the same computed
  // font-style as a standalone `font-style: italic` declaration, and the
  // longhand-only check above would silently miss it.
  const isItalicDecl = (d) =>
    (d.property === "font-style" && /^(italic|oblique)/i.test(d.value)) ||
    (d.property === "font" && /\b(italic|oblique)\b/i.test(d.value));
  const italicFiles = [["popup.css", popupCss], ["options.css", optionsCss], ["library.css", libraryCss], ["md-preview.css", mdCss], ["platinum-controls.css", read("platinum-controls.css")], ["platinum-responsive.css", read("platinum-responsive.css")]];
  for (const [fileName, css] of italicFiles) {
    const allowed = ITALIC_ALLOWLIST[fileName] || {};
    for (const rule of parseStyleRules(css)) {
      if (!parseDeclarations(rule.body).some(isItalicDecl)) continue;
      for (const sel of rule.selectors) {
        check(Object.prototype.hasOwnProperty.call(allowed, sel),
          `${fileName}: "${sel}" declares font-style: italic/oblique but is not in the T3 ITALIC_ALLOWLIST (tests/ui-contract-tests.mjs) -- if this text can contain CJK, remove font-style instead (see options.css's .tag-gov-reason precedent); if it is genuinely Latin-only or author emphasis, add a reason string to the allowlist`);
      }
    }
  }
  // Coverage the other direction: an allowlisted selector that no longer
  // declares italic anywhere is a stale entry (the site was upright-ed and
  // the allowlist line was left behind), silently widening what the gate
  // above would accept without anyone noticing.
  for (const [fileName, css] of italicFiles) {
    const allowed = ITALIC_ALLOWLIST[fileName];
    if (!allowed) continue;
    const present = new Set();
    for (const rule of parseStyleRules(css)) {
      if (!parseDeclarations(rule.body).some(isItalicDecl)) continue;
      for (const sel of rule.selectors) present.add(sel);
    }
    const stale = Object.keys(allowed).filter((sel) => !present.has(sel));
    check(stale.length === 0,
      `${fileName}: T3 ITALIC_ALLOWLIST names selector(s) that no longer declare font-style: italic/oblique -- remove the stale entr${stale.length === 1 ? "y" : "ies"}: ${stale.join(", ")}`);
  }
}

// ---------------------------------------------------------------------------
// Stage-3b Task 1 (2026-09-24-ui-system-stage3b): the .pick primitive
// (COMPONENTS.md §6.4 exception 3) hides its native radio/checkbox input the
// same way .switch hides its checkbox -- opacity: 0, absolutely covering the
// row -- so options.js's existing `input[name=...]:checked` reads and
// `change` listeners keep working on the four migrated radio groups (bgsave-
// mode, tag-sync-mode, popup-width-preset, ai-content-source) without any JS
// changes, while a CSS-drawn `.pick-mark` (composer pickRules, ui-
// components.mjs) carries the visible state cue. Pin the generated rule
// directly (contract, not usability/render-audit) so a sync-all regression
// that dropped the opacity hide surfaces here instead of only showing up as
// "radio rows render a native dot AND a drawn mark" during a real audit.
check(/\.pick > input\[type="radio"\],\s*\.pick > input\[type="checkbox"\]\s*\{[^}]*opacity:\s*0;[^}]*\}/.test(optionsCss),
  'options.css: .pick > input[type="radio"|"checkbox"] does not hide the native control with opacity: 0 (composer pickRules, ui-components.mjs)');

// Options critique 6, user ruling U1: a checked radio draws a round dot and a
// checkbox keeps its tick, so the two choice shapes never read as one control
// in two corner radii. The dot rule is keyed on the input type (never on
// `.pick-box`) and must replace the tick's border geometry outright.
{
  const dot = declarationValueMap(optionsCss, '.pick > input[type="radio"] ~ .pick-mark::after');
  check(dot.get("border-radius") === "var(--opt-radius-full)" && dot.get("background") === "currentColor" &&
    dot.get("border") === "0" && dot.get("transform") === "none" && dot.get("width") === dot.get("height"),
    "options.css: a checked .pick radio must draw a round currentColor dot (composer pickRules: radius-full, background currentColor, border 0, transform none, square box) -- found " + JSON.stringify([...dot]));
  // The other half of U1: the checkbox keeps its tick. The base ::after is the
  // rotated tick, and no .pick-mark::after rule that is not typed to radio may
  // paint the dot (a round corner or a fill) -- an untyped dot rule would turn
  // every checked checkbox into a radio look-alike while the check above
  // stayed green.
  const tick = declarationValueMap(optionsCss, ".pick-mark::after");
  const dotLeaks = parseStyleRules(optionsCss).filter((r) => r.selectors.some((sel) =>
    /\.pick-mark::after$/.test(sel) && !/input\[type="radio"\]/.test(sel)) &&
    parseDeclarations(r.body).some((d) => (d.property === "border-radius" && d.value !== "0") ||
      (/^background(?:-color)?$/.test(d.property) && d.value !== "transparent")));
  check(tick.get("transform") === "rotate(45deg)" && tick.get("border-width") === "0 2px 2px 0" && dotLeaks.length === 0,
    "options.css: a checked .pick checkbox must keep its rotated tick (.pick-mark::after: transform rotate(45deg), border-width 0 2px 2px 0) and no untyped .pick-mark::after rule may draw the radio dot (U1) -- tick " +
    JSON.stringify([...tick]) + ", leaks: " + dotLeaks.map((r) => r.selectors.join(", ")).join(" | "));
}

// Options critique 6, CC-09: a focused choice mark wears exactly the focus the
// switch track wears (§7.3 borderless: 1px accent core, offset 2px, the glow).
// Compared declaration by declaration against the switch rule, so the two can
// only move together.
{
  const pickFocus = declarationValueMap(optionsCss, ".pick > input:focus-visible ~ .pick-mark");
  const switchFocus = declarationValueMap(optionsCss, ".switch > input:focus-visible ~ .switch-track");
  const props = ["outline", "outline-offset", "box-shadow"];
  check(switchFocus.get("outline") === "1px solid var(--opt-accent)" && props.every((p) => pickFocus.get(p) === switchFocus.get(p)),
    "options.css: the .pick mark's :focus-visible ring must match the .switch track's (outline, outline-offset, box-shadow) -- pick " +
    JSON.stringify(props.map((p) => pickFocus.get(p))) + " vs switch " + JSON.stringify(props.map((p) => switchFocus.get(p))));
}

// Options critique 6, CC-10: a partly-true checkbox (tag governance's Select
// all) shows a mixed bar on the accent fill. Every :indeterminate .pick rule
// must be typed to checkbox -- Chrome also matches :indeterminate on each
// radio of a group with none checked, which would paint an unselected radio
// group as selected.
{
  const mixed = declarationValueMap(optionsCss, '.pick > input[type="checkbox"]:indeterminate ~ .pick-mark');
  const bar = declarationValueMap(optionsCss, '.pick > input[type="checkbox"]:indeterminate ~ .pick-mark::after');
  const untyped = parseStyleRules(optionsCss).flatMap((r) => r.selectors)
    .filter((sel) => /\.pick > input\S*:indeterminate/.test(sel) && !/input\[type="checkbox"\]/.test(sel));
  check(mixed.get("background") === "var(--opt-accent)" && bar.get("opacity") === "1" && bar.get("transform") === "none" &&
    bar.get("border-width") === "0 0 2px 0" && untyped.length === 0,
    "options.css: a mixed .pick checkbox must fill with --opt-accent and draw a bar (composer pickRules), and every :indeterminate .pick selector must be typed to checkbox -- untyped: " + untyped.join(" | "));
}

// Options critique 6, CC-03: the checkbox square keeps a 4px corner on every
// theme. The generated .pick-box rule reads --opt-radius-box, the hand-written
// :root declares it as 4px, and no other block (a theme, a density tier, a
// media query) redeclares it -- the per-pilot radius-sm ladder once rounded
// the 20px box to 8px on catppuccin-latte, nearly the radio's circle.
{
  const boxRadius = declarationValueMap(optionsCss, ".pick-box > .pick-mark").get("border-radius");
  const decls = parseStyleRules(optionsCss).flatMap((r) => parseDeclarations(r.body)
    .filter((d) => d.property === "--opt-radius-box").map((d) => ({ sel: r.selectors.join(", "), value: d.value })));
  check(boxRadius === "var(--opt-radius-box)" && decls.length === 1 && decls[0].sel === ":root" && decls[0].value === "4px",
    "options.css: the .pick-box mark must round with var(--opt-radius-box), declared once as 4px on :root and never per theme (CC-03) -- found " +
    JSON.stringify({ boxRadius, decls }));
}

// Options critique 6, user ruling U2 (supersedes stage-3c N1 and the 10-21
// critique-5 btn-bg well): a disabled .pick mark is the same mark, fainter --
// a --opt-border-section outline on NO fill, checked or not, with the tick /
// dot inked in --opt-fg-hint. Both selectors must sit in ONE rule so the
// :checked twin outranks the accent fill by specificity; no disabled rule may
// paint a fill (the grey block vanished on terminal, where btn-bg == panel).
{
  const DIS = ".pick > input:disabled ~ .pick-mark", DIS_ON = ".pick > input:disabled:checked ~ .pick-mark";
  const rules = parseStyleRules(optionsCss).filter((r) => r.selectors.some((sel) => /^\.pick > input(?:\[type="(?:checkbox|radio)"\])?:disabled/.test(sel)));
  const shared = rules.find((r) => r.selectors.includes(DIS) && r.selectors.includes(DIS_ON));
  const decl = shared ? new Map(parseDeclarations(shared.body).map((d) => [d.property, d.value])) : new Map();
  const filled = rules.filter((r) => parseDeclarations(r.body).some((d) => /^background(?:-color)?$/.test(d.property) && d.value !== "transparent"));
  check(shared && decl.get("background") === "transparent" && decl.get("border-color") === "var(--opt-border-section)" &&
    decl.get("color") === "var(--opt-fg-hint)" && filled.length === 0,
    "options.css: a disabled .pick mark (checked or not, one rule) must be a --opt-border-section outline on a transparent fill with an --opt-fg-hint tick/dot (composer pickRules, user ruling U2) -- found " +
    rules.map((r) => r.selectors.join(", ") + " { " + r.body.trim() + " }").join(" | "));
}

// ---- B+ field family, Task 1 (spec docs/superpowers/specs/2026-09-28-ui-
// fields-bplus-design.md §2/§3): the generated .fg recipe paints every value
// box from the --opt-field-* roles (composers/_ui-derive.mjs deriveFieldRoles)
// and owns the placeholder ink; the two hand-written overrides that used to
// repaint text fields -- stage 0's panel fill + --opt-border frame and stage
// 3c's color-mix(border 55%, fg) hover -- stay deleted (rulings superseded).
{
  const gen = surfaceRegion(optionsCss, "options-components");
  const base = declarationValueMap(gen, '.fg input[type="text"]');
  // Stage 4 (spec 2026-09-30-ui-fields-stage4-design §2.1): every generated
  // state rule names each value-box kind -- a bare `.fg input:hover` /
  // `:focus` also reached the .pick / .switch radio and checkbox overlays --
  // and hover excludes the focus trigger and :disabled.
  const FIELD_KINDS = ['input[type="text"]', 'input[type="password"]', 'input[type="number"]', "select", "textarea"];
  const offKinds = FIELD_KINDS.filter((kind) => {
    const hover = declarationValueMap(gen, `.fg ${kind}:hover:not(:focus, :disabled)`);
    const focus = declarationValueMap(gen, `.fg ${kind}:focus`);
    const ring = declarationValueMap(gen, `.fg ${kind}:focus-visible`);
    return hover.get("background-color") !== "var(--opt-field-bg-hover)" || hover.get("border-color") !== "var(--opt-field-border-hover)" ||
      focus.get("outline") !== "none" || focus.get("background-color") !== "var(--opt-field-bg-focus)" ||
      focus.get("border-color") !== "var(--opt-field-border-focus)" || ring.get("box-shadow") !== "var(--opt-focus-ring)";
  });
  check(base.get("border") === "1px solid var(--opt-field-border)" && base.get("background-color") === "var(--opt-field-bg)" && offKinds.length === 0,
    "options.css: the generated .fg recipe no longer paints rest / hover (`:hover:not(:focus, :disabled)`) / focus (`:focus`, ring on `:focus-visible`) from the --opt-field-* family for every value-box kind (composers/ui-components.mjs formRules) -- off: " + offKinds.join(", "));
  // ...and no generated state rule addresses an untyped input again.
  const untypedState = parseStyleRules(gen).flatMap((r) => r.selectors).filter((sel) =>
    subjectAlternatives(subjectOf(sel)).some((compound) => {
      const c = classifyCompound(compound);
      return !c.pseudoElement && c.tag === "input" && c.type === null && /:(?:hover|focus|focus-visible)\b/.test(compound);
    }));
  check(untypedState.length === 0,
    "options.css: a generated state rule targets an untyped `input` (it reaches the .pick / .switch radio and checkbox overlays too): " + untypedState.join(" | "));
  check(declarationValueMap(gen, ".fg input::placeholder").get("color") === "var(--opt-field-placeholder)" &&
    declarationValueMap(gen, ".fg textarea::placeholder").get("color") === "var(--opt-field-placeholder)",
    "options.css: the generated .fg recipe lost its placeholder rule (color: var(--opt-field-placeholder))");
  // Typed text (final fix wave, ruling R13): every value box that paints
  // --opt-field-placeholder paints its typed text with --opt-field-fg, so
  // "empty" (placeholder) and "configured" (typed text) stay >= 1.4:1 apart
  // (contrast-audit's field-fg vs field-placeholder row gates the token
  // pair; these checks gate the consumers). The generated recipe covers
  // .fg text / password / number / textarea / the native select fallback and,
  // through them, the key-wrap inputs and the theme-name popover input.
  check(base.get("color") === "var(--opt-field-fg)",
    `options.css: the generated .fg recipe paints typed text with ${base.get("color")} instead of var(--opt-field-fg) (composers/ui-components.mjs formRules)`);
  const handTyped = stripGeneratedRegions(optionsCss).replace(/\/\*[\s\S]*?\*\//g, "");
  const SEARCH = '.options-search input[type="search"]';
  check(declarationValueMap(handTyped, ".listbox-btn").get("color") === "var(--opt-field-fg)" &&
    declarationValueMap(handTyped, SEARCH).get("color") === "var(--opt-field-fg)",
    "options.css: .listbox-btn and the sidebar search box must paint typed text with var(--opt-field-fg) (ruling R13)");
  // G1 (final review): the search box's placeholder consumer itself is
  // pinned -- contrast-audit's `field-placeholder vs input-bg` row only gates
  // the token pair, so deleting this rule used to leave every gate green
  // while the box fell back to the UA #757575 (nord-night 1.87:1).
  check(declarationValueMap(handTyped, `${SEARCH}::placeholder`).get("color") === "var(--opt-field-placeholder)",
    "options.css: the sidebar search box's ::placeholder must paint var(--opt-field-placeholder) (R4; contrast-audit gates only the token pair)");
  // Stage 4 (spec 2026-09-30 §3.1, §6 item 3): the search box paints the
  // field family at rest and on focus, and NO hover rule paints it -- a
  // field-bg-hover step, derived against panel / pf-bg, sinks into the page
  // bg it sits on (catppuccin-mocha 1.002, gruvbox-dark 1.003).
  const searchRest = declarationValueMap(handTyped, SEARCH);
  const searchFocus = declarationValueMap(handTyped, `${SEARCH}:focus-visible`);
  check(searchRest.get("background") === "var(--opt-field-bg)" && searchRest.get("border") === "1px solid var(--opt-field-border)" &&
    searchFocus.get("outline") === "none" && searchFocus.get("background-color") === "var(--opt-field-bg-focus)" &&
    searchFocus.get("border-color") === "var(--opt-field-border-focus)" && searchFocus.get("box-shadow") === "var(--opt-focus-ring)",
    "options.css: the sidebar search box must paint the field family at rest (background var(--opt-field-bg), border 1px solid var(--opt-field-border)) and on :focus-visible (outline none, --opt-field-bg-focus, --opt-field-border-focus, the ring) -- spec 2026-09-30 §3.1");
  // Fix round 1 (review finding 3, controller ruling): the narrow-screen tab
  // picker sits in .options-nav on the same --opt-bg and gets the same rule
  // -- rest and focus only, no hover (its field-bg-hover step fell to
  // ~1.002 / 1.003 against --opt-bg on catppuccin-mocha / gruvbox-dark,
  // spec F3). Its rest and focus consumers are pinned like the search box's.
  const PICKER = ".mobile-tab-picker select";
  const mergedDecls = (css, selector) => new Map(parseStyleRules(css).filter((r) => !inForcedColors(r) && r.selectors.includes(selector))
    .flatMap((r) => parseDeclarations(r.body).map((d) => [d.property, d.value])));
  const pickerRest = mergedDecls(handTyped, PICKER);
  const pickerFocus = mergedDecls(handTyped, `${PICKER}:focus-visible`);
  check(pickerRest.get("background-color") === "var(--opt-field-bg)" && pickerRest.get("border") === "1px solid var(--opt-field-border)" &&
    pickerRest.get("color") === "var(--opt-field-fg)" && pickerRest.get("background-image") === "var(--opt-field-chevron)" &&
    pickerFocus.get("outline") === "none" && pickerFocus.get("border-color") === "var(--opt-field-border-focus)" && pickerFocus.get("box-shadow") === "var(--opt-focus-ring)",
    "options.css: the narrow-screen tab picker must paint the field family at rest (background-color var(--opt-field-bg), border 1px solid var(--opt-field-border), color var(--opt-field-fg), the --opt-field-chevron) and on :focus-visible (outline none, --opt-field-border-focus, the ring) -- found rest " +
    JSON.stringify([...pickerRest]) + " focus " + JSON.stringify([...pickerFocus]));
  const SEARCH_PAINT_RE = /^(?:background(?:-color)?|border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?)$/;
  // The two value boxes on --opt-bg: the search box (by id, by type, or an
  // untyped input under .options-search) and the picker (by id, or a select
  // under .mobile-tab-picker).
  const reachesSearchOnHover = (sel) => {
    if (!/:hover\b/.test(sel)) return false;
    const subject = subjectOf(sel);
    const prefix = sel.slice(0, sel.length - subject.length);
    return subjectAlternatives(subject).some((compound) => {
      const c = classifyCompound(compound);
      if (c.pseudoElement) return false;
      if (c.ids.includes("options-search-input") || c.ids.includes("mobile-tab-select")) return true;
      if (c.tag === "input" && (c.type === "search" || (c.type === null && /\.options-search(?![\w-])/.test(prefix)))) return true;
      return c.tag === "select" && /\.mobile-tab-picker(?![\w-])/.test(prefix);
    });
  };
  const searchHoverPainters = (css) => parseStyleRules(css)
    .filter((r) => !inForcedColors(r) && r.selectors.some(reachesSearchOnHover) &&
      parseDeclarations(r.body).some((d) => SEARCH_PAINT_RE.test(d.property)))
    .map((r) => r.selectorText);
  const searchHovers = searchHoverPainters(optionsCss.replace(/\/\*[\s\S]*?\*\//g, ""));
  check(searchHovers.length === 0,
    "options.css: a hover rule paints the fill or frame of a value box on --opt-bg -- the sidebar search box or the narrow-screen tab picker; neither has a hover state (spec 2026-09-30 §6 item 3; Task 4 fix round 1 for the picker): " + searchHovers.join(" | "));
  const SEARCH_HOVER_CASES = [
    ['.options-search input[type="search"]:hover { background: var(--opt-field-bg-hover); }', true],
    ["#options-search-input:hover:not(:focus-visible) { border-color: var(--opt-field-border-hover); }", true],
    ['.options-nav:hover .options-search input[type="search"] { background-color: var(--opt-field-bg-hover); }', true],
    ['.options-search input[type="search"]:hover { color: var(--opt-field-fg); }', false],
    [".options-search-result:hover { background: var(--opt-btn-hover); }", false],
    ['@media (forced-colors: active) { .options-search input[type="search"]:hover { border-color: Highlight; } }', false],
    // fix round 1 (review findings 1 / 3): the narrow-screen tab picker sits
    // on --opt-bg too and has no hover either; an untyped input under
    // .options-search is the search box; `forced-colors: none` is normal mode
    [".mobile-tab-picker select:hover:not(:focus-visible, :disabled) { background-color: var(--opt-field-bg-hover); }", true],
    ["#mobile-tab-select:hover { border-color: var(--opt-field-border-hover); }", true],
    [".options-search input:hover { background: var(--opt-field-bg-hover); }", true],
    ['@media (forced-colors: none) { .options-search input[type="search"]:hover { background: var(--opt-field-bg-hover); } }', true],
    [".mobile-tab-picker select:hover { color: var(--opt-field-fg); }", false],
    [".mobile-tab-picker label:hover { background: var(--opt-btn-hover); }", false],
    [".fg select:hover:not(:focus, :disabled) { background-color: var(--opt-field-bg-hover); }", false],
  ];
  const searchMisjudged = SEARCH_HOVER_CASES.filter(([css, want]) => (searchHoverPainters(css).length > 0) !== want);
  check(searchMisjudged.length === 0,
    "ui-contract-tests.mjs: the --opt-bg value boxes' no-hover scan (sidebar search, tab picker) no longer discriminates -- misjudged: " + searchMisjudged.map(([css, want]) => `${want ? "missed" : "false hit"}: ${css}`).join(" | "));
  // The popover input must not re-declare typed text (it inherits the recipe).
  const popoverColour = parseStyleRules(handTyped).filter((r) => r.selectors.some((sel) => /\.theme-name-popover input/.test(sel)) &&
    parseDeclarations(r.body).some((d) => d.property === "color" && d.value.trim() !== "var(--opt-field-fg)"));
  check(popoverColour.length === 0,
    "options.css: a hand rule repaints the theme-name popover input's typed text with something other than --opt-field-fg: " + popoverColour.map((r) => r.selectorText).join(" | "));
  const hand = stripGeneratedRegions(optionsCss).replace(/\/\*[\s\S]*?\*\//g, "");
  const rowModel = declarationValueMap(hand, '.fg :is(input[type="text"], input[type="password"], input[type="number"])');
  const textarea = declarationValueMap(hand, ".fg textarea");
  // Existence first (P10): a renamed or split selector makes declarationValueMap
  // return an empty Map, and the negative checks below would pass vacuously.
  check(rowModel.size > 0,
    "options.css: the hand-written row-model rule .fg :is(input[type=\"text\"], input[type=\"password\"], input[type=\"number\"]) was not found -- update this check's selector, do not let it pass vacuously");
  check(textarea.size > 0,
    "options.css: the hand-written .fg textarea rule was not found -- update this check's selector, do not let it pass vacuously");
  check(!rowModel.has("background-color") && !rowModel.has("border-color") &&
    !textarea.has("background-color") && !textarea.has("border-color") &&
    !/color-mix\(in srgb, var\(--opt-border\) 55%, var\(--opt-fg\)\)/.test(hand),
    "options.css: a hand-written row-model rule repaints text fields again (the stage-0 panel/--opt-border override or the stage-3c border-55% hover mix) -- superseded by the B+ field family");
}

// ---- B+ field family, Task 2 (+ fix round 1): every HAND-WRITTEN colour
// declaration on a value box reads the --opt-field-* family -- the class form
// of "the stage-0 panel/--opt-border override stays gone" (AGENTS.md: assert
// the category, not the instance). "Value box" is the selector model above
// (subject compound, each :is() argument on its own, ids harvested from
// options.html), so a .fg / .key-wrap / .entry-block text control, textarea
// or select, the listbox button, the narrow-screen tab picker, the theme-name
// popover input and an #id rule on any of them are all in. Beyond colour the
// scan also rejects (fix round 1, final review G4): a rule that unpaints any
// side -- all four carry the box's one frame colour, collapsed into the fill
// or the pilot frame on nord-night / dracula / rose-pine / terminal (width 0
// / style none|hidden / transparent colour, in any physical or logical,
// longhand or shorthand spelling); a background that drops the Soft Fill (`transparent`
// / `none`, G2); text in anything but --opt-field-fg on any value box (ruling
// R13; stage 4 D6 -- select text and the narrow-screen tab picker's too,
// spec 2026-09-30 §2.2); a hand-written --opt-field-* custom property (a
// local re-point of the family; the generated ui-themes blocks own them),
// and a static value-box rule at or above the generated hover's (0,3,1)
// specificity that paints fill or frame -- it would freeze the hover/focus
// fills (the removed `html[data-theme] .theme-name-popover input` twin).
// Exempt: forced-colors blocks (system colours by design), ::picker(select)
// and <option> subjects (floating surfaces, §9.1 law 4), checkbox/radio/file
// inputs, and VALUE_BOX_EXEMPT by name.
{
  const VALUE_BOX_EXEMPT = [
    // The byte-over-limit ERROR state of the custom-CSS box repaints its whole
    // frame in --opt-danger on purpose (options.js toggles .over-limit); an
    // error state outranks the field family.
    { selector: "#opt-custom-css.over-limit", property: "border-color", value: "var(--opt-danger)" },
  ];
  const isExempt = (sel, d) => VALUE_BOX_EXEMPT.some((e) => e.selector === sel && e.property === d.property && e.value === d.value.trim());
  // P11: every colour-bearing fill / border property by PATTERN (all four
  // physical sides, the logical inline/block sides and their -start/-end,
  // shorthand and -color longhand), not a hand-kept list a new spelling
  // (border-left, border-inline-end-color) would walk around.
  const COLOUR_PROP_RE = /^(?:background(?:-color)?|border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?)$/;
  const STATE_RE = /:(?:hover|focus|focus-visible|focus-within|active|disabled|checked|invalid|user-invalid|placeholder-shown|autofill)\b/;
  // valueTokens: module level (lifted with valueBoxShapeOffenders, Task 6).
  const ZERO_W = (t) => /^0(?:\.0*)?(?:px|em|rem|%)?$/i.test(t || "");
  const NO_STYLE = (t) => /^(?:none|hidden)$/i.test(t || "");
  const NO_COLOUR = (t) => /^transparent$/i.test(t || "");
  // GI-1 + G4: does this declaration leave ANY side unpainted? Every value of
  // a 1-4 value box list / 1-2 value logical pair names some side, so any one
  // of them failing is enough. Sides: the physical four and the logical
  // inline/block pairs with their -start/-end.
  const SIDE_RE = "(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?";
  const SHORTHAND_RE = new RegExp(`^border${SIDE_RE}$`);
  const PART_RE = new RegExp(`^border${SIDE_RE}-(width|style|color)$`);
  const unpaintsSide = (prop, value) => {
    const ts = valueTokens(value);
    if (!ts.length) return false;
    if (SHORTHAND_RE.test(prop)) return ts.some((t) => ZERO_W(t) || NO_STYLE(t) || NO_COLOUR(t));
    const part = PART_RE.exec(prop)?.[1];
    if (part === "width") return ts.some(ZERO_W);
    if (part === "style") return ts.some(NO_STYLE);
    if (part === "color") return ts.some(NO_COLOUR);
    return false;
  };
  const offenders = (css) => {
    const out = [];
    for (const rule of parseStyleRules(css)) {
      const decls = parseDeclarations(rule.body);
      for (const d of decls) {
        if (d.property.startsWith("--opt-field-")) out.push(`${rule.selectorText} { ${d.property}: ${d.value} } -- re-points the field family`);
      }
      if (inForcedColors(rule)) continue;
      // Follow-up 7a: a value box's placeholder ink is the field family's
      // secondary ink too. isValueBoxSelector drops pseudo-element subjects,
      // so a hand `::placeholder` repaint (fg-hint, a literal) walked around
      // every check above and re-opened the "empty reads as configured" gap.
      // The category is "anything that changes the placeholder's RENDERED
      // contrast", not only its colour (round 2, gates/F7): --opt-field-
      // placeholder is derived for >= 4.5:1 on both fills, and an opacity
      // below 1, a filter or a blend mode fades or shifts that ink after the
      // derivation (`opacity: .45` passed the colour-only scan). Identity
      // values (opacity 1 / 100%, filter none, mix-blend-mode normal) are
      // fine -- Firefox ships a UA placeholder opacity of .54, and resetting
      // it to 1 is the one opacity rule a stylesheet may want here.
      const placeholders = rule.selectors.filter(isValueBoxPlaceholderSelector);
      const PLACEHOLDER_INK_IDENTITY = {
        opacity: /^(?:1(?:\.0*)?|100(?:\.0*)?%)$/,
        filter: /^none$/i,
        "mix-blend-mode": /^normal$/i,
      };
      for (const d of decls) {
        if (!placeholders.length) continue;
        if (/^(?:color|-webkit-text-fill-color)$/.test(d.property) && d.value.trim() !== "var(--opt-field-placeholder)") {
          out.push(`${placeholders.join(", ")} { ${d.property}: ${d.value} } -- a value box's placeholder must paint var(--opt-field-placeholder)`);
        } else if (Object.hasOwn(PLACEHOLDER_INK_IDENTITY, d.property) && !PLACEHOLDER_INK_IDENTITY[d.property].test(d.value.trim())) {
          out.push(`${placeholders.join(", ")} { ${d.property}: ${d.value} } -- changes the placeholder's rendered contrast after --opt-field-placeholder was derived for it`);
        }
      }
      const boxes = rule.selectors.filter(isValueBoxSelector);
      if (!boxes.length) continue;
      const live = decls.filter((d) => !boxes.every((sel) => isExempt(sel, d)));
      for (const d of live) {
        if (unpaintsSide(d.property, d.value)) { out.push(`${boxes.join(", ")} { ${d.property}: ${d.value} } -- unpaints a border side`); continue; }
        if (d.property === "color") {
          if (d.value.trim() !== "var(--opt-field-fg)") out.push(`${boxes.join(", ")} { color: ${d.value} } -- text on a value box's fill must be var(--opt-field-fg)`);
          continue;
        }
        if (!COLOUR_PROP_RE.test(d.property)) continue;
        if (/^background(?:-color)?$/.test(d.property) && /^(?:none|transparent)$/i.test(d.value.trim())) {
          out.push(`${boxes.join(", ")} { ${d.property}: ${d.value} } -- drops the Soft Fill`);
          continue;
        }
        if (/^(?:none|transparent|inherit|currentcolor|0)$/i.test(d.value.trim())) continue;
        const refs = [...d.value.matchAll(/var\(\s*(--[a-z0-9-]+)/g)].map((m) => m[1]);
        const literal = /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|color-mix\(/i.test(d.value);
        if (literal || !refs.length || refs.some((r) => !r.startsWith("--opt-field-"))) out.push(`${boxes.join(", ")} { ${d.property}: ${d.value} }`);
      }
      // (0,3,1): the lowest generated hover -- .fg select / textarea; the
      // typed input hovers are (0,4,1) (stage 4).
      const frozen = boxes.filter((sel) => !STATE_RE.test(sel) && cmpSpecificity(selectorSpecificity(sel), [0, 3, 1]) >= 0);
      const paints = live.filter((d) => COLOUR_PROP_RE.test(d.property));
      if (frozen.length && paints.length) {
        out.push(`${frozen.join(", ")} { ${paints.map((d) => d.property).join(", ")} } -- a static rule at >= (0,3,1) freezes the generated hover/focus fills`);
      }
    }
    return out;
  };
  const bad = offenders(stripGeneratedRegions(optionsCss).replace(/\/\*[\s\S]*?\*\//g, ""));
  check(bad.length === 0,
    "options.css: a hand-written value-box rule leaves the B+ field family (non-field colour / unpainted border side / dropped fill / typed text not --opt-field-fg / placeholder not --opt-field-placeholder / --opt-field-* re-point / state freeze): " + bad.join(" | "));
  // Discrimination, one synthetic rule at a time: [css, must be caught].
  // Fix round 1 added the second group; the Task 2 scan (subject-blind
  // substring exclusion, class-shaped selectors only, colour props only)
  // missed every one of them.
  const VALUE_BOX_CASES = [
    ['.fg input[type="text"] { border-color: var(--opt-border); }', true],
    [".listbox-btn:hover { border-color: var(--opt-focus-bd); }", true],
    ['.fg input[type="text"] { border-left: 1px solid var(--opt-border); }', true],
    [".fg select::picker(select) { border: 1px solid var(--opt-border); }", false],
    [".fg textarea { border-bottom-color: var(--opt-field-edge); }", false],
    // fix round 1
    ['.fg input:not([type="checkbox"]) { background: var(--opt-panel); }', true],
    ['.fg :is(input[type="checkbox"], textarea) { border-color: var(--opt-border); }', true],
    ["#dict-anki-deck { border-color: var(--opt-border); }", true],
    ["#opt-lang-btn:hover { background: var(--opt-btn-hover); }", true],
    ['.entry-block input[type="text"] { background-color: var(--opt-panel); }', true],
    ['.fg input[type="text"] { --opt-field-bg: var(--opt-panel); }', true],
    ['.fg :is(input[type="text"], textarea) { border-bottom-width: 0; }', true],
    [".listbox-btn { border-bottom-style: none; }", true],
    [".fg textarea { border-width: 1px 1px 0; }", true],
    ['.fg input[type="password"] { border: 0; }', true],
    [".fg textarea { border-style: solid solid hidden; }", true],
    ['.fg input[type="text"] { border-block-end: none; }', true],
    ['.fg input[type="text"] { border-bottom-color: transparent; }', true],
    ['html[data-theme] .theme-name-popover input[type="text"] { background: var(--opt-field-bg); }', true],
    ["#opt-custom-css.over-limit { border-color: var(--opt-border); }", true],
    ["#opt-custom-css.over-limit { background: var(--opt-panel); }", true],
    // must stay clean
    ["#opt-custom-css.over-limit { border-color: var(--opt-danger) !important; }", false],
    ['.fg input[type="checkbox"] { background: var(--opt-accent); }', false],
    ['.options-search input[type="search"] { background: var(--opt-field-bg); border: 1px solid var(--opt-field-border); }', false],
    [".fg option:hover { background: var(--opt-option-hover-bg); }", false],
    ['.fg input[type="text"]:hover:not(:focus) { background-color: var(--opt-field-bg-hover); }', false],
    [".fg textarea { border-width: 1px; }", false],
    // final fix wave: G2 (fill dropped), G4 (any side unpainted), R13 (typed text)
    ['.fg input[type="text"] { background: transparent; }', true],
    [".listbox-btn:hover { background-color: transparent; }", true],
    [".fg textarea { background: none; }", true],
    ['.fg input[type="text"] { border-top-width: 0; }', true],
    [".fg textarea { border-inline-style: none; }", true],
    [".listbox-btn { border-left-color: transparent; }", true],
    ['.fg input[type="password"] { border-width: 1px 0 1px 1px; }', true],
    ['.fg input[type="text"] { border-inline-start: 0; }', true],
    [".fg textarea { border-style: solid hidden solid solid; }", true],
    [".listbox-btn { color: var(--opt-fg); }", true],
    ['.fg input[type="text"] { color: var(--opt-fg-muted); }', true],
    ["#dict-anki-deck { color: #333; }", true],
    // stage 4: the sidebar search box is a value box; D6 -- select text too
    ['.options-search input[type="search"] { background: var(--opt-input-bg); }', true],
    ["#options-search-input { border-color: var(--opt-input-border); }", true],
    [".mobile-tab-picker select { color: var(--opt-fg); }", true],
    [".fg select { color: var(--opt-fg); }", true],
    ['.options-search input[type="search"]::placeholder { opacity: .5; }', true],
    ['.options-search input[type="search"]::placeholder { color: var(--opt-fg-hint); }', true],
    // must stay clean
    [".listbox-btn { color: var(--opt-field-fg); }", false],
    ['.fg :is(input[type="text"], textarea) { color: var(--opt-field-fg); }', false],
    [".mobile-tab-picker select { color: var(--opt-field-fg); }", false],
    [".fg select { color: var(--opt-field-fg); }", false],
    [".fg input::placeholder { color: var(--opt-field-placeholder); }", false],
    [".fg textarea { border-color: var(--opt-field-border); border-width: 1px 1px 1px 1px; }", false],
    [".key-toggle { background: none; }", false],
    // follow-up 7a: hand ::placeholder repaints on a value box
    ['.fg input[type="text"]::placeholder { color: var(--opt-fg-hint); }', true],
    [".fg textarea::placeholder { color: #999; }", true],
    ["#dict-anki-deck::placeholder { color: var(--opt-fg-muted); }", true],
    ['.fg :is(input[type="password"], textarea)::placeholder { color: var(--opt-fg-hint); }', true],
    ['.fg input[type="text"]::-webkit-input-placeholder { color: var(--opt-fg-hint); }', true],
    ['.fg input[type="text"]::placeholder { -webkit-text-fill-color: var(--opt-fg-hint); }', true],
    // round 2 (gates/F7): the rendered contrast, not only the colour
    ['.fg input[type="text"]::placeholder { opacity: .45; }', true],
    [".fg textarea::placeholder { opacity: 50%; }", true],
    ['.fg input[type="password"]::placeholder { filter: opacity(.6); }', true],
    ["#dict-anki-deck::placeholder { mix-blend-mode: multiply; }", true],
    // must stay clean
    ['.fg input[type="text"]::placeholder { color: var(--opt-field-placeholder); }', false],
    ['.fg input[type="text"]::placeholder { opacity: 1; }', false],
    [".fg textarea::placeholder { opacity: 100%; filter: none; mix-blend-mode: normal; }", false],
    [".fg textarea::placeholder { font-style: italic; }", false],
    ['.fg input[type="checkbox"]::placeholder { color: var(--opt-fg-hint); }', false],
  ];
  const misjudged = VALUE_BOX_CASES.filter(([css, want]) => (offenders(css).length > 0) !== want);
  check(misjudged.length === 0,
    "ui-contract-tests.mjs: the value-box scan no longer discriminates -- misjudged: " + misjudged.map(([css, want]) => `${want ? "missed" : "false hit"}: ${css}`).join(" | "));

  const hand = stripGeneratedRegions(optionsCss);
  // Stage 4 (spec 2026-09-30-ui-fields-stage4-design §2.1): a value box has
  // ONE radius on all four corners -- the surface's md -- and no bottom edge.
  // The generated base owns that radius for .fg text / password / number /
  // select / textarea (the hand-written B+ shape half that re-split it is
  // gone); the listbox button, a <button> outside the recipe's FIELD_SEL,
  // declares the same md itself. The class form -- no hand rule may split a
  // value box's radius or give it a bottom side -- is the shape scan below.
  {
    const gen = surfaceRegion(optionsCss, "options-components");
    check(declarationValueMap(gen, '.fg input[type="text"]').get("border-radius") === "var(--opt-radius-md)",
      "options.css: the generated .fg recipe no longer gives value boxes var(--opt-radius-md) on all four corners (composers/ui-components.mjs formRules)");
  }
  const lb = declarationValueMap(hand, ".listbox-btn");
  // Every top-level hover rule on the button itself, however its state
  // exclusions are spelled (`.listbox-btn:hover`, `...:hover:not(...)`).
  const lbHovers = parseStyleRules(hand.replace(/\/\*[\s\S]*?\*\//g, ""))
    .filter((r) => r.context.length === 0 && r.selectors.some((sel) => /^\.listbox-btn(?![\w-])[^\s>+~]*:hover/.test(sel)))
    .map((r) => new Map(parseDeclarations(r.body).map((d) => [d.property, d.value])));
  check(lb.get("border-radius") === "var(--opt-radius-md)" && lb.get("border") === "1px solid var(--opt-field-border)" && !lb.has("border-bottom-color") &&
    lbHovers.length > 0 && lbHovers.every((m) => m.get("border-color") === "var(--opt-field-border-hover)" && !m.has("border-bottom-color")),
    "options.css: the listbox button must be a stage-4 value box -- var(--opt-radius-md) on all four corners, one --opt-field-border frame, hover --opt-field-border-hover on all four sides, no bottom edge in either state");
  check(declarationValueMap(hand, ".listbox-btn .btn-ic").get("color") === "var(--opt-field-placeholder)" &&
    declarationValueMap(hand, ".key-toggle").get("color") === "var(--opt-field-placeholder)" &&
    declarationValueMap(hand, ".key-toggle:hover").get("background") === "color-mix(in srgb, var(--opt-field-fg) 8%, var(--opt-field-bg-hover))" &&
    declarationValueMap(hand, ".key-wrap:focus-within .key-toggle:hover").get("background") === "color-mix(in srgb, var(--opt-field-fg) 8%, var(--opt-field-bg-focus))",
    "options.css: the key-wrap eye / listbox chevron must paint the field's secondary ink (--opt-field-placeholder), and the eye's hover chip must mix over the fill its field paints in each state -- --opt-field-bg-hover while the unit is only hovered (C-1), --opt-field-bg-focus while it holds focus (B+ re-review M1) -- --opt-field-fg at 8% (stage 4 spec 2026-09-30 §2.2: a small button's hover fill inside a value box is the field's text ink at 8% over the fill; a heavier eye fill was rejected on sight; the chip-contrast block below holds it to FILL_SEPARATE_MIN)");
  // P7: the eye's inset focus ring sits ON the field fill, so its core is the
  // field's own focus border (flexoki-light: --opt-focus-bd is 2.73:1 there).
  check(declarationValueMap(hand, ".key-toggle:focus-visible").get("outline") === "2px solid var(--opt-field-border-focus)",
    "options.css: .key-toggle:focus-visible must draw its inset ring in --opt-field-border-focus (it sits on the field fill; B+ P7)");
  // Fix round 1 (T2-CAS-3): with the EYE focused and the pointer over the
  // input, the key-wrap unit's focus frame must beat every hover rule that
  // can paint a key-wrap input -- generated or hand-written -- on fill and
  // frame by STRICTLY higher specificity (stage 4, spec 2026-09-30-ui-
  // fields-stage4-design §2.1: focus never wins on source order). Both unit
  // rules paint only an enabled input (`:not(:disabled)`, spec §2.1: every
  // hover excludes :disabled), which also lifts the frame to (0,5,1), above
  // the typed generated hover's (0,4,1).
  {
    const FW = '.fg .key-wrap:focus-within :is(input[type="text"], input[type="password"]):not(:disabled)';
    // Comments are blanked, not removed, so r.lineNum is the real options.css
    // line in the failure messages below (T2 minor).
    const all = parseStyleRules(optionsCss.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, "")));
    const fw = all.filter((r) => r.context.length === 0 && r.selectors.includes(FW));
    const fwDecls = new Map(fw.flatMap((r) => parseDeclarations(r.body).map((d) => [d.property, d.value])));
    check(fw.length === 1 && fwDecls.get("background-color") === "var(--opt-field-bg-focus)" &&
      fwDecls.get("border-color") === "var(--opt-field-border-focus)" && fwDecls.get("box-shadow") === "var(--opt-focus-ring)",
      `options.css: the key-wrap focus frame rule \`${FW}\` is missing or no longer paints bg-focus + field-border-focus (all four sides) + the ring`);
    check(fw.length === 1 && optionsCss.split("\n")[fw[0].lineNum - 1].includes(".fg .key-wrap:focus-within"),
      `ui-contract-tests.mjs: rule line numbers no longer point at options.css's real lines (key-wrap frame reported at line ${fw[0]?.lineNum})`);
    // C-1 (final review): the pointer over the EYE (the input's sibling) keeps
    // the field in its hover paint -- fill and all four sides -- via the
    // unit's own :hover, which must out-rank the generated hover and be
    // mutually exclusive with the focus frame. (A render-audit row cannot pin
    // this: its "hover" state can only hover the probed element itself.)
    // Stage 4: no hand rest / hover edge rule is left for it to out-rank,
    // and it restates no bottom side of its own.
    const KWH = '.fg .key-wrap:hover:not(:focus-within) :is(input[type="text"], input[type="password"]):not(:disabled)';
    const kwh = all.filter((r) => r.context.length === 0 && r.selectors.includes(KWH));
    const kwhDecls = new Map(kwh.flatMap((r) => parseDeclarations(r.body).map((d) => [d.property, d.value])));
    check(kwh.length === 1 && kwhDecls.get("background-color") === "var(--opt-field-bg-hover)" &&
      kwhDecls.get("border-color") === "var(--opt-field-border-hover)" && !kwhDecls.has("border-bottom-color") &&
      ['input[type="text"]', 'input[type="password"]'].every((kind) => {
        const gen = `.fg ${kind}:hover:not(:focus, :disabled)`;
        return all.some((r) => r.selectors.includes(gen)) && cmpSpecificity(selectorSpecificity(KWH), selectorSpecificity(gen)) > 0;
      }),
      `options.css: the key-wrap unit hover rule \`${KWH}\` is missing, no longer restates the hover fill and all four sides (--opt-field-border-hover, no separate bottom side), or no longer out-ranks the generated hover`);
    // A hover rule whose key-wrap (or an ancestor of it) carries
    // :not(:focus-within) cannot match while the unit holds focus, so it
    // cannot beat the frame; every other hover rule must lose to it.
    const exclusiveOfFocusWithin = (sel) => {
      const parts = sel.split(/\s+|\s*>\s*/).filter(Boolean);
      const kw = parts.findIndex((p) => /\.key-wrap\b/.test(p));
      return kw >= 0 && parts.slice(0, kw + 1).some((p) => p.includes(":not(:focus-within)"));
    };
    check(exclusiveOfFocusWithin(KWH) && !exclusiveOfFocusWithin('.fg .key-wrap:hover :is(input[type="text"]):not(:focus-within)') &&
      !exclusiveOfFocusWithin(".fg input:hover:not(:focus)"),
      "ui-contract-tests.mjs: the focus-within exclusivity predicate no longer discriminates (it must only credit :not(:focus-within) on the key-wrap or an ancestor, never on the input)");
    const PAINT_RE = /^(?:background(?:-color)?|border(?:-(?:top|right|bottom|left))?(?:-color)?)$/;
    const reachesKeyWrapInput = (sel) => /:hover/.test(sel) && subjectAlternatives(subjectOf(sel)).some((compound) => {
      const c = classifyCompound(compound);
      return !c.pseudoElement && c.tag === "input" && (c.type === null || c.type === "text" || c.type === "password");
    });
    const hovers = all.filter((r) => !inForcedColors(r) && r.selectors.some(reachesKeyWrapInput) &&
      parseDeclarations(r.body).some((d) => PAINT_RE.test(d.property)));
    check(hovers.length >= 2,
      "ui-contract-tests.mjs: found fewer than 2 hover rules painting a key-wrap input (the generated .fg input hover + the key-wrap unit hover) -- the focus-within precedence check would be vacuous");
    const fwSpec = selectorSpecificity(FW);
    const winners = fw.length !== 1 ? [] : hovers.filter((r) => r.selectors.filter(reachesKeyWrapInput).filter((sel) => !exclusiveOfFocusWithin(sel))
      .some((sel) => cmpSpecificity(fwSpec, selectorSpecificity(sel)) <= 0));
    check(winners.length === 0,
      "options.css: a hover rule is not strictly out-ranked by the key-wrap focus frame (eye focused + pointer over the input would show hover paint, or win only on source order -- spec 2026-09-30 §2.1): " + winners.map((r) => `${r.selectorText} (line ${r.lineNum})`).join(" | "));
  }
  // Stage 4 shape scan (spec 2026-09-30-ui-fields-stage4-design §2.1 / §5.1;
  // COMPONENTS.md §6.1): no hand rule draws a value box apart from its one
  // frame colour and one radius. Every value box by the selector model above
  // (.fg text / password / number / textarea / select, the listbox button,
  // the tab picker, the key-wrap inputs, the theme-name popover input, their
  // options.html ids): no bottom-side border property (physical or logical;
  // shorthand, colour, width or style), no value that names an
  // --opt-field-edge* token (border, border-block, border-color lists,
  // box-shadow...), no multi-value border-color / border-block-color whose
  // bottom differs from its top, no multi-value border-radius and no
  // per-corner radius longhand (physical or logical). This is the class form
  // of the deleted B+ shape half (and of its predecessor, the native-select
  // fill-only check, which only covered selects).
  // valueBoxShapeOffenders is module level since stage 4 Task 6 (popup runs
  // it with its own predicate); options passes the B+ selector model.
  const optShapeOffenders = (css) => valueBoxShapeOffenders(css, isValueBoxSelector);
  const shapeBad = optShapeOffenders(hand);
  check(shapeBad.length === 0,
    "options.css: a hand-written value-box rule draws a bottom edge or splits the radius (stage 4: one frame colour on all four sides, one md radius on all four corners): " + shapeBad.join(" | "));
  const SHAPE_CASES = [
    // the retired B+ shape half, each piece on its own
    ['.fg :is(input[type="text"], input[type="password"], input[type="number"], textarea) { border-bottom-color: var(--opt-field-edge); }', true],
    ['.fg :is(input[type="text"], textarea):hover:not(:focus) { border-bottom-color: var(--opt-field-edge-hover); }', true],
    ['.fg :is(input[type="text"], textarea):focus { border-bottom-color: var(--opt-field-border-focus); }', true],
    ['.fg :is(input[type="text"], textarea) { border-radius: var(--opt-radius-md) var(--opt-radius-md) var(--opt-radius-sm) var(--opt-radius-sm); }', true],
    [".listbox-btn { border-bottom-color: var(--opt-field-edge); }", true],
    [".listbox-btn { border-radius: var(--opt-radius-md) var(--opt-radius-md) var(--opt-radius-sm) var(--opt-radius-sm); }", true],
    ['.fg .key-wrap:hover:not(:focus-within) :is(input[type="text"], input[type="password"]) { border-bottom-color: var(--opt-field-edge-hover); }', true],
    ['.fg input[type="text"] { border-bottom-left-radius: 0; }', true],
    [".fg textarea { border-end-end-radius: var(--opt-radius-sm); }", true],
    ["#dict-anki-deck { border-block-end-color: var(--opt-field-border-focus); }", true],
    ['.fg input[type="number"] { border-radius: var(--opt-radius-md) / var(--opt-radius-sm); }', true],
    // the former native-select fill-only cases, now over every value box
    [".fg select { border-bottom: 1px solid var(--opt-field-edge); }", true],
    [".mobile-tab-picker select:hover:not(:focus) { border-color: var(--opt-field-edge-hover); }", true],
    ['.fg :is(input[type="text"], select) { border-block-end-color: var(--opt-field-edge); }', true],
    [".fg select { border-block: 1px solid var(--opt-field-edge); }", true],
    [".fg select { border-color: var(--opt-field-border) var(--opt-field-border) var(--opt-field-edge); }", true],
    [".fg select { border-color: var(--opt-field-border) var(--opt-field-border) var(--opt-field-border-focus); }", true],
    [".fg select { border-block-color: var(--opt-field-border) var(--opt-field-border-focus); }", true],
    ["#mobile-tab-select { box-shadow: inset 0 -1px 0 var(--opt-field-edge); }", true],
    [".fg select { border-bottom-width: 2px; }", true],
    // must stay clean
    [".fg select { background-color: var(--opt-field-bg); border: 1px solid var(--opt-field-border); }", false],
    [".fg select { border-color: var(--opt-field-border-hover); }", false],
    [".fg select::picker(select) { border-bottom: 1px solid var(--opt-border); }", false],
    [".listbox-btn { border-radius: var(--opt-radius-md); }", false],
    ['.theme-name-popover input[type="text"] { border-radius: var(--opt-radius-sm); }', false],
    [".listbox-pop { border-radius: var(--opt-radius-lg) var(--opt-radius-lg) 0 0; }", false],
    ['.fg input[type="checkbox"] { border-bottom-color: var(--opt-accent); }', false],
    [".key-toggle:hover { border-radius: var(--opt-radius-sm); }", false],
    [".fg textarea { border-color: var(--opt-field-border); border-width: 1px 1px 1px 1px; }", false],
  ];
  const shapeMisjudged = SHAPE_CASES.filter(([css, want]) => (optShapeOffenders(css).length > 0) !== want);
  check(shapeMisjudged.length === 0,
    "ui-contract-tests.mjs: the value-box shape scan no longer discriminates -- misjudged: " + shapeMisjudged.map(([css, want]) => `${want ? "missed" : "false hit"}: ${css}`).join(" | "));
}

// ---- B+ follow-up (re-review M1): the key-wrap eye's hover chip must stay
// visible against the fill its field ACTUALLY paints under it, in both states
// the eye can be hovered in -- the unit hovered but unfocused (the field wears
// the unit-hover fill) and the unit holding focus (the focus frame wins, the
// field wears the focus fill). Mixing over the hover fill in both states left
// the chip at 1.113:1 (gruvbox-dark) / 1.094:1 (catppuccin-mocha) against the
// focus fill in the recessed wells, whose hover fill is darker than rest.
// The floor is FILL_SEPARATE_MIN (1.10), the project's "is this fill a plane
// of its own at all" separation floor (COMPONENTS.md §9 law 2), imported from
// the deriver rather than restated: the chip IS a fill on a fill. It is not a
// stricter number because the chip is deliberately faint -- a heavier eye
// fill was rejected on sight (options.css, the 10% ghost FILL of round 5) and
// 8% over the correct per-state base already clears 1.10 on all 15 blocks.
// Lives here, not in theme-ui-derive-tests.mjs: the gate is about what the
// HAND-WRITTEN rules do with the generated values (which rule paints the chip
// in which state, which fill the input paints then, the mix percentage), so it
// reads the chip rules, the key-wrap input rules and all 15 generated options
// blocks from the shipped CSS; the deriver never sees the chip.
// color-mix(in srgb, A p%, B) is a per-channel linear mix in sRGB space; the
// browser keeps it as float colour(srgb ...) and quantises to 8 bits at paint,
// so each channel is Math.round(A*p + B*(1-p)) on the 0-255 scale.
{
  const KEY_CHIP_MIN = FILL_SEPARATE_MIN;
  const cssNoComments = optionsCss.replace(/\/\*[\s\S]*?\*\//g, "");
  const hand = stripGeneratedRegions(optionsCss).replace(/\/\*[\s\S]*?\*\//g, "");
  const handRules = parseStyleRules(hand).filter((r) => !inForcedColors(r));
  const isChipSelector = (sel) => /:hover/.test(sel) && subjectAlternatives(subjectOf(sel)).some((compound) => {
    const c = classifyCompound(compound);
    return !c.pseudoElement && c.classes.includes("key-toggle");
  });
  const BG_RE = /^background(?:-color)?$/;
  // Chip side, as a category: every hand rule that paints a background on a
  // hovered eye is one of the two modelled below -- a third one would repaint
  // the chip in a state this block does not compute.
  const chipPainters = handRules.filter((r) => r.selectors.some(isChipSelector) && parseDeclarations(r.body).some((d) => BG_RE.test(d.property)));
  const CHIP_HOVER = ".key-toggle:hover";
  const CHIP_FOCUS = ".key-wrap:focus-within .key-toggle:hover";
  const painterSelectors = chipPainters.flatMap((r) => r.selectors.filter(isChipSelector));
  check(painterSelectors.length === 2 && painterSelectors.includes(CHIP_HOVER) && painterSelectors.includes(CHIP_FOCUS),
    `options.css: the eye's hover chip is painted by exactly \`${CHIP_HOVER}\` (unit hovered, not focused) and \`${CHIP_FOCUS}\` (unit focused) -- found ${JSON.stringify(painterSelectors)}`);
  // Specificity of the painters actually FOUND (not of the two constants
  // above, which could never disagree with themselves): every focus-within
  // painter must out-rank every other one, or the focused unit keeps the
  // hover-fill chip whatever the source order.
  const focusPainters = painterSelectors.filter((s) => /:focus-within/.test(s));
  const plainPainters = painterSelectors.filter((s) => !/:focus-within/.test(s));
  const underRanked = focusPainters.flatMap((f) => plainPainters
    .filter((h) => cmpSpecificity(selectorSpecificity(f), selectorSpecificity(h)) <= 0)
    .map((h) => `${f} (${selectorSpecificity(f).join(",")}) vs ${h} (${selectorSpecificity(h).join(",")})`));
  check(focusPainters.length > 0 && plainPainters.length > 0 && underRanked.length === 0,
    `options.css: the focused-unit eye chip must out-rank the plain hover chip -- ${focusPainters.length && plainPainters.length ? "not out-ranked: " + underRanked.join(" | ") : `found focus-within painters ${JSON.stringify(focusPainters)}, plain ${JSON.stringify(plainPainters)}`}`);
  const bgOf = (selector) => {
    const m = declarationValueMap(hand, selector);
    return (m.get("background") ?? m.get("background-color") ?? "").trim();
  };
  const KWH = '.fg .key-wrap:hover:not(:focus-within) :is(input[type="text"], input[type="password"]):not(:disabled)';
  const FW = '.fg .key-wrap:focus-within :is(input[type="text"], input[type="password"]):not(:disabled)';
  // Fill side, as a category too (round-2 gates/F1): the chip is only
  // computed against the fill the gate READS, so every rule that could paint
  // the key-wrap's text/password input must either BE one of the two read
  // below, or provably lose to them. Reaches that input = a subject compound
  // (after :is() expansion, no pseudo-element) that is an <input> typed
  // text/password or untyped, a key-wrap input id (options.html's, or one
  // options.js builds at run time -- see below), or a tagless, class-less
  // compound under a .key-wrap ancestor. Then:
  //   - one that names .key-wrap or a key-wrap id must be KWH or FW itself
  //     (a third, e.g. a later password-only override at the same (0,4,1),
  //     would silently repaint what the chip sits on);
  //   - a generic input rule must be strictly out-ranked by FW (0,5,1), the
  //     lower of the two (KWH is (0,6,1)), and not !important -- then it can
  //     never win while the unit is hovered or focused, whatever its source
  //     order. The typed generated hover is (0,4,1) (stage 4).
  // Runs over the whole file (generated fills included), so a composer that
  // starts emitting a stronger input fill is caught the same way.
  const STATIC_KEY_WRAP_IDS = new Set(
    parseHtmlDoc(optionsHtml).byTag("span")
      .filter((sp) => sp.attrs.class === "key-wrap" && sp.children[0]?.tag === "input" && sp.children[0].id)
      .map((sp) => sp.children[0].id),
  );
  check(STATIC_KEY_WRAP_IDS.size >= 19 && STATIC_KEY_WRAP_IDS.has("opt-pinboard-token") && STATIC_KEY_WRAP_IDS.has("dict-anki-key"),
    `ui-contract-tests.mjs: the options.html key-wrap input harvest drifted -- got ${STATIC_KEY_WRAP_IDS.size} ids`);
  // The key-wraps options.js builds at run time (round 3, K): the Send-to
  // cards' secret fields (notion-token, github-token, webhook-url,
  // webhook-token today) are not in options.html, so an id-only fill rule on
  // one of them used to pass. Harvested by RUNNING the builder,
  // renderExportTargets(), over the export-targets.js registry on a minimal
  // DOM stub and reading the ids of the inputs it put inside a .key-wrap: the
  // builder decides which settings get a key-wrap and how their ids are
  // formed, so neither is restated here. Fail-closed: a builder this stub can
  // no longer run (renamed, moved, a new DOM call) stops the test instead of
  // silently harvesting nothing.
  const RUNTIME_KEY_WRAP_IDS = (() => {
    const renderTargetsNode = jsDeclNode(optionsJs, "renderExportTargets");
    if (!renderTargetsNode) {
      check(false, "ui-contract-tests.mjs: cannot find unique `function renderExportTargets(exportTargets)` in options.js to harvest the runtime key-wrap ids from");
      return new Set();
    }
    class StubEl {
      constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.dataset = {}; this.className = ""; this.id = ""; this.attrs = {}; }
      get classList() { return { add: (...c) => { this.className = [this.className, ...c].join(" ").trim(); } }; }
      appendChild(c) { this.children.push(c); return c; }
      append(...cs) { for (const c of cs) this.children.push(c); }
      setAttribute(k, v) { this.attrs[k] = String(v); }
      removeAttribute(k) { delete this.attrs[k]; }
      addEventListener() {}
      querySelector() { return null; }
      querySelectorAll() { return []; }
      set innerHTML(v) { this.children = []; this.innerHTMLSet = !!v; }
    }
    const host = new StubEl("div");
    try {
      const targetIds = runInNewContext(`${read("export-targets.js")}\n${optionsJs.slice(renderTargetsNode.range[0], renderTargetsNode.range[1])}\nrenderExportTargets({}); pbpExportTargetIds();`, {
        document: { createElement: (tag) => new StubEl(tag) }, window: {},
        $id: (id) => (id === "export-targets" ? host : null), t: (key) => key, deobfuscateKey: (v) => v,
        pbpAccRestore() {}, setupSecretToggles() {}, bindAutoSave() {},
        PBP_ICONS: { help: "<svg></svg>" }, pbpRefreshContextHelpScriptFamilies() {},
      });
      // U8: a target with onboarding copy answers it in a ? on its enable
      // switch -- choice host, details inside the label between copy and
      // track, filled help icon, the copy as the answer -- and no second
      // disclosure form survives anywhere in the card.
      const find = (node, pred, out = []) => { for (const c of node.children || []) { if (pred(c)) out.push(c); find(c, pred, out); } return out; };
      const hasClass = (n, c) => typeof n.className === "string" && n.className.split(/\s+/).includes(c);
      const reg = runInNewContext(`${read("export-targets.js")}\nPBP_EXPORT_TARGETS`, {});
      targetIds.forEach((id, i) => {
        const card = host.children[i];
        const onboarding = (reg.find?.((r) => r.id === id) || reg[id] || {}).onboarding;
        const helps = find(card, (n) => n.tagName === "DETAILS" && hasClass(n, "context-help"));
        check(!find(card, (n) => hasClass(n, "et-onboarding")).length, `options.js: Send-to ${id} still renders an .et-onboarding disclosure`);
        if (!onboarding) { check(helps.length === 0, `options.js: Send-to ${id} has no onboarding copy but renders a ?`); return; }
        const label = find(card, (n) => n.tagName === "LABEL" && hasClass(n, "switch"))[0];
        const row = find(card, (n) => (n.children || []).includes(label))[0];
        const kids = label ? label.children.map((n) => n.tagName + "." + n.className) : [];
        check(helps.length === 1 && label && label.children[2] === helps[0] &&
          hasClass(label.children[1], "switch-text") && hasClass(label.children[3], "switch-track") &&
          row && hasClass(row, "context-help-host") && row.dataset.helpRole === "choice",
          `options.js: Send-to ${id}'s setup copy must be one choice ? inside its enable label between copy and track -- got ${JSON.stringify(kids)}`);
        const sum = helps[0]?.children[0]; const body = helps[0]?.children[1];
        check(sum?.tagName === "SUMMARY" && hasClass(sum, "context-help-toggle") && sum.children[0]?.innerHTMLSet &&
          body?.tagName === "P" && hasClass(body, "context-help-body") && body.textContent === onboarding,
          `options.js: Send-to ${id}'s ? must be summary.context-help-toggle with a filled help icon and the ${onboarding} answer`);
      });
      check(host.children.length === targetIds.length && host.children.every((det, i) =>
        det.tagName === "DETAILS" && det.className.split(/\s+/).includes("disclosure") &&
        det.className.split(/\s+/).includes("disclosure-subsection") && det.dataset.accKey === "et-" + targetIds[i] &&
        det.children[0]?.tagName === "SUMMARY"),
      "options.js: Send-to destinations must be keyed native disclosures with subsection headings");
    } catch (e) {
      check(false, `ui-contract-tests.mjs: running options.js renderExportTargets() on the DOM stub failed (${e.message}) -- extend the stub rather than dropping the runtime key-wrap harvest`);
      return new Set();
    }
    const ids = new Set();
    const walk = (node) => {
      const isWrap = node.className.split(/\s+/).includes("key-wrap");
      for (const child of node.children) {
        if (isWrap && child.tagName === "INPUT" && child.id) ids.add(child.id);
        walk(child);
      }
    };
    walk(host);
    return ids;
  })();
  // Drift pin: the harvest must return exactly the key-wraps the builder
  // makes today, one per secret setting in the registry (Notion and GitHub
  // tokens, the webhook's capability URL and token). A harvest that shrinks
  // -- a stub gap that loses a card, a builder change that stops wrapping a
  // secret -- would otherwise leave that field's id-only fill rules unchecked.
  const EXPECTED_RUNTIME_KEY_WRAP_IDS = ["github-token", "notion-token", "webhook-token", "webhook-url"];
  const runtimeKeyWrapIds = [...RUNTIME_KEY_WRAP_IDS].sort();
  check(JSON.stringify(runtimeKeyWrapIds) === JSON.stringify(EXPECTED_RUNTIME_KEY_WRAP_IDS),
    `ui-contract-tests.mjs: the runtime (renderExportTargets) key-wrap input harvest drifted -- got ${JSON.stringify(runtimeKeyWrapIds)}, expected ${JSON.stringify(EXPECTED_RUNTIME_KEY_WRAP_IDS)}. ` +
    "If export-targets.js's registry (or renderExportTargets() in options.js) legitimately changed which settings get a key-wrap, " +
    "set EXPECTED_RUNTIME_KEY_WRAP_IDS to the ids listed under `got`; otherwise fix the harvest's DOM stub so it reaches every card again.");
  const KEY_WRAP_INPUT_IDS = new Set([...STATIC_KEY_WRAP_IDS, ...RUNTIME_KEY_WRAP_IDS]);
  const reachesKeyWrapInput = (sel) => {
    const subject = subjectOf(sel);
    const underKeyWrap = /\.key-wrap(?![\w-])/.test(sel.slice(0, sel.length - subject.length));
    return subjectAlternatives(subject).some((compound) => {
      const c = classifyCompound(compound);
      if (c.pseudoElement) return false;
      if (c.ids.length) return c.ids.some((id) => KEY_WRAP_INPUT_IDS.has(id));
      if (c.tag === "input") return c.type === null || c.type === "text" || c.type === "password";
      return c.tag === null && c.classes.length === 0 && underKeyWrap;
    });
  };
  const FW_SPEC = selectorSpecificity(FW);
  const keyWrapFillOffenders = (css) => {
    const out = [];
    const modelled = new Set();
    for (const rule of parseStyleRules(css)) {
      if (inForcedColors(rule)) continue;
      const paints = parseDeclarations(rule.body).filter((d) => BG_RE.test(d.property));
      if (!paints.length) continue;
      for (const sel of rule.selectors.filter(reachesKeyWrapInput)) {
        if (sel === KWH || sel === FW) { modelled.add(sel); continue; }
        const named = /\.key-wrap(?![\w-])/.test(sel) || subjectAlternatives(subjectOf(sel)).some((c) => classifyCompound(c).ids.some((id) => KEY_WRAP_INPUT_IDS.has(id)));
        const decl = paints.map((d) => `${d.property}: ${d.value}${d.important ? " !important" : ""}`).join("; ");
        if (named) out.push(`${sel} { ${decl} } -- paints the key-wrap input's fill outside the two rules the eye-chip gate reads`);
        else if (paints.some((d) => d.important) || cmpSpecificity(selectorSpecificity(sel), FW_SPEC) >= 0) {
          out.push(`${sel} (${selectorSpecificity(sel).join(",")}) { ${decl} } -- can out-rank the key-wrap fill rules (${FW_SPEC.join(",")}), so the chip may sit on a fill the gate never reads`);
        }
      }
    }
    for (const sel of [KWH, FW]) if (!modelled.has(sel)) out.push(`${sel} -- missing: the eye-chip gate reads the field fill from it`);
    return out;
  };
  const shippedFill = keyWrapFillOffenders(cssNoComments);
  check(shippedFill.length === 0, "options.css: the key-wrap input's hover/focus fill is painted by a rule the eye-chip gate does not read: " + shippedFill.join(" | "));
  // Discrimination: [rule appended to the shipped CSS, must be caught].
  const FILL_CASES = [
    // round-2 gates/F1's counterexample: same specificity as FW ((0,5,1)
    // since stage 4), later in source.
    ['.fg .key-wrap:focus-within input[type="password"]:not(:disabled) { background-color: var(--opt-field-bg-hover); }', true],
    ["#opt-pinboard-token:focus { background-color: var(--opt-field-bg); }", true],
    [".key-wrap:hover input { background: var(--opt-field-bg); }", true],
    [".key-wrap:focus-within :not(.key-toggle) { background: var(--opt-field-bg); }", true],
    ['html[data-theme] .fg input[type="password"]:focus:not(:disabled) { background-color: var(--opt-field-bg); }', true],
    ['.fg input[type="password"]:focus { background-color: var(--opt-field-bg) !important; }', true],
    // round-3 K: id-only rules on key-wraps options.js builds at run time
    // (Send-to secrets), which the options.html harvest alone never saw.
    ["#notion-token:focus { background-color: var(--opt-field-bg-hover); }", true],
    ["#webhook-url:hover { background: var(--opt-field-bg); }", true],
    // must stay clean
    ['.fg input[type="text"]:focus { background-color: var(--opt-field-bg-focus); }', false],
    // stage 4: the typed generated hover (0,4,1) stays under FW (0,5,1)
    ['.fg input[type="password"]:hover:not(:focus, :disabled) { background-color: var(--opt-field-bg-hover); }', false],
    ['html[data-theme] .fg input[type="password"]:focus { background-color: var(--opt-field-bg); }', false],
    [".key-wrap:focus-within .key-toggle:hover { background: color-mix(in srgb, var(--opt-field-fg) 8%, var(--opt-field-bg-focus)); }", false],
    [".fg .key-wrap input { padding-right: 32px; }", false],
    // a builder-made Send-to field OUTSIDE a key-wrap: the runtime harvest
    // reads the key-wrap, not every input the builder makes
    ["#notion-parent:focus { background-color: var(--opt-field-bg-hover); }", false],
    ['.options-search input[type="search"]:hover { background: var(--opt-input-bg); }', false],
    ['.fg input[type="checkbox"]:focus { background: var(--opt-accent); }', false],
    ["@media (forced-colors: active) { .fg .key-wrap:focus-within input { background: Canvas; } }", false],
  ];
  // Judged by what the synthetic rule ADDS, so a shipped offender reported
  // above does not also turn every clean case into a false hit.
  const fillMisjudged = FILL_CASES.filter(([css, want]) =>
    keyWrapFillOffenders(`${cssNoComments}\n${css}`).some((o) => !shippedFill.includes(o)) !== want);
  check(fillMisjudged.length === 0,
    "ui-contract-tests.mjs: the eye-chip fill category no longer discriminates -- misjudged: " + fillMisjudged.map(([css, want]) => `${want ? "missed" : "false hit"}: ${css}`).join(" | "));
  // A missing focus chip falls back (cascade) to the plain hover chip -- the
  // exact M1 shape; the base check below catches its removal. The chip as
  // painted (its own mix base), against the fill the field really paints
  // beneath it in this state, on all 15 generated options blocks (14
  // html[data-theme] + the default :root, which inherits every role it does
  // not re-declare from the hand :root) -- the shared chipOverFillAcrossBlocks.
  // Stage 4 (spec 2026-09-30 §2.2, F10): a small button's hover fill inside a
  // value box is the field's own text ink, --opt-field-fg, at 8% over the fill
  // it sits on (popup's eye and library's steppers follow).
  const eyeChip = chipOverFillAcrossBlocks(optionsCss, "opt", [
    { name: "unit hovered", chip: bgOf(CHIP_HOVER), fill: bgOf(KWH), pct: 0.08 },
    { name: "unit focused", chip: bgOf(CHIP_FOCUS) || bgOf(CHIP_HOVER), fill: bgOf(FW), pct: 0.08 },
  ], { file: "options.css", what: "the eye's hover chip" });
  for (const failure of eyeChip.failures) check(false, failure);
  check(eyeChip.measured === (POPUP_THEME_MAP.length + 1) * 2, `ui-contract-tests.mjs: the eye chip gate measured ${eyeChip.measured} (block, state) pairs, expected two per interface palette`);
  if (process.env.PBP_KEY_CHIP_MIN === "1") console.log(`[ui-contract] eye chip: lowest ${eyeChip.lowest.r.toFixed(3)}:1 (${eyeChip.lowest.where}) over ${eyeChip.measured} (block, state) pairs; floor ${KEY_CHIP_MIN}`);
  gateDump(`[gate] chip options measured=${eyeChip.measured} lowest=${eyeChip.lowest.r.toFixed(3)} (${eyeChip.lowest.where}) ratios=${ratioHash(eyeChip.ratios)}`);
}

// ---- Retired field roles (stage 4 spec docs/superpowers/specs/2026-09-30-
// ui-fields-stage4-design.md §1.4 item 2, §2.4): the B+ bottom edge is gone.
// field-edge / field-edge-hover must not come back through any door -- the
// deriver's role registries, a composer map on any surface, a pilot's ui.*
// block (validate-contracts stopped blocking the two names the moment they
// left UI_DERIVED_OUTPUT_ROLES, so a pilot writing one would ship an orphan
// custom property), or any declaration in the three surface stylesheets --
// and FIELD_EDGE_HOVER_FG_MIX must not be re-exported. Declarations are read
// through the CSS parser, so a comment that mentions the old names (or a
// history note) is not a hit, and a consumer anywhere -- generated region,
// hand-written region, @media / @supports -- is.
{
  const RETIRED_FIELD_ROLES = ["field-edge", "field-edge-hover"];
  const RETIRED_TOKEN_RE = /--[a-z]+-field-edge/;
  const retiredDecls = (css) => parseStyleRules(css).flatMap((rule) =>
    parseDeclarations(rule.body)
      .filter((d) => RETIRED_TOKEN_RE.test(d.property) || RETIRED_TOKEN_RE.test(d.value))
      .map((d) => `${rule.selectorText} { ${d.property}: ${d.value} }`));
  // The scan must be able to fail (negative controls): a consumer, a
  // definition and an @media-nested use are all caught; a comment is not.
  check(retiredDecls(".fg textarea { border-bottom-color: var(--opt-field-edge); }").length === 1 &&
    retiredDecls(':root { --lib-field-edge-hover: #000000; }').length === 1 &&
    retiredDecls("@media (min-width: 1px) { .listbox-btn:hover { border-bottom-color: var(--pp-field-edge-hover); } }").length === 1 &&
    retiredDecls("/* --opt-field-edge retired */ .x { color: var(--opt-field-fg); }").length === 0,
    "ui-contract-tests.mjs: the retired field-edge scan no longer tells a consumer / definition from a comment");
  for (const [file, css] of [["popup.css", popupCss], ["options.css", optionsCss], ["library.css", libraryCss]]) {
    const hits = retiredDecls(css);
    check(hits.length === 0, `${file}: declares or consumes a retired field-edge token (the B+ bottom edge is gone, spec 2026-09-30 §2.2): ${hits.join(" | ")}`);
  }
  for (const r of RETIRED_FIELD_ROLES) {
    check(!FIELD_ROLES.includes(r), `_ui-derive.mjs FIELD_ROLES lists the retired role ${r}`);
    for (const [surface, roles] of Object.entries(UI_DERIVED_OUTPUT_ROLES)) {
      check(!roles.includes(r), `_ui-derive.mjs UI_DERIVED_OUTPUT_ROLES.${surface} lists the retired role ${r}`);
    }
  }
  check(!("FIELD_EDGE_HOVER_FG_MIX" in uiDerive), "_ui-derive.mjs exports FIELD_EDGE_HOVER_FG_MIX again (retired with the bottom edge)");
  let composed = 0;
  for (const entry of POPUP_THEME_MAP) {
    const tk = JSON.parse(read(`docs/theme-surface/pilots/${entry.pilot}.tokens.json`));
    const maps = {
      options: composeOptionsThemeMap(tk, entry.mode, entry.useDarkMode).map,
      popup: composePopupThemeMap(tk, entry.mode, entry.useDarkMode),
      library: composeLibraryThemeMap(tk, entry.mode, entry.useDarkMode).map,
    };
    for (const [surface, map] of Object.entries(maps)) {
      composed++;
      const stale = Object.keys(map).filter((k) => RETIRED_FIELD_ROLES.includes(k));
      check(stale.length === 0, `${surface} composer map for ${entry.id} carries retired role(s) ${stale.join(", ")}`);
    }
  }
  check(composed === POPUP_THEME_MAP.length * 3, `ui-contract-tests.mjs: the retired-role composer walk visited ${composed} (surface, theme) maps, expected three per registered theme`);
  const pilotDir = resolve(root, "docs/theme-surface/pilots");
  const pilotFiles = readdirSync(pilotDir).filter((f) => f.endsWith(".tokens.json"));
  check(pilotFiles.length >= 13, `ui-contract-tests.mjs: found only ${pilotFiles.length} pilot files under docs/theme-surface/pilots`);
  for (const file of pilotFiles) {
    const pilot = JSON.parse(readFileSync(resolve(pilotDir, file), "utf8"));
    for (const [surface, modes] of Object.entries(pilot.ui ?? {})) {
      for (const [mode, roles] of Object.entries(modes ?? {})) {
        if (!roles || typeof roles !== "object") continue;
        for (const role of Object.keys(roles)) {
          check(!RETIRED_FIELD_ROLES.includes(role), `${file}: ui.${surface}.${mode}.${role} sets a retired field role (it would ship as an orphan custom property)`);
        }
      }
    }
  }
}

// ---- Stage 4 Task 4 (spec docs/superpowers/specs/2026-09-30-ui-fields-
// stage4-design.md §2.1 / §2.2 / §6 item 10), options scope: the value boxes'
// state exclusions, their chevron and their forced-colours focus. Read through
// the CSS parser over the whole options.css (comments blanked, line numbers
// kept), so a comment is not a hit and a generated rule counts like a hand one.
{
  const css = optionsCss.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ""));
  const forced = inForcedColors;
  // The top-level :not(...) arguments of one compound, e.g.
  // `input[type="text"]:hover:not(:focus, :disabled)` -> [":focus", ":disabled"].
  const notArgs = (compound) => {
    const out = [];
    for (let i = 0; i < compound.length; i += 1) {
      if (compound[i] === "[") { i = closeOfBracket(compound, i); continue; }
      if (compound.startsWith(":not(", i)) {
        const close = closeOfBracket(compound, i + 4);
        out.push(...splitSelectorList(compound.slice(i + 5, close)));
        i = close;
      } else if (compound[i] === "(") i = closeOfBracket(compound, i);
    }
    return out;
  };
  // Compounds of a complex selector, subject last (combinators split them).
  const compoundsOf = (sel) => {
    const parts = [];
    let cur = "";
    for (let i = 0; i < sel.length; i += 1) {
      const ch = sel[i];
      if (ch === "(" || ch === "[") { const close = closeOfBracket(sel, i); cur += sel.slice(i, close + 1); i = close; continue; }
      if (ch === " " || ch === ">" || ch === "+" || ch === "~") { if (cur.trim()) parts.push(cur.trim()); cur = ""; continue; }
      cur += ch;
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
  };
  // The focus trigger of a value box (spec §2.1 table): :focus-visible for
  // the listbox button, the narrow-screen tab picker and the sidebar search
  // box; :focus for the .fg text / secret / number / textarea / select.
  const triggerOf = (sel) => {
    const subject = subjectOf(sel);
    const prefix = sel.slice(0, sel.length - subject.length);
    const visible = subjectAlternatives(subject).some((compound) => {
      const c = classifyCompound(compound);
      // a listbox button by id: listbox.js names it `<select id>-btn`
      const listboxId = c.ids.some((id) => id.endsWith("-btn") && OPTIONS_VALUE_BOX_IDS.selectIds.has(id.slice(0, -4)));
      return c.classes.includes("listbox-btn") || listboxId || (c.tag === "input" && c.type === "search") ||
        c.ids.includes("options-search-input") || c.ids.includes("mobile-tab-select") ||
        (c.tag === "select" && /\.mobile-tab-picker(?![\w-])/.test(prefix));
    });
    return visible ? ":focus-visible" : ":focus";
  };

  // (1) Hover exclusions (spec §2.1): every hover rule that paints a value
  // box's fill or frame excludes the box's own focus trigger and :disabled
  // -- on the box itself, or, for a fused unit hovered on its shell (the
  // key-wrap), :focus-within on the shell and :disabled on the input.
  const PAINT_RE = /^(?:background(?:-color)?|border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?)$/;
  const hoverExclusionOffenders = (text) => {
    const out = [];
    for (const r of parseStyleRules(text)) {
      if (forced(r) || !parseDeclarations(r.body).some((d) => PAINT_RE.test(d.property))) continue;
      for (const sel of r.selectors.filter((x) => /:hover\b/.test(x) && isValueBoxSelector(x))) {
        const parts = compoundsOf(sel);
        const subject = parts[parts.length - 1];
        const own = notArgs(subject);
        if (/:hover\b/.test(subject)) {
          const want = [triggerOf(sel), ":disabled"];
          if (!want.every((w) => own.includes(w))) out.push(`${sel} -- a value box's hover must exclude ${want.join(" and ")} (spec §2.1)`);
        } else {
          const shell = parts.slice(0, -1).find((p) => /:hover\b/.test(p)) || "";
          if (!notArgs(shell).includes(":focus-within") || !own.includes(":disabled")) {
            out.push(`${sel} -- a fused unit's shell hover must exclude the shell's :focus-within and the input's :disabled (spec §2.1)`);
          }
        }
      }
    }
    return out;
  };
  const hoverBad = hoverExclusionOffenders(css);
  check(hoverBad.length === 0, "options.css: " + hoverBad.join(" | "));
  const HOVER_CASES = [
    ['.fg input[type="text"]:hover:not(:focus) { background-color: var(--opt-field-bg-hover); }', true],
    [".listbox-btn:hover:not(:focus, :disabled) { border-color: var(--opt-field-border-hover); }", true],
    [".mobile-tab-picker select:hover { background-color: var(--opt-field-bg-hover); }", true],
    ['.fg .key-wrap:hover :is(input[type="password"]):not(:disabled) { background-color: var(--opt-field-bg-hover); }', true],
    ['.fg .key-wrap:hover:not(:focus-within) :is(input[type="password"]) { border-color: var(--opt-field-border-hover); }', true],
    ["#dict-anki-deck:hover { background-color: var(--opt-field-bg-hover); }", true],
    ["#opt-lang-btn:hover:not(:focus, :disabled) { background: var(--opt-field-bg-hover); }", true],
    // fix round 1: `forced-colors: none` is the NORMAL rendering, not a
    // system-colour exemption; an untyped input is a value box too
    ["@media (forced-colors: none) { .listbox-btn:hover { background: var(--opt-field-bg-hover); } }", true],
    [".fg input:hover:not(:disabled) { background-color: var(--opt-field-bg-hover); }", true],
    // must stay clean
    [".fg textarea:hover:not(:focus):not(:disabled) { background-color: var(--opt-field-bg-hover); }", false],
    [".listbox-btn:hover:not(:focus-visible, :disabled) { background: var(--opt-field-bg-hover); }", false],
    ["#opt-lang-btn:hover:not(:focus-visible, :disabled) { background: var(--opt-field-bg-hover); }", false],
    ['.fg input[type="text"]:hover { color: var(--opt-field-fg); }', false],
    [".key-toggle:hover { background: color-mix(in srgb, var(--opt-field-fg) 8%, var(--opt-field-bg-hover)); }", false],
    ["@media (forced-colors: active) { .listbox-btn:hover { border-color: Highlight; } }", false],
  ];
  const hoverMisjudged = HOVER_CASES.filter(([text, want]) => (hoverExclusionOffenders(text).length > 0) !== want);
  check(hoverMisjudged.length === 0,
    "ui-contract-tests.mjs: the value-box hover-exclusion scan no longer discriminates -- misjudged: " + hoverMisjudged.map(([text, want]) => `${want ? "missed" : "false hit"}: ${text}`).join(" | "));

  // (2) The chevron (spec §2.2): a value box never carries a colour literal
  // inside a url() -- the %23888 / %23aaa data URIs this replaced sailed past
  // countBareHex (no bare "#") and ignored every theme -- and each native
  // select's drawn chevron is the per-theme --opt-field-chevron.
  const urlColourOffenders = (text) => valueBoxUrlColourOffenders(text, isValueBoxSelector);
  const urlBad = urlColourOffenders(css);
  check(urlBad.length === 0,
    "options.css: a value box paints a url() carrying its own colour literal (%23<hex> / #<hex> / rgb() / hsl()) -- use the per-theme var(--opt-field-chevron) (spec 2026-09-30 §2.2): " + urlBad.join(" | "));
  const URL_CASES = [
    [".fg select { background-image: url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'><path d='M3 4.5 6 7.5 9 4.5' stroke='%23888'/></svg>\"); }", true],
    ["html[data-theme=\"nord-night\"] .mobile-tab-picker select { background-image: url(\"data:image/svg+xml,%3Csvg stroke='%23aaa'%3E%3C/svg%3E\"); }", true],
    [".listbox-btn { background: var(--opt-field-bg) url(\"data:image/svg+xml,%3Csvg stroke='#888'%3E%3C/svg%3E\") no-repeat; }", true],
    ["#mobile-tab-select { mask-image: url('data:image/svg+xml,<svg stroke=\"rgb(136, 136, 136)\"/>'); }", true],
    // must stay clean
    [".fg select { background-image: var(--opt-field-chevron); }", false],
    [".hint-warn::before { background-image: url(\"data:image/svg+xml,%3Csvg stroke='%23c0840a'%3E%3C/svg%3E\"); }", false],
    [".fg select::picker-icon { background-image: url(\"data:image/svg+xml,%3Csvg stroke='%23888'%3E%3C/svg%3E\"); }", false],
  ];
  const urlMisjudged = URL_CASES.filter(([text, want]) => (urlColourOffenders(text).length > 0) !== want);
  check(urlMisjudged.length === 0,
    "ui-contract-tests.mjs: the value-box url() colour scan no longer discriminates -- misjudged: " + urlMisjudged.map(([text, want]) => `${want ? "missed" : "false hit"}: ${text}`).join(" | "));
  const chevrons = parseStyleRules(css).filter((r) => !forced(r)).flatMap((r) => r.selectors.filter(isNativeSelectSelector)
    .flatMap((sel) => parseDeclarations(r.body).filter((d) => /^background(?:-image)?$/.test(d.property)).map((d) => ({ sel, value: d.value }))));
  const offChevron = chevrons.filter(({ value }) => value !== "var(--opt-field-chevron)");
  check(offChevron.length === 0 && ['.fg select', ".mobile-tab-picker select"].every((sel) => chevrons.some((c) => c.sel === sel)),
    "options.css: every native select's drawn chevron must be `background-image: var(--opt-field-chevron)` (.fg select and .mobile-tab-picker select at least; spec 2026-09-30 §3.1) -- found " + JSON.stringify(chevrons));

  // (3) Forced colours (spec §6 item 10): every value-box kind gets a
  // 1px solid Highlight outline on :focus-visible inside
  // @media (forced-colors: active) -- §7.3's scan above holds its shape --
  // and no outline-suppressing focus rule that applies under forced colours
  // out-ranks it for the same kind. Fix round 1 (review finding 1) widened
  // both halves to the value-box model used everywhere else in this file:
  //   - a subject is mapped to kinds the way isValueBoxCompound sees it: an
  //     options.html value-box id through its element / type (a `-btn` id is
  //     the listbox button), an untyped `input` to every input kind it can
  //     match there (the search box under .options-search, else the .fg
  //     text / password / number), a tag-, class- and id-less compound
  //     (`.fg :focus`) to every kind under its prefix;
  //   - coverage counts only `forced-colors: active` contexts, never
  //     `forced-colors: none`;
  //   - a suppressor is any rule that applies with forced colours on --
  //     outside every forced-colors context OR inside `forced-colors:
  //     active` itself, but not inside `forced-colors: none` -- and can apply
  //     while the box holds focus: a focus rule, and since Task 7 fix round 1
  //     also a hover or stateless one (suppressorExcludedBy);
  //   - "out-ranks" follows the cascade: an !important suppressor beats a
  //     normal outline outright; otherwise (both or neither important)
  //     strictly higher specificity, or equal and later in the file.
  const VALUE_BOX_ID_KINDS = (() => {
    const kinds = new Map();
    for (const el of parseHtmlDoc(optionsHtml).nodes) {
      if (el.tag !== "input" && el.tag !== "textarea" && el.tag !== "select") continue;
      const id = el.id;
      if (!id || !OPTIONS_VALUE_BOX_IDS.ids.has(id)) continue;
      if (el.tag === "textarea") kinds.set(id, "fg textarea");
      else if (el.tag === "select") {
        kinds.set(id, id === "mobile-tab-select" ? "picker select" : "fg select");
        if (OPTIONS_VALUE_BOX_IDS.ids.has(`${id}-btn`)) kinds.set(`${id}-btn`, "listbox-btn");
      } else {
        const type = (el.attrs.type || "text").toLowerCase();
        kinds.set(id, type === "search" ? "search" : `fg ${type}`);
      }
    }
    return kinds;
  })();
  check(VALUE_BOX_ID_KINDS.get("opt-pinboard-token") === "fg password" && VALUE_BOX_ID_KINDS.get("options-search-input") === "search" &&
    VALUE_BOX_ID_KINDS.get("mobile-tab-select") === "picker select" && VALUE_BOX_ID_KINDS.get("opt-custom-css") === "fg textarea" &&
    VALUE_BOX_ID_KINDS.get("opt-lang-btn") === "listbox-btn" && VALUE_BOX_ID_KINDS.size === OPTIONS_VALUE_BOX_IDS.ids.size,
    `ui-contract-tests.mjs: the options.html value-box id -> kind map drifted (${VALUE_BOX_ID_KINDS.size} kinds for ${OPTIONS_VALUE_BOX_IDS.ids.size} ids)`);
  const FORCED_KINDS = ["fg text", "fg password", "fg number", "fg select", "fg textarea", "picker select", "search", "listbox-btn"];
  const kindsOf = (sel) => {
    const subject = subjectOf(sel);
    const prefix = sel.slice(0, sel.length - subject.length);
    const underPicker = /\.mobile-tab-picker(?![\w-])/.test(prefix), underSearch = /\.options-search(?![\w-])/.test(prefix);
    return [...new Set(subjectAlternatives(subject).flatMap((compound) => {
      const c = classifyCompound(compound);
      if (c.pseudoElement) return [];
      const byId = c.ids.map((id) => VALUE_BOX_ID_KINDS.get(id)).filter(Boolean);
      if (byId.length) return byId;
      if (c.ids.length) return [];
      if (c.classes.includes("listbox-btn")) return ["listbox-btn"];
      if (c.tag === "select") return [underPicker ? "picker select" : "fg select"];
      if (c.tag === "textarea") return ["fg textarea"];
      if (c.tag === "input" && c.type === "search") return ["search"];
      if (c.tag === "input" && ["text", "password", "number"].includes(c.type)) return [`fg ${c.type}`];
      if (c.tag === "input" && c.type === null) return underSearch ? ["search"] : ["fg text", "fg password", "fg number"];
      if ((c.tag === null || c.tag === "*") && !c.classes.length && c.type === null) {
        return underPicker ? ["picker select"] : underSearch ? ["search"] : FORCED_KINDS;
      }
      return [];
    }))];
  };
  check(["#opt-pinboard-token:focus", "html[data-theme] .fg input:focus", ".options-search input:focus-visible", ".fg :focus", ".pick > input[type=\"radio\"]:focus"]
    .map((sel) => kindsOf(sel).join("+")).join(" | ") === "fg password | fg text+fg password+fg number | search | " + FORCED_KINDS.join("+") + " | ",
    "ui-contract-tests.mjs: kindsOf no longer maps ids / untyped inputs / wildcard subjects onto the value-box kinds they can match");
  // The shared forcedOutlineReport over value-box KINDS (kindsOf): an outline
  // counts on its :focus-visible selectors, and every kind must be reached by
  // one. Suppressors: see the helper (Task 7 fix round 1 widened them from
  // focus rules to every rule that can apply while the box holds focus).
  const forcedFocusReport = (text) => forcedOutlineReport(text, {
    targetsOf: kindsOf,
    outlineSelector: (sel) => /:focus-visible\b/.test(sel),
    requireOffset: false,
    required: FORCED_KINDS.map((k) => ({ label: k, target: k })),
  });
  const shipped = forcedFocusReport(css);
  check(shipped.missing.length === 0,
    `options.css: no forced-colors :focus-visible outline (1px solid Highlight) covers the value box kind(s) ${shipped.missing.join(", ")} -- spec 2026-09-30 §6 item 10`);
  check(shipped.outranked.length === 0,
    "options.css: an outline-suppressing rule that can apply while the box holds focus out-ranks the forced-colors value-box outline, so High Contrast shows no focus: " + shipped.outranked.join(" | "));
  const FORCED_CASES = [
    // appended to the shipped file: [rule, must be caught]
    ['html[data-theme] .fg input[type="text"]:focus { outline: none; }', true],
    [".mobile-tab-picker select:focus-visible { outline: none; }", true],
    ['.options-search input[type="search"]:focus-visible { outline-style: none; }', true],
    // fix round 1 (review finding 1): an id-addressed value box (options.html
    // names #opt-pinboard-token a password input); an untyped input, in .fg
    // and under .options-search; an !important suppressor below the
    // Highlight rule's specificity; a later suppressor INSIDE forced-colors
    // active (it applies exactly when the outline should)
    ["#opt-pinboard-token:focus { outline: none; }", true],
    ["#mobile-tab-select:focus-visible { outline-width: 0; }", true],
    ["html[data-theme] .fg input:focus { outline: none; }", true],
    ["html[data-theme] .options-search input:focus-visible { outline: none; }", true],
    [".fg textarea:focus { outline: none !important; }", true],
    ["@media (forced-colors: active) { .mobile-tab-picker select:focus-visible { outline: none; } }", true],
    [".fg :focus { outline: none !important; }", true],
    // Task 7 fix round 1: a hover rule applies while the pointer rests on a
    // keyboard-focused box, a stateless one always; at equal specificity and
    // later in the file, or with an id, either erases the Highlight edge
    [".listbox-btn:hover { outline: none; }", true],
    ["#opt-pinboard-token:hover { outline: none; }", true],
    [".fg textarea { outline: none !important; }", true],
    // Task 7 fix round 2: :not(<trigger>) on an ancestor excludes nothing
    [".fg:not(:focus) textarea:focus { outline: none !important; }", true],
    [".fg:not(:focus-visible) .key-wrap input:focus { outline: none !important; }", true],
    // final fix wave: a :not(:focus-within) on a SIBLING compound (the label
    // beside the textarea) excludes nothing -- only an ancestor contains focus
    [".fg label:not(:focus-within) ~ textarea:focus { outline: none !important; }", true],
    [".fg > label:not(:focus-within) + textarea:focus { outline: none !important; }", true],
    // must stay clean: an ancestor stays an ancestor whatever sits below it
    [".fg:not(:focus-within) label ~ textarea:focus { outline: none !important; }", false],
    // must stay clean: `forced-colors: none` never applies with forced colours on
    ['@media (forced-colors: none) { html[data-theme] .fg input[type="text"]:focus { outline: none !important; } }', false],
    [".fg textarea:focus { outline: 0; }", false],
    [".fg textarea { outline: none; }", false],
    [".listbox-btn:not(:focus-visible) { outline: none !important; }", false],
    [".fg input[type=\"text\"]:disabled { outline: none !important; }", false],
  ];
  const forcedMisjudged = FORCED_CASES.filter(([rule, want]) => (forcedFocusReport(`${css}\n${rule}`).outranked.length > shipped.outranked.length) !== want);
  const onlyText = forcedFocusReport('@media (forced-colors: active) { .fg input[type="text"]:focus-visible { outline: 1px solid Highlight; outline-offset: 2px; } }');
  // A Highlight outline inside `forced-colors: none` covers nothing (fix round 1).
  const onlyNone = forcedFocusReport('@media (forced-colors: none) { .fg input[type="text"]:focus-visible { outline: 1px solid Highlight; outline-offset: 2px; } }');
  // !important on both sides falls back to specificity; only an important
  // suppressor over a normal outline wins regardless (fix round 1).
  // The outline rule (0,2,2) out-specifies the suppressor (0,2,1) here.
  const FORCED_IMPORTANT = "@media (forced-colors: active) { html .fg textarea:focus-visible { outline: 1px solid Highlight IMP; outline-offset: 2px; } }\n.fg textarea:focus { outline: none !important; }";
  const impBoth = forcedFocusReport(FORCED_IMPORTANT.replace(" IMP", " !important"));
  const impSupOnly = forcedFocusReport(FORCED_IMPORTANT.replace(" IMP", ""));
  check(forcedMisjudged.length === 0 && onlyText.missing.length === FORCED_KINDS.length - 1 && !onlyText.missing.includes("fg text") &&
    onlyNone.missing.length === FORCED_KINDS.length && impBoth.outranked.length === 0 && impSupOnly.outranked.length === 1,
    "ui-contract-tests.mjs: the forced-colors value-box focus scan no longer discriminates -- misjudged: " + forcedMisjudged.map(([rule, want]) => `${want ? "missed" : "false hit"}: ${rule}`).join(" | ") +
    ` (coverage probe missing=${JSON.stringify(onlyText.missing)}; forced-colors:none probe missing ${onlyNone.missing.length}/${FORCED_KINDS.length}; !important probes both=${impBoth.outranked.length} (want 0) suppressor-only=${impSupOnly.outranked.length} (want 1))`);
  gateDump(`[gate] forced options missing=${JSON.stringify(shipped.missing)} outranked=${JSON.stringify(shipped.outranked)} none-missing=${onlyNone.missing.length} text-only-missing=${onlyText.missing.length} imp-both=${impBoth.outranked.length} imp-sup=${impSupOnly.outranked.length}`);
  for (const [rule] of FORCED_CASES) gateDump(`[gate] forced options case ${forcedFocusReport(`${css}\n${rule}`).outranked.length > shipped.outranked.length ? "CAUGHT" : "clean "} ${rule}`);
}

// ---- Stage 4 Task 6 (spec §2.2 / §2.3 F10): popup's eye hover chip, the
// same gate as options' key-wrap eye above. The chip must stay a visible
// plane (>= FILL_SEPARATE_MIN, imported from the deriver) against the fill
// the token field ACTUALLY paints beneath it in each state the eye can be
// hovered in: the shell hovered but not focused (the field wears
// FIELD_TARGETS.pp pp-secret's hover fill) and the shell holding focus (its
// focus fill). Both fills are read from the GENERATED rules of that registry
// entry, and the hand-region value-box scan above guarantees no hand rule
// repaints the field, so the fill read here is the fill that ships. Before
// stage 4 the chip mixed fg 8% over --pp-input-bg in both states;
// fg 8% over the hover fill would be 1.098:1 on solarized-light, which is
// why the ink is --pp-field-fg (lowest 1.119:1, spec §2.2).
{
  const hand = stripGeneratedRegions(popupCss).replace(/\/\*[\s\S]*?\*\//g, "");
  const gen = surfaceRegion(popupCss, "popup-components");
  const secret = FIELD_TARGETS.pp.filter((t) => selectorListOf(t.rest).some((sel) => /\.secret-field\b/.test(sel)));
  check(secret.length === 1, `ui-components.mjs: expected exactly one FIELD_TARGETS.pp entry painting the .secret-field input, found ${secret.length}`);
  const fillVarOf = (list) => (declarationValueMap(gen, selectorListOf(list)[0] ?? "").get("background-color") ?? "").trim();
  const isChip = (sel) => /:hover\b/.test(sel) && (() => { const s = structuralCompound(subjectOf(sel)); return !s.pseudoElement && s.classes.includes("key-toggle"); })();
  const painters = parseStyleRules(hand)
    .filter((r) => !inForcedColors(r) && parseDeclarations(r.body).some((d) => /^background(?:-color)?$/.test(d.property)))
    .flatMap((r) => r.selectors.filter(isChip));
  const CHIP_HOVER = ".login-body .secret-field .key-toggle:hover";
  const CHIP_FOCUS = ".login-body .secret-field:focus-within .key-toggle:hover";
  check(painters.length === 2 && painters.includes(CHIP_HOVER) && painters.includes(CHIP_FOCUS),
    `popup.css: the eye's hover chip is painted by exactly \`${CHIP_HOVER}\` (shell hovered) and \`${CHIP_FOCUS}\` (shell focused) -- found ${JSON.stringify(painters)}`);
  check(cmpSpecificity(selectorSpecificity(CHIP_FOCUS), selectorSpecificity(CHIP_HOVER)) > 0,
    `popup.css: the focused-shell eye chip (${selectorSpecificity(CHIP_FOCUS).join(",")}) must out-rank the plain hover chip (${selectorSpecificity(CHIP_HOVER).join(",")})`);
  const bgOf = (sel) => { const m = declarationValueMap(hand, sel); return (m.get("background") ?? m.get("background-color") ?? "").trim(); };
  // The chip against the fill the token field paints in each state, on all
  // 15 popup blocks (the shared chipOverFillAcrossBlocks).
  const ppChip = chipOverFillAcrossBlocks(popupCss, "pp", secret.length !== 1 ? [] : [
    { name: "shell hovered", chip: bgOf(CHIP_HOVER), fill: fillVarOf(secret[0].hover), pct: 0.08 },
    { name: "shell focused", chip: bgOf(CHIP_FOCUS), fill: fillVarOf(secret[0].focus), pct: 0.08 },
  ], { file: "popup.css", what: "the eye's hover chip" });
  for (const failure of ppChip.failures) check(false, failure);
  check(ppChip.measured === (POPUP_THEME_MAP.length + 1) * 2, `ui-contract-tests.mjs: the popup eye chip gate measured ${ppChip.measured} (block, state) pairs, expected two per interface palette`);
  if (process.env.PBP_KEY_CHIP_MIN === "1") console.log(`[ui-contract] popup eye chip: lowest ${ppChip.lowest.r.toFixed(3)}:1 (${ppChip.lowest.where}) over ${ppChip.measured} (block, state) pairs; floor ${FILL_SEPARATE_MIN}`);
  gateDump(`[gate] chip popup measured=${ppChip.measured} lowest=${ppChip.lowest.r.toFixed(3)} (${ppChip.lowest.where}) ratios=${ratioHash(ppChip.ratios)}`);
}

// ---- Stage 4 Task 7: library's value boxes speak the field language through
// the generated recipe (spec 2026-09-30-ui-fields-stage4-design §3.3 / §4 /
// §5.1). Every answer comes from what the program consumes: FIELD_TARGETS.lib
// (the registry formRules("lib") emits from), the shipped library.css, and
// library.html plus the runtime boxes the LIBRARY_VALUE_BOX harvest pins --
// never from prose or comments. The rest < hover < focus ladder of every lib
// entry is the registry gate above (it walks every surface's entries).
{
  const LIB = FIELD_TARGETS.lib || [];
  const noComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");
  const libNoComments = noComments(libraryCss);
  // The region markers ARE comments: cut the generated regions first.
  const libHand = noComments(stripGeneratedRegions(libraryCss));
  const libGen = noComments(surfaceRegion(libraryCss, "library-components"));
  const subjects = (sel) => subjectAlternatives(subjectOf(sel)).map(classifyCompound);

  // (a) Registry: every entry names rest / hover / focus, every selector it
  // carries reaches a library value box (or, for placeholder / passenger, the
  // text part of one), no subject is an untyped <input> (§4: typed from day
  // one), and only the <select> families carry the per-theme chevron.
  check(LIB.length > 0, `ui-components.mjs: FIELD_TARGETS.lib is empty -- library's value boxes take their colours from it (stage 4 Task 7)`);
  for (const t of LIB) {
    for (const key of ["rest", "hover", "focus"]) {
      check(selectorListOf(t[key]).length > 0 && selectorListOf(t[key]).every(isValueBoxSelector),
        `ui-components.mjs FIELD_TARGETS.lib ${t.id}.${key}: every selector must reach a library value box -- got ${JSON.stringify(t[key])}`);
    }
    check(t.placeholder === null || (selectorListOf(t.placeholder).length > 0 && selectorListOf(t.placeholder).every(isValueBoxPlaceholderSelector)),
      `ui-components.mjs FIELD_TARGETS.lib ${t.id}.placeholder must be null or ::placeholder of a value box -- got ${JSON.stringify(t.placeholder)}`);
    check(t.passenger === null || (selectorListOf(t.passenger).length > 0 && selectorListOf(t.passenger).every((p) => selectorListOf(t.rest).some((r) => p.startsWith(`${r} > `)))),
      `ui-components.mjs FIELD_TARGETS.lib ${t.id}.passenger must be null or direct children (\`<rest> > ...\`) of the entry's shell -- got ${JSON.stringify(t.passenger)}`);
    const untyped = ["rest", "hover", "focus", "placeholder", "passenger", "chevron"].flatMap((k) => selectorListOf(t[k]))
      .filter((sel) => subjects(sel).some((c) => c.tag === "input" && c.type === null));
    check(untyped.length === 0, `ui-components.mjs FIELD_TARGETS.lib ${t.id}: untyped input subject(s) ${JSON.stringify(untyped)} -- type-restrict them (a checkbox must never take the field fill)`);
    // No entry draws a chevron: library stopped emitting --lib-field-chevron
    // when its last native <select> left (2026-10-03 redesign, final review
    // #8), so a chevron here would paint var() of nothing. A <select> family
    // (a select tag, or a class the harvest saw on a runtime select) coming
    // back has to bring the role back first (library-chrome.mjs fieldChevron).
    const isSelect = selectorListOf(t.rest).every((sel) => subjects(sel).some((c) => c.tag === "select" || c.classes.some((cl) => LIBRARY_VALUE_BOX.selectClasses.has(cl))));
    check(t.chevron === null && !isSelect,
      `ui-components.mjs FIELD_TARGETS.lib ${t.id}: ${isSelect ? "a native <select> family -- library emits no --lib-field-chevron any more; restore the role before registering one" : "chevron must be null"} -- got ${JSON.stringify(t.chevron)}`);
  }
  const coveredClasses = new Set(LIB.flatMap((t) => selectorListOf(t.rest).flatMap((sel) => subjects(sel).flatMap((c) => c.classes))));
  // These runtime hooks do not paint themselves: the pinned builders
  // above put one in the fused shell and enhance the other to .listbox-btn.
  // Structural coverage below still requires exactly one actual paint owner.
  const indirectRuntimeClasses = new Set(["vocab-lemma-input", "vocab-save-definition"]);
  const uncoveredClasses = [...LIBRARY_VALUE_BOX.classes].filter((cl) => !coveredClasses.has(cl) && !indirectRuntimeClasses.has(cl));
  check(uncoveredClasses.length === 0, `ui-components.mjs FIELD_TARGETS.lib covers no rest selector for the library value box class(es) ${JSON.stringify(uncoveredClasses)}`);

  // (a2) Coverage, structurally (valueBoxCoverage, the popup model): library
  // .html as a tree plus the runtime boxes, grafted under #vocab-detail from
  // the pinned harvest -- the classed ones as themselves, the unclassed text
  // input inside its .vocab-group-unit shell (the groupUnit build the drift
  // check above pins). Every text-entry control is painted by exactly one
  // entry (as its box or as a shell's passenger), every rendered <select>
  // (the `hidden` state carriers never render) by exactly one entry's rest,
  // and every entry reaches something.
  const LIB_TREE = htmlNodes(libraryHtml);
  const LIB_SCOPE = scanScopeOf(LIB_TREE);
  const detailNode = LIB_TREE.find((n) => n.attrs.id === "vocab-detail");
  const runtimeNodes = LIBRARY_VALUE_BOX.built.flatMap((b) => {
    const m = /^[^:]+:(\w+)(?:\[type="([^"]+)"\])?(?:\.([\w-]+))?$/.exec(b);
    if (!m) return [];
    const [, tag, type, cls] = m;
    const enhanced = cls === "vocab-save-definition" ? "vocab-save-definition" : "";
    const el = `<${tag}${type ? ` type="${type}"` : ""}${cls ? ` class="${cls}"` : ""}${enhanced ? ` id="${enhanced}" data-listbox="float" hidden` : ""}>${tag === "input" ? "" : `</${tag}>`}`;
    const inShell = !cls || cls === "vocab-lemma-input";
    const nodes = htmlNodes(inShell ? `<span class="${[...LIBRARY_VALUE_BOX.shells][0]}">${el}</span>` : el);
    const parent = LIB_TREE.find(n => n.attrs.id === (b.startsWith("library-notes.js:") ? "notes-detail" : enhanced || b.startsWith("md-dict.js:") ? "vocab-ref-result" : "vocab-detail"));
    check(!!parent, `runtime field has no detail host: ${b}`);
    for (const n of nodes) {
      if (n.parent?.tag === "#root") n.parent = parent;
      n.unplaced = true;
    }
    return nodes;
  });
  // listbox.js (library redesign T6, spec §8.4): each value-box
  // select[data-listbox] renders as div.listbox > button.listbox-btn#<id>-btn
  // right after it. The button is the value box the user sees, so it joins
  // the tree beside its carrier (sibling order unknown: `unplaced`, as above);
  // the carrier stops being a colour entry -- it never paints once enhanced,
  // and the first-frame gate keeps it invisible until then. A ghost face
  // (data-listbox-face="ghost", the sort menu button) is a .btn: not grafted.
  const listboxGraftNodes = [];
  for (const carrier of [...LIB_TREE, ...runtimeNodes].filter((n) => n.tag === "select" && Object.hasOwn(n.attrs, "data-listbox") && n.attrs["data-listbox-face"] !== "ghost")) {
    for (const n of htmlNodes(`<div class="listbox"><button type="button" class="listbox-btn" id="${carrier.attrs.id}-btn"></button></div>`)) {
      if (n.parent?.tag === "#root") n.parent = carrier.parent;
      n.unplaced = true;
      listboxGraftNodes.push(n);
    }
  }
  const listboxBtnNodes = listboxGraftNodes.filter((n) => n.tag === "button");
  const LIB_NODES = [...LIB_TREE, ...runtimeNodes, ...listboxGraftNodes];
  // 1B.5 removed the usage topic input (9 text-entry controls) and 1B.8 the
  // supplement category select: 7 runtime boxes.
  check(!!detailNode && runtimeNodes.length === 7,
    `ui-contract-tests.mjs: the library tree model could not graft the runtime value boxes (${detailNode ? "found" : "no"} #vocab-detail, ${runtimeNodes.length} runtime node(s), expected 7)`);
  const libCov = valueBoxCoverage(LIB_NODES, LIB);
  check(libCov.entries === 9 && libCov.uncovered.length === 0,
    `library.html + runtime boxes / FIELD_TARGETS.lib: every text-entry control must be painted by exactly one registry entry (as its box or as a shell's passenger) -- ${libCov.entries} controls (expected 9); ${libCov.uncovered.join(" | ") || "none uncovered"}`);
  check(libCov.dead.length === 0, `ui-components.mjs: FIELD_TARGETS.lib entries whose rest selector reaches nothing in library.html + the runtime boxes: ${libCov.dead.map((t) => t.id).join(", ")}`);
  const libSelects = LIB_NODES.filter((n) => n.tag === "select" && !Object.hasOwn(n.attrs, "hidden") && !Object.hasOwn(n.attrs, "data-listbox"));
  const selectMiss = libSelects.filter((n) => LIB.filter((t) => selectorListOf(t.rest).some((sel) => selectorReaches(sel, n))).length !== 1);
  check(libSelects.length === 0 && selectMiss.length === 0,
    `library.html + runtime boxes / FIELD_TARGETS.lib: every rendered <select> must be the rest box of exactly one entry -- ${libSelects.length} select(s) (expected 0: every rendered select is a listbox carrier since T7), unpainted or doubly painted: ${selectMiss.map((n) => n.attrs.id ? `#${n.attrs.id}` : `select.${n.classes.join(".")}`).join(", ") || "none"}`);
  const listboxMiss = listboxBtnNodes.filter((n) => LIB.filter((t) => selectorListOf(t.rest).some((sel) => selectorReaches(sel, n))).length !== 1);
  check(listboxBtnNodes.length === 4 && listboxMiss.length === 0,
    `library.html + listbox.js / FIELD_TARGETS.lib: every listbox button must be the rest box of exactly one entry -- ${listboxBtnNodes.length} button(s) ` +
    `(expected 4: language/group filters, lookup language and definition selectors), unpainted or doubly painted: ${listboxMiss.map((n) => `#${n.attrs.id}`).join(", ") || "none"}`);
  // The ghost trigger is a .btn: no registry entry may name it, in any role,
  // on any surface (spec §8.3) -- judged on each selector's subject compound.
  const triggerInRegistry = Object.entries(FIELD_TARGETS).flatMap(([ns, entries]) => entries.flatMap((t) =>
    ["rest", "hover", "focus", "placeholder", "passenger", "chevron"].flatMap((k) => selectorListOf(t[k]))
      .filter((sel) => subjects(sel).some((c) => c.classes.includes("listbox-trigger")))
      .map((sel) => `${ns}:${t.id}: ${sel}`)));
  check(triggerInRegistry.length === 0,
    `ui-components.mjs FIELD_TARGETS names the ghost listbox trigger (.listbox-trigger is a .btn, not a value box): ${triggerInRegistry.join(" | ")}`);
  // The two entries T6 reshaped, pinned by value: the button family, and the
  // native-select family narrowed to the lookup language (T7 deletes it).
  const lbEntry = LIB.find((t) => t.id === "lib-listbox");
  check(!!lbEntry && lbEntry.rest === ".listbox-btn" && lbEntry.hover === ".listbox-btn:hover:where(:not(:focus-visible, :disabled))" &&
    lbEntry.focus === ".listbox-btn:focus-visible:not(:disabled)" && lbEntry.placeholder === null && lbEntry.passenger === null && lbEntry.chevron === null,
    `ui-components.mjs FIELD_TARGETS.lib: lib-listbox must paint .listbox-btn on :focus-visible with no placeholder / passenger / chevron -- got ${JSON.stringify(lbEntry)}`);
  // T7 merged the relookup select into #vocab-lookup-lang and made that a
  // listbox: no native select is left for a select-family entry to paint.
  check(!LIB.some((t) => t.id === "lib-toolbar-select" || t.id === "lib-dict-lang"),
    `ui-components.mjs FIELD_TARGETS.lib: lib-toolbar-select / lib-dict-lang are back -- library has no native select since T7 (got ${JSON.stringify(LIB.map((t) => t.id))})`);
  const LIB_BOX_NODES = new Set([...libCov.boxes, ...libSelects, ...listboxBtnNodes]);
  const libReaches = (sel, node) => selectorReaches(sel, node, LIB_SCOPE);
  // Scan mode vs strict mode on library (final fix wave; the popup block
  // above holds the model's full case list): [selector, node, scan, strict].
  {
    const libNode = (key) => LIB_NODES.find((n) => selectorReaches(key, n));
    const LIB_SCAN_CASES = [
      // (T7a: the select's sr-only label sits between the two now)
      ["#vocab-lookup-input + label + select", "#vocab-lookup-lang", true, false],
      ["#vocab-lookup-input ~ select", "#vocab-lookup-lang", true, false],
      // a grafted listbox's siblings are unknown (listbox.js builds it):
      // scan mode lets any sibling compound precede it, strict mode never
      // follows a sibling combinator
      ["#vocab-lookup-input ~ .listbox > .listbox-btn", "#vocab-lookup-lang-btn", true, false],
      ['html[data-theme="dracula"] .vocab-filter-row select', "#vocab-group-filter", true, false],
      ["#vocab-detail[aria-busy] .vocab-note-input", "#vocab-detail .vocab-note-input", true, false],
      ["#notes-detail[aria-busy] .vocab-note-input", "#notes-detail .vocab-note-input", true, false],
      ["#vocab-detail .vocab-note-input", "#notes-detail .vocab-note-input", false, false],
      ['[role="search"] select', "#vocab-lookup-lang", true, true],
      // must NOT reach
      ["#vocab-search + select", "#vocab-group-filter", false, false],
      ['[role="grid"] select', "#vocab-lookup-lang", false, false],
      ["#vocab-lookup-lang + input", "#vocab-lookup-input", false, false],
    ];
    const libScanMisjudged = LIB_SCAN_CASES.filter(([sel, key, scan, strict]) => !libNode(key) || libReaches(sel, libNode(key)) !== scan || selectorReaches(sel, libNode(key)) !== strict);
    check(libScanMisjudged.length === 0,
      "ui-contract-tests.mjs: the library scan-mode matcher (runtime attributes off the subject, sibling combinators) or its strict coverage mode no longer discriminates -- misjudged: " +
      libScanMisjudged.map(([sel, key, scan, strict]) => `${sel} on ${key}: ${libNode(key) ? `scan ${libReaches(sel, libNode(key))} (want ${scan}), strict ${selectorReaches(sel, libNode(key))} (want ${strict})` : "node not found"}`).join(" | "));
  }
  gateDump(`[gate] coverage library entries=${libCov.entries} boxes=${libCov.boxes.size} passengers=${libCov.passengers.size} selects=${libSelects.length} uncovered=${libCov.uncovered.length} dead=${libCov.dead.length}`);

  // (a3) A shell's busy state (plan review focus 4; Task 7 fix round 1): an
  // entry whose rest box is not a form control -- the .vocab-group-unit
  // <span> -- can never itself match :disabled, so the ladder gate's bare
  // `:disabled` exclusion is meaningless on it. Its hover must exclude the
  // disabled control INSIDE it, with a `:has(... :disabled)` :not() argument
  // (hasDisabledArgument): #vocab-group-input is disabled while a batch
  // mutation runs, and the shell must not answer the pointer then. Shells are
  // found on the tree (what each rest selector reaches), not by name.
  const FORM_CONTROL_TAGS = new Set(["input", "select", "textarea", "button"]);
  const shellEntries = LIB.filter((t) => {
    const reached = LIB_NODES.filter((n) => selectorListOf(t.rest).some((sel) => selectorReaches(sel, n)));
    return reached.length > 0 && reached.every((n) => !FORM_CONTROL_TAGS.has(n.tag));
  });
  const shellBusyMisses = (hover) => selectorListOf(hover).filter((sel) => !notArgumentsOf(sel).some(hasDisabledArgument));
  const shellBusyBad = shellEntries.flatMap((t) => shellBusyMisses(t.hover).map((sel) => `${t.id}: ${sel}`));
  check(shellEntries.map((t) => t.id).join(",") === "lib-group-unit" && shellBusyBad.length === 0,
    `ui-components.mjs FIELD_TARGETS.lib: a shell entry's hover must exclude its disabled control with :not(:has(> input:disabled)) -- a bare :disabled never matches a <span> -- shells ${JSON.stringify(shellEntries.map((t) => t.id))}; missing on ${JSON.stringify(shellBusyBad)}`);
  {
    // The bare-:disabled shell hover passes the ladder gate (which accepts
    // either form on any compound) and must fail here.
    const focusSel = '.vocab-group-unit:has(> input[type="text"]:focus):not(:disabled)';
    const bare = '.vocab-group-unit:hover:where(:not(:has(> input[type="text"]:focus), :disabled))';
    const shipped = '.vocab-group-unit:hover:where(:not(:has(> input[type="text"]:focus), :has(> input:disabled)))';
    check(fieldLadderProblems(".vocab-group-unit", bare, focusSel).length === 0 && shellBusyMisses(bare).length === 1 &&
      shellBusyMisses(shipped).length === 0 && shellBusyMisses('.vocab-group-unit:hover:where(:not(:has(> input[type="text"]:focus))):not(:has(> input:disabled))').length === 0 &&
      shellBusyMisses('.vocab-group-unit:hover:where(:not(:has(> input[type="text"]:focus), :has(> input:focus)))').length === 1,
      "ui-contract-tests.mjs: the shell busy-state check no longer discriminates (a bare :disabled on the shell hover must fail it while the ladder gate still passes; :not(:has(> input:disabled)) anywhere on the selector must pass)");
  }

  // (b) Emission: formRules("lib") shipped every role of every entry into the
  // generated region with exactly the field tokens the binding contract names
  // (the shared fieldTargetEmissionProblems).
  const libEmission = fieldTargetEmissionProblems("lib", LIB, libGen, "library.css");
  for (const problem of libEmission.problems) check(false, problem);
  gateDump(`[gate] emission library selectors=${libEmission.checked} problems=${JSON.stringify(libEmission.problems.map((m) => /`([^`]+)`/.exec(m)?.[1]))}`);

  // (b2) The hand half keeps each box's ring on the entry's own ring
  // selectors (the shared fieldRingMissing).
  const libRing = fieldRingMissing("lib", LIB, libHand);
  for (const { id, sels } of libRing.missing) {
    check(false, `library.css: FIELD_TARGETS.lib ${id} has no hand-written ring (box-shadow: var(--lib-focus-ring)) on ${sels.map((sel) => `\`${sel}\``).join(", ")}`);
  }
  gateDump(`[gate] ring library selectors=${libRing.checked} missing=${JSON.stringify(libRing.missing.flatMap((m) => m.sels))}`);

  // (c) The hand-written region paints no value-box colour (§4 / 3c lesson):
  // it sits after the generated one, so a same-specificity hand colour wins,
  // and a colourless `border: 1px solid` resets border-color to currentColor.
  // A passenger (a direct child of a shell) may only declare the transparent /
  // borderless half of §8 law 1; its text colour is generated too. No hand
  // rule re-points a --lib-field-* role (the generated ui-themes blocks own
  // them). Forced-colors (active) blocks are exempt: system colours by design.
  const SHELLS = [...LIBRARY_VALUE_BOX.shells].map((cl) => `.${cl}`);
  const COLOUR_PROPS = /^(?:color|-webkit-text-fill-color|background|background-color|background-image|border-(?:top-|right-|bottom-|left-|block-|inline-|block-start-|block-end-|inline-start-|inline-end-)?color)$/;
  const BORDER_SHORTHAND = /^border(?:-(?:top|right|bottom|left|block|inline|block-start|block-end|inline-start|inline-end))?$/;
  const libHandColourOffenders = (hand) => {
    const out = [];
    for (const rule of parseStyleRules(hand)) {
      for (const d of parseDeclarations(rule.body)) {
        if (d.property.startsWith("--lib-field-")) out.push(`${rule.selectorText} { ${d.property}: ${d.value} } (re-points a --lib-field-* role)`);
      }
      if (inForcedColors(rule)) continue;
      for (const sel of rule.selectors) {
        if (!isValueBoxSelector(sel) && !isValueBoxPlaceholderSelector(sel)) continue;
        const subject = subjectOf(sel);
        const prefix = sel.slice(0, sel.length - subject.length).trim();
        const passenger = SHELLS.some((s) => prefix === `${s} >`);
        for (const d of parseDeclarations(rule.body)) {
          const v = d.value.trim();
          const allowed = passenger && ((/^background(?:-color)?$/.test(d.property) && v === "transparent") || (BORDER_SHORTHAND.test(d.property) && /^(?:0|none)$/.test(v)));
          if (allowed) continue;
          if (COLOUR_PROPS.test(d.property) || (BORDER_SHORTHAND.test(d.property) && !/^(?:0|none)$/.test(v))) out.push(`${sel} { ${d.property}: ${v} }`);
        }
      }
    }
    return out;
  };
  const shippedColour = libHandColourOffenders(libHand);
  check(shippedColour.length === 0,
    "library.css: a hand-written rule paints a value box's colour (the generated FIELD_TARGETS.lib recipe owns fill / frame / text / placeholder / chevron; write border-width + border-style, never a `border` shorthand) -- " + shippedColour.join(" | "));
  // The stepper cells are passengers too (FIELD_TARGETS.lib's passenger list
  // paints their icon ink --lib-field-fg): no hand rule restates a cell's
  // `color` -- the base cell rule used to (--lib-fg), at the generated
  // passenger rule's own (0,2,0) and later in source, so it won.
  const stepInkOffenders = (hand) => parseStyleRules(hand).filter((r) => !inForcedColors(r)).flatMap((r) => r.selectors
    .filter((sel) => { const s = structuralCompound(subjectOf(sel)); return !s.pseudoElement && s.classes.includes("vocab-group-step"); })
    .flatMap((sel) => parseDeclarations(r.body).filter((d) => d.property === "color" || d.property === "-webkit-text-fill-color").map((d) => `${sel} { ${d.property}: ${d.value} }`)));
  check(stepInkOffenders(libHand).length === 0,
    "library.css: a hand-written rule restates a .vocab-group-step cell's ink (the generated FIELD_TARGETS.lib passenger rule paints it --lib-field-fg, stage 4 D6) -- " + stepInkOffenders(libHand).join(" | "));
  // Discrimination: [hand rule appended, caught by the colour scan].
  const CHEVRON = `url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'><path stroke='%23888'/></svg>")`;
  const LIB_CASES = [
    [`.listbox-btn { background-image: ${CHEVRON}; }`, true],
    [`html[data-theme="dracula"] .vocab-filter-row select { background-image: ${CHEVRON}; }`, true],
    [".vocab-note-input { background: inherit; }", true],
    [".notes-toolbar input[type=\"search\"] { border: 1px solid; }", true],
    [".vocab-group-unit { border: 1px solid var(--lib-input-border); }", true],
    [".vocab-group-unit:hover { background-color: var(--lib-btn-hover); }", true],
    ["#vocab-lookup-lang:focus { border-color: var(--lib-focus-bd); }", true],
    [".vocab-group-unit > input[type=\"text\"] { color: var(--lib-fg); }", true],
    [".vocab-note-input::placeholder { color: var(--lib-fg-hint); }", true],
    ["#vocab-search { --lib-field-bg: #fff; }", true],
    ["@media (forced-colors: none) { .listbox-btn { background-color: var(--lib-btn-bg); } }", true],
    // final fix wave: a sibling combinator and a runtime attribute off the subject
    ["#vocab-lookup-input + select { background-color: var(--lib-bg2); }", true],
    [':root[data-theme] .vocab-lookup-bar input[type="search"] { color: var(--lib-fg); }', true],
    // must stay clean
    [".vocab-group-unit > input[type=\"text\"] { background: transparent; border: 0; }", false],
    [".vocab-group-unit > .vocab-group-step { border-left: 1px solid var(--lib-field-border); }", false],
    [".listbox-btn { border-width: 1px; border-style: solid; background-position: right 6px center; }", false],
    [".vocab-note-input:focus-visible:not(:disabled) { box-shadow: var(--lib-focus-ring); }", false],
    ["@media (forced-colors: active) { .notes-toolbar input[type=\"search\"]:focus-visible { outline: 1px solid Highlight; outline-offset: 2px; } }", false],
    [`.listbox-trigger { background-image: ${CHEVRON}; }`, false],
  ];
  const libMisjudged = LIB_CASES.filter(([css, want]) => (libHandColourOffenders(`${libHand}\n${css}`).length > shippedColour.length) !== want);
  check(libMisjudged.length === 0,
    "ui-contract-tests.mjs: the library value-box colour scan no longer discriminates -- misjudged: " + libMisjudged.map(([css, want]) => `${want ? "missed" : "false hit"}: ${css}`).join(" | "));
  check(stepInkOffenders(".vocab-group-unit > .vocab-group-step { color: var(--lib-fg); }").length === 1 &&
    stepInkOffenders(".vocab-group-unit:has(> input[type=\"text\"]:focus) > .vocab-group-step:hover:not(:disabled) { color: var(--lib-fg-muted); }").length === 1 &&
    stepInkOffenders(".vocab-group-unit > .vocab-group-step { border-left: 1px solid var(--lib-field-border); background: transparent; }").length === 0 &&
    stepInkOffenders("@media (forced-colors: active) { .vocab-group-unit > .vocab-group-step:focus-visible { color: Highlight; } }").length === 0,
    "ui-contract-tests.mjs: the stepper-ink scan no longer discriminates");

  // (c2) Shape (stage 4 T7-b; the module-level valueBoxShapeOffenders the
  //      options and popup blocks run too): no hand rule draws a library value
  //      box apart from its one frame colour and one radius. The one named
  //      exception is geometry, not a split box: the group unit's text
  //      passenger nests its two LEFT corners concentrically inside the shell
  //      (COMPONENTS.md §9.2 law 2), by selector, property and value. The
  //      stepper cells' concentric corners never reach this scan -- a
  //      .vocab-group-step is a button passenger, not a value box (the model
  //      check below pins that).
  const LIB_SHAPE_EXEMPT = [{ selector: '.vocab-group-unit > input[type="text"]', property: "border-radius", value: "calc(var(--lib-radius-md) - 1px) 0 0 calc(var(--lib-radius-md) - 1px)" }];
  const libShapeExempt = (sels, d) => LIB_SHAPE_EXEMPT.some((e) => sels.every((sel) => sel === e.selector) && d.property === e.property && d.value.trim() === e.value);
  const libShapeOffenders = (css) => valueBoxShapeOffenders(css, isValueBoxSelector, { ns: "lib", exempt: libShapeExempt });
  const libShapeBad = libShapeOffenders(libHand);
  check(libShapeBad.length === 0,
    "library.css: a hand-written value-box rule draws a bottom edge or splits the radius (stage 4: one frame colour on all four sides, one md radius on all four corners; only the group-unit text passenger's concentric left corners are exempt): " + libShapeBad.join(" | "));
  const LIB_SHAPE_CASES = [
    [".listbox-btn { border-radius: var(--lib-radius-md) var(--lib-radius-md) 0 0; }", true],
    [".vocab-note-input { border-bottom: 1px solid var(--lib-field-border-focus); }", true],
    [".vocab-group-unit { border-top-left-radius: 0; }", true],
    ["#vocab-search { border-bottom-color: var(--lib-accent); }", true],
    [".vocab-group-unit > input[type=\"text\"] { border-radius: calc(var(--lib-radius-md) - 1px) 0 0 0; }", true],
    [".vocab-filter-row select { border-color: var(--lib-field-border) var(--lib-field-border) var(--lib-accent); }", true],
    // final fix wave: a sibling combinator and a runtime attribute off the subject
    ["#vocab-lookup-input + select { border-bottom-color: red; }", true],
    ['html[data-section="main"] .vocab-note-input { border-bottom: 1px solid red; }', true],
    // must stay clean
    [".vocab-group-unit > input[type=\"text\"] { border-radius: calc(var(--lib-radius-md) - 1px) 0 0 calc(var(--lib-radius-md) - 1px); }", false],
    [".vocab-group-unit > .vocab-group-step:last-child { border-radius: 0 calc(var(--lib-radius-md) - 1px) calc(var(--lib-radius-md) - 1px) 0; }", false],
    [".vocab-note-input { border-radius: var(--lib-radius-md); }", false],
    [".listbox-trigger:first-child { border-radius: 3px 0 0 3px; }", false],
  ];
  const libShapeMisjudged = LIB_SHAPE_CASES.filter(([css, want]) => (libShapeOffenders(css).length > 0) !== want);
  check(libShapeMisjudged.length === 0,
    "ui-contract-tests.mjs: the library value-box shape scan no longer discriminates -- misjudged: " + libShapeMisjudged.map(([css, want]) => `${want ? "missed" : "false hit"}: ${css}`).join(" | "));

  // (d) A colour literal inside a url() of a value-box rule (%23<hex>, #<hex>,
  //     rgb(), hsl() -- stage 4 T7-e, Task 4's module-level
  //     valueBoxUrlColourOffenders): the bare hex ratchet cannot see it, and
  //     library has no drawn chevron at all since the redesign (final review
  //     #8 retired --lib-field-chevron); a theme colour comes from a role.
  //     (§2.2). Whole file, generated regions included.
  const libUrlOffenders = (css) => valueBoxUrlColourOffenders(css, isValueBoxSelector);
  check(libUrlOffenders(libNoComments).length === 0,
    "library.css: a value-box rule carries a colour literal inside url() -- colours come from a per-theme role: " + libUrlOffenders(libNoComments).join(" | "));
  check(libUrlOffenders(`.listbox-btn { background-image: ${CHEVRON}; }`).length === 1 &&
    libUrlOffenders(`html[data-theme="dracula"] .vocab-filter-row select { background-image: ${CHEVRON}; }`).length === 1 &&
    libUrlOffenders(`.listbox-trigger { background-image: ${CHEVRON}; }`).length === 0 &&
    libUrlOffenders(".listbox-btn { background-image: var(--lib-some-role); }").length === 0,
    "ui-contract-tests.mjs: the library url() colour scan no longer discriminates");

  // The value-box model itself must tell library's boxes from their neighbours.
  check(isValueBoxSelector(".vocab-note-input:focus") && isValueBoxSelector(".listbox-btn") && isValueBoxSelector("#vocab-lookup-lang-btn:hover") &&
    isValueBoxSelector('.notes-toolbar input[type="search"]') && isValueBoxSelector('.vocab-group-unit:has(> input[type="text"]:focus)') &&
    !isValueBoxSelector(".vocab-group-unit > .vocab-group-step") && !isValueBoxSelector("#vocab-status-filter") &&
    !isValueBoxSelector('.listbox-opt[aria-selected="true"]') && !isValueBoxSelector(".vocab-ref-relookup") &&
    acceptsFieldFocusCore(".vocab-note-input:focus:not(:disabled)") && acceptsFieldFocusCore(".listbox-btn:focus-visible:not(:disabled)") &&
    acceptsFieldFocusCore('.notes-toolbar input[type="search"]:focus-visible:not(:disabled), .vocab-lookup-bar input[type="search"]:focus-visible:not(:disabled)') &&
    !acceptsFieldFocusCore(".vocab-group-unit > .vocab-group-step:focus-visible"),
    "ui-contract-tests.mjs: the value-box model no longer tells library's value boxes (toolbar search, listbox buttons, note editor, group-unit shell) from their neighbours");

  // (e) §8 law 3 under stage 4: the stepper dividers are the shell's frame
  // colour at rest and follow the shell into its hover state under exactly
  // the shell hover's own selector (read from the registry), so a
  // rest-coloured hairline never shows on the hover fill -- and they win over
  // the rest divider by specificity, not by source order.
  const groupShell = LIB.find((t) => t.passenger !== null && selectorListOf(t.rest).includes(".vocab-group-unit"));
  check(!!groupShell && selectorListOf(groupShell.hover).length === 1,
    `ui-components.mjs FIELD_TARGETS.lib: no single-selector .vocab-group-unit shell entry with passengers -- got ${JSON.stringify(groupShell?.hover)}`);
  if (groupShell) {
    const DIVIDER = ".vocab-group-unit > .vocab-group-step";
    const dividerHover = `${selectorListOf(groupShell.hover)[0]} > .vocab-group-step`;
    check(declarationValueMap(libHand, DIVIDER).get("border-left") === "1px solid var(--lib-field-border)" &&
      declarationValueMap(libHand, dividerHover).get("border-left-color") === "var(--lib-field-border-hover)" &&
      cmpSpecificity(selectorSpecificity(dividerHover), selectorSpecificity(DIVIDER)) > 0,
      `library.css: the group-unit dividers must be \`${DIVIDER} { border-left: 1px solid var(--lib-field-border) }\` at rest and \`${dividerHover} { border-left-color: var(--lib-field-border-hover) }\` on hover (the shell hover's own selector, out-ranking the rest divider)`);
  }

  // (f) Forced colours (spec §6 item 10, ruling R5 / T7-g): the UA drops the
  //     box-shadow ring and remaps the focus frame, so every library value
  //     box draws `outline: 1px solid Highlight` (a non-negative offset)
  //     inside @media (forced-colors: active) on each of its entry's ring
  //     selectors (fieldRingSelectors -- the group-unit shell keeps its :has()
  //     trigger), and no outline-suppressing rule that can apply while the
  //     box holds focus -- a focus, hover or stateless rule (suppressorExcludedBy)
  //     -- out-ranks it on the same box (the tree above: library.html plus the
  //     grafted runtime boxes; the shared forcedOutlineReport). §7.3's
  //     forced-colors branch holds the outline's own shape where the selector
  //     names :focus-visible.
  const libForcedReport = (text) => forcedOutlineReport(text, {
    targetsOf: (sel) => [...LIB_BOX_NODES].filter((n) => libReaches(sel, n)),
    required: LIB.flatMap((t) => fieldRingSelectors(t).map((sel) => ({ label: `${t.id}: ${sel}`, sel }))),
  });
  const libForced = libForcedReport(libNoComments);
  check(libForced.missing.length === 0,
    "library.css: a library value box has no forced-colors focus outline (1px solid Highlight, non-negative offset, on its registry entry's ring selector) -- spec 2026-09-30 §6 item 10 / R5: " + libForced.missing.join(" | "));
  check(libForced.outranked.length === 0,
    "library.css: an outline-suppressing rule that can apply while the box holds focus out-ranks the forced-colors value-box outline, so High Contrast shows no focus: " + [...new Set(libForced.outranked)].join(" | "));
  const LIB_FORCED_CASES = [
    // appended to the shipped file: [rule, must be caught]
    ["#vocab-search:focus { outline: none !important; }", true],
    ["#vocab-lookup-lang-btn:focus-visible:not(:disabled) { outline: none; }", true],
    [".vocab-note-input:focus:not(:disabled):not(.a):not(.b) { outline-style: none; }", true],
    ["@media (forced-colors: active) { .vocab-group-unit:has(> input[type=\"text\"]:focus):not(:disabled):not(.x) { outline: 0; } }", true],
    // (T6: the group filter's box is listbox.js's .listbox-btn now; this case
    // used to name the native `.vocab-filter-row select`)
    ["html[data-theme] .listbox-btn:focus-visible:not(:disabled) { outline: none; }", true],
    // Task 7 fix round 1: a hover rule applies while the pointer rests on a
    // keyboard-focused box, a stateless one always
    [".vocab-note-input:hover { outline: none !important; }", true],
    [".vocab-note-input { outline: none !important; }", true],
    ["#vocab-detail .vocab-group-unit:hover { outline-width: 0; }", true],
    // Task 7 fix round 2: :not(<trigger>) excludes nothing on a shell or an
    // ancestor
    [".vocab-group-unit:not(:focus-visible) { outline: none !important; }", true],
    [".vocab-group-unit:not(:focus) { outline: none !important; }", true],
    ["#vocab-detail:not(:focus) .vocab-note-input:focus { outline: none !important; }", true],
    // final fix wave: a sibling combinator and a runtime attribute off the
    // subject reach the box in the browser; a :not(:focus-within) on a
    // SIBLING compound excludes nothing
    ["#vocab-lookup-input ~ .listbox > .listbox-btn { outline: none !important; }", true],
    [":root[data-theme] .vocab-note-input { outline: none !important; }", true],
    ['#vocab-detail[aria-busy="true"] .vocab-group-unit { outline: none !important; }', true],
    [".vocab-lookup-bar > #vocab-lookup-input:not(:focus-within) ~ .listbox > .listbox-btn:focus { outline: none !important; }", true],
    // must stay clean
    [".vocab-lookup-bar:not(:focus-within) > #vocab-lookup-input ~ .listbox > .listbox-btn:focus { outline: none !important; }", false],
    ["#vocab-lookup-lang + input[type=\"search\"] { outline: none !important; }", false],
    ["@media (forced-colors: none) { .listbox-btn:focus-visible { outline: none !important; } }", false],
    [".vocab-group-unit > input[type=\"text\"]:focus { outline: none !important; }", false],
    [".notes-toolbar input[type=\"search\"]:focus { outline: none; }", false],
    [".vocab-note-input { outline: none; }", false],
    [".vocab-note-input:not(:focus) { outline: none !important; }", false],
    [".vocab-group-unit:not(:focus-within) { outline: none !important; }", false],
    ['.vocab-group-unit:not(:has(> input[type="text"]:focus)) { outline: none !important; }', false],
    ["#vocab-lookup-bar:not(:focus-within) .listbox-btn { outline: none !important; }", false],
    // a multi-argument :where() is an OR: no exclusion is credited from it
    [".vocab-note-input:where(:not(:focus), .never) { outline: none !important; }", true],
  ];
  const libForcedMisjudged = LIB_FORCED_CASES.filter(([rule, want]) => (libForcedReport(`${libNoComments}\n${rule}`).outranked.length > libForced.outranked.length) !== want);
  const libForcedNone = libForcedReport(libNoComments.replace(/forced-colors\s*:\s*active/g, "forced-colors: none"));
  check(libForcedMisjudged.length === 0 && libForcedNone.missing.length === LIB.flatMap(fieldRingSelectors).length && LIB.flatMap(fieldRingSelectors).length > 0,
    "ui-contract-tests.mjs: the library forced-colors value-box focus scan no longer discriminates -- misjudged: " + libForcedMisjudged.map(([rule, want]) => `${want ? "missed" : "false hit"}: ${rule}`).join(" | ") +
    ` (with every forced-colors block flipped to none, ${libForcedNone.missing.length}/${LIB.flatMap(fieldRingSelectors).length} ring selectors reported missing)`);
  gateDump(`[gate] forced library missing=${JSON.stringify(libForced.missing)} outranked=${JSON.stringify(libForced.outranked)} none-missing=${libForcedNone.missing.length}`);
  for (const [rule] of LIB_FORCED_CASES) gateDump(`[gate] forced library case ${libForcedReport(`${libNoComments}\n${rule}`).outranked.length > libForced.outranked.length ? "CAUGHT" : "clean "} ${rule}`);
}

// ---- Stage 4 F10 (spec §2.2 / §2.3), library leg: the .vocab-group-unit
// stepper cells' ghost chip must stay visible against the fill the SHELL
// actually paints beneath it, in every state a cell can be hovered or pressed
// in -- the unit hovered (shell on its hover fill) and the unit's text entry
// focused (shell on its focus fill; the pointer can rest on a cell then, and a
// press keeps it there where buttons do not take focus). Ink is
// --lib-field-fg (D6: ink drawn on a field fill), 8% for hover and 10% for
// press (ruling R6 / T7-h), over that same fill. Floor FILL_SEPARATE_MIN
// (1.10), imported from the deriver, the same floor the options / popup eye
// chips are held to. The shell fill per state is read from the generated
// rules of FIELD_TARGETS.lib's shell entry (the registry formRules consumes),
// the chips from the hand rules, the values from all 15 library blocks.
{
  const STEP_CHIP_MIN = FILL_SEPARATE_MIN;
  const noComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");
  const hand = noComments(stripGeneratedRegions(libraryCss));
  const all = noComments(libraryCss);
  const handRules = parseStyleRules(hand).filter((r) => !inForcedColors(r));
  const BG_RE = /^background(?:-color)?$/;
  const isStepChipSelector = (sel) => /:(?:hover|active)/.test(sel) && subjectAlternatives(subjectOf(sel)).some((compound) => {
    const c = classifyCompound(compound);
    return !c.pseudoElement && c.classes.includes("vocab-group-step");
  });
  const painterSelectors = handRules.filter((r) => r.selectors.some(isStepChipSelector) && parseDeclarations(r.body).some((d) => BG_RE.test(d.property)))
    .flatMap((r) => r.selectors.filter(isStepChipSelector));
  const shell = (FIELD_TARGETS.lib || []).find((t) => t.passenger !== null && splitSelectorList(t.rest).includes(".vocab-group-unit"));
  const FOCUSED = shell ? `${shell.focus} > ` : "\u0000";
  const CHIPS = [
    { name: "unit hovered, cell hovered", sel: ".vocab-group-unit > .vocab-group-step:hover:not(:disabled)", fillRule: shell?.hover, pct: 0.08 },
    { name: "unit hovered, cell pressed", sel: ".vocab-group-unit > .vocab-group-step:active:not(:disabled)", fillRule: shell?.hover, pct: 0.10 },
    { name: "unit focused, cell hovered", sel: `${FOCUSED}.vocab-group-step:hover:not(:disabled)`, fillRule: shell?.focus, pct: 0.08 },
    { name: "unit focused, cell pressed", sel: `${FOCUSED}.vocab-group-step:active:not(:disabled)`, fillRule: shell?.focus, pct: 0.10 },
  ];
  check(!!shell && JSON.stringify([...painterSelectors].sort()) === JSON.stringify(CHIPS.map((c) => c.sel).sort()),
    `library.css: the stepper ghost chip is painted by exactly ${JSON.stringify(CHIPS.map((c) => c.sel))} -- found ${JSON.stringify(painterSelectors)}`);
  // Specificity of what was FOUND: every focused-unit painter out-ranks every
  // plain one, and each press rule comes after its equal-specificity hover rule.
  const focusPainters = painterSelectors.filter((s) => s.startsWith(FOCUSED));
  const plainPainters = painterSelectors.filter((s) => !s.startsWith(FOCUSED));
  const underRanked = focusPainters.flatMap((f) => plainPainters.filter((p) => cmpSpecificity(selectorSpecificity(f), selectorSpecificity(p)) <= 0).map((p) => `${f} vs ${p}`));
  check(focusPainters.length === 2 && plainPainters.length === 2 && underRanked.length === 0,
    `library.css: the focused-unit stepper chips must out-rank the plain ones -- ${underRanked.join(" | ") || JSON.stringify({ focusPainters, plainPainters })}`);
  const at = (sel) => handRules.findIndex((r) => r.selectors.includes(sel));
  check(at(CHIPS[1].sel) > at(CHIPS[0].sel) && at(CHIPS[3].sel) > at(CHIPS[2].sel),
    "library.css: each stepper press chip rule must come after its hover chip rule (equal specificity: source order decides)");
  // The chip against the fill the shell paints in each state, on all 15
  // library blocks (the shared chipOverFillAcrossBlocks); the shell fills are
  // read from the generated rules of the shell entry.
  const fillOf = (sel) => (sel ? (declarationValueMap(all, sel).get("background-color") ?? "").trim() : "");
  const chipOf = (sel) => { const m = declarationValueMap(hand, sel); return (m.get("background") ?? m.get("background-color") ?? "").trim(); };
  const stepChip = chipOverFillAcrossBlocks(libraryCss, "lib", CHIPS.map((c) => ({ name: c.name, chip: chipOf(c.sel), fill: fillOf(c.fillRule), pct: c.pct })),
    { file: "library.css", what: "the stepper chip" });
  for (const failure of stepChip.failures) check(false, failure);
  check(stepChip.measured === (POPUP_THEME_MAP.length + 1) * 4, `ui-contract-tests.mjs: the stepper chip gate measured ${stepChip.measured} (block, state) pairs, expected four per interface palette`);
  if (process.env.PBP_KEY_CHIP_MIN === "1") console.log(`[ui-contract] stepper chip: lowest ${stepChip.lowest.r.toFixed(3)}:1 (${stepChip.lowest.where}) over ${stepChip.measured} (block, state) pairs; floor ${STEP_CHIP_MIN}`);
  gateDump(`[gate] chip library measured=${stepChip.measured} lowest=${stepChip.lowest.r.toFixed(3)} (${stepChip.lowest.where}) ratios=${ratioHash(stepChip.ratios)}`);
}

// ---- library redesign T4a: library.js's shared render helpers and the two
// page guards that keep them safe to load into the test harnesses. ----
{
  const libJs = read("library.js");
  check(/document\.addEventListener\("DOMContentLoaded", \(\) => \{\s*\n\s*if \(!\$id\("lib-tab-vocab"\)\) return;/.test(libJs) &&
    /if \(typeof requestAnimationFrame === "function" && document\.getElementById\("lib-tab-vocab"\)\)/.test(libJs),
    "library.js: the DOMContentLoaded body or the motion-ready double rAF runs without the #lib-tab-vocab page guard -- the test pages that load library.js for its helpers would hydrate, route and arm motion-ready");
  const libHelperNames = ["pbpLibSplitCount", "pbpLibFillCount", "pbpLibRenderCount", "pbpLibQuietCount", "pbpLibFormatDay", "pbpLibFormatTime", "pbpLibSameDay"];
  for (const sig of ["function pbpLibSplitCount(format, values)", "function pbpLibFillCount(host, parts, tagFor)",
    "function pbpLibRenderCount(host, items, full)", "function pbpLibFormatDay(ts, now = Date.now())",
    "function pbpLibFormatTime(ts)", "function pbpLibSameDay(a, b)"]) {
    check(libJs.includes(sig), `library.js: shared helper missing or re-signed: ${sig}`);
  }
  const libAst = parseJsAst(libJs);
  const libHtmlSinks = astAll(libAst, (n) => n.type === "MemberExpression" && ["innerHTML", "outerHTML", "insertAdjacentHTML"].includes(memberPropAst(n)));
  check(libHelperNames.every((name) => {
    const fn = jsDeclNode(libJs, name);
    return !!fn && !astFirst(fn, (n) => n.type === "MemberExpression" && ["innerHTML", "outerHTML", "insertAdjacentHTML"].includes(memberPropAst(n)));
  }) && libHtmlSinks.length === 1 && memberPropAst(libHtmlSinks[0]) === "innerHTML",
    "library.js: count/render helpers must build text with textContent only (no innerHTML/outerHTML/insertAdjacentHTML beyond the single PBP_ICONS hydration)");
}

// ---- library redesign T4b (spec §3.1-§3.5): the vocabulary list header. ----
{
  const hand = stripGeneratedRegions(libraryCss);
  const libJs = read("library.js");
  const rules = parseStyleRules(hand);
  const body = (sel) => (rules.find((r) => r.context.length === 0 && r.selectors.includes(sel)) || {}).body || "";
  check(!libraryHtml.includes('id="vocab-stats"') &&
    !/vocab-stat-(?:total|groups|languages|recent)\b/.test(libraryHtml + libraryVocabJs) && !/\.vocab-stats?\b/.test(hand),
    "library: the retired #vocab-stats strip (or its CSS) is back -- counts live in #vocab-context-bar only (spec §3.1)");
  check(/<div class="vocab-context-bar lib-count-row" id="vocab-context-bar">/.test(libraryHtml) &&
    /pbpLibRenderCount\(count, items, full\)/.test(libraryVocabJs),
    "library: #vocab-context-bar is not the .lib-count-row, or _pbpVocabRenderStats stopped rendering it through pbpLibRenderCount");
  const items = body(".lib-count-items");
  check(/flex-wrap:\s*wrap/.test(items) && /overflow:\s*hidden/.test(items) &&
    /height:\s*calc\(var\(--lib-control-h\) - 4px\)/.test(items),
    "library.css: .lib-count-items must be a fixed-height wrapping flex box that hides its second line -- an item that does not fit folds away whole instead of being cut (spec §3.5)");
  check(/\.lib-count-item \+ \.lib-count-item::before \{ content: "\\00a0\u00b7\\00a0"; \}/.test(hand),
    "library.css: the count-row separator must be CSS-drawn (content: \"\\00a0·\\00a0\"), never typed into a string");
  check(/<button type="button" class="lib-toggle" id="vocab-stat-all" data-status="" aria-pressed="true" data-i18n="libraryFilterAll" hidden>/.test(libraryHtml) &&
    /<button type="button" class="lib-toggle" id="vocab-stat-learning" data-status="new" aria-pressed="false" hidden><\/button>/.test(libraryHtml) &&
    /<button type="button" class="lib-toggle" id="vocab-stat-known" data-status="known" aria-pressed="false" hidden><\/button>/.test(libraryHtml) &&
    /for \(const chipId of \["vocab-stat-all", "vocab-stat-learning", "vocab-stat-known"\]\)/.test(libraryVocabJs),
    "library: the three status toggles (All / Learning / Known) are missing, not hidden until the first count, or not all wired to the #vocab-status-filter carrier");
  check(/\.lib-toggle\[hidden\] \{ display: none; \}/.test(hand),
    "library.css: .lib-toggle is inline-flex, which outranks the UA [hidden] rule -- the toggles would show empty before the first count");
  check(/<button type="button" class="btn ghost" id="vocab-filter-narrow" popovertarget="vocab-filter-set" aria-expanded="false"[^>]*>/.test(libraryHtml) &&
    /<div class="vocab-filter-set" id="vocab-filter-set" popover="auto">/.test(libraryHtml) &&
    (libraryHtml.match(/id="vocab-group-filter"/g) || []).length === 1,
    "library.html: the narrow-index group door / popover is missing, or the group filter was copied instead of moved (one DOM for both forms, spec §3.4)");
  // Critique round 5 (2026-10-22): the status toggles stand on a row of
  // their own, outside the filter row and its popover, at every width --
  // folded away they took two clicks and hid which status was in force.
  {
    const libDoc = parseHtmlDoc(libraryHtml);
    const statusToggles = libDoc.byId("vocab-status-toggles");
    const filterRow = libDoc.nodes.find((n) => n.tag === "div" && n.attrs.class === "vocab-filter-row");
    const filterSet = libDoc.byId("vocab-filter-set");
    const filterSetHasStatus = filterSet
      ? htmlDescendants(filterSet).some((n) => /^(?:vocab-stat-|vocab-status-)/.test(n.id) || n.classes.some((c) => /^(?:vocab-stat-|vocab-status-)/.test(c)))
      : true;
    check(statusToggles?.tag === "span" && statusToggles.classes.includes("vocab-status-toggles") &&
      !!filterRow && statusToggles.order < filterRow.order &&
      filterSet?.attrs.popover === "auto" && !filterSetHasStatus &&
      declarationValueMap(hand, ".vocab-list-pane > .vocab-status-toggles").get("display") === "flex",
      "library: the status toggles must sit on their own row ahead of the filter row (a .vocab-list-pane child), never inside the Filter popover");
  }
  // The wide / narrow form follows the pane's data-header-fit (user ruling
  // 10-04: fits on one line -> wide, otherwise the Filter popover), never a
  // fixed @container width.
  const wideSet = declarationValueMap(hand, '.vocab-list-pane[data-header-fit="wide"] .vocab-filter-set[popover]:not(:popover-open)');
  const wideDecl = { display: "flex", position: "static", inset: "auto", margin: "0", padding: "0", border: "0", background: "none",
    width: "auto", height: "auto", overflow: "visible", color: "inherit", flex: "1 1 auto", "min-width": "0" };
  check(Object.entries(wideDecl).every(([k, v]) => wideSet.get(k) === v) &&
    declarationValueMap(hand, '.vocab-list-pane[data-header-fit="wide"] #vocab-filter-narrow').get("display") === "none",
    `library.css: the wide form (.vocab-list-pane[data-header-fit="wide"]) must hide the Filter button and reset every UA [popover] style on .vocab-filter-set (spec §3.4) -- got ${JSON.stringify(Object.fromEntries(wideSet))}`);
  check(!/@container\s+lib-index\b/.test(hand) && !/container:\s*lib-index\b/.test(hand),
    "library.css: the fixed @container lib-index threshold is back -- the filter row's form is decided by its content (data-header-fit, user ruling 10-04)");
  const narrow860 = { context: ["@media (max-width: 860px)"] };
  check(declarationValueMap(hand, ".vocab-list-pane[data-header-fit] #vocab-filter-narrow", narrow860).get("display") === "inline-flex" &&
    declarationValueMap(hand, ".vocab-list-pane[data-header-fit] .vocab-filter-set[popover]:not(:popover-open)", narrow860).get("display") === "none",
    "library.css: below the 860px single-pane break the vocabulary filters must always fold into the Filter popover, at the wide rule's specificity");
  // Vocabulary starts UNDECIDED (no attribute: neither form shows -- the
  // group door keeps its box, not its ink) until its first measurement, so
  // a wide window never flashes the narrow form first; notes start with
  // their numbers (the colour row itself is hidden until its counts).
  check(/<div class="vocab-list-pane" id="vocab-list-pane">/.test(libraryHtml) &&
    /<div class="notes-list-pane" data-header-fit="wide">/.test(libraryHtml) &&
    declarationValueMap(hand, ".vocab-list-pane:not([data-header-fit]) #vocab-filter-narrow").get("visibility") === "hidden",
    "library: the vocabulary list pane must start undecided (no data-header-fit, group door visibility:hidden); notes start with numbers");
  check(/function pbpLibWireHeaderFit\(pane, row, measureNeed, opts = \{\}\)/.test(libJs) &&
    /pbpLibWireVocabHeaderFit\(\$id\("vocab-list-pane"\)\);/.test(libJs) &&
    /pbpLibWireNotesHeaderFit\(document\.querySelector\("\.notes-list-pane"\)\);/.test(libJs) &&
    /narrowMedia: "\(max-width: 860px\)"/.test(libJs) &&
    /new ResizeObserver\(\(entries\) => \{[\s\S]*?schedule\([\s\S]*?\}\)\.observe\(pane\)/.test(libJs),
    "library.js: both list panes must be wired to the one header-fit measurement (ResizeObserver on the pane, <=860px always narrow for the vocabulary row)");
  check(declarationValueMap(hand, '.notes-list-pane[data-header-fit="narrow"] .notes-color-filters .lib-toggle-count').get("display") === "none",
    "library.css: a notes colour row too narrow for its numbers must show dots only (user ruling 10-04)");
  const libScripts = parseHtmlDoc(libraryHtml).byTag("script");
  const at = (src) => {
    const s = libScripts.find((n) => n.attrs.src === src && Object.hasOwn(n.attrs, "defer"));
    check(!!s, `library.html: missing deferred script ${src}`);
    return s ? s.order : -1;
  };
  check(at("shared.js") > 0 && at("shared.js") < at("listbox.js") && at("listbox.js") < at("library-notes.js"),
    "library.html: listbox.js must load after shared.js and before library-notes.js (spec §8.1)");
  check(/function pbpLibWireFilterPopover\(set, button, indexEl\)/.test(libJs) &&
    /pbpLibWireFilterPopover\(\$id\("vocab-filter-set"\), \$id\("vocab-filter-narrow"\), \$id\("vocab-list-pane"\)\)/.test(libJs) &&
    /set\.style\.removeProperty\(prop\)/.test(libJs),
    "library.js: the Filter popover is not wired, or closing it leaves pbpListboxPlace's inline position behind (the wide form would render fixed)");
  check(/document\.addEventListener\("pbp:i18n-applied", _pbpVocabSyncFilterNarrow\)/.test(libraryVocabJs),
    "library-vocab.js: applyI18n rewrites the Filter button's label to the plain key on a language change; _pbpVocabSyncFilterNarrow must re-run after it");
}

// ---- library redesign T4c (spec §3.1 / §3.2 / §3.7): the notes header and rows. ----
{
  const notesJs = read("library-notes.js");
  const hand = stripGeneratedRegions(libraryCss);
  check(/<div class="notes-toolbar">\s*<input type="search" id="notes-filter"[^>]*\/>\s*<\/div>/.test(libraryHtml) &&
    /<div id="notes-color-filters" class="notes-color-filters" role="group"/.test(libraryHtml) &&
    /<div class="lib-count-row" id="notes-context-bar">/.test(libraryHtml) &&
    /class="btn btn-sm ghost lib-hang-end" id="notes-select-all"/.test(libraryHtml),
    "library.html: the notes list header is not the three rows of spec §3.1 (filter / colour toggles / count row with a hung Select all)");
  check(/let _notesActiveColors = new Set\(\);/.test(notesJs) && !/_notesActiveColors\.size > 1/.test(notesJs) &&
    /_notesActiveColors = new Set\(\);\s*\n\s*_pbpNotesRender\(true\);\s*\n\s*renderNotesPanel\(\)/.test(notesJs) &&
    /function pbpNotesToggleColor\(active, color\)/.test(notesJs),
    "library-notes.js: the colour filter must be additive from an empty set (= All), with the account switch resetting it (user ruling 10-03, spec §3.2)");
  check(!/notes-hit-bar|notes-filter-dot/.test(libraryCss + notesJs + libraryHtml),
    "library: the retired colour bar / colour dot filter classes are back (spec §3.2 / §3.7)");
  check(/function pbpNotesStats\(hits, now\)/.test(notesJs) && /pbpLibRenderCount\(count, items, full\)/.test(notesJs),
    "library-notes.js: the notes count row must come from pbpNotesStats through pbpLibRenderCount");
  check(/\.notes-hit-btn \{[^}]*grid-template-columns:\s*10px minmax\(0, 1fr\)/.test(hand) &&
    /\.notes-hit-dot \{[^}]*width:\s*10px;[^}]*height:\s*10px;[^}]*border-radius:\s*var\(--lib-radius-full\)/.test(hand) &&
    /@media \(forced-colors: active\) \{\s*\.notes-hit-dot \{ forced-color-adjust: none; box-shadow: 0 0 0 1px CanvasText; \}/.test(hand),
    "library.css: the notes row must lead with a 10px radius-full dot that keeps its colour under forced colours (spec §3.7 / §7.3)");
}

// ---- library redesign T4d (spec §3.6 / §3.9 / §3.10): rows and batch rows. ----
{
  const hand = stripGeneratedRegions(libraryCss);
  check(/\.vocab-card \.notes-card-main \{[^}]*grid-template-rows:\s*var\(--lib-lh-row-title\) var\(--lib-lh-secondary\)/.test(hand) &&
    /\.vocab-card \.notes-card-top \{[^}]*padding:\s*var\(--lib-row-pad-y\) var\(--lib-row-pad-x\)/.test(hand) &&
    !/\.notes-card \{[^}]*border:/.test(hand) && !/\.vocab-card\.notes-card \{[^}]*margin-bottom/.test(hand),
    "library.css: the vocabulary row is not the two-line 8/12 grid of spec §3.6 (pitch 56 / 44), or the card frame / margin came back");
  check(!/\.notes-card\.is-error \{[^}]*(?:border-color|box-shadow)/.test(hand) &&
    /\.vocab-card\.is-error \.notes-card-top[^{]*\{ --row-bg: color-mix\(in srgb, var\(--lib-danger\) 10%, var\(--lib-bg\)\); \}/.test(hand),
    "library.css: a failed save / delete marks the row by fill only (spec §3.10) -- no inset bar, no border colour");
  // Known / Learning carry a verb label (2026-10-16), and that visible label
  // is the whole accessible name: an aria-label here would replace it, and
  // in four locales the old status word was not part of the old name (WCAG
  // 2.5.3). The full action stays in the title.
  const libDocBatch = parseHtmlDoc(libraryHtml);
  const knownBtn = libDocBatch.byId("vocab-mark-known");
  const learnBtn = libDocBatch.byId("vocab-mark-learning");
  const vSelAll = libDocBatch.byId("vocab-batch-select-all");
  const nSelAll = libDocBatch.byId("notes-batch-select-all");
  check(knownBtn?.tag === "button" && knownBtn.attrs["data-i18n"] === "vocabBatchMarkKnown" && knownBtn.attrs["data-i18n-title"] === "vocabMarkKnown" &&
    learnBtn?.tag === "button" && learnBtn.attrs["data-i18n"] === "vocabBatchMarkLearning" && learnBtn.attrs["data-i18n-title"] === "vocabMarkLearning" &&
    [knownBtn, learnBtn].every((b) => !Object.hasOwn(b.attrs, "aria-label") && !Object.hasOwn(b.attrs, "data-i18n-aria")) &&
    vSelAll?.attrs.class === "btn btn-sm ghost" && vSelAll.attrs["data-i18n"] === "vocabSelectAll" &&
    nSelAll?.attrs.class === "btn btn-sm ghost" && nSelAll.attrs["data-i18n"] === "vocabSelectAll",
    "library.html: the batch rows' Known / Learning verb buttons (name from the visible label, full action in title) or their Select all are missing (spec §3.9, §11 V28)");
}

// Library redesign T4e (spec §3.9): a keyboard row move scrolls the list
// region only far enough to keep the focused row one sp-2 (8px) off its top
// and bottom edges -- the region's scroll-padding, not each row's margin.
{
  const hand = stripGeneratedRegions(libraryCss);
  for (const region of [".vocab-list-region", ".notes-list-region"]) {
    const got = declarationValueMap(hand, region).get("scroll-padding-block");
    check(got === "var(--lib-sp-2)",
      `library.css: ${region} must carry scroll-padding-block: var(--lib-sp-2) (spec §3.9) -- a keyboard row move stops 8px short of the region's edge; got ${got ?? "nothing"}`);
  }
}

// ---- Library redesign T6a (spec §8.2 / §8.4): the group filter is a
// listbox.js float listbox. The select stays the value carrier (every handler
// and test still writes .value and listens for change); the button listbox.js
// builds is what renders, and a first-frame gate keeps the native control from
// flashing before that button exists.
{
  const libDoc = parseHtmlDoc(libraryHtml);
  const groupSel = libDoc.byId("vocab-group-filter");
  check(groupSel?.tag === "select" && groupSel.attrs["data-listbox"] === "float" && !Object.hasOwn(groupSel.attrs, "data-listbox-face") &&
    libDoc.byTag("label").some((l) => l.classes.includes("sr-only") && l.attrs.for === "vocab-group-filter"),
    "library.html: #vocab-group-filter must be a float listbox (data-listbox=\"float\", the value-box face) named by its sr-only label[for]");
  const langSels = libDoc.byTag("select").filter((s) => s.id === "vocab-language-filter");
  const languageSel = langSels[0];
  const narrowFilterBtn = libDoc.byId("vocab-filter-narrow");
  check(langSels.length === 1 && languageSel?.attrs["data-listbox"] === "float" && !Object.hasOwn(languageSel.attrs, "data-listbox-face") &&
    libDoc.byTag("label").some((l) => l.classes.includes("sr-only") && l.attrs.for === "vocab-language-filter") &&
    narrowFilterBtn?.attrs["data-i18n-aria"] === "vocabFiltersAria",
    "library.html: language filtering must reuse one named float listbox and the shared narrow filter door must name both filters");
  check(/filter\.value = groups\.includes\(previous\) \? previous : "";\s*\n(?:\s*\/\/[^\n]*\n)*\s*window\.pbpListboxSync\?\.\(filter\);/.test(libraryVocabJs),
    "library-vocab.js: _pbpVocabRefreshGroupOptions must re-sync the group listbox right after it rewrites the options and the value -- a refresh that drops the chosen group would otherwise leave the button naming it");
  const hand = stripGeneratedRegions(libraryCss).replace(/\/\*[\s\S]*?\*\//g, "");
  check(declarationValueMap(hand, ".vocab-filter-set > .listbox[hidden]").get("display") === "none",
    "library.css: a hidden language listbox must release its width instead of retaining the primitive's author display");
  check(declarationValueMap(hand, "html:not([data-listbox-ready]) select[data-listbox]").get("visibility") === "hidden" &&
    declarationValueMap(hand, "select[data-listbox]").get("height") === "var(--lib-control-h)" &&
    declarationValueMap(hand, ".listbox-btn").get("height") === "var(--lib-control-h)",
    "library.css: the listbox first-frame gate is gone, or the native select and its button no longer share one height (spec §8.4: invisible until listbox.js marks <html data-listbox-ready>, then swapped without a shift)");
  const pop = declarationValueMap(hand, ".listbox-pop[popover]");
  check(pop.get("position") === "fixed" && pop.get("inset") === "auto" && pop.get("margin") === "0" && pop.get("color") === "var(--lib-fg)",
    "library.css: .listbox-pop[popover] lost its UA reset (fixed, inset / margin reset) or its --lib-fg ink -- the UA's CanvasText would repaint the option text");
  const forcedEdge = parseStyleRules(hand).filter(inForcedColors).some((r) => r.selectors.includes(".listbox-btn") && r.selectors.includes(".listbox-pop") &&
    parseDeclarations(r.body).some((d) => d.property === "border-color" && d.value.trim() === "ButtonText"));
  check(forcedEdge,
    "library.css: forced colours drop the listbox button's and popover's edge -- `.listbox-btn, .listbox-pop { border-color: ButtonText; }` belongs inside @media (forced-colors: active) (spec §7.3)");
  // A deleted selector stays deleted (comments stripped above, same reasoning
  // as the .lib-tab check further up).
  check(!/\.vocab-filter-row select\b/.test(hand),
    "library.css: a hand rule still targets `.vocab-filter-row select` -- the group filter renders as .listbox-btn since T6, and the lookup language is `.vocab-lookup-bar select` until T7");
}

// ---- Library redesign T6b (spec §3.3 / §8.3): the sort control is one menu
// button -- the hidden #vocab-sort carrier drawn by listbox.js's ghost face.
// ↓ is always descending and ↑ always ascending; the short word and the arrow
// come from the selected option, and the accessible name is the label plus a
// hidden span naming the short word and the full order (WCAG 2.5.3).
{
  const libraryJs = read("library.js");
  const libDoc = parseHtmlDoc(libraryHtml);
  const sortSel = libDoc.byId("vocab-sort");
  check(sortSel?.tag === "select" && sortSel.attrs["data-listbox"] === "float" && sortSel.attrs["data-listbox-face"] === "ghost" &&
    sortSel.attrs["aria-labelledby"] === "vocab-sort-label vocab-sort-face" && Object.hasOwn(sortSel.attrs, "hidden"),
    "library.html: #vocab-sort must be the hidden carrier of a ghost float listbox labelled by \"vocab-sort-label vocab-sort-face\"");
  check(/<label class="sr-only" id="vocab-sort-label" for="vocab-sort" data-i18n="vocabSortAria">/.test(libraryHtml) &&
    /<span class="sr-only" id="vocab-sort-face"><\/span>/.test(libraryHtml),
    "library.html: the sort trigger's name parts are missing (sr-only label#vocab-sort-label, empty span#vocab-sort-face)");
  const VALID_SORT_VALUES = new Set(["latest", "oldest", "az", "za"]);
  const faces = Object.fromEntries((sortSel ? sortSel.children : [])
    .filter((o) => o.tag === "option" && VALID_SORT_VALUES.has(o.attrs.value))
    .map((o) => [o.attrs.value, { icon: o.attrs["data-face-icon"], label: o.attrs["data-face-label"] }]));
  check(JSON.stringify(Object.fromEntries(Object.entries(faces).map(([k, v]) => [k, v.icon]))) === JSON.stringify({ latest: "arrowDownLine", oldest: "arrowUpLine", az: "arrowUpLine", za: "arrowDownLine" }) &&
    Object.values(faces).every((f) => !!f.label) && faces.latest.label === faces.oldest.label && faces.az.label === faces.za.label && faces.latest.label !== faces.az.label,
    `library.html: the sort options' faces drifted (spec §3.3: ↓ descending, ↑ ascending -- latest / za arrowDownLine, oldest / az arrowUpLine; one English data-face-label per dimension) -- got ${JSON.stringify(faces)}`);
  check(/function _pbpVocabSyncSortFace\(\) \{[\s\S]{0,900}t\("librarySortFaceAria", short, full\)[\s\S]{0,400}window\.pbpListboxSync\?\.\(select\);/.test(libraryVocabJs) &&
    /_vocabSortSelect\.addEventListener\("change", \(\) => \{[\s\S]{0,400}_pbpVocabSyncSortFace\(\);/.test(libraryVocabJs) &&
    /applyI18n\(\);[\s\S]{0,600}_pbpVocabSyncSortFace\(\)/.test(libraryJs),
    "library: the sort trigger's face is not re-synced on change, or not re-run after applyI18n (library-vocab.js labels it at parse time, before a manual UI language is loaded)");
  check(!/vocab-sort-seg|vocab-sort-time|vocab-sort-alpha|class="[^"]*\bvocab-sort-btn\b/.test(libraryHtml) &&
    !/_pbpVocabSyncSortSeg|PBP_VOCAB_SORT_DIMS/.test(libraryVocabJs + libraryJs) &&
    !/\.vocab-sort-seg\b|\.vocab-sort-btn\b/.test(stripGeneratedRegions(libraryCss).replace(/\/\*[\s\S]*?\*\//g, "")),
    "library: the retired sort segment is back (markup, sync function, direction table or CSS)");
  const trig = declarationValueMap(stripGeneratedRegions(libraryCss).replace(/\/\*[\s\S]*?\*\//g, ""), ".listbox-trigger");
  check(trig.get("flex-direction") === "row-reverse" && trig.get("white-space") === "nowrap",
    "library.css: .listbox-trigger must put the word before the arrow (row-reverse) and never break it (nowrap -- a CJK word's min-content is one character, so the G7 oracle's min-content row under-measured the button)");
  check(!isValueBoxSelector("#vocab-sort-btn") && !isValueBoxSelector(".listbox-trigger") && !isValueBoxSelector(".listbox-trigger.btn.ghost:hover"),
    "ui-contract-tests.mjs: the value-box model treats the ghost sort trigger as a value box -- it is a .btn (spec §8.3)");
}

// ---- Library redesign T7a (spec §4.1, §4.8-§4.10, §8.4): the dictionary
// reference column. One static section in the detail sheet holds the lookup
// row and one result host; the word's own language and the lookup language
// are one list box (the relookup select is gone); the tail with the
// destructive action follows it. DOM order is the Tab order.
{
  const libDoc = parseHtmlDoc(libraryHtml);
  const paneEl = libDoc.byId("vocab-detail-pane");
  const paneDesc = paneEl ? htmlDescendants(paneEl) : [];
  const order = [
    paneDesc.find((n) => n.classes.includes("vocab-sheet")),
    ...["vocab-detail-empty", "vocab-detail", "vocab-ref", "vocab-ref-label", "vocab-lookup-bar", "vocab-ref-result", "vocab-detail-tail"]
      .map((id) => paneDesc.find((n) => n.id === id)),
  ].map((n) => (n ? n.order : -1));
  check(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])),
    `library.html: the detail pane lost the spec §4.1 order (.vocab-sheet > cover, #vocab-detail, #vocab-ref > label + lookup row + #vocab-ref-result, then #vocab-detail-tail) -- DOM order is the Tab order: ${JSON.stringify(order)}`);
  const langSel = libDoc.byId("vocab-lookup-lang");
  check(langSel?.tag === "select" && langSel.attrs["data-listbox"] === "float" && !Object.hasOwn(langSel.attrs, "data-listbox-face") &&
    libDoc.byTag("label").some((l) => l.classes.includes("sr-only") && l.attrs.for === "vocab-lookup-lang" && l.attrs["data-i18n"] === "dictLangAria"),
    "library.html: #vocab-lookup-lang must be a float value-box listbox named by its sr-only label[for] (spec §8.4)");
  const goBtn = libDoc.byId("vocab-lookup-go");
  check(goBtn?.tag === "button" && goBtn.attrs.class === "btn" && goBtn.attrs["data-i18n"] === "libraryLookupGo",
    "library.html: #vocab-lookup-go must be the md text button \"Look up\" (spec §4.8), not an sm icon button");
  check(!/className = "xp-dict-(?:lang|head)"/.test(libraryVocabJs) && !/\bslot\.replaceChildren\(/.test(libraryVocabJs),
    "library-vocab.js: the relookup language select / head is built again, or a slot is replaceChildren()'d (rules/dict-pack.md slot invariant)");
  check(/detail\.replaceChildren\(frag\);\s*\n\s*\$id\("vocab-detail-tail"\)\.replaceChildren\(footer\);/.test(libraryVocabJs) &&
    /footer\.className = "vocab-detail-footer";/.test(libraryVocabJs),
    "library-vocab.js: the closing row is no longer the tail's own footer.vocab-detail-footer, rebuilt right after #vocab-detail (spec §4.1)");
  const host = fnBodyChecked(libraryVocabJs, "function _pbpVocabStatusHost(detailReady) {");
  check(host.includes('document.querySelector("#vocab-detail-tail .vocab-detail-footer")') &&
    !host.includes("#vocab-detail .vocab-detail-footer") && !host.includes("_pbpVocabNarrowMode()") &&
    /insertBefore\(el, save\)/.test(host),
    "library-vocab.js: _pbpVocabStatusHost must host #vocab-status in the tail's footer whenever the detail is ready, at any width, between the delete and Save (spec §4.7)");
  check(/const listGone = [^;]*getClientRects\(\)\.length === 0/.test(host) && /!listGone && batch/.test(host) &&
    /if \(detailReady !== undefined\) _vocabStatusDetailReady = !!detailReady;/.test(host),
    "library-vocab.js: _pbpVocabStatusHost must take the batch row's slot only while the list pane is rendered -- narrow detail takes it off the page (spec §4.7 \"batch row visible\") -- and an undefined detailReady must keep the last readiness (T4b re-home)");
  const idleNode = jsDeclNode(libraryVocabJs, "_pbpVocabRenderRefIdle");
  const idleClickFn = astFirst(idleNode, (n) =>
    n.type === "CallExpression" && memberPropAst(n.callee) === "addEventListener" &&
    staticStrAst(n.arguments[0]) === "click" && isJsFnNode(n.arguments[1]) && n.arguments[1].async === true)?.arguments[1] || null;
  check(!!idleClickFn, "library-vocab.js: missing _pbpVocabRenderRefIdle click handler");
  const idleFirstAwait = astFirst(idleClickFn?.body, (n) => n.type === "AwaitExpression", { sameFunction: true });
  const firstAwait = idleFirstAwait ? libraryVocabJs.slice(idleFirstAwait.argument.range[0], idleFirstAwait.argument.range[1]).trim() : "";
  check(firstAwait === 'chrome.permissions.request({ origins: [PBP_DICT_ORIGIN + "/*"] })',
    `library-vocab.js: the lookup button's first await must be chrome.permissions.request (the user gesture is spent by any earlier await) -- got ${JSON.stringify(firstAwait)}`);
  check(!fnBodyChecked(libraryVocabJs, "function _pbpVocabReconcileDetail() {").includes("vocab-detail-dict"),
    "library-vocab.js: _pbpVocabReconcileDetail still carries dictionary nodes -- #vocab-ref-result is static and a same-word refresh never rebuilds it");
  check(/function _pbpVocabRenderDetail\(w, enterNarrow, reconcileOnly = false\) \{[\s\S]{0,2400}?const changed = nextId !== _pbpVocabDetailWordId;[\s\S]{0,200}?if \(changed\) _pbpVocabResetRef\(w \|\| null, reconcileOnly\);/.test(libraryVocabJs),
    "library-vocab.js: only a CHANGE of the open entry may reset the dictionary column (a refresh or a second activation of the same word keeps the result and its run)");
  const hand = stripGeneratedRegions(libraryCss).replace(/\/\*[\s\S]*?\*\//g, "");
  check(!/\.xp-dict-(?:lang|head)\b/.test(hand) && !/\.vocab-lookup-bar select\b/.test(hand) && !/\.vocab-filter-toolbar select\b/.test(hand),
    "library.css: a hand rule still styles the retired relookup select / head or a native lookup select");
  // Same-word does not imply repeated pronunciation: an offline pack may
  // supply the first reading for a word saved without one. Browser cases
  // cover missing/different/identical heading IPA; the CSS contract checks
  // the marker they exercise and excludes the old unconditional hide.
  check(declarationValueMap(hand, "#vocab-ref-result [data-repeated-ipa]").get("display") === "none" &&
    declarationValueMap(hand, "#vocab-ref-result[data-same-word] :is(.xp-dict-ipa, .xp-dict-ipa-tag)").get("display") !== "none",
    "library.css: only IPA and tags marked data-repeated-ipa may be hidden; same-word alone must keep newly available pronunciation visible");
  const connectDecl = declarationValueMap(hand, "#vocab-ref-result .xp-dict-connect");
  check(connectDecl.get("border-radius") === "var(--lib-radius-md)" && connectDecl.get("background") === "var(--lib-btn-bg)",
    "library.css: the dictionary connect button lost its scoped rule, went back to a literal radius (spec §4.9: --lib-radius-md) or stopped using the .btn fill (Soft Fill)");
  // One retry for one action (critique round 3, 2026-10-20): the page's own
  // "Look up again" stays; md-dict's Retry beside it is not shown.
  check(declarationValueMap(hand, "#vocab-ref-result .xp-retry").get("display") === "none" &&
    /foot\.className = "vocab-ref-foot";/.test(libraryVocabJs),
    "library.css: md-dict's Retry shows beside the page's own Look up again -- two buttons for the same action");
  // A message is the dictionary section's whole answer (critique round 4,
  // 2026-10-20): body ink, and its Wiktionary exit close under it rather than
  // the block gap (sp-4) that parts a source line from an entry.
  check(declarationValueMap(hand, "#vocab-ref-result .xp-dict-msg").get("color") === "var(--lib-fg)" &&
    declarationValueMap(hand, "#vocab-ref-result .xp-dict-msg + .xp-dict-src").get("margin-top") === "var(--lib-sp-1)" &&
    declarationValueMap(hand, "#vocab-ref-result .xp-dict-src").get("margin-top") === "var(--lib-sp-4)",
    "library.css: a dictionary message went back to muted ink, or its Wiktionary exit to the block gap (sp-4) that parts a source line from an entry (a failure read as three unrelated pieces)");
}

// ---- Library redesign T7b (spec §4.2-§4.7, §4.11, §6.5): the word's main
// column, the cover and the sheet's container tiers.
{
  const hand = stripGeneratedRegions(libraryCss).replace(/\/\*[\s\S]*?\*\//g, "");
  // css-syntax's declarationValueMap matches one selector of a rule's list, in
  // one at-rule context: the tier rules live inside @container blocks.
  const tier = (w, sel) => declarationValueMap(hand, sel, { context: [`@container lib-detail (min-width: ${w}px)`] });
  check(tier(1000, ".vocab-sheet").get("grid-template-columns") === "var(--lib-hang-w) minmax(0, var(--lib-main-max))" &&
    tier(1464, ".vocab-sheet").get("grid-template-columns") === "var(--lib-hang-w) var(--lib-main-max) var(--lib-sp-8) minmax(var(--lib-ref-min), var(--lib-ref-max))" &&
    tier(1464, ".vocab-sheet").get("grid-template-rows") === "auto 1fr" &&
    !/@container lib-detail \(min-width: (?:1280|1376|1440)px\)/.test(hand) &&
    declarationValueMap(hand, ".vocab-sheet > [hidden]").get("display") === "none",
    "library.css: the vocabulary sheet lost its spec §4.2 tiers (1000: 112 | 840; 1464: 112 | 840 fixed | 64 | 448-720 with rows auto 1fr -- spec appendix 10-05, main column first) or its [hidden] guard");
  // 1464 = hang + main + gap + the dictionary column's minimum: the tier
  // starts exactly where the fixed main column and the column's minimum fit.
  const rootVars = declarationValueMap(hand, ":root");
  const pxToken = (name) => {
    const m = /^(\d+)px$/.exec(rootVars.get(name) || "");
    return m ? Number(m[1]) : NaN;
  };
  check(1464 === ["--lib-hang-w", "--lib-main-max", "--lib-sp-8", "--lib-ref-min"]
    .reduce((sum, k) => sum + pxToken(k), 0),
    "library.css: the dictionary column's 1464 tier no longer equals --lib-hang-w + --lib-main-max + --lib-sp-8 + --lib-ref-min -- move the @container threshold with the tokens (spec appendix 10-05)");
  check(tier(1000, ".vocab-ref > #vocab-lookup-bar").get("grid-row") === "1" && tier(1000, ".vocab-ref > #vocab-ref-result").get("grid-row") === "2" &&
    tier(1464, ".vocab-ref > .lib-hang-label").get("grid-row") === "auto" && tier(1464, ".vocab-ref > .lib-hang-label").get("grid-column") === "auto",
    "library.css: the dictionary label's rows are left to auto-placement again (1000 tier: lookup row 1, result row 2; 1464 tier: the label's 1000-tier placement reset to auto) -- diag-hang-order §5 B");
  for (const [w, px] of [[640, 44], [1000, 56], [1464, 72]]) {
    check(tier(w, ".vocab-detail-term").get("font-size") === `${px}px` && tier(w, ".lib-cover-title").get("font-size") === `${px}px`,
      `library.css: the headword / cover title is not ${px}px from a ${w}px detail (spec §4.2 display tiers)`);
  }
  check(declarationValueMap(hand, ".vocab-detail-term.lib-first-line").get("margin-top") === "calc(-0.5 * (1.15 - 1) * 1em)" &&
    declarationValueMap(hand, ".lib-cover-title.lib-first-line").get("margin-top") === "calc(-0.5 * (1.15 - 1) * 1em)" &&
    tier(1464, ".vocab-ref > .lib-hang-label.lib-first-line").get("margin-top") === "calc((16px - 24px) / 2)",
    "library.css: a display first line pulls up by something other than its half-leading (spec §6.5: 0.075em at line-height 1.15, 4px for 16/24) -- more clips CJK ink in the scroll box");
  check(["zh", "ja", "ko"].every((lang) => [".vocab-detail-term", ".lib-cover-title"].every((el) =>
    declarationValueMap(hand, `${el}.lib-first-line:lang(${lang})`).get("margin-top") === "0")),
    "library.css: a CJK display first line pulls up again -- a CJK face's ascent + descent exceeds 1em, and under the CI font even the half-leading pull-up clipped its ink (render-audit G4, T7b)");
  // The notes page title has no lang (spec S5), so library-notes.js marks a
  // CJK title by content (classList.add, a form the vocabulary lint reads);
  // the marked title must not pull up (T9d fix 1).
  check(declarationValueMap(hand, ".notes-detail-source.lib-cjk").get("margin-top") === "0" &&
    read("library-notes.js").includes("const PBP_NOTES_CJK_RE = /[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]/u;") &&
    read("library-notes.js").includes('if (PBP_NOTES_CJK_RE.test(label)) title.classList.add("lib-cjk");'),
    "library.css / library-notes.js: a CJK notes page title pulls up again, or the Han / kana / Hangul test that marks it with .lib-cjk changed -- under the CI font the 4px pull-up clipped its ink 1.3px above the pane (render-audit G4 notes-solo, T9d)");
  // Chrome's datalist arrow on the group input (list="vocab-group-list") is a
  // UA pseudo-element no DOM read reaches, so the rule that centres it is
  // pinned here: it inherits the generated px line-height (= the box) and
  // without its own unitless 1 it sat below the text and the +/- steppers
  // (user report 2026-10-06, the first redesign build; `normal` still left
  // it 2-2.75px low on library.html).
  check(declarationValueMap(hand, '.vocab-group-unit > input[type="text"]::-webkit-calendar-picker-indicator').get("line-height") === "1",
    "library.css: the group input's datalist arrow lost its own line-height: 1 -- it inherits the box-high px line-height and drops below the +/- steppers");
  check(declarationValueMap(hand, ".vocab-note-input:placeholder-shown:not(:focus)").get("overflow") === "hidden" &&
    /^calc\(var\(--lib-lh-body\) \+ 20px\)$/.test(declarationValueMap(hand, ".vocab-note-input:placeholder-shown:not(:focus)").get("height") || "") &&
    declarationValueMap(hand, ".vocab-note-input:focus").get("min-height") === "96px" &&
    declarationValueMap(hand, ".vocab-note-input").get("min-height") === "64px",
    "library.css: the note box lost one of its three heights (one line empty and unfocused, 96 focused, content-sized from 64; spec §4.6)");
  const note = fnBodyChecked(libraryVocabJs, "function _pbpVocabBuildNoteEditor(w) {");
  check(note.includes('noteInput.placeholder = t("libraryNotePlaceholderShort");') &&
    note.includes('noteInput.title = t("libraryNotePlaceholder");') &&
    /noteInput\.addEventListener\("blur", \(\) => \{[\s\S]{0,200}noteSave\.click\(\)/.test(note),
    "library-vocab.js: the note box lost its short invitation, full guidance or save-on-leave behavior");
  check(!/id="vocab-detail-empty"[^>]*data-i18n=/.test(libraryHtml) &&
    /<div id="vocab-detail-empty" class="lib-cover">\s*<h2 class="lib-cover-title lib-first-line"><\/h2>\s*<p class="lib-cover-lead"><\/p>\s*<p class="lib-cover-hint" data-i18n="libraryVocabCoverHint">/.test(libraryHtml),
    "library.html: the vocabulary cover must be title + stats + hint with data-i18n on the hint only (applyI18n would overwrite a container whole; spec §4.11)");
  const cover = fnBodyChecked(libraryVocabJs, "function _pbpVocabRenderCover() {");
  check(cover.includes("pbpLibSplitCount(") && cover.includes("pbpLibFillCount(") && !/innerHTML/.test(cover),
    "library-vocab.js: the cover's numbers must be bolded by the sentinel split, never by string building or innerHTML (spec §3.5)");
  check(fnBodyChecked(libraryVocabJs, "function _pbpVocabDetailFocusTargets(el) {").includes('".vocab-detail-status"') &&
    !libraryVocabJs.includes("vocab-detail-actions"),
    "library-vocab.js: the status button lost its vocab-detail-status focus target, or the retired .vocab-detail-actions row is back");
}

// ---- Library redesign T7c (spec §4.8 open-to-look-up, user ruling 10-03):
// opening a saved word looks it up local-first; online only with a grant that
// already exists, after a 250ms dwell; nothing late is ever written; and the
// privacy page says so in the same commit.
{
  const auto = fnBodyChecked(libraryVocabJs, "async function _pbpVocabAutoLookup(w) {");
  const probe = fnBodyChecked(libraryVocabJs, "async function _pbpVocabLocalProbe(term, lang, signal) {");
  check(auto.length > 0 && probe.length > 0 && auto.includes(".contains({ origins: [PBP_DICT_ORIGIN + \"/*\"] })") &&
    !/permissions\.request\(|\.request\(\{/.test(auto + probe) && !/\bfetch\(/.test(probe) && !/_pbpVocabDictRun\(/.test(probe),
    "library-vocab.js: open-to-look-up may only ask permissions.contains (never request), and its local probe neither fetches nor runs the chain (spec §4.8 rules 1-3)");
  check(/const PBP_VOCAB_AUTO_ONLINE_DELAY_MS = 250;/.test(libraryVocabJs) && auto.includes("PBP_VOCAB_AUTO_ONLINE_DELAY_MS"),
    "library-vocab.js: the online step of open-to-look-up lost its 250ms dwell (spec §11 I13)");
  const staleChecks = (auto.match(/if \(stale\(\)\) return "stale";/g) || []).length;
  check(/const stale = \(\) => signal\.aborted \|\| _pbpVocabDetailWordId !== wordId \|\|/.test(auto) && staleChecks >= 3,
    `library-vocab.js: open-to-look-up must re-check the run, the open word and the owner after every await before it writes (found ${staleChecks} re-checks)`);
  check(!/_pbpVocabRelookedWordId = /.test(auto) && /if \(w\) _pbpVocabAutoLookup\(w\)\.catch\(/.test(fnBodyChecked(libraryVocabJs, "function _pbpVocabResetRef(w, reconcileOnly = false) {")),
    "library-vocab.js: a word switch must start open-to-look-up, and that path must never mark the word as looked up by hand");
  const privacy = read("docs/privacy.md");
  check(privacy.includes("opening a saved word on that page also looks it up automatically when no installed offline dictionary has an entry for it") &&
    privacy.includes("(opening a saved word never asks for this grant)") &&
    privacy.includes("Opening a saved word on that page can also trigger the existing automatic lookup after permission has been granted") &&
    privacy.includes("opening a saved word on the Library page can also look it up automatically") &&
    !privacy.includes("The lookup is never contacted automatically or in the background"),
    "docs/privacy.md: the Free Dictionary API passages no longer describe open-to-look-up (spec §4.10; the Summary, Network Requests, Permissions and Third-Party change with the code)");
}

// ---- T8 notes detail (spec docs/superpowers/specs/2026-10-03-library-
// redesign-design.md §5). Static wiring the render oracle and the test page
// cannot see on their own. ----
{
  const notesJs = read("library-notes.js");
  const hand = stripGeneratedRegions(libraryCss);
  check(/\n\.notes-sheet \{\n  display: grid;\n  grid-template-columns: minmax\(0, var\(--lib-excerpt-max\)\);/.test(hand) &&
    /@container lib-detail \(min-width: 1000px\) \{\n  \.notes-sheet \{ grid-template-columns: var\(--lib-hang-w\) minmax\(0, var\(--lib-excerpt-max\)\); \}/.test(hand),
    "library.css: the notes sheet lost its one-column (C < 1000) or hang-column (C >= 1000) template -- spec §5.2");
  check(!/_pbpNotesFormatDate/.test(notesJs) && !/notes-sib\b/.test(notesJs) && !/\.notes-sib\b/.test(hand),
    "library-notes.js/library.css: the retired date helper or the old same-page jump list is back -- every date goes through pbpLibFormatDay/Time (spec §5.3) and the page's other highlights are excerpts (§5.4)");
  check([1, 2, 3, 4, 5].every((n) => hand.includes(`.lib-mark.notes-c${n} { --hl-mark: var(--lib-note-mark-c${n}); }`)) &&
    /\.lib-mark \{\n  background: linear-gradient\(transparent 0 48%, var\(--hl-mark\) 48% 88%, transparent 88%\);/.test(hand) &&
    /@media \(forced-colors: active\) \{\n  \.lib-mark \{ background: none; text-decoration: underline 2px; text-underline-offset: 2px; \}/.test(hand),
    "library.css: the highlighter no longer reads the composer's capped --lib-note-mark-cN, lost its half-height band, or lost its forced-colours underline (spec §5.4 / §6.4 / §7.3)");
  check(!/\.notes-detail-footer > \.notes-detail-delete[^{]*\{[^}]*margin-left:\s*auto/.test(libraryCss) &&
    /footer\.className = "notes-detail-footer"/.test(notesJs) && !/lib-section notes-detail-footer/.test(notesJs),
    "library.css/library-notes.js: the notes footer delete is pushed right again or the footer is back on .lib-section -- it hangs at the start of the main column (spec §5.6)");
  // Focus restore: both rebuild paths (refresh, language switch) go through
  // one snapshot / restore pair; the snapshot skips the layout-only is-stacked
  // and the restore keys excerpt controls on data-notes-key. Read off the two
  // function bodies, not the file, so a comment cannot satisfy it.
  const noComments = (src) => src.replace(/^\s*\/\/.*$/gm, "");
  const fnBody = (name) => noComments(fnBodyChecked(notesJs, "\nfunction " + name + "("));
  const refreshBody = noComments(fnBodyChecked(notesJs, "\nasync function _pbpNotesRefreshPreservingState("));
  check((notesJs.match(/className = "btn btn-sm danger ghost lib-hang-start notes-detail-delete"/g) || []).length === 1 &&
    refreshBody.includes("_pbpNotesCaptureView()") &&
    notesJs.includes("const detailFocus = focusedRow ? null : _pbpNotesDetailFocusSnapshot();") &&
    /_pbpNotesRestoreDetailFocus\(/.test(refreshBody) &&
    /c !== "is-stacked"/.test(fnBody("_pbpNotesDetailFocusSnapshot")) &&
    /\[data-notes-key=/.test(fnBody("_pbpNotesRestoreDetailFocus")),
    "library-notes.js: the page delete lost its identity class in the last position, or the detail focus restore stopped keying excerpt controls on data-notes-key / started keying on the layout-only is-stacked (spec §5.1)");
  const notesRootVars = declarationValueMap(hand, ":root");
  const notesPxToken = (name) => {
    const m = /^(\d+)px$/.exec(notesRootVars.get(name) || "");
    return m ? Number(m[1]) : NaN;
  };
  check(/@container lib-detail \(min-width: 1312px\) \{\n  \.notes-sheet \{ grid-template-columns: var\(--lib-hang-w\) var\(--lib-excerpt-max\) var\(--lib-sp-8\) minmax\(var\(--lib-side-min\), var\(--lib-side-max\)\); \}/.test(hand) &&
    1312 === ["--lib-hang-w", "--lib-excerpt-max", "--lib-sp-8", "--lib-side-min"]
      .reduce((sum, k) => sum + notesPxToken(k), 0) &&
    hand.includes(".notes-sheet > .notes-page-side { display: block; grid-column: 4; grid-row: 1 / span var(--notes-rows); align-self: start; }") &&
    notesJs.includes('detail.style.setProperty("--notes-rows", String(pageHits.length + 2));'),
    "library.css/library-notes.js: the 'this page' column lost its explicit placement (column 4, rows 1 / span --notes-rows = excerpts + 2) -- left to DOM order it would follow the excerpts (spec §5.2, I12), or its tier stopped being --lib-hang-w + --lib-excerpt-max + --lib-sp-8 + --lib-side-min = 1312 beside a fixed excerpt column (T8f fix round 1)");
  check(/<div class="lib-cover" id="notes-detail-empty">/.test(libraryHtml) &&
    /<h2 class="lib-cover-title lib-first-line" data-i18n="tabNotes">/.test(libraryHtml) &&
    /<p class="lib-cover-hint" data-i18n="libraryNotesDetailEmpty">/.test(libraryHtml),
    "library.html: the notes cover lost its title / statistics / hint anatomy, or data-i18n moved back onto #notes-detail-empty (applyI18n would flatten the cover into one sentence, spec §4.11 / §5.7)");
}

// ---- Library redesign T8f (diag-hang-order §3 A / §6.6): a class or an
// inline value written from a JS measurement is styled only where that
// measurement holds. The 10-05 bug: _pbpNotesStackLabels stacks a label only
// while its excerpt is a grid (C >= 1000), but the .is-stacked rule sat
// outside that container tier -- a class left over from a wider width turned
// the label above its quote into a right-aligned, one-line-high column whose
// second line ran over the quote. Each registry entry names the function, the
// line of it that decides (the premise), and the CSS that makes the premise
// true; the gate derives the container tier from that CSS rather than typing
// it, and requires every rule styling the class, and every consumer of the
// custom properties the function writes, to sit inside that tier.
{
  const MEASURED_LAYOUT = [
    { file: "library-notes.js", fn: "_pbpNotesStackLabels", classes: ["is-stacked"], vars: ["--notes-hang-min"],
      premise: { js: /if \(getComputedStyle\(ex\)\.display !== "grid"\) return false;/,
        css: { selector: ".notes-sheet > .notes-excerpt", property: "display", value: "grid" } } },
  ];
  const sources = { "library.js": read("library.js"), "library-vocab.js": libraryVocabJs, "library-notes.js": read("library-notes.js") };
  const stripLineComments = (src) => src.replace(/^\s*\/\/.*$/gm, "");
  const fnOf = (src, name) => stripLineComments(fnBodyChecked(src, "\nfunction " + name + "("));
  // Contexts (at-rule chains) in which `premise.css` holds, then every rule
  // naming one of the classes, or consuming one of the vars, outside them.
  const measuredOffenders = (css, entry) => {
    const rules = parseStyleRules(css);
    const { selector, property, value } = entry.premise.css;
    const holds = rules.filter((r) => r.selectors.includes(selector) &&
      parseDeclarations(r.body).some((d) => d.property === property && d.value === value)).map((r) => r.context);
    if (!holds.length) return [`no rule makes ${selector} ${property}: ${value}`];
    const inside = (ctx) => holds.some((h) => h.length <= ctx.length && h.every((item, i) => item === ctx[i]));
    const classRe = new RegExp(`\\.(?:${entry.classes.map((c) => c.replace(/[-]/g, "\\-")).join("|")})(?![\\w-])`);
    const varRe = new RegExp(`var\\(\\s*(?:${entry.vars.join("|")})\\b`);
    return rules
      .filter((r) => (r.selectors.some((s) => classRe.test(s)) || varRe.test(r.body)) && !inside(r.context))
      .map((r) => `${r.selectorText} at ${r.context.join(" > ") || "the top level"}`);
  };
  // The function writes its result only as the registered classes and
  // custom properties: no inline layout property (a min-height left inline
  // outlives the tier it was measured in exactly like a class does).
  const staticStr = (n) => {
    if (!n) return null;
    if (n.type === "Literal" && typeof n.value === "string") return n.value;
    if (n.type === "TemplateLiteral" && n.expressions.length === 0) return n.quasis[0]?.value?.cooked ?? null;
    return null;
  };
  const inlineOffenders = (codeOrNode, entry) => {
    const out = [];
    const ast = typeof codeOrNode === "string" ? parseJsSnippet(codeOrNode) : codeOrNode;
    const unchain = (n) => (n?.type === "ChainExpression" ? n.expression : n);
    walkJsAst(ast, (node) => {
      if (node.type === "AssignmentExpression") {
        const lhs = unchain(node.left);
        if (lhs?.type !== "MemberExpression") return;
        const obj = unchain(lhs.object);
        const prop = lhs.computed ? staticStr(lhs.property) : lhs.property?.name;
        if (prop === "className") out.push("className =");
        if (obj?.type === "MemberExpression" && !obj.computed && obj.property?.name === "classList" &&
            (lhs.computed || prop === "value")) {
          out.push("classList.value =");
        }
        if (obj?.type === "MemberExpression" && !obj.computed && obj.property?.name === "style") {
          if (lhs.computed && prop === null) out.push("style[<dynamic>] =");
          else if (prop && !["setProperty", "removeProperty", "getPropertyValue"].includes(prop)) {
            out.push(`style.${prop} =`);
          }
        }
      } else if (node.type === "CallExpression") {
        const cal = unchain(node.callee);
        if (cal?.type !== "MemberExpression") return;
        const method = cal.computed ? staticStr(cal.property) : cal.property?.name;
        const obj = unchain(cal.object);
        if ((method === "setProperty" || method === "removeProperty" || (cal.computed && method === null)) &&
            obj?.type === "MemberExpression" && !obj.computed && obj.property?.name === "style") {
          const s0 = staticStr(node.arguments[0]);
          if (method === null || s0 === null || !entry.vars.includes(s0)) {
            out.push(`style property ${s0 ?? "<dynamic>"}`);
          }
        } else if (obj?.type === "MemberExpression" && !obj.computed && obj.property?.name === "classList") {
          if (method === "add" || method === "replace") {
            const args = method === "replace" ? node.arguments.slice(1) : node.arguments;
            if (!args.length) out.push("class <empty>");
            for (const arg of args) {
              const s = staticStr(arg);
              if (s === null || !entry.classes.includes(s)) out.push(`class ${s ?? "<dynamic>"}`);
            }
          } else if (method === "toggle") {
            const s0 = staticStr(node.arguments[0]);
            if (s0 === null || !entry.classes.includes(s0)) out.push(`class ${s0 ?? "<dynamic>"}`);
          } else if (cal.computed && method === null) {
            out.push("class <dynamic>");
          }
        } else if (method === "setAttribute") {
          const s0 = staticStr(node.arguments[0]);
          if (s0 === null) out.push("setAttribute(<dynamic>)");
          else if (/^(?:class|style)$/i.test(s0)) out.push(`setAttribute("${s0.toLowerCase()}")`);
        }
      }
    });
    return out;
  };
  // Synthetic proof that the gate catches the 10-05 shape and passes the fix.
  const premiseCss = "@container lib-detail (min-width: 1000px) { .notes-sheet > .notes-excerpt { display: grid; } }\n";
  const entry0 = MEASURED_LAYOUT[0];
  const topLevel = measuredOffenders(premiseCss + ".notes-excerpt-label.is-stacked { height: 16px; }", entry0);
  const noPremise = measuredOffenders(".notes-excerpt-label.is-stacked { height: 16px; }", entry0);
  check(topLevel.length === 1 && topLevel[0].endsWith("at the top level") &&
    measuredOffenders(premiseCss.replace("} }", "} .notes-excerpt-label.is-stacked { height: 16px; } }"), entry0).length === 0 &&
    measuredOffenders(premiseCss.replace("} }", "} @media (forced-colors: active) { .notes-excerpt-label.is-stacked { color: CanvasText; } } }"), entry0).length === 0 &&
    measuredOffenders(premiseCss + ".notes-sheet > .notes-excerpt { min-height: var(--notes-hang-min, auto); }", entry0).length === 1 &&
    measuredOffenders(premiseCss + "@container lib-detail (min-width: 640px) { .notes-excerpt-label.is-stacked { height: 16px; } }", entry0).length === 1 &&
    // Without the premise rule the gate cannot place the tier at all and must
    // say so -- not pass, and not blame the rule for the wrong reason.
    noPremise.length === 1 && noPremise[0].startsWith("no rule makes .notes-sheet > .notes-excerpt display: grid") &&
    inlineOffenders('ex.style.minHeight = h + "px";', entry0).length === 1 &&
    inlineOffenders('ex.style["minHeight"] = h + "px";', entry0).join() === "style.minHeight =" &&
    inlineOffenders('ex.style.cssText = "min-height: 40px";', entry0).join() === "style.cssText =" &&
    inlineOffenders('ex.setAttribute("style", "min-height: 40px");', entry0).join() === 'setAttribute("style")' &&
    inlineOffenders('ex.setAttribute("STYLE", "min-height: 40px");', entry0).join() === 'setAttribute("style")' &&
    inlineOffenders('label.setAttribute("class", "notes-excerpt-label is-stacked");', entry0).join() === 'setAttribute("class")' &&
    inlineOffenders('label.className += " is-stacked";', entry0).join() === "className =" &&
    inlineOffenders('label.classList.value = "is-stacked";', entry0).join() === "classList.value =" &&
    inlineOffenders('ex.style.setProperty("min-height", h + "px");', entry0).length === 1 &&
    inlineOffenders("ex.style.setProperty(prop, v);", entry0).length === 1 &&
    inlineOffenders('label.classList.add("is-stacked", "other");', entry0).length === 1 &&
    inlineOffenders('label.classList.replace("a", "other");', entry0).length === 1 &&
    inlineOffenders('ex.style.setProperty("--notes-hang-min", h + "px"); label.classList.add("is-stacked");', entry0).length === 0,
    "ui-contract self-test: the measured-layout gate no longer flags an .is-stacked rule or a --notes-hang-min consumer outside the tier where the measurement holds (for the right reason), or an inline min-height / cssText / whole class or style attribute write (T8f)");
  const hand = stripGeneratedRegions(libraryCss);
  for (const entry of MEASURED_LAYOUT) {
    const fnNode = jsDeclNode(sources[entry.file], entry.fn);
    const body = fnOf(sources[entry.file], entry.fn);
    check(body.length > 0 && entry.premise.js.test(body),
      `${entry.file}: ${entry.fn} lost its premise line (${entry.premise.js}) -- re-derive where its result may be styled before changing the gate`);
    const css = measuredOffenders(hand, entry);
    check(css.length === 0,
      `library.css: styled outside the container tier where ${entry.fn} measures (${entry.premise.css.selector} ${entry.premise.css.property}: ${entry.premise.css.value}): ${css.join("; ")} -- a class or value left over from another width must do nothing there (T8f)`);
    const inline = inlineOffenders(fnNode || body, entry);
    check(inline.length === 0,
      `${entry.file}: ${entry.fn} writes ${inline.join(", ")} -- only its registered classes (${entry.classes.join(", ")}) and custom properties (${entry.vars.join(", ")}), which library.css consumes inside the tier (T8f)`);
  }
  // Completeness: every top-level function in a library script that reads
  // layout AND writes a class literal is a registry entry -- a new measured
  // class cannot slip past the gate by living in another function.
  const LAYOUT_READ_NAMES = new Set([
    "getBoundingClientRect", "getClientRects", "getComputedStyle",
    "offsetWidth", "offsetHeight", "clientWidth", "clientHeight", "scrollWidth", "scrollHeight",
  ]);
  const hasLayoutRead = (codeOrNode) => {
    let hit = false;
    const ast = typeof codeOrNode === "string" ? parseJsSnippet(codeOrNode) : codeOrNode;
    walkJsAst(ast, (node) => {
      if (hit) return;
      if (node.type === "CallExpression" && node.callee?.type === "Identifier" && LAYOUT_READ_NAMES.has(node.callee.name)) hit = true;
      else if (node.type === "MemberExpression") {
        const prop = node.computed ? staticStr(node.property) : node.property?.name;
        if (prop && LAYOUT_READ_NAMES.has(prop)) hit = true;
      }
    });
    return hit;
  };
  const hasClassWrite = (codeOrNode) => {
    let hit = false;
    const ast = typeof codeOrNode === "string" ? parseJsSnippet(codeOrNode) : codeOrNode;
    const unchain = (n) => (n?.type === "ChainExpression" ? n.expression : n);
    walkJsAst(ast, (node) => {
      if (hit) return;
      if (node.type === "AssignmentExpression") {
        const lhs = unchain(node.left);
        if (lhs?.type !== "MemberExpression") return;
        const prop = lhs.computed ? staticStr(lhs.property) : lhs.property?.name;
        const obj = unchain(lhs.object);
        if (prop === "className") hit = true;
        else if (obj?.type === "MemberExpression" && !obj.computed && obj.property?.name === "classList" && prop === "value") hit = true;
      } else if (node.type === "CallExpression") {
        const cal = unchain(node.callee);
        if (cal?.type !== "MemberExpression") return;
        const method = cal.computed ? staticStr(cal.property) : cal.property?.name;
        const obj = unchain(cal.object);
        if ((method === "add" || method === "toggle" || method === "replace") &&
            obj?.type === "MemberExpression" && !obj.computed && obj.property?.name === "classList") {
          const args = method === "replace" ? node.arguments.slice(1) : method === "toggle" ? node.arguments.slice(0, 1) : node.arguments;
          if (args.some((a) => { const s = staticStr(a); return s !== null && /^[\w-]+$/.test(s); })) hit = true;
        } else if (method === "setAttribute") {
          const s0 = staticStr(node.arguments[0]);
          if (s0 !== null && /^class$/i.test(s0)) hit = true;
        }
      }
    });
    return hit;
  };
  const topFunctionsOf = (codeOrSrc) => {
    const fns = [];
    for (const stmt of parseJsAst(codeOrSrc).body) {
      if (stmt.type === "FunctionDeclaration" && stmt.id?.name) fns.push([stmt.id.name, stmt]);
      else if (stmt.type === "VariableDeclaration") {
        for (const d of stmt.declarations) {
          if (d.id?.type === "Identifier" && d.init && /FunctionExpression$/.test(d.init.type)) {
            fns.push([d.id.name, d.init]);
          }
        }
      }
    }
    return fns;
  };
  check(hasClassWrite('el.setAttribute("class", "x")') && hasClassWrite('el.setAttribute("CLASS", "x")') &&
    hasClassWrite("el.className = 'x'") && hasClassWrite("el.classList.value = 'x'") &&
    hasClassWrite('el.classList.toggle("x", on)') && hasClassWrite("el.classList.add(dyn, `x`)") &&
    hasClassWrite('el.classList.replace("a", "x")') &&
    !hasClassWrite("if (el.className === 'x') {}") && hasLayoutRead("getComputedStyle(el).display") &&
    topFunctionsOf('const measure = () => { el.getBoundingClientRect(); el.classList.add("x"); };').some(([n, fn]) => n === "measure" && hasLayoutRead(fn) && hasClassWrite(fn)),
    "ui-contract self-test: the measured-layout completeness scan no longer recognizes a getComputedStyle read, a setAttribute / className / classList class write, or a top-level arrow function (T8f)");
  const registered = new Set(MEASURED_LAYOUT.map((e) => `${e.file}:${e.fn}`));
  const unregistered = [];
  for (const [file, src] of Object.entries(sources)) {
    for (const [fnName, fnNode] of topFunctionsOf(src)) {
      if (!hasLayoutRead(fnNode) || !hasClassWrite(fnNode)) continue;
      if (!registered.has(`${file}:${fnName}`)) unregistered.push(`${file}:${fnName}`);
    }
  }
  check(unregistered.length === 0,
    `library scripts: ${unregistered.join(", ")} read layout and write a class -- register it in the measured-layout gate (ui-contract T8f) with its premise, or move the class write out of the measuring function`);
}

// ---- popup control-rung token names (spec 2026-10-03-library-redesign §2.7,
// T9). popup keeps its own md 26 / sm 20 rung and its 12 / 11px control type
// (no density tier: 10-02 ruling) but names them in the same family as
// options' --opt-control-h / --opt-text-body, pixel for pixel. Category check,
// not a selector list: any hand-written height / min-height sitting exactly on
// a rung value must read the rung token, and a rule that reads a rung token
// must not keep a literal 11 / 12px font. --pp-text-body (12px) has no
// hand-written consumer today: the generated .btn takes its 12px from
// btnRules, which this gate does not police.
{
  const hand = stripGeneratedRegions(popupCss);
  const rules = parseStyleRules(hand);
  const RUNG = { "26px": "--pp-control-h", "20px": "--pp-control-h-sm" };
  const TYPE = { "12px": "--pp-text-body", "11px": "--pp-text-body-sm" };
  const root = rules.find((r) => r.context.length === 0 && r.selectors.length === 1 && r.selectors[0] === ":root"
    && parseDeclarations(r.body).some((d) => d.property === "--pp-sp-1"));
  const rootDecls = root ? parseDeclarations(root.body) : [];
  const rootVal = (prop) => (rootDecls.find((d) => d.property === prop) || {}).value;
  for (const [px, token] of [...Object.entries(RUNG), ...Object.entries(TYPE)]) {
    check(rootVal(token) === px,
      `popup.css: the hand-written :root must define ${token}: ${px} (spec 2026-10-03 §2.7), got ${JSON.stringify(rootVal(token))}`);
  }
  const literalRung = [];
  const literalType = [];
  let rungRules = 0;
  for (const r of rules) {
    const decls = parseDeclarations(r.body);
    const heights = decls.filter((d) => d.property === "height" || d.property === "min-height");
    for (const d of heights) if (RUNG[d.value]) literalRung.push(`${r.selectorText} { ${d.raw} }`);
    if (!heights.some((d) => /var\(--pp-control-h(?:-sm)?\)/.test(d.value))) continue;
    rungRules++;
    for (const d of decls) if (d.property === "font-size" && TYPE[d.value]) literalType.push(`${r.selectorText} { ${d.raw} }`);
  }
  check(literalRung.length === 0,
    `popup.css: a hand-written height sits on the md 26 / sm 20 rung as a literal instead of var(--pp-control-h) / var(--pp-control-h-sm): ${literalRung.join("; ")}`);
  check(literalType.length === 0,
    `popup.css: a rule on the rung tokens still writes its control font as a literal 11 / 12px instead of var(--pp-text-body-sm) / var(--pp-text-body): ${literalType.join("; ")}`);
  check(rungRules >= 4,
    `popup.css: only ${rungRules} hand-written rule(s) read var(--pp-control-h / -sm); .qbtn, .offline-clear, .offline-toggle and .md-strip-btn all should (vacuity guard)`);
}

// ---- Dict redesign 3.5: the lookup's type and spacing scale. The reader's
// dictionary rules (every selector of the rule names an .xp-dict class) use
// four font-size steps plus one metadata step -- prose in em (body 1em,
// inherited; secondary 0.88em), interface text in px (titles 13, labels and
// controls 12, metadata 11) -- and vertical rhythm from three --sp-N levels:
// sp-1 inside one item, sp-2 between siblings and under a title, sp-4
// between blocks (entries, sources, the AI entry, learning blocks). The
// library's hand-written column follows the same three levels on its own
// tokens and keeps its px type scale (15 body, 14 secondary, 13 label, 12
// metadata; control text from the density token). Research ruling
// 2026-10-26: "eight em steps plus three px steps, three layers all 16px"
// was the defect this closes.
{
  const PAID_FLOW_SELECTOR = "button.xp-dict-connect:is(.xp-dict-ai-generate, .xp-dict-supplement-generate, .xp-dict-update-entry, .xp-dict-update-supplement):not([hidden])";
  const SPACING_PROPS = /^(?:margin|padding|gap|row-gap|column-gap)(?:-|$)/;
  const scan = (fileName, css, { sizes, base, spacing, spacingExempt, lines = true }) => {
    const at = (rule) => lines ? `${fileName}:${rule.lineNum}` : `${fileName}, hand-written region`;
    const usedSizes = new Set();
    const usedSpacing = new Set();
    const offenders = [];
    for (const rule of parseStyleRules(css)) {
      if (!rule.selectors.length || !rule.selectors.every((sel) => sel.includes("xp-dict") || sel.includes("[data-source-break]"))) continue;
      for (const d of parseDeclarations(rule.body)) {
        if (d.property === "font-size") {
          if (base && rule.selectors.length === 1 && rule.selectors[0] === base.selector) {
            if (d.value !== base.value) offenders.push(`${rule.selectorText} { ${d.raw} } (the column base is ${base.value})`);
            continue;
          }
          if (sizes.includes(d.value)) usedSizes.add(d.value);
          else offenders.push(`${rule.selectorText} { ${d.raw} } (${at(rule)}; sizes: ${sizes.join(" / ")})`);
        } else if (SPACING_PROPS.test(d.property)) {
          if (rule.selectors.some((sel) => spacingExempt[`${sel}|${d.property}`])) continue;
          let rest = d.value;
          for (const token of spacing) {
            if (rest.includes(token)) usedSpacing.add(token);
            rest = rest.split(token).join(" ");
          }
          if (!/^(?:\s|\b0\b|\bauto\b)*$/.test(rest)) offenders.push(`${rule.selectorText} { ${d.raw} } (${at(rule)}; spacing: ${spacing.join(" / ")})`);
        }
      }
    }
    check(offenders.length === 0,
      `${fileName}: a dictionary rule leaves the lookup's type / spacing scale (dict redesign 3.5): ${offenders.join("; ")}`);
    const levels = spacing.filter((token) => /^var\(--(?:lib-)?sp-\d\)$/.test(token));
    check(sizes.every((size) => usedSizes.has(size)) && levels.every((token) => usedSpacing.has(token)),
      `${fileName}: the dictionary scale check matched no rule for ${[...sizes.filter((size) => !usedSizes.has(size)), ...levels.filter((token) => !usedSpacing.has(token))].join(", ")} -- the selectors moved and the gate went vacuous`);
  };
  scan("md-preview.css", mdCss, {
    sizes: ["0.88em", "13px", "12px", "11px"],
    base: { selector: ".xp-dict", value: "0.92em" },
    // calc(-1 * sp-2) is the disclosure title's hover fill hung outside the column.
    spacing: ["calc(-1 * var(--sp-2))", "var(--sp-1)", "var(--sp-2)", "var(--sp-4)"],
    // The select's inline end inset is its chevron's room (control geometry);
    // the senses' 1.4em indent is an em of the text it hangs (the geometry
    // gate's senseIndent), not rhythm.
    // A paid button's block inset centres its one 18px line in the 26px rung,
    // and its start inset is the hanging icon's room (14 + sp-1): control
    // geometry of the one-flow paid button (task 3b.2), not rhythm.
    spacingExempt: { ".xp-dict-lang|padding": true, ".xp-dict-senses li|margin-inline-start": true,
      [`${PAID_FLOW_SELECTOR}|padding-block`]: true, [`${PAID_FLOW_SELECTOR}|padding-inline-start`]: true },
  });
  scan("library.css", stripGeneratedRegions(libraryCss), {
    sizes: ["15px", "14px", "13px", "12px", "calc(var(--lib-text-body) - 1px)"],
    spacing: ["calc(-1 * var(--lib-sp-2))", "calc(-1 * var(--lib-control-pad-x-sm))", "var(--lib-control-pad-x-sm)",
      "var(--lib-sp-1)", "var(--lib-sp-2)", "var(--lib-sp-4)"],
    // The numbered senses' 24px number column is a column width, not rhythm.
    // The paid button's block inset and hanging-icon room: control geometry
    // as in the reader above.
    spacingExempt: { "#vocab-ref-result .xp-dict-senses > li|padding-inline-start": true,
      [`#vocab-ref-result ${PAID_FLOW_SELECTOR}|padding-block`]: true, [`#vocab-ref-result ${PAID_FLOW_SELECTOR}|padding-inline-start`]: true },
    lines: false,
  });
  // The three levels by role, the same on both surfaces: a sentence under its
  // definition is inside one item, senses and items are siblings, entries,
  // sources and learning blocks are blocks.
  const hand = stripGeneratedRegions(libraryCss);
  const roles = [
    ["inside", ".xp-dict-example-pair", "margin-top", 1],
    ["sibling", ".xp-dict-senses li + li", "margin-top", 2],
    ["sibling", ".xp-dict-learning-item", "margin-top", 2],
    ["block", ".xp-dict-entry + .xp-dict-entry", "margin-top", 4],
    ["block", ".xp-dict-learning-section", "margin-top", 4],
    ["block", ".xp-dict-ai-provenance", "margin-top", 4],
  ];
  for (const [role, sel, prop, level] of roles) {
    const libSel = "#vocab-ref-result " + sel.replace("li + li", "> li + li");
    check(declarationValueMap(mdCss, sel).get(prop) === `var(--sp-${level})` && declarationValueMap(hand, libSel).get(prop) === `var(--lib-sp-${level})`,
      `md-preview.css / library.css: ${sel} must sit at the ${role} level (sp-${level}) on both surfaces (dict redesign 3.5)`);
  }
  check(declarationValueMap(hand, "#vocab-ref-result [data-source-break]::before").get("margin-block") === "var(--lib-sp-4)" &&
    declarationValueMap(mdCss, ".xp-dict-slot [data-source-break]::before").get("margin") === "var(--sp-4) 0",
    "md-preview.css / library.css: the break between dictionary sources must be the block level (sp-4) on both surfaces (dict redesign 3.5)");
}

// Short lookup notes balance their lines; AI-written text keeps greedy
// wrapping (rules/dict.md, task 3d): the usage point's matching-sense line is
// a source-style line carrying the AI entry's own sense, so it opts out, and
// the library choice list's help balances like the reader's.
{
  const mdCss = read("md-preview.css");
  check(declarationValueMap(mdCss, '.xp-dict-src[data-text="ai"]').get("text-wrap") === "wrap" &&
    declarationValueMap(libraryCss, '#vocab-ref-result .xp-dict-src[data-text="ai"]').get("text-wrap") === "wrap" &&
    /sense\.className = "xp-dict-src"; sense\.dataset\.text = "ai";/.test(mdDictJs),
    "md-dict.js / md-preview.css / library.css: the AI-written matching-sense line must opt out of the notes' text-wrap: balance on both surfaces");
  check(declarationValueMap(libraryCss, ".listbox-help").get("text-wrap") === "balance",
    "library.css: the meaning choice list's help must balance its lines like the reader's .xp-dict-choice-help");
  // Print hides narrow back buttons, so it hides all three page-fill bands
  // stuck under them.
  for (const pane of ["#vocab-detail-pane", "#notes-detail-pane", "#ask-library-detail-pane"]) {
    check(declarationValueMap(libraryCss, `${pane}::before`, { context: ["@media print"] }).get("content") === "none",
      `library.css: @media print must drop ${pane}::before, the narrow back bar's band, with its back button`);
  }
}

// Critique 6 batch 1: the self-hosted Connect status line states its outcome.
// .save-status defaults to the success colour, so a bare textContent write
// painted "Connecting…" and every error green (the 10-15 regression class).
// Two handlers may address the line, both only through the shared
// setConnectStatus helper defined once per service before them: Connect and
// Disconnect.
{
  const helperNode = jsDeclNode(optionsJs, "setConnectStatus");
  const connectFn = jsListenerNode(optionsJs, '$id("connect-" + service)', "click");
  const disconnectFn = jsListenerNode(optionsJs, "disconnectButton", "click");
  let loopBlock = null;
  walkJsAst(parseJsAst(optionsJs), (n, parent) => {
    if (!helperNode || !disconnectFn || n.type !== "BlockStatement" || parent?.type !== "ForOfStatement") return;
    if (n.range[0] <= helperNode.range[0] && n.range[1] >= disconnectFn.range[1]) {
      loopBlock = n;
    }
  });
  check(!!loopBlock, "options.js: setConnectStatus and Disconnect must share a single for-of service loop block");
  const handler = connectFn ? optionsJs.slice(connectFn.range[0], connectFn.range[1]) : "";
  const disconnect = disconnectFn ? optionsJs.slice(disconnectFn.range[0], disconnectFn.range[1]) : "";
  check(handler.length > 0 && disconnect.length > 0, "options.js: the bookmark Connect or Disconnect handler moved; the status-state gate cannot find it");
  check(!!helperNode && !!connectFn && helperNode.range[0] < connectFn.range[0],
    "options.js: setConnectStatus must be defined before the Connect and Disconnect handlers that share it");
  const helper = helperNode ? optionsJs.slice(helperNode.range[0], helperNode.range[1]) : "";
  check(/classList\.add\("pending"\)/.test(helper) && /setStatusIcon\(status, state === "ok"/.test(helper) && /classList\.remove\([^)]*"bad"/.test(helper),
    "options.js: setConnectStatus must set .pending, .ok or .bad (via setStatusIcon) and clear the stale ones");
  // Check the ENTIRE per-service loop block outside setConnectStatus itself
  // (including syncConnectionState, singleFileToggle, Connect, Disconnect, and
  // any future sibling handlers that share `status` in lexical scope).
  const outside = loopBlock && helperNode
    ? optionsJs.slice(loopBlock.range[0], helperNode.range[0]) + "\n" + optionsJs.slice(helperNode.range[1], loopBlock.range[1])
    : "";
  // Every DOM write form, on the cached element or re-fetched by id; comments are stripped so a commented-out line cannot satisfy or trip a gate.
  const stripComments = (src) => src.replace(/^\s*\/\/.*$/gm, "");
  check(!/(\bstatus|\bstatusEl|\$id\(statusId\)|\$id\("connect-[^"]*status"\))\??\.(textContent|innerHTML|innerText|outerHTML)\s*=|(\bstatus|\bstatusEl|\$id\(statusId\))\??\.(replaceChildren|append|prepend|before|after|insertAdjacent\w+|classList)\b|setStatusIcon\(/.test(stripComments(outside)),
    "options.js: the Connect and Disconnect handlers write their status line without a state class; use setConnectStatus(state, text)");
  // The status ids are only reachable through the helper's own definition: nothing else in the options scripts may address them.
  const addressing = /connect-(?:karakeep|linkding)-status|"connect-" \+ service \+ "-status"/g;
  const regionStart = loopBlock ? loopBlock.range[0] : 0;
  const regionEnd = loopBlock ? loopBlock.range[1] : 0;
  const rest = optionsJs.slice(0, regionStart) + optionsJs.slice(regionEnd);
  const outsideHandler = stripComments(rest).match(addressing)?.length || 0;
  const inHelperRegion = (stripComments(optionsJs.slice(regionStart, regionEnd)).match(addressing) || []).length;
  const elsewhere = [optionsConnectivityJs, optionsVocabJs, read("options-backup.js")].reduce((n, src) => n + (stripComments(src).match(addressing) || []).length, 0);
  check(outsideHandler + elsewhere === 0 && inHelperRegion === 2, `options scripts: the Connect status line must be addressed only by the helper's own lookup and the Connect handler's statusId (found ${outsideHandler + elsewhere} other references, ${inHelperRegion} in the handler region)`);
  const connectStatusCalls = astAll(loopBlock, (n) =>
    n.type === "CallExpression" && n.callee?.type === "Identifier" && n.callee.name === "setConnectStatus" &&
    (!helperNode || n.range[0] < helperNode.range[0] || n.range[1] > helperNode.range[1]));
  const allowedStates = new Set(["pending", "ok", "bad", "clear"]);
  const validConnectStatusArg = (arg) => {
    const s = staticStrAst(arg);
    if (s !== null) return allowedStates.has(s);
    if (arg?.type === "ConditionalExpression") return validConnectStatusArg(arg.consequent) && validConnectStatusArg(arg.alternate);
    return arg?.type === "MemberExpression" && arg.object?.name === "lastConnectStatus" && memberPropAst(arg) === "state";
  };
  check(connectStatusCalls.length > 0 && connectStatusCalls.every((c) => validConnectStatusArg(c.arguments[0])),
    "options.js: setConnectStatus called with a state other than pending / ok / bad / clear");
  check(/setConnectStatus\("bad", \(\) => t\("bookmarkDisconnectFailed"\)\)/.test(disconnect) && /setConnectStatus\("ok", \(\) => t\("bookmarkDisconnected"\)\)/.test(disconnect),
    "options.js: the Disconnect handler must report through setConnectStatus: bookmarkDisconnected on success, bookmarkDisconnectFailed on a failed write");
  check(/radio\.addEventListener\("change", \(\) => scheduleConnectionOverview\(\)\)/.test(stripComments(optionsJs)),
    "options.js: choosing a bookmark service must refresh the connection overview and the AI nudge");
  // Each gateway type owns exactly one help paragraph; the ? itself is never hidden.
  check(["none", "cf", "custom"].every((k) => new RegExp(`-gateway-${k}-help"\\)\\.hidden = type !== "${{none: "none", cf: "cloudflare", custom: "custom"}[k]}"`).test(optionsJs)),
    "options.js: pbpOptGatewaySync must show the none / Cloudflare / custom help paragraph for its own type only");
  check(!/-gateway-help"\)\.hidden/.test(optionsJs),
    "options.js: the access-gateway ? must stay visible for every gateway type (a stable anchor for the gateway errors)");
  const optDocGw = parseHtmlDoc(optionsHtml);
  const labelled = optDocGw.byTag("label").filter((l) => l.attrs.class === "bl" && /^opt-\w+-gw-name-\d$/.test(l.attrs.for || "") && Object.hasOwn(l.attrs, "data-gw-header"));
  const named = optDocGw.nodes.filter((n) => /^opt-\w+-gw-value-\d$/.test(n.id) && Object.hasOwn(n.attrs, "data-gw-header-value"));
  check(labelled.length === 8 && named.length === 8 &&
    labelled.every((l) => l.attrs.for.slice(-1) === l.attrs["data-gw-header"]) &&
    named.every((n) => n.id.slice(-1) === n.attrs["data-gw-header-value"]) &&
    !optionsHtml.includes("bookmarkGatewayHeaderName"),
    "options.html: each of the eight custom header rows needs a numbered name label and a value box named by its row");
}

// Every place that opens the reader marks a video page with video=1 (bug
// sweep G6a-02): md-preview-theme-early.js resolves the "open video pages in
// dark" default before first paint from that mark alone, so an opener that
// leaves it off paints a video page in the global theme and flips it once the
// payload is read. Found by scanning every root script for a tab/window
// open whose URL names md-preview.html -- a new opener is covered without
// being listed here. The mark must come from pbpVideoDetect on the page URL.
{
  // Literals that name the reader page but are NOT the direct argument of an open call. A URL kept in a
  // variable and handed to tabs.create later would slip past the direct scan, so every such literal must
  // be a known non-opener below (file + the code line it sits on + why it cannot open a tab). Each entry
  // must match exactly one literal in its file: a second copy of an exempted line is new code, and an
  // entry that matches nothing is stale. An exemption pins the whole line: once the exempted expression is
  // removed, nothing that can open a tab or window may be left on that line.
  const isRuntimeGetUrlCall = (n, lit) => {
    const cal = unchainAst(n?.callee);
    return n?.type === "CallExpression" && n.arguments[0] === lit && staticStrAst(lit) === "md-preview.html" &&
      cal?.type === "MemberExpression" && memberPropAst(cal) === "getURL" &&
      unchainAst(cal.object)?.type === "MemberExpression" && memberPropAst(cal.object) === "runtime" &&
      unchainAst(unchainAst(cal.object).object)?.name === "chrome";
  };
  const isTabsQueryPattern = (lit, pm) => {
    const g = pm.get(lit), plus = g && pm.get(g), prop = plus && pm.get(plus), obj = prop && pm.get(prop), qCall = obj && pm.get(obj);
    const cal = unchainAst(qCall?.callee);
    return isRuntimeGetUrlCall(g, lit) &&
      plus?.type === "BinaryExpression" && plus.operator === "+" && plus.left === g && staticStrAst(plus.right) === "*" &&
      prop?.type === "Property" && !prop.computed && (prop.key?.name || staticStrAst(prop.key)) === "url" &&
      obj?.type === "ObjectExpression" && qCall?.type === "CallExpression" && qCall.arguments[0] === obj &&
      cal?.type === "MemberExpression" && memberPropAst(cal) === "query" &&
      unchainAst(cal.object)?.type === "MemberExpression" && memberPropAst(cal.object) === "tabs" &&
      unchainAst(unchainAst(cal.object).object)?.name === "chrome";
  };
  const nonOpeners = [
    ["background.js", "pathname === '/md-preview.html' in pbpReaderDocumentUrl",
      (lit, pm) => staticStrAst(lit) === "/md-preview.html" && (() => {
        const b = pm.get(lit);
        return b?.type === "BinaryExpression" && b.operator === "===" && memberPropAst(b.left === lit ? b.right : b.left) === "pathname";
      })()],
    ["background.js", "startsWith(chrome.runtime.getURL('md-preview.html')) in _imgFixIsPreviewUrl",
      (lit, pm) => {
        const g = pm.get(lit), s = g && pm.get(g);
        return isRuntimeGetUrlCall(g, lit) && s?.type === "CallExpression" && memberPropAst(s.callee) === "startsWith" && s.arguments[0] === g;
      }],
    ["background.js", "chrome.tabs.query({ url: chrome.runtime.getURL('md-preview.html') + '*' }) lookup",
      (lit, pm) => isTabsQueryPattern(lit, pm)],
    ["background.js", "const base = chrome.runtime.getURL('md-preview.html') orphan sweep prefix",
      (lit, pm, identToVar) => {
        const g = pm.get(lit), vd = g && pm.get(g);
        if (!isRuntimeGetUrlCall(g, lit) || vd?.type !== "VariableDeclarator" || vd.id?.name !== "base") return false;
        const v = identToVar.get(vd.id);
        const reads = (v?.references || []).filter((r) => r.isRead());
        return reads.every((r) => {
          const p = pm.get(r.identifier);
          return p?.type === "CallExpression" && memberPropAst(p.callee) === "startsWith" && p.arguments[0] === r.identifier;
        });
      }],
    ["shared.js", "path.endsWith('/md-preview.html') in pbpDetectDiagSurface",
      (lit, pm) => staticStrAst(lit) === "/md-preview.html" && (() => {
        const c = pm.get(lit);
        return c?.type === "CallExpression" && memberPropAst(c.callee) === "endsWith" && c.arguments[0] === lit;
      })()],
    ["shared.js", "chrome.tabs.query({ url: chrome.runtime.getURL('md-preview.html') + '*' }) live reader lookup",
      (lit, pm) => isTabsQueryPattern(lit, pm)],
  ];
  const isChromeTabWinOpenAst = (n) => {
    const cal = unchainAst(n?.callee);
    if (n?.type !== "CallExpression" || cal?.type !== "MemberExpression") return false;
    const method = memberPropAst(cal);
    if (method !== "create" && method !== "update") return false;
    const obj = unchainAst(cal.object);
    const ns = obj?.type === "MemberExpression" ? memberPropAst(obj) : null;
    return (ns === "tabs" || ns === "windows") && unchainAst(obj?.object)?.name === "chrome";
  };
  const isAnyOpenAst = (n) => {
    if (isChromeTabWinOpenAst(n)) return true;
    if (n?.type === "CallExpression") {
      const cal = unchainAst(n.callee);
      if (cal?.type === "Identifier" && cal.name === "open") return true;
      if (cal?.type === "MemberExpression") {
        const prop = memberPropAst(cal), obj = unchainAst(cal.object);
        if (prop === "open" && obj?.name === "window") return true;
        if ((prop === "assign" || prop === "replace") &&
            (obj?.name === "location" || (obj?.type === "MemberExpression" && obj.object?.name === "window" && memberPropAst(obj) === "location"))) return true;
      }
    }
    if (n?.type === "AssignmentExpression") {
      const lhs = unchainAst(n.left);
      if (lhs?.type === "Identifier" && lhs.name === "location") return true;
      if (lhs?.type === "MemberExpression") {
        const prop = memberPropAst(lhs), obj = unchainAst(lhs.object);
        if (prop === "location" && obj?.name === "window") return true;
        if (prop === "href" && (obj?.name === "location" || (obj?.type === "MemberExpression" && obj.object?.name === "window" && memberPropAst(obj) === "location"))) return true;
      }
    }
    return false;
  };
  const exprHasVideoMark = (expr) => !!expr &&
    !!astFirst(expr, (x) => x.type === "CallExpression" && unchainAst(x.callee)?.name === "pbpVideoDetect") &&
    !!astFirst(expr, (x) => (staticStrAst(x) || "").includes("&video=1") ||
      (x.type === "TemplateLiteral" && x.quasis.some((q) => q.value.raw.includes("&video=1"))));
  // files: [[name, jsSource]]. Pure AST + eslint-scope analysis so synthetic cases below feed it directly.
  const scanReaderOpeners = (files) => {
    const openers = [];
    const indirect = [];
    const nonOpenerHits = nonOpeners.map(() => 0);
    const enclosingBlockSet = (node, pm) => {
      const s = new Set();
      for (let c = node; c; c = pm.get(c)) {
        if (c.type === "BlockStatement" || c.type === "Program") s.add(c);
        if (isJsFnNode(c)) break;
      }
      return s;
    };
    const nearestBlock = (node, pm) => {
      for (let c = node; c; c = pm.get(c)) {
        if (c.type === "BlockStatement" || c.type === "Program") return c;
      }
      return null;
    };
    for (const [f, code] of files) {
      const { ast, identToVar, parentMap } = analyzeJsScope(code);
      const allOpenNodes = astAll(ast, isAnyOpenAst);
      const lits = astAll(ast, (n) =>
        (n.type === "Literal" && typeof n.value === "string" && n.value.includes("md-preview.html")) ||
        (n.type === "TemplateLiteral" && n.quasis.some((q) => q.value.raw.includes("md-preview.html"))));
      for (const lit of lits) {
        let cur = lit, openCallNode = null, urlPropVal = null, branchExpr = lit;
        while (cur && !isJsFnNode(cur)) {
          const p = parentMap.get(cur);
          if (!p) break;
          if (!urlPropVal && (p.type === "ConditionalExpression" && (p.consequent === cur || p.alternate === cur) ||
              p.type === "LogicalExpression" && (p.left === cur || p.right === cur))) {
            // Keep the narrowest branch expression directly enclosing lit so a ternary arm cannot shield an unmarked sibling arm.
          } else if (!urlPropVal) {
            if (p.type === "Property" && !p.computed && (p.key?.name || staticStrAst(p.key)) === "url" && p.value === cur) {
              urlPropVal = cur;
            } else {
              branchExpr = p;
            }
          }
          if (isChromeTabWinOpenAst(p) && p.arguments.includes(cur) && urlPropVal) { openCallNode = p; break; }
          cur = p;
        }
        if (openCallNode && urlPropVal) {
          const openBlocks = enclosingBlockSet(openCallNode, parentMap);
          let marked = exprHasVideoMark(branchExpr);
          if (!marked) {
            for (const idNode of astAll(branchExpr, (x) => x.type === "Identifier")) {
              const v = identToVar.get(idNode);
              if (!v) continue;
              const writes = [];
              for (const d of v.defs) {
                if (d.node?.type === "VariableDeclarator" && d.node.range[0] < idNode.range[0]) {
                  writes.push({ pos: d.node.range[0], expr: d.node.init || null, block: nearestBlock(d.node, parentMap) });
                }
              }
              for (const r of v.references) {
                if (r.isWrite() && r.identifier.range[0] < idNode.range[0]) {
                  // Deduplicate VariableDeclarator init write (same identifier as def.name).
                  if (v.defs.some((d) => d.name === r.identifier)) continue;
                  writes.push({ pos: r.identifier.range[0], expr: r.writeExpr || null, block: nearestBlock(r.identifier, parentMap) });
                }
              }
              writes.sort((a, b) => a.pos - b.pos);
              const domWrites = writes.filter((w) => openBlocks.has(w.block));
              const lastDom = domWrites.at(-1);
              if (!lastDom || !exprHasVideoMark(lastDom.expr)) continue;
              const laterNonDom = writes.filter((w) => w.pos > lastDom.pos);
              if (laterNonDom.every((w) => exprHasVideoMark(w.expr))) { marked = true; break; }
            }
          }
          openers.push({ where: `${f}:${lit.loc.start.line}`, marked });
          continue;
        }
        const line = lit.loc.start.line;
        const sameLineOpen = allOpenNodes.some((o) => o.loc.start.line === line);
        const known = sameLineOpen ? -1 : nonOpeners.findIndex(([nf, , pred]) => nf === f && pred(lit, parentMap, identToVar));
        if (known >= 0 && nonOpenerHits[known] === 0) { nonOpenerHits[known]++; continue; }
        if (known >= 0) nonOpenerHits[known]++;
        let stmt = lit;
        while (parentMap.get(stmt) && parentMap.get(stmt).type !== "Program" && parentMap.get(stmt).type !== "BlockStatement") {
          stmt = parentMap.get(stmt);
        }
        indirect.push(`${f}:${line} \`${code.slice(stmt.range[0], stmt.range[1]).slice(0, 80)}\``);
      }
    }
    return { openers, indirect, nonOpenerHits };
  };
  const { openers, indirect, nonOpenerHits } = scanReaderOpeners(
    readdirSync(root).filter((n) => n.endsWith(".js")).map((f) => [f, read(f)]));
  // The exemption must not hide an opener appended to the same line (synthetic code, background.js),
  // and reassigned let bindings or unmarked ternary arms must be caught.
  {
    const exempt = 'const base = chrome.runtime.getURL("md-preview.html");';
    const plain = scanReaderOpeners([["background.js", exempt]]);
    check(plain.indirect.length === 0 && plain.nonOpenerHits[3] === 1,
      "ui-contract: the exempted `const base = ...` line alone must still pass the reader-opener scan");
    for (const tail of [" chrome.tabs.create({ url: base });", " window.open(base);", " chrome.windows.create({ url: base });", " chrome.tabs.update(1, { url: base });"]) {
      const bad = scanReaderOpeners([["background.js", exempt + tail]]);
      check(bad.indirect.length === 1,
        `ui-contract: an opener appended on the exempted line (${tail.trim()}) must be reported, not exempted`);
    }
    const q = 'const tabs = await chrome.tabs.query({ url: chrome.runtime.getURL("md-preview.html") + "*" });';
    check(scanReaderOpeners([["background.js", q]]).indirect.length === 0,
      "ui-contract: the exempted tabs.query line alone must still pass the reader-opener scan");
    check(scanReaderOpeners([["background.js", q + " chrome.tabs.create({ url: base });"]]).indirect.length === 1,
      "ui-contract: an opener appended after the tabs.query exemption must be reported");
    const reassigned = 'let videoQ = pbpVideoDetect(u1) ? "&video=1" : ""; chrome.tabs.create({ url: "md-preview.html?k=" + k1 + videoQ }); videoQ = ""; chrome.tabs.create({ url: "md-preview.html?k=" + k2 + videoQ });';
    const rRes = scanReaderOpeners([["popup.js", reassigned]]);
    check(rRes.openers.length === 2 && rRes.openers[0].marked && !rRes.openers[1].marked,
      "ui-contract: scanReaderOpeners must reject a reader opener whose videoQ binding was reassigned to an unmarked value");
    const splitArm = 'const videoQ = pbpVideoDetect(u) ? "&video=1" : ""; chrome.tabs.create({ url: cond ? "md-preview.html?k=" + k + videoQ : "md-preview.html?k=" + k });';
    const sRes = scanReaderOpeners([["popup.js", splitArm]]);
    check(sRes.openers.length === 2 && sRes.openers[0].marked && !sRes.openers[1].marked,
      "ui-contract: scanReaderOpeners must check every URL branch of a multi-literal open call independently");
  }
  check(openers.length >= 4,
    `ui-contract: found only ${openers.length} reader openers (${openers.map((o) => o.where).join(", ")}) -- the video=1 opener check is not looking at the real code`);
  check(indirect.length === 0,
    `md-preview.html literals outside a direct open call: [${indirect.join("; ")}] -- if one is an opener (URL kept in a variable), compute video=1 with pbpVideoDetect next to the open and extend this scan; if it only compares or queries, add it to nonOpeners with the reason`);
  const badNon = nonOpeners.filter((_, i) => nonOpenerHits[i] !== 1).map((n, i) => n[0] + " " + n[1]);
  check(badNon.length === 0,
    `ui-contract: each nonOpeners entry must match exactly one md-preview.html literal; stale or duplicated: [${badNon.join("; ")}]`);
  const unmarked = openers.filter((o) => !o.marked).map((o) => o.where);
  check(unmarked.length === 0,
    `reader openers without the video=1 mark: [${unmarked.join(", ")}] -- compute it with pbpVideoDetect(<page url>) ? "&video=1" : "" next to the open, or a video page paints in the global theme before flipping to the video default`);
}

if (timingEnabled) {
  console.error(`[ui-contract timing] ${JSON.stringify({
    totalMilliseconds: Math.round(performance.now() - auditStarted),
    css: Object.fromEntries(Object.entries(cssCacheStats).map(([name, stats]) =>
      [name, { ...stats, milliseconds: Math.round(stats.milliseconds) }])),
  })}`);
}
if (fail.length) {
  console.error(fail.join("\n"));
  process.exit(1);
}
console.log("ui contract ok");
