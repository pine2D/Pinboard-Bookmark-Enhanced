// CLI behaviour of scripts/ui-vocabulary-lint.mjs -- mirrors
// tests/theme-override-debt-tests.mjs: the gate is a ratchet over
// (surface, class token) identities, so the contract to pin is "removals pass,
// additions block, only --write-baseline writes", plus the extraction paths
// (HTML class attributes AND JS class literals) and the wiring.
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { tmpdir } from "node:os";

const root = resolve(import.meta.dirname, "..");
const lintPath = resolve(root, "scripts/ui-vocabulary-lint.mjs");
const fail = [];
const check = (ok, msg) => { if (!ok) fail.push(msg); };

const temp = mkdtempSync(resolve(tmpdir(), "pbp-ui-vocab-"));
try {
  mkdirSync(resolve(temp, "docs/theme-surface"), { recursive: true });
  mkdirSync(resolve(temp, "scripts"), { recursive: true });
  const registry = {
    version: 1,
    structuralPattern: "(^|-)(row|actions|bar|card)$",
    surfaces: {
      demo: { files: ["demo.html", "demo.js"], exactStructural: ["fg"], primitives: ["fg", "fg-actions"], regions: ["header-bar"], components: ["btn"] },
    },
  };
  const registryPath = resolve(temp, "docs/theme-surface/ui-vocabulary.json");
  const baselinePath = resolve(temp, "scripts/ui-vocabulary-baseline.json");
  writeFileSync(registryPath, JSON.stringify(registry));
  const write = (html, js) => {
    writeFileSync(resolve(temp, "demo.html"), html);
    writeFileSync(resolve(temp, "demo.js"), js);
  };
  const run = (...args) => spawnSync(process.execPath, [lintPath, "--root", temp, "--registry", registryPath, "--baseline", baselinePath, ...args], { encoding: "utf8" });

  // 1. registered primitives/regions/components pass without any baseline
  write('<div class="fg"><div class="fg-actions"><button class="btn">x</button></div></div><div class="header-bar"></div>', "");
  let r = run();
  check(r.status === 0, `registered tokens must pass without a baseline, got ${r.status}:\n${r.stdout}${r.stderr}`);

  // 2. an unregistered structural token blocks and names file, line and the nearest primitive
  write('<div class="fg">\n<div class="legacy-row"></div></div>', "");
  r = run();
  check(r.status === 1, `unregistered structural token must block, got ${r.status}`);
  check(/demo\.html:2\s+BLOCK\s+new structural class "\.legacy-row"/.test(r.stdout), `BLOCK line must name file, line and token:\n${r.stdout}`);
  check(/\.fg-actions/.test(r.stdout), "BLOCK line must suggest a registered primitive");

  // 3. --write-baseline records it (structural: true) and the gate passes again
  r = run("--write-baseline");
  check(r.status === 0 && existsSync(baselinePath), "write-baseline must exit 0 and create the file");
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  check(baseline.version === 1 && baseline.entries.length === 1 && baseline.entries[0].token === "legacy-row" && baseline.entries[0].structural === true,
    `baseline must hold readable identities, got ${JSON.stringify(baseline.entries)}`);
  r = run();
  check(r.status === 0, `baselined token must pass, got ${r.status}:\n${r.stdout}`);

  // 4. JS class literals are extracted: className, classList.add, template class="...", el(tag, cls)
  write('<div class="fg"><div class="legacy-row"></div></div>',
    'a.className = "js-actions";\nb.classList.add("state-on", "second-card");\nc.innerHTML = `<div class="tpl-bar"></div>`;\nel("div", "helper-row");');
  r = run();
  check(r.status === 1, "structural tokens minted in JS must block");
  for (const tok of ["js-actions", "second-card", "tpl-bar", "helper-row"]) check(r.stdout.includes(`".${tok}"`), `JS literal .${tok} must be extracted`);
  check(/WARN\s+new class "\.state-on"/.test(r.stdout), "non-structural new token is advisory (WARN), not a blocker");

  // 5. removal passes and is reported as retired; a delete-one/add-one swap still blocks
  write('<div class="fg"></div>', "");
  r = run();
  check(r.status === 0 && /retired/.test(r.stdout), `retiring a baselined token must pass and be reported:\n${r.stdout}`);
  write('<div class="fg"><div class="other-row"></div></div>', "");
  r = run();
  check(r.status === 1, "swapping one legacy token for another (flat count) must block");

  // 7. canvasStructures (optional key, library redesign 2026-10-03): the
  //    flat-canvas gate in ui-contract reads it, so every entry must be a
  //    class the vocabulary already knows -- a typo would silently match
  //    nothing and leave the gate empty.
  const withCanvas = (list) => writeFileSync(registryPath, JSON.stringify({
    ...registry, surfaces: { demo: { ...registry.surfaces.demo, canvasStructures: list } },
  }));
  write('<div class="fg"></div>', "");
  withCanvas(["header-bar", "fg"]);
  r = run();
  check(r.status === 0, `canvasStructures naming registered classes must pass, got ${r.status}:\n${r.stdout}${r.stderr}`);
  withCanvas(["header-bar", "page-sheet"]);
  r = run();
  check(r.status === 1 && /canvasStructures lists unregistered class\(es\): page-sheet/.test(r.stderr),
    `an unregistered canvasStructures entry must fail and name it, got ${r.status}:\n${r.stderr}`);
  withCanvas("header-bar");
  r = run();
  check(r.status === 1 && /canvasStructures must be a string array/.test(r.stderr), `a non-array canvasStructures must fail, got ${r.status}:\n${r.stderr}`);
  writeFileSync(registryPath, JSON.stringify(registry));

  // 6. malformed baseline / unknown flag fail loudly
  writeFileSync(baselinePath, JSON.stringify({ version: 2, entries: [] }));
  r = run();
  check(r.status === 1 && /unsupported baseline shape/.test(r.stderr), "unsupported baseline must fail with a message");
  r = run("--bogus");
  check(r.status === 1 && /unknown argument/.test(r.stderr), "unknown flag must fail");
} finally {
  rmSync(temp, { recursive: true, force: true });
}

// wiring: the gate must be reachable from pre-commit (UI consumer group), verify.sh and the edit-time check
const preCommit = readFileSync(resolve(root, "scripts/pre-commit-hook.sh"), "utf8");
const verify = readFileSync(resolve(root, "scripts/verify.sh"), "utf8");
check(preCommit.includes("scripts/ui-vocabulary-lint.mjs"), "pre-commit must run the ui-vocabulary gate");
check(/UI_VOCAB_RE=.*\(popup\|options\|library\|md-preview\)\\\.html/.test(preCommit), "pre-commit must trigger the UI consumer group on the four surface HTML files");
check(verify.includes('node "scripts/ui-vocabulary-lint.mjs"'), "verify must run the ui-vocabulary gate");
const instructions = readFileSync(resolve(root, "AGENTS.md"), "utf8");
check(instructions.includes("node scripts/ui-consumer-lint.mjs --file <路径>"), "AGENTS.md must give the edit-time command");
const edit = mkdtempSync(resolve(tmpdir(), "pbp-edit-check-"));
try {
  const layout = "docs/theme-surface/tools/layout-lint.mjs";
  const composer = "docs/theme-surface/composers/classic-list-v2.mjs";
  mkdirSync(resolve(edit, "docs/theme-surface/composers"), { recursive: true });
  mkdirSync(resolve(edit, "docs/theme-surface/tools"), { recursive: true });
  mkdirSync(resolve(edit, "scripts"));
  for (const f of [layout, composer, "scripts/ui-vocabulary-lint.mjs", "scripts/ui-consumer-lint.mjs"]) {
    copyFileSync(resolve(root, f), resolve(edit, f));
  }
  for (const f of ["popup.css", "options.css", "library.css", "platinum-controls.css", "platinum-responsive.css", "popup.html", "options.html", "library.html", "md-preview.html"]) writeFileSync(resolve(edit, f), "");
  writeFileSync(resolve(edit, "docs/theme-surface/ui-vocabulary.json"), JSON.stringify({
    version: 1, structuralPattern: "(-row)$",
    surfaces: { demo: { files: ["popup.html"], exactStructural: [], primitives: ["fg"], regions: [], components: [] } },
  }));
  const inspect = () => spawnSync(process.execPath, ["scripts/ui-consumer-lint.mjs", "--file", "popup.html"], { cwd: edit, encoding: "utf8" });
  const clean = inspect();
  check(clean.status === 0, "manual check should accept a clean surface: " + clean.stderr);
  writeFileSync(resolve(edit, "popup.html"), '<div class="unregistered-row"></div>');
  const broken = inspect();
  check(broken.status === 2 && /unregistered-row/.test(broken.stderr), "manual check must identify a new structural class: " + broken.stderr);
} finally {
  rmSync(edit, { recursive: true, force: true });
}
// the registry itself must parse and every registered surface file must exist
const reg = JSON.parse(readFileSync(resolve(root, "docs/theme-surface/ui-vocabulary.json"), "utf8"));
for (const [name, s] of Object.entries(reg.surfaces)) for (const f of s.files) check(existsSync(resolve(root, f)), `ui-vocabulary.json: surface ${name} lists missing file ${f}`);
// listbox.js (spec 2026-10-03 library redesign §8.1) is a UI file with no
// page prefix. Every file a registry surface lists must reach the vocabulary
// gate at commit time (UI_VOCAB_RE) and at edit time (ui-consumer-lint's
// GOVERNED) -- a registered file the regexes miss is scanned only in verify.
// The shared listbox primitive must also reach ui-contract (UI_HTML_RE);
// before the rename it rode the `options-*.js` arm of that regex.
const regexFrom = (source, pattern, what) => {
  const m = pattern.exec(source);
  check(!!m, `cannot find ${what}`);
  return m ? new RegExp(m[1]) : /$^/;
};
const uiHtmlRe = regexFrom(preCommit, /^UI_HTML_RE='([^']+)'$/m, "UI_HTML_RE in scripts/pre-commit-hook.sh");
const uiVocabRe = regexFrom(preCommit, /^UI_VOCAB_RE='([^']+)'$/m, "UI_VOCAB_RE in scripts/pre-commit-hook.sh");
const consumerLint = readFileSync(resolve(root, "scripts/ui-consumer-lint.mjs"), "utf8");
const governedRe = regexFrom(consumerLint, /^const GOVERNED = \/(.+)\/;$/m, "GOVERNED in scripts/ui-consumer-lint.mjs");
for (const [name, s] of Object.entries(reg.surfaces)) {
  for (const f of s.files) {
    check(uiVocabRe.test(f), `pre-commit UI_VOCAB_RE does not trigger on ${f} (surface ${name}); its class tokens would meet the vocabulary gate only in verify`);
    check(governedRe.test(f), `ui-consumer-lint GOVERNED does not cover ${f} (surface ${name}); the edit-time check would skip it`);
  }
}
check(Object.values(reg.surfaces).some((s) => s.files.includes("listbox.js")),
  "ui-vocabulary.json: no surface lists listbox.js (the shared listbox primitive mints the listbox-* classes)");
check(uiHtmlRe.test("listbox.js"), "pre-commit UI_HTML_RE must trigger on listbox.js (layout-lint + ui-contract), as the options-prefixed file did");
// ui-contract pins the dictionary lookup's builders (md-dict.js and the
// dict-*.js modules it renders from) and the Library lookup (library-vocab.js),
// so a commit touching only one of them must reach it too (plan Q27=A). The
// file list is read from the repository, so a new dict-*.js module is covered.
const dictFiles = readdirSync(root).filter((name) => /^dict-.+\.js$/.test(name));
check(dictFiles.length > 0, "no dict-*.js module found at the repository root");
for (const f of ["md-dict.js", "library-vocab.js", ...dictFiles]) {
  check(uiHtmlRe.test(f), `pre-commit UI_HTML_RE does not trigger on ${f}; ui-contract would meet it only in verify/CI`);
}
check(!uiHtmlRe.test("md-dict.json") && !uiHtmlRe.test("tests/dict-entry.js"), "pre-commit UI_HTML_RE must stay anchored to root .js files");
// The edit-time check runs layout-lint and the vocabulary gate, never
// ui-contract, and layout-lint reads only the CSS and HTML files. So on the
// JS side it governs exactly the files the commit-time vocabulary arm
// (UI_VOCAB_RE) does: a dict-*.js module (no class tokens, not in the
// registry) reaches ui-contract at commit time and neither edit-time gate
// would read it, while md-dict.js is in both (it mints the lookup's classes).
for (const f of readdirSync(root).filter((name) => name.endsWith(".js"))) {
  check(governedRe.test(f) === uiVocabRe.test(f),
    `ui-consumer-lint GOVERNED and pre-commit UI_VOCAB_RE disagree on ${f}; the edit-time check and the commit-time vocabulary gate must cover the same JS`);
}
for (const f of dictFiles) check(!governedRe.test(f), `ui-consumer-lint GOVERNED matches ${f}, but neither edit-time gate reads it`);
check(governedRe.test("md-dict.js"), "ui-consumer-lint GOVERNED must cover md-dict.js (it mints the lookup's class tokens)");

if (fail.length) { console.error(fail.map((m) => `FAIL ${m}`).join("\n")); process.exit(1); }
console.log("ui vocabulary tests ok");
