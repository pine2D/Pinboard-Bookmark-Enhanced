// md-preview-contrast-tests — a WCAG contrast gate over md-preview.css's
// `:root` light-dark() token palette.
//
// md-preview is the one surface OUTSIDE the theme factory (AGENTS.md /
// .agents/rules/md-preview.md): no @generated regions, no per-preset
// blocks, a single `:root { --x: light-dark(light, dark); }` token set that
// every rule in the file references directly. Nothing in
// docs/theme-surface/tools/contrast-audit.mjs looks at this file (its own
// header says so), so until this test existed there was no static check on
// any md-preview color pair at all (taste-uplift batch3 T1, investigation
// docs/superpowers/plans/2026-09-22-batch3-inputs/C-reader-notes.md: "任何
// 门都不量 md-preview 颜色").
//
// Static, not rendered: this parses the CSS text (same approach as
// contrast-audit.mjs) rather than loading a browser, so it runs in plain
// node and reuses the exact WCAG relative-luminance formula every other
// contrast gate in this repo uses (tests/contrast-tests.html's own comment:
// "same formula as tools/contrast-audit.mjs").
//
// Token-level, not selector-level: every pair below is a (text expression,
// fill token) contract -- e.g. the pressed-state text pair is ONE pair of
// numbers (one per mode) regardless of which selector consumes it
// (.srch-regex[aria-pressed], .typo-seg-btn[aria-pressed], .pbv-*
// [aria-pressed], #ask-scope-near[aria-pressed], .toggle-btn.active,
// .src-seg.active/[aria-pressed], .exp-tgl[aria-pressed], .xp-pin
// [aria-pressed], .xp-act[aria-pressed], option:checked -- ten consumers as
// of Ruling 21's fix round). Citations in each PAIR entry name
// representative consumers as of this commit; line numbers drift with
// future edits the way every other "~:NNN" comment in this file does; the
// token names (or, for the pressed-state pair, the literal light-dark()
// expression every one of those ten selectors now paints) are the durable
// contract.

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
// Reuse the factory's own gamma-space color-mix lerp rather than
// reimplementing it -- required by this task's spec ("evaluate color-mix
// as gamma-space lerp, same as the factory's mix()"). _ui-derive.mjs has
// zero imports of its own ("Pure functions only. No I/O.", its header), so
// pulling in this one function does not pull in any theme-factory state
// (pilots, composed themes, etc.) -- md-preview stays outside that system.
import { mix } from "../docs/theme-surface/composers/_ui-derive.mjs";
import { parseStyleRules, parseDeclarations } from "../docs/theme-surface/tools/css-syntax.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cssPath = resolve(root, "md-preview.css");
const css = readFileSync(cssPath, "utf8");

const fail = [];
const check = (ok, msg) => { if (!ok) fail.push(msg); };

// ---- CSS custom-property extraction (the :root block only) ----------------

const rootRules = parseStyleRules(css).filter((r) => r.context.length === 0 && r.selectors.includes(":root"));
if (!rootRules.length) throw new Error("md-preview.css: no :root { ... } block found");

// name -> raw declaration value (from css-syntax.mjs parseDeclarations),
// e.g. "light-dark(#0f172a, #CECDC3)".
const TOKENS = new Map();
for (const rule of rootRules) {
  for (const d of parseDeclarations(rule.body)) {
    if (d.property.startsWith("--")) TOKENS.set(d.property.slice(2), d.value);
  }
}
check(TOKENS.size > 20, `md-preview.css :root parsed suspiciously few custom properties (${TOKENS.size}) -- extraction likely broken`);

// D3 / batch3 T1 step B deletes --active-bg/--active-fg once every consumer
// is migrated to the btn-hover+link pressed vocabulary. Asserted HERE (not
// just via grep at edit time) so a future edit can't silently reintroduce
// the near-black/near-white invert this task removed: this assertion is
// EXPECTED red before the CSS change in this same commit and green after --
// unlike the numeric pairs below, it is not protected by the stop line
// (it is a structural absence check, not a pre-existing contrast number).
check(!TOKENS.has("active-bg"), "md-preview.css :root still declares --active-bg -- batch3 T1 removed its last consumer and deleted this token; do not reintroduce the toggle-btn.active inverted-fill vocabulary");
check(!TOKENS.has("active-fg"), "md-preview.css :root still declares --active-fg -- batch3 T1 removed its last consumer and deleted this token; do not reintroduce the toggle-btn.active inverted-fill vocabulary");

// ---- value resolution: light-dark() / var() / color-mix() / hex / rgba() --

function splitTopLevel(s) {
  const parts = [];
  let depth = 0, cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (ch === "," && depth === 0) { parts.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  parts.push(cur.trim());
  return parts;
}

function hexRgb(raw) {
  const s = raw.trim();
  if (!/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(s)) return null;
  let h = s.slice(1);
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const n = parseInt(h, 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function rgbaColor(raw) {
  const m = raw.trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
  if (!m) return null;
  const alpha = m[4] !== undefined ? parseFloat(m[4]) : 1;
  return { rgb: [+m[1], +m[2], +m[3]], alpha };
}

// Resolves a raw CSS color expression to an opaque [r,g,b] for the given
// mode ("light" | "dark"). Handles the forms this file's :root actually
// uses (hex, light-dark(hex, hex)) plus var()-chains and color-mix() for
// robustness -- neither form currently appears inside :root (verified: no
// token declaration in this block contains "var(--" or "color-mix", grep
// checked at authoring time), so those two branches are exercised only by
// the self-checks below until/unless a future token uses them. Anything
// this cannot evaluate (gradients, non-srgb color-mix interpolation
// methods, alpha composited against an unstated backdrop) throws rather
// than silently guessing -- callers see that as a hard test failure with
// the unresolvable expression in the message, not a wrong ratio.
function resolveColor(raw, mode, seen = new Set()) {
  const s = raw.trim();

  const ld = s.match(/^light-dark\((.+)\)$/s);
  if (ld) {
    const [lightV, darkV] = splitTopLevel(ld[1]);
    return resolveColor(mode === "light" ? lightV : darkV, mode, seen);
  }

  const v = s.match(/^var\((.+)\)$/s);
  if (v) {
    const [nameRaw, ...fallbackParts] = splitTopLevel(v[1]);
    const name = nameRaw.trim().replace(/^--/, "");
    if (TOKENS.has(name)) {
      if (seen.has(name)) throw new Error(`circular var() reference through --${name}`);
      return resolveColor(TOKENS.get(name), mode, new Set(seen).add(name));
    }
    if (fallbackParts.length) return resolveColor(fallbackParts.join(","), mode, seen);
    throw new Error(`UNRESOLVABLE: var(--${name}) has no :root definition and no fallback`);
  }

  const cm = s.match(/^color-mix\(\s*in\s+srgb\s*,\s*(.+)\)$/is);
  if (cm) {
    const [aRaw, bRaw] = splitTopLevel(cm[1]);
    const pctOf = (part) => {
      const pm = part.match(/^(.*\S)\s+([\d.]+)%$/s);
      return pm ? { expr: pm[1].trim(), pct: parseFloat(pm[2]) } : { expr: part.trim(), pct: null };
    };
    const a = pctOf(aRaw), b = pctOf(bRaw);
    let pctA = a.pct;
    if (pctA === null && b.pct !== null) pctA = 100 - b.pct;
    if (pctA === null) pctA = 50;
    const colorA = resolveColor(a.expr, mode, seen);
    const colorB = resolveColor(b.expr, mode, seen);
    // mix(x, y, t) = x + (y - x) * t (gamma-space lerp, _ui-derive.mjs).
    // "pctA% of A" means t (the weight toward B) is (100 - pctA) / 100.
    return mix(colorA, colorB, (100 - pctA) / 100);
  }

  const hex = hexRgb(s);
  if (hex) return hex;

  const rgba = rgbaColor(s);
  if (rgba) {
    if (rgba.alpha >= 1) return rgba.rgb;
    // No stated backdrop for a translucent literal at this call site --
    // compositing over white is a documented, visible approximation, not a
    // silent guess pretending to be exact.
    return mix([255, 255, 255], rgba.rgb, rgba.alpha);
  }

  throw new Error(`UNRESOLVABLE color expression (cannot statically evaluate): "${s}"`);
}

function resolveToken(name, mode) {
  if (!TOKENS.has(name)) throw new Error(`no --${name} token in md-preview.css :root`);
  return resolveColor(TOKENS.get(name), mode);
}

// A PAIRS entry's `text` is normally a plain token name (string), resolved
// via resolveToken above. The pressed-state pair (see PAIRS below) instead
// carries the literal light-dark() expression every one of its ten
// consumers now paints for `color` -- resolving THAT expression per mode
// (rather than a single token name) is what makes the light row assert
// --link's number and the dark row assert --link-hover's number, honestly
// modeling what the CSS actually does instead of picking one flat token.
function resolvePairText(pair, mode) {
  if (typeof pair.text === "string") return resolveToken(pair.text, mode);
  if (pair.text && typeof pair.text.expr === "string") return resolveColor(pair.text.expr, mode);
  throw new Error(`PAIRS entry "${pair.id}": text must be a token name (string) or { expr }`);
}
function textLabel(pair) {
  return typeof pair.text === "string" ? `--${pair.text}` : pair.text.expr;
}

// ---- WCAG 2.x relative luminance / contrast ratio --------------------------
// Same formula as docs/theme-surface/tools/contrast-audit.mjs's lum()/cr().

function lum(rgb) {
  const s = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * s(rgb[0] / 255) + 0.7152 * s(rgb[1] / 255) + 0.0722 * s(rgb[2] / 255);
}
function contrastRatio(rgbA, rgbB) {
  const L = [lum(rgbA), lum(rgbB)].sort((x, y) => x - y);
  return (L[1] + 0.05) / (L[0] + 0.05);
}

// ---- resolver self-checks (synthetic inputs, not md-preview data) ---------
// Exercises the var()-chain and color-mix() branches above, neither of
// which any current :root token hits (see resolveColor's comment).

{
  // var() chain: a synthetic --_self-b's dark branch points at --_self-a.
  // Registered into TOKENS (not a separate map) because resolveColor's
  // var() branch only ever looks names up in TOKENS -- then removed so the
  // real pair table below sees an unpolluted token set.
  TOKENS.set("_self-a", "#000000");
  TOKENS.set("_self-b", "light-dark(#ffffff, var(--_self-a))");
  let chainResult;
  try {
    chainResult = resolveColor("var(--_self-b)", "dark");
  } finally {
    TOKENS.delete("_self-a");
    TOKENS.delete("_self-b");
  }
  check(Array.isArray(chainResult) && chainResult.every((c, i) => c === [0, 0, 0][i]),
    `resolver self-check FAILED: var()-chain through light-dark() should resolve to [0,0,0], got ${JSON.stringify(chainResult)}`);

  // color-mix(): 50/50 of black and white must equal the factory's own
  // mix([0,0,0],[255,255,255],0.5) -- gamma-space lerp, so 127.5 not an
  // sRGB-perceptual midpoint.
  const mixResult = resolveColor("color-mix(in srgb, #000000 50%, #ffffff)", "light");
  const expected = mix([0, 0, 0], [255, 255, 255], 0.5);
  check(mixResult.every((c, i) => Math.abs(c - expected[i]) < 0.001),
    `resolver self-check FAILED: color-mix(in srgb, #000000 50%, #ffffff) should equal factory mix()'s ${JSON.stringify(expected)}, got ${JSON.stringify(mixResult)}`);

  // One-sided percentage: color-mix(in srgb, A 30%, B) must imply B gets 70%.
  const oneSided = resolveColor("color-mix(in srgb, #ffffff 30%, #000000)", "light");
  const expectedOneSided = mix([255, 255, 255], [0, 0, 0], 0.7);
  check(oneSided.every((c, i) => Math.abs(c - expectedOneSided[i]) < 0.001),
    `resolver self-check FAILED: one-sided color-mix() percentage math is wrong, got ${JSON.stringify(oneSided)} expected ${JSON.stringify(expectedOneSided)}`);
}

// ---- token-pair contract ----------------------------------------------------
// Each pair is a (text token, fill token) that some md-preview.css rule
// paints together. Text needs 4.5:1. Only the non-text bars identifying
// mirrored marks use the 3:1 threshold.

const PAIRS = [
  ...["1", "2", "3", "4", "5", "search", "search-current", "flash"].map(key => ({
    id: "fg/hl-" + key, text: "fg", fill: "hl-" + key, min: 4.5,
    note: "Text over the opaque reading highlight, including code and links."
  })),
  // The mirror sits on the document paper or quote, the note stripe on
  // .hl-card-quote. Platinum paints its own paper and quote backgrounds.
  ...[1, 2, 3, 4, 5].flatMap(n => [["bg", "pt-paper"], ["bq-bg", "bq-bg"], ["bq-bg", "pt-group-bg"]].map(([fill, ptFill], i) => ({
    id: "hl-ink-" + n + "/" + ["paper", "quote", "note"][i], text: "hl-ink-" + n, fill, ptFill, min: 3,
    note: "Non-text color bar on mirrored highlights and note quotes."
  }))),
  {
    id: "fg/bg",
    text: "fg", fill: "bg", min: 4.5,
    note: "body text on the page background -- body{color:var(--fg);background:var(--bg)} ~:203-206.",
  },
  {
    id: "fg-muted/bg",
    text: "fg-muted", fill: "bg", min: 4.5,
    note: "muted chrome text over the page background -- #rendered-view li::marker ~:851, .rail-ident a ~:1092.",
  },
  {
    id: "link/bg",
    text: "link", fill: "bg", min: 4.5,
    note: "prose links -- #rendered-view a { color: var(--link) } ~:683, inherits body's --bg backdrop.",
  },
  {
    id: "btn-fg/btn-bg",
    text: "btn-fg", fill: "btn-bg", min: 4.5,
    note: "REST state of every action/toggle button -- .action-btn,.toggle-btn ~:227, .xp-act ~:1912-1923, .srch-regex ~:3464-3477, .typo-seg-btn ~:3625-3636, .exp-img-row select ~:1237.",
  },
  {
    id: "btn-fg/btn-hover",
    text: "btn-fg", fill: "btn-hover", min: 4.5,
    note: "HOVER state of the same buttons (background swaps to --btn-hover, text stays --btn-fg from the rest rule) -- .action-btn:hover,.toggle-btn:hover ~:247, .srch-nav:hover ~:3459, .xp-act:hover ~:1928.",
  },
  {
    id: "fg/btn-hover",
    text: "fg", fill: "btn-hover", min: 4.5,
    note: "a second, pre-existing hover family that swaps text to --fg over --btn-hover -- .rail-sec-open:hover/:focus-visible ~:1454/1460, .pb-hl-note-btn:hover/:focus-visible ~:2589/2596, .ask-ic:hover ~:2914.",
  },
  {
    id: "link-on-raised/btn-hover",
    // The pressed-state TEXT is var(--link-on-raised) =
    // light-dark(var(--link), var(--link-hover)), not a flat --link (Ruling
    // 21's fix round, named as a token 2026-10-21): a flat --link against
    // --btn-hover measures 3.97:1 in dark mode, under the 4.5:1 AA text
    // floor. Resolving the token per mode makes the light row assert
    // --link's number and the dark row --link-hover's. border-color on the
    // consumers stays a flat var(--link): a non-text edge, 3:1 floor.
    text: "link-on-raised", fill: "btn-hover", min: 4.5,
    note: "the pressed-state vocabulary -- .srch-regex[aria-pressed] ~:3481, .typo-seg-btn[aria-pressed] ~:3638, .pbv-*[aria-pressed] ~:3851, #ask-scope-near[aria-pressed] ~:2217, .toggle-btn.active ~:279, .src-seg.active/[aria-pressed] ~:314/317, .exp-tgl[aria-pressed] ~:1217, .xp-pin[aria-pressed] ~:1910, option:checked ~:1303, .xp-act[aria-pressed] ~:1934 (ten consumers total, all migrated to this recipe by Ruling 21's fix round).",
  },
  {
    id: "link-on-raised/border-light",
    text: "link-on-raised", fill: "border-light", min: 4.5,
    note: "the active TOC row -- .toc-list a.active (13px) paints --border-light; dark --link was 3.97:1 there.",
  },
  {
    id: "danger/btn-hover",
    text: "danger", fill: "btn-hover", min: 4.5,
    note: "danger-coloured TEXT buttons keep their text on hover -- .ask-clear-confirm .ask-clear-yes is an .action-btn, whose :hover paints --btn-hover (dark was 4.47:1 before #DC8983).",
  },
  {
    id: "success/surface",
    text: "success", fill: "surface", min: 4.5,
    note: "#ask-tip .ask-tip-status (12px) on #ask-tip's --surface (light was 4.12:1 on green-600).",
  },
  {
    id: "on-success/success",
    text: "on-success", fill: "success", min: 4.5,
    note: "the copied flash -- .action-btn.copied paints a SOLID --success fill.",
  },
  {
    id: "on-danger/danger",
    text: "on-danger", fill: "danger", min: 4.5,
    note: "the confirm popover's solid destructive button -- .confirm-popover .confirm-yes ~:2457.",
  },
  {
    id: "fg-secondary/surface",
    text: "fg-secondary", fill: "surface", min: 4.5,
    note: "REST state of .src-seg (transparent, .source-badge parent bg=--surface ~:286) and .xp-pin (transparent, #explain-pop bg=--surface ~:1800) -- the same two five-family controls this task unifies the PRESSED state of.",
  },
  {
    id: "badge-fg/badge-bg",
    text: "badge-fg", fill: "badge-bg", min: 4.5,
    note: ".token-badge ~:355.",
  },
  {
    id: "code-fg/code-bg",
    text: "code-fg", fill: "code-bg", min: 4.5,
    note: "inline code -- #rendered-view code ~:711.",
  },
  {
    id: "bq-fg/bq-bg",
    text: "bq-fg", fill: "bq-bg", min: 4.5,
    note: "blockquotes -- #rendered-view blockquote ~:744.",
  },
  {
    id: "fg/selection",
    text: "fg", fill: "selection", min: 4.5,
    note: "document-wide ::selection { background: var(--selection); color: var(--fg); } across prose, rail, Ask, and Explain.",
  },
];

// No stop-line exemption: every pair in PAIRS, including the pressed-state
// one above, must clear its `min` in both modes or this test fails. An
// earlier revision of this gate (batch3 T1's first commit, 0137488)
// soft-exempted "link vs btn-hover" from failing in dark mode -- the SAME
// pair this task's own D3 change was actively multiplying onto six more
// controls, i.e. an exemption for the one pair the batch just made more
// consumers depend on. Ruling 21 removed that exemption entirely and had
// the CSS fixed instead (md-preview.css's .toggle-btn.active comment
// ~:263-286 has the measured numbers): the pressed-state pair's `text` is
// now the literal light-dark() expression the CSS paints, so this table
// asserts the real light AND dark numbers with no carve-out, the same as
// every other pair here.
const MODES = ["light", "dark"];
console.log("md-preview.css :root contrast pairs (WCAG AA text floor 4.5:1)\n");
for (const pair of PAIRS) {
  for (const mode of MODES) {
    const textRgb = resolvePairText(pair, mode);
    const fillRgb = resolveToken(pair.fill, mode);
    const ratio = contrastRatio(textRgb, fillRgb);
    const ok = ratio >= pair.min;
    const tag = ok ? "OK  " : "FAIL";
    console.log(`${tag} ${pair.id.padEnd(24)} ${mode.padEnd(5)} ${ratio.toFixed(2)}:1  (>= ${pair.min}:1)`);
    if (!ok) {
      check(false, `${pair.id} (${textLabel(pair)} vs --${pair.fill}) fails in ${mode} mode: ${ratio.toFixed(2)}:1 < ${pair.min}:1 -- ${pair.note}`);
    }
  }
}
console.log("");
for (const pair of PAIRS) console.log(`  ${pair.id.padEnd(24)} -- ${pair.note}`);

// ---- rule scan: text that sits on a RAISED fill ----------------------------
// The PAIRS table above is token-level, so it only knows the pairs someone
// remembered to list. Two 12-13px links (#rail-typo-btn's hover/pressed look
// and the active TOC row) sat at 3.97:1 in dark mode for weeks because no
// pair named them. This scan finds the pairs from the CSS itself: every rule
// (outside print / forced-colors) that paints a raised fill -- --btn-hover,
// --border-light or --badge-bg, the hover, pressed and current-row grounds --
// is paired with the text colour that rule paints, or, for a state rule that
// only swaps the fill (`.x:hover { background: ... }`), with the colour of
// its own base rule (the selector minus its state pseudo-classes). Both
// schemes must clear 4.5:1 -- the icon-only consumers (.hl-item-del's cross)
// clear the text floor too, so there is no 3:1 carve-out to keep honest.
const RAISED_FILLS = ["btn-hover", "border-light", "badge-bg"];
// Rules come from the theme factory's CSS parser (tools/css-syntax.mjs:
// comments, strings and grouping at-rules handled), not a private regex --
// a hand-rolled walker here once tripped over a comment that closed early.
// Selectors whose base rule cannot be found by stripping state pseudo-
// classes are reported as skipped, so a rewrite that hides a consumer from
// this scan shows up as a count change rather than as silence.
const declsOf = (body) => Object.fromEntries(parseDeclarations(body).map((d) => [d.property, d.value]));
const STATE_RE = /:(hover|focus-visible|focus|active)\b|\[aria-pressed="true"\]|\[aria-expanded="true"\]|:where\(:not\(:disabled\)\)|:not\(:disabled\)/g;
const stripState = (s) => s.replace(STATE_RE, "").replace(/\s+/g, " ").trim();
{
  const live = parseStyleRules(css)
    .filter((r) => !r.context.some((c) => /print|forced-colors/.test(c)))
    .map((r) => ({ sels: r.selectors, body: r.body, line: r.lineNum }));
  const baseColor = new Map(); // base selector -> colour expression (last rule wins)
  for (const r of live) {
    const d = declsOf(r.body);
    if (!d.color) continue;
    for (const s of r.sels) if (s === stripState(s)) baseColor.set(s, d.color);
  }
  const fillToken = (v) => {
    const m = v && v.match(/^var\(--([\w-]+)\)$/);
    return m && RAISED_FILLS.includes(m[1]) ? m[1] : null;
  };
  let checked = 0;
  const skipped = [];
  const seen = new Set();
  console.log("\nrule scan: text on raised fills (" + RAISED_FILLS.map((f) => "--" + f).join(", ") + ")\n");
  for (const r of live) {
    const d = declsOf(r.body);
    const fill = fillToken(d["background-color"]) || fillToken(d.background);
    if (!fill) continue;
    for (const s of r.sels) {
      const expr = d.color || baseColor.get(stripState(s));
      if (!expr || /^(inherit|currentcolor|transparent)$/i.test(expr)) { skipped.push(`${s} (:${r.line})`); continue; }
      const min = 4.5;
      for (const mode of MODES) {
        let ratio;
        try { ratio = contrastRatio(resolveColor(expr, mode), resolveToken(fill, mode)); }
        catch (e) { check(false, `rule scan: ${s} (md-preview.css:${r.line}) colour "${expr}" is unresolvable -- ${e.message}`); continue; }
        checked++;
        seen.add(s);
        if (ratio < min) {
          console.log(`FAIL ${s} ${mode} ${ratio.toFixed(2)}:1 (${expr} on --${fill}, >= ${min})`);
          check(false, `rule scan: ${s} (md-preview.css:${r.line}) paints ${expr} on --${fill}: ${ratio.toFixed(2)}:1 in ${mode} mode < ${min}:1`);
        }
      }
    }
  }
  console.log(`  ${checked} selector x scheme pairs checked; ${skipped.length} raised-fill selectors take their text colour from the DOM (inherit/unset) and are skipped:`);
  for (const s of skipped) console.log(`    ${s}`);
  // Floor on coverage: the scan reached the two consumers that started this
  // gate and the pressed family; a parser regression that finds nothing
  // must not pass as "no failures".
  check(checked >= 120, `rule scan checked only ${checked} pairs (134 when written) -- the CSS walker likely broke`);
  for (const must of [".toc-list a.active", ".rail-kbd-help-btn:hover", ".rail-kbd-help-btn:focus-visible", ".toggle-btn.active", ".typo-seg-btn[aria-pressed=\"true\"]", ".pbv-back-current:hover"]) {
    check(seen.has(must), `rule scan: expected consumer ${must} was not checked -- renamed, or its fill/colour no longer resolves`);
  }
  const selRule = live.find((r) => r.sels.includes("::selection"));
  const selDecls = selRule ? declsOf(selRule.body) : {};
  check(selDecls.background === "var(--selection)" && selDecls.color === "var(--fg)",
    `md-preview.css: document-wide ::selection must declare background: var(--selection) and color: var(--fg) so rail/Ask/Explain selections clear AA in both modes (got background=${selDecls.background}, color=${selDecls.color})`);
}

// ---- Platinum 4-surface (--pt-*) + Reader bridge WCAG AA & parity gate ------
// platinum-controls.css sits outside docs/theme-surface/tools/contrast-audit.mjs;
// verify here that:
//   (a) html[data-reader-theme="platinum"] overlaid on md-preview.css :root
//       clears all PAIRS above in both light and dark modes;
//   (b) html[data-theme="platinum-light"] and html[data-theme="platinum-dark"]
//       agree 1:1 with html[data-reader-theme="platinum"] on every shared --pt-*
//       custom property (zero light/dark palette drift across surfaces);
//   (c) all Platinum --pt-* text/link/chip/danger/selection pairs clear 4.5:1.
{
  const ptPath = resolve(root, "platinum-controls.css");
  const ptCss = readFileSync(ptPath, "utf8");
  const ptRules = parseStyleRules(ptCss);
  const tokenMapFor = (selector) => {
    const map = new Map();
    for (const r of ptRules) {
      if (r.context.length === 0 && r.selectors.length === 1 && r.selectors[0] === selector) {
        for (const d of parseDeclarations(r.body)) {
          if (d.property.startsWith("--")) map.set(d.property.slice(2), d.value.trim());
        }
      }
    }
    return map;
  };
  const ptLight = tokenMapFor('html[data-theme="platinum-light"]');
  const ptDark = tokenMapFor('html[data-theme="platinum-dark"]');
  const ptReader = tokenMapFor('html[data-reader-theme="platinum"]');
  check(ptLight.size >= 45 && ptDark.size >= 45 && ptReader.size >= 60,
    `platinum-controls.css: unexpected token block sizes (light=${ptLight.size}, dark=${ptDark.size}, reader=${ptReader.size})`);

  const resolveFromMap = (map, raw, mode, seen = new Set()) => {
    const s = raw.trim();
    const ld = s.match(/^light-dark\((.+)\)$/s);
    if (ld) {
      const [lightV, darkV] = splitTopLevel(ld[1]);
      return resolveFromMap(map, mode === "light" ? lightV : darkV, mode, seen);
    }
    const v = s.match(/^var\((.+)\)$/s);
    if (v) {
      const [nameRaw, ...fb] = splitTopLevel(v[1]);
      const name = nameRaw.trim().replace(/^--/, "");
      if (map.has(name)) {
        if (seen.has(name)) throw new Error(`circular var(--${name})`);
        return resolveFromMap(map, map.get(name), mode, new Set(seen).add(name));
      }
      if (fb.length) return resolveFromMap(map, fb.join(","), mode, seen);
      throw new Error(`UNRESOLVABLE var(--${name})`);
    }
    const hex = hexRgb(s);
    if (hex) return hex;
    const rgba = rgbaColor(s);
    if (rgba) return rgba.alpha >= 1 ? rgba.rgb : mix([255, 255, 255], rgba.rgb, rgba.alpha);
    throw new Error(`UNRESOLVABLE "${s}"`);
  };

  // (a) Platinum Reader overlaid onto md-preview.css :root
  const mergedReader = new Map([...TOKENS, ...ptReader]);
  console.log("\nplatinum-controls.css [data-reader-theme=\"platinum\"] contrast pairs (WCAG AA 4.5:1)\n");
  for (const pair of PAIRS) {
    for (const mode of MODES) {
      const textExpr = typeof pair.text === "string" ? mergedReader.get(pair.text) : pair.text.expr;
      const fillExpr = mergedReader.get(pair.ptFill || pair.fill);
      const ratio = contrastRatio(resolveFromMap(mergedReader, textExpr, mode), resolveFromMap(mergedReader, fillExpr, mode));
      const ok = ratio >= pair.min;
      console.log(`${ok ? "OK  " : "FAIL"} pt-reader:${pair.id.padEnd(20)} ${mode.padEnd(5)} ${ratio.toFixed(2)}:1  (>= ${pair.min}:1)`);
      check(ok, `platinum-controls.css [data-reader-theme="platinum"] ${pair.id} fails in ${mode} mode: ${ratio.toFixed(2)}:1 < ${pair.min}:1`);
    }
  }

  // (b) 1:1 parity on shared --pt-* tokens across extension surfaces vs Reader
  for (const [k, readerVal] of ptReader.entries()) {
    if (!k.startsWith("pt-")) continue;
    check(ptLight.has(k) && ptDark.has(k), `platinum-controls.css: --${k} is in [data-reader-theme="platinum"] but missing in platinum-light or platinum-dark`);
    if (!ptLight.has(k) || !ptDark.has(k)) continue;
    const rLight = JSON.stringify(resolveFromMap(ptReader, readerVal, "light"));
    const rDark = JSON.stringify(resolveFromMap(ptReader, readerVal, "dark"));
    const sLight = JSON.stringify(resolveFromMap(ptLight, ptLight.get(k), "light"));
    const sDark = JSON.stringify(resolveFromMap(ptDark, ptDark.get(k), "dark"));
    check(rLight === sLight && rDark === sDark,
      `platinum-controls.css: --${k} drifted between surface blocks (${ptLight.get(k)} / ${ptDark.get(k)}) and reader block (${readerVal})`);
  }

  // (c) Platinum 4-surface --pt-* WCAG AA contrast pairs
  const PT_PAIRS = [
    ["pt-ink", "pt-win", 4.5],
    ["pt-ink", "pt-dialog", 4.5],
    ["pt-ink", "pt-paper", 4.5],
    ["pt-ink", "pt-group-bg", 4.5],
    ["pt-ink", "pt-face", 4.5],
    ["pt-ink", "pt-face-hover", 4.5],
    ["pt-ink-muted", "pt-win", 4.5],
    ["pt-ink-muted", "pt-dialog", 4.5],
    ["pt-ink-muted", "pt-paper", 4.5],
    ["pt-ink-muted", "pt-group-bg", 4.5],
    ["pt-ink-muted", "pt-face", 4.5],
    ["pt-ink-hint", "pt-win", 4.5],
    ["pt-ink-hint", "pt-dialog", 4.5],
    ["pt-ink-hint", "pt-paper", 4.5],
    ["pt-ink-hint", "pt-group-bg", 4.5],
    ["pt-link", "pt-win", 4.5],
    ["pt-link", "pt-dialog", 4.5],
    ["pt-link", "pt-paper", 4.5],
    ["pt-link", "pt-group-bg", 4.5],
    ["pp-link", "pp-bg", 4.5],
    ["pt-chip-fg", "pt-chip-bg", 4.5],
    ["pt-chip-fg", "pt-chip-hover", 4.5],
    ["pt-chip-checked-fg", "pt-chip-checked-bg", 4.5],
    ["pt-pressed-fg", "pt-pressed-bg", 4.5],
    ["pt-sel-fg", "pt-sel-bg", 4.5],
    ["pt-sel-fg", "pt-sel-hover", 4.5],
    ["pt-sel-muted", "pt-sel-bg", 4.5],
    ["pt-sel-muted", "pt-sel-hover", 4.5],
    ["pt-danger-fg", "pt-face", 4.5],
    ["pt-danger-fg", "pt-face-hover", 4.5],
    ["pt-danger-fg", "pt-paper", 4.5],
  ];
  for (const [mode, map] of [["light", ptLight], ["dark", ptDark]]) {
    for (const [fgKey, bgKey, min] of PT_PAIRS) {
      const ratio = contrastRatio(resolveFromMap(map, map.get(fgKey), mode), resolveFromMap(map, map.get(bgKey), mode));
      check(ratio >= min, `platinum-${mode}: --${fgKey} (${map.get(fgKey)}) on --${bgKey} (${map.get(bgKey)}) = ${ratio.toFixed(2)}:1 < ${min}:1`);
    }
    const solidDangerRatio = contrastRatio([255, 255, 255], resolveFromMap(map, map.get("pt-danger-bg"), mode));
    check(solidDangerRatio >= 4.5, `platinum-${mode}: #ffffff on --pt-danger-bg (${map.get("pt-danger-bg")}) = ${solidDangerRatio.toFixed(2)}:1 < 4.5:1`);
  }

  // (d) Neutral R=G=B chassis & Gray monochrome selection lock across all 3 token blocks
  // Every non-semantic Platinum token (chassis, surfaces, wells, scrollbars, chips, pressed,
  // active menu/row highlights, and ::selection) must resolve to exact R=G=B with zero hue cast.
  const SEMANTIC_COLOR_KEYS = new Set([
    "pp-link", "pt-link", "pt-link-hover", "pt-focus",
    "pt-danger-bg", "pt-danger-fg", "pt-danger-bd", "pt-notice-bg",
    "link", "link-hover", "link-on-raised", "success", "on-success", "danger",
  ]);
  const NON_COLOR_KEYS = new Set(["radius-sm", "radius-md", "radius-lg"]);
  for (const [blockLabel, map, modes] of [
    ["platinum-light", ptLight, ["light"]],
    ["platinum-dark", ptDark, ["dark"]],
    ["platinum-reader", ptReader, ["light", "dark"]],
  ]) {
    for (const [k, raw] of map.entries()) {
      if (SEMANTIC_COLOR_KEYS.has(k) || NON_COLOR_KEYS.has(k)) continue;
      for (const mode of modes) {
        const [r, g, b] = resolveFromMap(map, raw, mode);
        check(r === g && g === b,
          `platinum-controls.css (${blockLabel}/${mode}): neutral Gray token --${k} (${raw}) resolved to non-R=G=B rgb(${r}, ${g}, ${b})`);
      }
    }
  }
}

if (fail.length) {
  console.error("\n" + fail.join("\n"));
  process.exit(1);
}
console.log("\nmd-preview contrast gate ok (all pairs, including the pressed-state text, clear AA in both modes -- no exemptions)");
