import { readFileSync } from "node:fs";
import {
  contrast,
  deltaE2000,
  deriveRowStates,
  deriveFieldRoles,
  FIELD_HOST_ROLES,
  FIELD_ROLES,
  fieldChevronUri,
  FRAMED_HOVER_FG_MIX,
  FIELD_TEXT_PLACEHOLDER_MIN,
  fgToAA,
  fgToAAMulti,
  fillDistinct,
  fillSeparate,
  FILL_SEPARATE_MIN,
  finalizeUiControlRoles,
  hexToRgb as hexToRgbLoose,
  hslToRgb,
  isHex,
  mix,
  mixUntilDistinct,
  primaryHoverFill,
  PRIMARY_HOVER_FG_MIX,
  relLum,
  resolveChipBg,
  resolveOpaqueBg,
  rgbToHex,
  rgbToHsl,
  ROW_BAND_HOVER_STEP,
  ROW_HOVER_FG_MIX,
  ROW_HOVER_STEP_MIN,
  ROW_STATE_MIN_DELTA,
  TIER_DISTINCT_MIN_DE,
  deriveNoteMarks,
  NOTE_MARK_ALPHA_DARK,
  NOTE_MARK_ALPHA_FLOOR,
  NOTE_MARK_ALPHA_LIGHT,
  UI_DERIVED_OUTPUT_ROLES,
} from "../docs/theme-surface/composers/_ui-derive.mjs";
import { composeOptionsThemeMap, LINK_HOST_ROLES } from "../docs/theme-surface/composers/options-chrome.mjs";
import { composePopupThemeMap, POPUP_THEME_MAP } from "../docs/theme-surface/composers/popup-chrome.mjs";
import { composeLibraryThemeMap } from "../docs/theme-surface/composers/library-chrome.mjs";
import { SURFACES } from "../docs/theme-surface/tools/apply-ui-themes.mjs";
import { parseDeclarations, parseStyleRules } from "../docs/theme-surface/tools/css-syntax.mjs";
// COMPONENT_PAIR_SPEC / DEFAULT_SURFACE_OPTIONAL_ROLE_REASONS /
// isOutputRoleForDefault (final fix wave, Ruling 29 F3): safe to import for
// these -- contrast-audit.mjs's whole static-CSS audit lives inside main(),
// guarded by isDirectRun(), so pulling these three in does not also run it.
import {
  COMPONENT_PAIR_ROLES,
  COMPONENT_PAIR_SPEC,
  DEFAULT_SURFACE_OPTIONAL_ROLE_REASONS,
  FIELD_FRAME_HOST_MIN,
  FIELD_SEPARATION_HOSTS,
  fieldSeparationRows,
  isOutputRoleForDefault,
  OPT_BG_VALUE_BOXES,
  SIDEBAR_SEARCH_HOST,
  TAG_CHIP_INK_SPEC,
  tagChipInkRows,
} from "../docs/theme-surface/tools/contrast-audit.mjs";

const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };
// hexToRgb() and ratio() refuse anything but #rgb / #rrggbb (stage 4 spec
// 2026-09-30 §2.4). The composer's own hexToRgb reads undefined,
// "transparent" or an 8-digit hex as some other colour without complaint,
// and a check against black passes on every light theme -- that is how the
// retired field-edge assertions would have kept passing on light themes
// with the role already gone. Every measurement in this file goes through
// these two, so a missing or misspelled role throws instead of measuring
// #000000.
const hexToRgb = (v) => {
  if (!isHex(v)) throw new Error(`theme-ui-derive-tests: not a #rgb / #rrggbb hex: ${JSON.stringify(v)}`);
  return hexToRgbLoose(v.trim());
};
const ratio = (fg, bg) => contrast(hexToRgb(fg), hexToRgb(bg));
for (const bad of [undefined, "", "transparent", "#33ff3340", "rgb(0, 0, 0)"]) {
  check((() => { try { ratio(bad, "#ffffff"); return false; } catch { return true; } })(),
    `ratio(${JSON.stringify(bad)}, "#ffffff") must throw, not measure it as #000000`);
}

const palette = {
  "btn-fg": "#ffffff",
  "tag-bg": "transparent",
  "tag-fg": "#0055aa",
};
const base = {
  bg: "#ffffff",
  panel: "#ffffff",
  fg: "#111111",
  "fg-muted": "#666666",
  accent: "#0055aa",
  danger: "#bb2222",
  border: "#eeeeee",
  "btn-bg": "#ffffff",
  "btn-hover": "#ffffff",
  "input-bg": "#ffffff",
};
const before = structuredClone(base);
const finalized = finalizeUiControlRoles(base, palette);

check(JSON.stringify(base) === JSON.stringify(before),
  "finalizeUiControlRoles must not mutate the caller's map");
check(finalized["btn-bg"] !== base["btn-bg"] && finalized["input-bg"] !== base["input-bg"],
  "frameless controls must be separated from their host fills");
check(finalized["btn-border"] === finalized["btn-bg"] &&
  finalized["input-border"] === finalized["input-bg"],
"resting control borders must collapse into their final fills");
check(ratio(finalized["btn-fg"], finalized["btn-bg"]) >= 4.5 &&
  ratio(finalized["btn-fg"], finalized["btn-hover"]) >= 4.5,
"button foreground must clear AA on rest and hover fills");
check([finalized.bg, finalized.panel, finalized["btn-bg"]]
  .every((bg) => ratio(finalized["danger-quiet-fg"], bg) >= 4.5),
"quiet danger text must clear AA on every supported host");

// github-light's real ghost-danger hover fill: 8% #cf222e over 92% #f6f8fa,
// hand-composited and rounded to the emitted sRGB byte values. The resting
// hosts all pass with the raw danger red, while this tint drops it to 4.44:1.
const githubLike = finalizeUiControlRoles({
  bg: "#f6f8fa",
  panel: "#ffffff",
  fg: "#1f2328",
  "fg-muted": "#57606a",
  accent: "#0969da",
  danger: "#cf222e",
  border: "#d0d7de",
  "btn-bg": "#f6f8fa",
  "btn-hover": "#ddf4ff",
  "input-bg": "#f6f8fa",
}, {
  "btn-fg": "#ffffff",
  "tag-bg": "transparent",
  "tag-fg": "#0550ae",
});
check(ratio(githubLike["danger-quiet-fg"], "#f3e7ea") >= 4.5 &&
  ratio(githubLike["danger-quiet-fg"], "#ece0e3") >= 4.5,
"quiet danger text must clear AA on settled 8% ghost and regular hover fills");
check(ratio(finalized["on-danger"], finalized.danger) >= 4.5,
  "solid danger foreground must clear AA");
check(finalized["chip-bg"] !== "transparent" &&
  ratio(finalized["chip-fg"], finalized["chip-bg"]) >= 4.5 &&
  ratio(finalized["chip-fg"], finalized["btn-hover"]) >= 4.5,
"tinted chip roles must stay visible and readable in rest and hover states");

const framed = finalizeUiControlRoles(base, palette, {
  "btn-border": "#123456",
  "input-border": "#654321",
});
check(framed["btn-bg"] === base["btn-bg"] && framed["input-bg"] === base["input-bg"],
  "explicit frames must preserve the caller's control fills");
check(framed["btn-border"] === "#123456" && framed["input-border"] === "#654321",
  "explicit frame colors must win unchanged");

const tagged = finalizeUiControlRoles({
  ...base,
  "tag-bg": "#220000",
  "tag-fg": "#ffffff",
}, palette, {
  "tag-bg": "#220000",
  "tag-fg": "#ffffff",
});
check(tagged["chip-bg"] === "#220000" && tagged["chip-bg"] !== palette["tag-bg"],
  "tinted chip derivation must consume the final post-override tag background");
check(ratio(tagged["chip-fg"], tagged["chip-bg"]) >= 4.5,
  "tinted chip foreground must be re-derived from the final tag foreground");

// popup-shaped role names (bg2/btn-bd/input-bd), with a transparent tag-bg --
// the exact shape that used to opt into chipMode: "verbatim" (chip-bg
// preserved as the literal "transparent"). That escape hatch is gone (Task
// 4, taste-uplift-batch3, D9): popup now shares the SAME tinted derivation
// options/library already got from the "tagged" case above, so a
// transparent tag-bg must resolve to a real, distinct, AA-clear fill here
// too -- not the bare keyword.
const popupBase = {
  ...base,
  bg2: base.panel,
  "tag-bg": "transparent",
  "tag-fg": "#0055aa",
};
delete popupBase.panel;
const popup = finalizeUiControlRoles(popupBase, palette, {}, {
  panelRole: "bg2",
  buttonBorderRole: "btn-bd",
  inputBorderRole: "input-bd",
});
check(popup["chip-bg"] !== "transparent",
  "popup chip background must be tinted, never the literal transparent tag-bg (D9, taste-uplift-batch3)");
check(ratio(popup["chip-fg"], popup["chip-bg"]) >= 4.5 &&
  ratio(popup["chip-fg"], popup["btn-hover"]) >= 4.5,
"popup chip foreground must clear AA against its own tinted fill and the hover fill");
check(deltaE2000(hexToRgb(popup["chip-bg"]), hexToRgb(popup["btn-bg"])) >= TIER_DISTINCT_MIN_DE,
  "popup chip fill must stay perceptually distinct from the button fill (same tier-distinctness floor as options/library)");

// --- on-accent: OUTPUT role for options/library, INPUT role for popup
// (Task 4, taste-uplift-batch2 -- `.btn.primary`'s fill/text pair). Neither
// options nor library has ever declared this role, so (unlike on-danger,
// which every surface already had a literal for) there is no legacy value
// to preserve -- it is always derived, the same way on-danger is. ---
check(ratio(finalized["on-accent"], finalized.accent) >= 4.5,
  "options/library on-accent (no onAccentIsInput config) must be derived and clear AA against accent");

// A value already sitting in the map before this call (a stray key, or a
// pilot override validate-contracts should have blocked) must NOT survive
// for options/library: on-accent is an OUTPUT role there, unconditionally
// recomputed every call, never trusted as an input the way on-danger never
// is either.
const poisonedOnAccent = finalizeUiControlRoles({ ...base, "on-accent": "#000000" }, palette);
check(poisonedOnAccent["on-accent"] !== "#000000" && ratio(poisonedOnAccent["on-accent"], poisonedOnAccent.accent) >= 4.5,
  "options/library on-accent must be unconditionally recomputed, never left at a pre-existing value");

// popup: on-accent IS an input (its own composer always supplies one before
// calling here, and 5/13 pilots override it). A given value must survive
// untouched even when it fails AA -- popup's own composer is the one place
// allowed to choose a value the derivation would not have picked.
const popupGivenOnAccent = finalizeUiControlRoles({ ...base, "on-accent": "#000000" }, palette, {}, {
  onAccentIsInput: true,
});
check(popupGivenOnAccent["on-accent"] === "#000000",
  "popup (onAccentIsInput: true) must keep a caller-supplied on-accent unchanged, even off-AA");

// popup with NO on-accent supplied (the gap the brief's `== null` guard
// exists for) must still get a derived, AA-clearing value -- the config flag
// only stops an OVERWRITE of a given value, it does not disable the fallback.
const popupNoOnAccent = finalizeUiControlRoles(base, palette, {}, { onAccentIsInput: true });
check(popupNoOnAccent["on-accent"] != null && ratio(popupNoOnAccent["on-accent"], popupNoOnAccent.accent) >= 4.5,
  "popup (onAccentIsInput: true) must still derive on-accent when none was given");

// --- fillSeparate: the Soft Fill separation floor (COMPONENTS.md §9.1 law 2) ---
{
  check(FILL_SEPARATE_MIN === 1.10, "user ruling 2026-09-21: 1.10, not 1.06 and not 1.15");
  const fg = hexToRgb("#1a1a2e"), panel = hexToRgb("#ffffff"), bg = hexToRgb("#f0f2f5");
  const rounded = (c) => hexToRgb(rgbToHex(c));
  // 1. clears EVERY host, measured on the hex-rounded value that actually ships
  const out = fillSeparate(hexToRgb("#ffffff"), [panel, bg], fg);
  for (const host of [panel, bg]) {
    check(contrast(rounded(out), host) >= FILL_SEPARATE_MIN,
      `separated fill must clear ${FILL_SEPARATE_MIN} vs every host`);
  }
  // 2. identity when the pair already clears: an already-separated theme must emit byte-for-byte unchanged
  const far = hexToRgb("#c8c8d0");
  check(JSON.stringify(fillSeparate(far, [panel, bg], fg)) === JSON.stringify(far),
    "already-separated fill is returned untouched");
  // 3. it only ever moves toward fg (keeps the fill's own tint family)
  const tinted = hexToRgb("#eef3ff");
  const moved = fillSeparate(tinted, [panel, bg], fg);
  check(relLum(moved) <= relLum(tinted),
    "on a light surface the fill darkens toward fg, never lightens");
  // 4. the explicit-min form still works (callers may pin a different floor)
  check(contrast(rounded(fillSeparate(hexToRgb("#ffffff"), [panel], fg, 1.3)), panel) >= 1.3,
    "explicit min argument overrides the default floor");
}

// --- fillSeparate: the DARK mirror (M5, batch2 final-fix wave) -- every
// case above is a light surface; a dark panel/bg with a light fg exercises
// the OTHER branch of fillSeparate's bgIsLight-equivalent direction check
// (it moves toward fg regardless of surface polarity, so on a dark surface
// that means LIGHTENING, not darkening). ---
{
  const darkFg = hexToRgb("#e5e5f0"), darkPanel = hexToRgb("#1c2128"), darkBg = hexToRgb("#161a20");
  const roundedD = (c) => hexToRgb(rgbToHex(c));
  // 1. clears EVERY host, measured on the hex-rounded value that actually ships
  const startFill = hexToRgb("#1c2128");                  // == darkPanel, contrast 1.00 -> must separate
  const outD = fillSeparate(startFill, [darkPanel, darkBg], darkFg);
  for (const host of [darkPanel, darkBg]) {
    check(contrast(roundedD(outD), host) >= FILL_SEPARATE_MIN,
      `dark-surface separated fill must clear ${FILL_SEPARATE_MIN} vs every host`);
  }
  // 2. identity when the pair already clears
  const farD = hexToRgb("#3a3a44");
  check(JSON.stringify(fillSeparate(farD, [darkPanel, darkBg], darkFg)) === JSON.stringify(farD),
    "already-separated dark-surface fill is returned untouched");
  // 3. it moves toward fg -- on a DARK surface with a LIGHT fg that means it
  // LIGHTENS, the mirror image of the light-surface case's "darkens, never
  // lightens" assertion above.
  check(relLum(roundedD(outD)) >= relLum(startFill),
    "on a dark surface the fill lightens toward fg, never darkens");
}

// --- fillDistinct: two control TIERS must be tellable apart (COMPONENTS.md §1.2 tonal / §5 selectable) ---
{
  check(TIER_DISTINCT_MIN_DE === 6, "the tier-distinctness floor is ΔE 6, contrast-audit's own STATE_DELTA_MIN_DE yardstick");
  check(PRIMARY_HOVER_FG_MIX === 0.12, "the .btn.primary:hover fg-mix fraction is 0.12 -- shared by ui-components.mjs's color-mix(...) and contrast-audit's on-accent-vs-primary-hover gate; a drift here would desync all three");
  const accent = hexToRgb("#89b4fa");
  const same = hexToRgb("#45475a");                       // catppuccin-mocha: chip-bg === btn-bg, ΔE 0
  const out = fillDistinct(same, [same], accent);
  check(deltaE2000(hexToRgb(rgbToHex(out)), same) >= 6,
    "identical fills are pushed apart, measured on the rounded value");
  // moves TOWARD the accent (keeps the chip's hue identity), not toward fg
  check(deltaE2000(out, accent) < deltaE2000(same, accent),
    "distance to the accent shrinks");
  // identity when already distinct
  const blue = hexToRgb("#ddf4ff"), grey = hexToRgb("#f0f1f1");   // github-light, ΔE 8.5
  check(JSON.stringify(fillDistinct(blue, [grey], accent)) === JSON.stringify(blue),
    "already-distinct fill is returned untouched");
}

// --- fillDistinct's JOINT criterion (I2, batch2 final-fix wave): mixing
// toward the accent for tier-distinctness must not undo the panel separation
// fillSeparate just guaranteed a few lines earlier in finalizeUiControlRoles.
// INTEGRATION case (drives the real finalizeUiControlRoles, not the
// standalone helper alone): a pale-cyan accent close to a white panel is the
// breaking shape I2 found -- ΔE keeps climbing on chroma alone while
// luminance walks back toward the panel. Literal hex, not a read of any
// shipped pilot, so this pins the SHAPE of the defect independent of future
// pilot edits.
{
  const paletteJoint = { "btn-fg": "#ffffff", "tag-bg": "transparent", "tag-fg": "#775500" };
  const inputJoint = {
    bg: "#f7f7f7", panel: "#ffffff", fg: "#222222", "fg-muted": "#666666", accent: "#d8ffff", danger: "#bb2222",
    border: "#dddddd", "btn-bg": "#efefef", "btn-hover": "#efefef", "input-bg": "#efefef",
  };
  const outJoint = finalizeUiControlRoles(structuredClone(inputJoint), paletteJoint);
  const chipBg = hexToRgb(outJoint["chip-bg"]);
  const btnBg = hexToRgb(outJoint["btn-bg"]);
  const panelRgb = hexToRgb(outJoint.panel);
  const deOut = deltaE2000(chipBg, btnBg), crOut = contrast(chipBg, panelRgb);
  check(deOut >= TIER_DISTINCT_MIN_DE,
    `chip-bg (${outJoint["chip-bg"]}) must stay >= ΔE ${TIER_DISTINCT_MIN_DE} from btn-bg (${outJoint["btn-bg"]}), got ${deOut.toFixed(2)}`);
  check(crOut >= FILL_SEPARATE_MIN,
    `chip-bg (${outJoint["chip-bg"]}) must stay >= ${FILL_SEPARATE_MIN} vs panel (${outJoint.panel}) -- fillDistinct's accent mix must not undo fillSeparate's own guarantee, got ${crOut.toFixed(3)}`);
}

// --- fillDistinct's FALLBACK branch (no candidate in the primary ΔE>=6 +
// host-separation walk satisfies BOTH at once): the block above never
// exercises this path -- its #d8ffff accent happens to satisfy both
// constraints together, so it never falls through. That leaves the
// fallback's own "keep the candidate with the greatest ΔE among those that
// still clear every host" contract (_ui-derive.mjs's fillDistinct comment)
// completely uncovered: a regression that replaces the whole best-candidate
// walk with the bare escape hatch (`return mix(fill, toward, 0.6)`, no
// clearsHosts check at all) leaves this suite green. #fffbd8 (same palette
// otherwise) is the shape that forces the fallback: its accent's luminance
// sits close enough to the panel that no mix fraction keeps chip-bg tonally
// distinct from btn-bg (ΔE >= 6) while ALSO holding the panel separation
// floor.
{
  const paletteFb = { "btn-fg": "#ffffff", "tag-bg": "transparent", "tag-fg": "#775500" };
  const inputFb = {
    bg: "#f7f7f7", panel: "#ffffff", fg: "#222222", "fg-muted": "#666666", accent: "#fffbd8", danger: "#bb2222",
    border: "#dddddd", "btn-bg": "#efefef", "btn-hover": "#efefef", "input-bg": "#efefef",
  };
  const outFb = finalizeUiControlRoles(structuredClone(inputFb), paletteFb);
  const btnBgFb = hexToRgb(outFb["btn-bg"]);
  const panelFb = hexToRgb(outFb.panel);
  const chipBgFb = hexToRgb(outFb["chip-bg"]);

  // Independently reconstruct the UN-MIXED `fill` fillDistinct was actually
  // called with -- finalizeUiControlRoles's own chipTinted, built the exact
  // same way its call site builds it (fillSeparate(resolveChipBg(...),
  // [panel], fg)) -- NOT a second call to fillDistinct, the function under
  // test.
  const chipTintedFb = fillSeparate(
    resolveChipBg(paletteFb["tag-bg"], hexToRgb(outFb.accent), panelFb),
    [panelFb],
    hexToRgb(outFb.fg),
  );
  const deUnmixed = deltaE2000(hexToRgb(rgbToHex(chipTintedFb)), btnBgFb);
  const crChipBg = contrast(chipBgFb, panelFb);
  const deChipBg = deltaE2000(chipBgFb, btnBgFb);

  check(crChipBg >= FILL_SEPARATE_MIN,
    `fallback branch: chip-bg (${outFb["chip-bg"]}) must still clear FILL_SEPARATE_MIN (${FILL_SEPARATE_MIN}) vs panel (${outFb.panel}), got ${crChipBg.toFixed(3)} -- a regression to the bare mix(fill, toward, 0.6) escape can ship below the floor`);
  check(deChipBg >= deUnmixed,
    `fallback branch: chip-bg (${outFb["chip-bg"]}) must be at least as distinct from btn-bg (${outFb["btn-bg"]}) as the un-mixed input fill was (ΔE ${deUnmixed.toFixed(3)}), got ΔE ${deChipBg.toFixed(3)} -- pins "best host-clearing candidate", not "any"`);
}

// --- fg-hint / fg-muted must clear AA on BOTH the page bg and the ELEVATED
// panel, on the rounded hex that ships, for EVERY pilot x mode options-
// chrome.mjs actually renders (Task 3, taste-uplift-batch2 tokens batch,
// 2026-09-21, fix round 1). contrast-audit's bg2/panel blind spot let
// flexoki-light's options fg-hint ship at 4.47:1 against --opt-panel: a
// pilot's ui.options.<mode>.fg-hint/fg-muted override is a plain literal the
// pilot author chose (input roles win by contract -- NEW_THEME.md -- so the
// derivation does not adjust them), and nothing had ever checked such an
// override against `panel` for options (or against ANYTHING for library's
// fg-hint). The gate closes the blind spot; this test asserts the CATEGORY
// ("no pilot's hint-tier override fails AA on options"), not one instance --
// it walks POPUP_THEME_MAP (the same pilot+mode enumeration
// composeOptionsThemes itself iterates, so it never invents a mode a pilot
// isn't actually rendered in) and builds each theme's real map via
// composeOptionsThemeMap, the exact composer pipeline. Library/popup have no
// equivalent exported per-theme map builder (only composeLibraryThemes /
// composePopupThemes, which return the joined multi-theme CSS text, not a
// map) -- not adding one just for this test, per scope. ---
{
  const pilotCache = new Map();
  const loadPilot = (slug) => {
    if (!pilotCache.has(slug)) {
      pilotCache.set(slug, JSON.parse(readFileSync(new URL(`../docs/theme-surface/pilots/${slug}.tokens.json`, import.meta.url), "utf8")));
    }
    return pilotCache.get(slug);
  };
  let assertionCount = 0;
  for (const entry of POPUP_THEME_MAP) {
    const tk = loadPilot(entry.pilot);
    const { map } = composeOptionsThemeMap(tk, entry.mode, entry.useDarkMode);
    for (const role of ["fg-hint", "fg-muted"]) {
      for (const hostRole of ["panel", "bg"]) {
        const c = ratio(map[role], map[hostRole]);
        assertionCount++;
        check(c >= 4.5,
          `options theme=${entry.id} pilot=${entry.pilot} mode=${entry.mode} ${role}=${map[role]} vs ${hostRole}=${map[hostRole]} = ${c.toFixed(3)}, need 4.5`);
      }
    }
  }
  // Guard against the loop silently degenerating to zero iterations (an
  // emptied POPUP_THEME_MAP would make every check() above vacuously true).
  check(assertionCount === POPUP_THEME_MAP.length * 4,
    `expected ${POPUP_THEME_MAP.length * 4} (theme x role x host) assertions, ran ${assertionCount}`);
}

// --- on-accent vs accent (rest) AND vs the settled `.btn.primary:hover`
// fill >= 4.5, EVERY options theme (Task 4, taste-uplift-batch2 --
// `.btn.primary`'s fill/text pair).
//
// What this loop actually guards: that the role EXISTS and clears 4.5 on
// both the resting accent and the hover-mix fill for every pilot options
// currently renders -- a coverage/regression guard against options
// drifting, not proof that the two-host formula is doing real work FOR
// OPTIONS. Verified separately (all 14 options pilots, both the naive
// single-host formula and the real two-host one): options never actually
// dips under 4.5 on either host either way, so this loop by itself could
// not have caught the real regression (library-only, see below) and is not
// claimed to. The DISCRIMINATING guard for that defect class is
// contrast-audit's "on-accent vs primary-hover" row (a BLOCKING token-level
// check, all 15 blocks x both options/library, next to the `chip-bg ΔE
// btn-bg` tier check) plus the render oracle's live library instance
// (`.vocab-note-save`) -- see task-4-report.md's "Fix round 1" for the
// RED/GREEN proof neither of those ran through this file. `primaryHoverFill`
// (imported above) is the same shared helper the real derivation and that
// contrast-audit row both call, so this loop's hover host can never quietly
// drift from what ships. Same composeOptionsThemeMap-walks-POPUP_THEME_MAP
// technique as the fg-hint/fg-muted loop above, for the same reason: this is
// the real composer pipeline, not a hand-rebuilt approximation of it.
{
  const pilotCache = new Map();
  const loadPilot = (slug) => {
    if (!pilotCache.has(slug)) {
      pilotCache.set(slug, JSON.parse(readFileSync(new URL(`../docs/theme-surface/pilots/${slug}.tokens.json`, import.meta.url), "utf8")));
    }
    return pilotCache.get(slug);
  };
  let assertionCount = 0;
  for (const entry of POPUP_THEME_MAP) {
    const tk = loadPilot(entry.pilot);
    const { map } = composeOptionsThemeMap(tk, entry.mode, entry.useDarkMode);
    const c = ratio(map["on-accent"], map.accent);
    assertionCount++;
    check(c >= 4.5,
      `options theme=${entry.id} pilot=${entry.pilot} mode=${entry.mode} on-accent=${map["on-accent"]} vs accent=${map.accent} = ${c.toFixed(3)}, need 4.5`);
    const hoverRgb = primaryHoverFill(hexToRgb(map.accent), hexToRgb(map.fg));
    const ch = contrast(hexToRgb(map["on-accent"]), hoverRgb);
    assertionCount++;
    check(ch >= 4.5,
      `options theme=${entry.id} pilot=${entry.pilot} mode=${entry.mode} on-accent=${map["on-accent"]} vs primary-hover-mix=${rgbToHex(hoverRgb)} = ${ch.toFixed(3)}, need 4.5`);
  }
  // Guard against the loop silently degenerating to zero iterations.
  check(assertionCount === POPUP_THEME_MAP.length * 2,
    `expected ${POPUP_THEME_MAP.length * 2} (rest + hover per theme) assertions, ran ${assertionCount}`);
}

// --- ONE synthetic case that DOES discriminate the naive single-host
// formula from the real two-host one, since the loop above cannot (Task 4
// fix round 1, per-review). Literal colour constants copied out of the real
// regression's numbers (library/solarized-light: palette.btn-fg #fdf6e3,
// accent #268bd2, fg #54696f) -- not a read of that pilot file, so this stays
// independent of whatever a future edit to that pilot does; it exists to
// pin the SHAPE of the defect, not to duplicate coverage of that one pilot.
// The naive `fgToAA(btn-fg, accent)` clears rest (4.517:1) but fails hover
// (4.261:1 -- matches the render oracle's live 4.27:1 and contrast-audit's
// 4.26:1 finding, task-4-report.md); `fgToAAMulti` against both hosts (the
// real derivation) clears both. ---
{
  const btnFg = hexToRgb("#fdf6e3"), accentRgb = hexToRgb("#268bd2"), fgForHover = hexToRgb("#54696f");
  const hoverFill = primaryHoverFill(accentRgb, fgForHover);
  const naive = fgToAA(btnFg, accentRgb);
  check(contrast(naive, accentRgb) >= 4.5 && contrast(naive, hoverFill) < 4.5,
    "sanity: the naive single-host formula must actually fail on this synthetic case, or it has stopped discriminating anything");
  const fixed = fgToAAMulti(btnFg, [accentRgb, hoverFill]);
  check(contrast(fixed, accentRgb) >= 4.5 && contrast(fixed, hoverFill) >= 4.5,
    "the real two-host on-accent derivation must clear AA on BOTH the resting accent and the primary hover fill");
}

// --- Stale-`fgRgb` regression guard (task-7 fix round 1, per-review).
// finalizeUiControlRoles's `fg`-vs-control-fill gap-fill (task 7,
// taste-uplift-batch2) reassigns `map.fg` in place, but every role derived
// AFTER it (btn-hover, btn-fg, the tinted chip, and on-accent's hover mix
// below) reads a LOCAL `fgRgb` variable captured once at the top of the
// function -- if that local is never refreshed, those later roles are
// derived from the PRE-gap-fill fg instead of the fg that actually ships.
// The reviewer measured zero byte impact on today's 14 shipped themes (the
// 3 slots where the gap-fill fires happen to round to the same on-accent
// either way), so this is a synthetic literal-hex case built to actually
// discriminate, same technique as the naive-vs-real on-accent case just
// above: `fg` (#8a8a8a) is deliberately fine against `bg`/`panel` (white)
// but marginal against a deepened `btn-bg`/`input-bg` (#e0e0e0), so the
// gap-fill fires and moves it a long way (to #616161) -- large enough that
// feeding the STALE pre-gap-fill fg vs the REFRESHED shipped fg through
// on-accent's own hover-mix formula lands on opposite ends of the AA push
// (#000000 vs #ffffff), not just a rounding-level difference.
{
  const palette2 = { "btn-fg": "#ffffff", "tag-bg": "transparent", "tag-fg": "#0055aa" };
  const input = {
    bg: "#ffffff", panel: "#ffffff", fg: "#8a8a8a", "fg-muted": "#999999", accent: "#4477bb", danger: "#bb2222",
    border: "#eeeeee", "btn-bg": "#e0e0e0", "btn-hover": "#e0e0e0", "input-bg": "#e0e0e0",
  };
  const result = finalizeUiControlRoles(structuredClone(input), palette2);
  check(result.fg !== input.fg,
    "sanity: this synthetic fg must actually get moved by the gap-fill, or it has stopped discriminating anything");

  const accentRgb2 = hexToRgb(input.accent);
  const staleHover = primaryHoverFill(accentRgb2, hexToRgb(input.fg));
  const staleOnAccent = rgbToHex(fgToAAMulti(hexToRgb(palette2["btn-fg"]), [accentRgb2, staleHover]));
  const freshHover = primaryHoverFill(accentRgb2, hexToRgb(result.fg));
  const freshOnAccent = rgbToHex(fgToAAMulti(hexToRgb(palette2["btn-fg"]), [accentRgb2, freshHover]));
  check(staleOnAccent !== freshOnAccent,
    "sanity: the stale-fg and refreshed-fg formulas must actually diverge on this synthetic case, or it has stopped discriminating anything");

  check(result["on-accent"] === freshOnAccent,
    `on-accent must be derived from the fg that actually ships (${result.fg}), not the pre-gap-fill fg (${input.fg}) -- ` +
    `got ${result["on-accent"]}, expected ${freshOnAccent} (the stale formula would have produced ${staleOnAccent})`);
}

// --- btn-fg-muted (weak-text-on-fill batch, Task 1, D1/D2): the muted-tier
// analog of btn-fg -- COMPONENTS.md §9.1 law 8 makes it the ONLY sanctioned
// token for secondary text on a control fill. Same fgToAAMulti([btn-bg,
// btn-hover]) shape, same two-host requirement, mirroring how the on-accent
// tests above cover options/library and popup identically (btn-fg-muted is
// an OUTPUT role on ALL THREE surfaces, unlike on-accent). ---

// (a) CATEGORY assertion: every pilot x mode POPUP_THEME_MAP actually
// renders, across all 3 surfaces, must clear AA on btn-fg-muted vs BOTH
// btn-bg and btn-hover. Walks the real pilot set (POPUP_THEME_MAP, the same
// enumeration composeOptionsThemes/composePopupThemes/composeLibraryThemes
// themselves iterate) through the real composer pipeline for each surface --
// composeOptionsThemeMap already existed for exactly this reason;
// composePopupThemeMap/composeLibraryThemeMap are new exports this task adds
// (weak-text-on-fill batch, Task 1) so popup/library get the same coverage
// options already had for on-accent/fg-hint/fg-muted above, instead of a
// hand-rebuilt approximation of their pipelines.
{
  const pilotCache = new Map();
  const loadPilot = (slug) => {
    if (!pilotCache.has(slug)) {
      pilotCache.set(slug, JSON.parse(readFileSync(new URL(`../docs/theme-surface/pilots/${slug}.tokens.json`, import.meta.url), "utf8")));
    }
    return pilotCache.get(slug);
  };
  let assertionCount = 0;
  for (const entry of POPUP_THEME_MAP) {
    const tk = loadPilot(entry.pilot);
    const surfaceMaps = {
      options: composeOptionsThemeMap(tk, entry.mode, entry.useDarkMode).map,
      popup: composePopupThemeMap(tk, entry.mode, entry.useDarkMode),
      library: composeLibraryThemeMap(tk, entry.mode, entry.useDarkMode).map,
    };
    for (const [surface, map] of Object.entries(surfaceMaps)) {
      for (const hostRole of ["btn-bg", "btn-hover"]) {
        const c = ratio(map["btn-fg-muted"], map[hostRole]);
        assertionCount++;
        check(c >= 4.5,
          `${surface} theme=${entry.id} pilot=${entry.pilot} mode=${entry.mode} btn-fg-muted=${map["btn-fg-muted"]} vs ${hostRole}=${map[hostRole]} = ${c.toFixed(3)}, need 4.5`);
      }
    }
  }
  // Guard against the loop silently degenerating to zero iterations.
  check(assertionCount === POPUP_THEME_MAP.length * 3 * 2,
    `expected ${POPUP_THEME_MAP.length * 3 * 2} (theme x surface x host) assertions, ran ${assertionCount}`);
}

// (b) LITERAL-HEX check on one adversarial palette where the RAW fg-muted is
// well below 4.5 on btn-hover (2.04:1) -- independently computed expectation
// (#525252), not a second call of finalizeUiControlRoles/fgToAAMulti at
// assertion time: the value below was computed once, out of band, by running
// fgToAAMulti(hexToRgb("#8a8a8a"), [hexToRgb("#eeeeee"), hexToRgb("#c7c7c7")])
// and is pinned here as a literal, the same way the composer files' own
// "derived, not guessed" DEFAULT_LIGHT comments pin a golden hex rather than
// re-deriving it live. `overrides: { fg: true, "btn-border": ... }` freezes
// `fg`/`btn-bg` exactly at their input literals (bypassing the fg gap-fill
// and the btn-bg fillSeparate step, both irrelevant to this role) so the
// only unknown is whether the new derivation matches the pinned golden
// value; btn-hover already clears FILL_SEPARATE_MIN against btn-bg raw
// (1.46:1), so its own fillSeparate step is identity too -- both fills that
// matter here ship byte-identical to their inputs, verified below.
{
  const fgMuted = "#8a8a8a", btnBg = "#eeeeee", btnHover = "#c7c7c7";
  check(ratio(fgMuted, btnHover) < 4.5,
    "sanity: this adversarial fg-muted must actually fail AA on btn-hover pre-derivation, or it has stopped discriminating anything");
  const paletteHex = { "btn-fg": "#000000", "tag-bg": "transparent", "tag-fg": "#0055aa" };
  const inputHex = {
    bg: "#ffffff", panel: "#ffffff", fg: "#222222", "fg-muted": fgMuted,
    accent: "#0055aa", danger: "#bb2222", border: "#dddddd",
    "btn-bg": btnBg, "btn-hover": btnHover, "input-bg": "#ffffff",
  };
  const resultHex = finalizeUiControlRoles(structuredClone(inputHex), paletteHex, {
    fg: true, "btn-border": "#000000", "input-border": "#000000",
  });
  check(resultHex["btn-bg"] === btnBg && resultHex["btn-hover"] === btnHover,
    `sanity: the frozen overrides must keep btn-bg/btn-hover verbatim, got btn-bg=${resultHex["btn-bg"]} btn-hover=${resultHex["btn-hover"]}`);
  const expectedHex = "#525252";
  check(resultHex["btn-fg-muted"] === expectedHex,
    `btn-fg-muted must match the independently precomputed golden value for this adversarial palette -- got ${resultHex["btn-fg-muted"]}, expected ${expectedHex}`);
}

// (c) DISCRIMINATION proof for (a)/(b) above -- NOT a permanent part of this
// suite. Verified manually during authorship by temporarily narrowing
// _ui-derive.mjs's `map["btn-fg-muted"] = rgbToHex(fgToAAMulti(hexToRgb(
// map["fg-muted"]), [btnBgRgb, btnHoverRgb]))` to derive against `[btnBgRgb]`
// only (dropping the btn-hover host): both the category loop above (a) and
// the literal-hex check (b) went RED, then the file was restored
// byte-for-byte and the suite went GREEN again -- see task-1-report.md for
// the captured RED output. Left as a comment, not code, because a
// self-mutating test would have to un-import/re-import the module under
// test at runtime, which this file's other tests do not do either.

// --- S2 row-state primitives (spec docs/superpowers/specs/2026-10-03-
// library-redesign-design.md §3.8 / §6.4): mixUntilDistinct's contract --
// first integer percent from `lo`, measured on the hex that ships, against
// EVERY reference colour, hard stop at 60% -- and deriveRowStates' shape,
// with two golden faces the spec states (the default light :root and
// terminal, whose fg IS its accent). The per-theme CATEGORY assertions live
// in the composer-level block further down and never call deriveRowStates. ---
{
  const throws = (fn) => { try { fn(); return false; } catch { return true; } };
  const W = [255, 255, 255], K = [0, 0, 0];
  check(ROW_STATE_MIN_DELTA === 25 && ROW_HOVER_STEP_MIN === 8 && ROW_HOVER_FG_MIX === 0.05 && ROW_BAND_HOVER_STEP === 0.06,
    `S2 constants drifted from spec §6.4 (25 / 8 / 0.05 / 0.06): ${JSON.stringify([ROW_STATE_MIN_DELTA, ROW_HOVER_STEP_MIN, ROW_HOVER_FG_MIX, ROW_BAND_HOVER_STEP])}`);
  check(mixUntilDistinct(W, K, 0.01, 25, [W]) === 0.1,
    `mixUntilDistinct(white -> black, >= 25 from white) must be 0.1 -- 9% ships #e8e8e8 (23 away), 10% ships #e6e6e6 (25 away); got ${mixUntilDistinct(W, K, 0.01, 25, [W])}`);
  check(mixUntilDistinct(W, K, 0.05, 1, [W]) === 0.05,
    "mixUntilDistinct must start at `lo` -- 1% already clears a floor of 1, the answer is still 5%");
  check(mixUntilDistinct(W, K, 0.01, 25, [W, [230, 230, 230]]) === 0.2,
    "mixUntilDistinct must clear EVERY entry of `froms` -- white and #e6e6e6 together first clear at 20% (#cccccc); 19% ships #cfcfcf, 23 from #e6e6e6");
  check(throws(() => mixUntilDistinct(W, [250, 250, 250], 0.01, 25, [W])),
    "mixUntilDistinct must throw when nothing up to 60% clears the floor -- never fall back to some fixed mix");
  check(throws(() => mixUntilDistinct(W, K, 0.61, 1, [W])) && throws(() => mixUntilDistinct(W, K, 0.01, 25, [])) &&
    throws(() => mixUntilDistinct("#ffffff", K, 0.01, 25, [W])) && throws(() => mixUntilDistinct(W, K, 0.01, 0, [W])),
    "mixUntilDistinct must reject lo above 60%, an empty froms list, a non-[r, g, b] base and a non-positive floor");
  const S2_FILLS = ["row-bg-hover", "row-current-bg", "row-current-bg-hover", "row-band-bg", "row-band-bg-hover", "row-band-current-bg", "row-band-current-bg-hover"];
  const hexOf = (states) => S2_FILLS.map((r) => rgbToHex(states[r]));
  const dflt = deriveRowStates(hexToRgb("#f7f7f8"), hexToRgb("#1a1a2e"), hexToRgb("#1a73e8"));
  check(JSON.stringify(Object.keys(dflt)) === JSON.stringify(S2_FILLS) &&
    S2_FILLS.every((r) => Array.isArray(dflt[r]) && dflt[r].length === 3 && dflt[r].every((c) => Number.isInteger(c) && c >= 0 && c <= 255)),
    `deriveRowStates must return exactly ${S2_FILLS.join(", ")} (in that order), each an integer [r, g, b]; got ${JSON.stringify(dflt)}`);
  check(JSON.stringify(hexOf(dflt)) === JSON.stringify(["#ececee", "#d1d1d6", "#c8c8ce", "#dce7f6", "#cfdff5", "#c3ccdc", "#bbc3d3"]),
    `deriveRowStates over the default :root (bg #f7f7f8, fg #1a1a2e, accent #1a73e8) drifted from spec §6.4: ${hexOf(dflt).join(" ")}`);
  const term = deriveRowStates(hexToRgb("#0a0a0a"), hexToRgb("#33ff33"), hexToRgb("#33ff33"));
  check(JSON.stringify(hexOf(term)) === JSON.stringify(["#0c160c", "#102f10", "#123912", "#0e230e", "#113111", "#154b15", "#175417"]),
    `deriveRowStates over terminal (bg #0a0a0a, fg = accent = #33ff33) drifted from facts-s2 §3.1: ${hexOf(term).join(" ")}`);
}

// --- S2 row states, CATEGORY assertions over the real composer pipeline
// (spec docs/superpowers/specs/2026-10-03-library-redesign-design.md §6.4 /
// §9.3). Computed INDEPENDENTLY of deriveRowStates (never called in this
// block): per block, the emitted fills are checked against the floors the
// ruling names, the rest~current > rest~selected hierarchy, and MINIMALITY --
// each fill is the hex-rounded mix of its base toward fg / accent at some
// integer percent at or above its starting point, and one percent less
// already breaks a floor. Floors plus minimality pin every value to "the
// lightest fill that clears the gate", so a hard-coded percentage that still
// clears every floor goes red here. 15 blocks: the 14 composed theme maps +
// the folded shipped default :root (hand :root + the generated DEFAULT_LIGHT
// block). ---
{
  const FILLS = ["row-bg-hover", "row-current-bg", "row-current-bg-hover", "row-band-bg", "row-band-bg-hover", "row-band-current-bg", "row-band-current-bg-hover"];
  const HIGHLIGHT = FILLS.slice(1);
  const ROLES = [...FILLS, "row-current-fg-muted", "row-selected-fg"];
  check(ROLES.every((r) => UI_DERIVED_OUTPUT_ROLES.library.includes(r)),
    `UI_DERIVED_OUTPUT_ROLES.library lacks an S2 role (${ROLES.filter((r) => !UI_DERIVED_OUTPUT_ROLES.library.includes(r)).join(", ")}) -- validate-contracts would let a pilot override it`);
  const delta = (a, b) => { const x = hexToRgb(a), y = hexToRgb(b); return Math.max(Math.abs(x[0] - y[0]), Math.abs(x[1] - y[1]), Math.abs(x[2] - y[2])); };
  const at = (base, toward, pct) => rgbToHex(mix(hexToRgb(base), hexToRgb(toward), pct / 100));
  const pctOf = (base, toward, emitted, lo) => {
    for (let p = lo; p <= 60; p++) if (at(base, toward, p) === emitted.toLowerCase()) return p;
    return null;
  };
  const pilots = new Map();
  const pilot = (slug) => {
    if (!pilots.has(slug)) pilots.set(slug, JSON.parse(readFileSync(new URL(`../docs/theme-surface/pilots/${slug}.tokens.json`, import.meta.url), "utf8")));
    return pilots.get(slug);
  };
  const blocks = POPUP_THEME_MAP.map((e) => [e.id, composeLibraryThemeMap(pilot(e.pilot), e.mode, e.useDarkMode).map]);
  const root = {};
  for (const rule of parseStyleRules(readFileSync(new URL("../library.css", import.meta.url), "utf8"))) {
    if (rule.context.length !== 0 || !rule.selectors.includes(":root")) continue;
    for (const d of parseDeclarations(rule.body)) if (d.property.startsWith("--lib-")) root[d.property.slice(6)] = d.value;
  }
  blocks.push([":root", root]);
  const STEPS = new Set(["rest~hover", "current~current+hover", "selected~selected+hover", "selected+current~selected+current+hover"]);
  let measured = 0;
  for (const [id, m] of blocks) {
    const label = `library ${id}`;
    const missing = ["bg", "fg", "fg-muted", "accent", ...ROLES].filter((r) => !isHex(m[r] ?? ""));
    if (missing.length) { check(false, `${label}: S2 roles missing or not #rgb / #rrggbb: ${missing.join(", ")}`); continue; }
    measured++;
    const bg = m.bg.toLowerCase(), fg = m.fg, ac = m.accent;
    const [hov, cur, curH, band, bandH, bandCur, bandCurH] = FILLS.map((r) => m[r].toLowerCase());
    // (1) floors. Inside each marker group every pair needs >= 24 of fill,
    // except the four hover steps (>= 8); rest~selected is a fill-only pair
    // by user ruling even though the two groups differ by the ring.
    const groups = [
      { rest: bg, hover: hov, current: cur, "current+hover": curH },
      { selected: band, "selected+hover": bandH, "selected+current": bandCur, "selected+current+hover": bandCurH },
    ];
    for (const group of groups) {
      const names = Object.keys(group);
      for (let i = 0; i < names.length; i++) {
        for (let j = i + 1; j < names.length; j++) {
          const key = `${names[i]}~${names[j]}`, dd = delta(group[names[i]], group[names[j]]);
          if (STEPS.has(key)) check(dd >= 8, `${label}: hover step ${key} is ${dd} < 8`);
          else check(dd >= 24, `${label}: same-marker pair ${key} is ${dd} < 24 -- only the fill can tell them apart`);
        }
      }
    }
    check(delta(bg, band) >= 24, `${label}: rest~selected is ${delta(bg, band)} < 24 (a fill-only pair by user ruling)`);
    // (2) hierarchy: the current row is the loudest resting fill.
    check(delta(bg, cur) > delta(bg, band), `${label}: current (${delta(bg, cur)} from rest) must sit further from rest than the selection band (${delta(bg, band)})`);
    // (3) minimality.
    const lightest = (name, base, toward, emitted, lo, clears) => {
      const p = pctOf(base, toward, emitted, lo);
      if (p === null) { check(false, `${label}: ${name} ${emitted} is not ${base} mixed toward ${toward} at an integer percent >= ${lo}`); return null; }
      if (p > lo) check(!clears(at(base, toward, p - 1)), `${label}: ${name} is not the lightest fill that clears its floor -- ${p - 1}% (${at(base, toward, p - 1)}) clears it too`);
      return p;
    };
    lightest("row-bg-hover", bg, fg, hov, 5, (c) => delta(c, bg) >= 8);
    lightest("row-current-bg", bg, fg, cur, 1, (c) => delta(c, bg) >= 25 && delta(c, hov) >= 25);
    lightest("row-current-bg-hover", cur, fg, curH, 5, (c) => delta(c, cur) >= 8);
    const bandPct = lightest("row-band-bg", bg, ac, band, 1, (c) => delta(c, bg) >= 25);
    if (bandPct !== null) lightest("row-band-bg-hover", bg, ac, bandH, bandPct + 6, (c) => delta(c, band) >= 8);
    lightest("row-band-current-bg", band, fg, bandCur, 1, (c) => delta(c, band) >= 25 && delta(c, bandH) >= 25);
    lightest("row-band-current-bg-hover", bandCur, fg, bandCurH, 5, (c) => delta(c, bandCur) >= 8);
    // (4) text on the fills, and the two text roles are exactly the
    // multi-host derivation over this block's own fills.
    for (const f of HIGHLIGHT) check(ratio(m["row-selected-fg"], m[f]) >= 4.5, `${label}: row-selected-fg ${m["row-selected-fg"]} vs ${f} ${m[f]} = ${ratio(m["row-selected-fg"], m[f]).toFixed(2)}, need 4.5`);
    for (const f of ["row-current-bg", "row-current-bg-hover"]) check(ratio(m["row-current-fg-muted"], m[f]) >= 4.5, `${label}: row-current-fg-muted ${m["row-current-fg-muted"]} vs ${f} ${m[f]} = ${ratio(m["row-current-fg-muted"], m[f]).toFixed(2)}, need 4.5`);
    check(ratio(m["fg-muted"], hov) >= 4.5, `${label}: fg-muted ${m["fg-muted"]} vs row-bg-hover ${hov} = ${ratio(m["fg-muted"], hov).toFixed(2)}, need 4.5 (secondary text on a hovered row)`);
    check(m["row-selected-fg"].toLowerCase() === rgbToHex(fgToAAMulti(hexToRgb(fg), HIGHLIGHT.map((f) => hexToRgb(m[f])))),
      `${label}: row-selected-fg ${m["row-selected-fg"]} is not fgToAAMulti(fg, the six highlight fills)`);
    check(m["row-current-fg-muted"].toLowerCase() === rgbToHex(fgToAAMulti(hexToRgb(m["fg-muted"]), [hexToRgb(cur), hexToRgb(curH)])),
      `${label}: row-current-fg-muted ${m["row-current-fg-muted"]} is not fgToAAMulti(fg-muted, [row-current-bg, row-current-bg-hover])`);
  }
  check(measured === POPUP_THEME_MAP.length + 1, `S2 category block measured ${measured} blocks, expected ${POPUP_THEME_MAP.length + 1} (14 themes + :root)`);
  // (5) anchors the spec states in numbers (§6.4, facts-s2 §3.1 / §3.3 / §6.3).
  const byId = Object.fromEntries(blocks);
  const ANCHORS = {
    ":root": { "row-bg-hover": "#ececee", "row-current-bg": "#d1d1d6", "row-current-bg-hover": "#c8c8ce", "row-band-bg": "#dce7f6", "row-band-bg-hover": "#cfdff5", "row-band-current-bg": "#c3ccdc", "row-band-current-bg-hover": "#bbc3d3", "row-current-fg-muted": "#505458", "row-selected-fg": "#1a1a2e" },
    "flexoki-dark": { "row-bg-hover": "#252422", "row-current-bg": "#3e3d3a", "row-band-bg": "#222b33", "row-current-fg-muted": "#b9b7b4" },
    "github-light": { "fg-muted": "#606871" },
    "nord-night": { "row-selected-fg": "#f9fafb" },
  };
  for (const [id, want] of Object.entries(ANCHORS)) {
    for (const [role, hex] of Object.entries(want)) {
      check(String(byId[id]?.[role] ?? "").toLowerCase() === hex, `library ${id} --lib-${role} = ${byId[id]?.[role]}, spec anchor ${hex}`);
    }
  }
}

// --- popup chip family: chip-bg tinted + ai-chip-fg (Task 4, taste-uplift-
// batch3, D8/D9). CATEGORY assertion walking the real pilot registry through
// the real composer pipeline (composePopupThemeMap, same POPUP_THEME_MAP
// enumeration technique as every loop above), not a hand-rebuilt
// approximation. Per pilot x mode: (1) chip-bg must be a real hex, never the
// literal "transparent" the old chipMode: "verbatim" path shipped on 8/13
// pilots; (2) chip-bg must stay >= TIER_DISTINCT_MIN_DE from btn-bg (the
// tonal/selectable tier-distinctness floor options/library's own joint-
// criterion tests above already pin, now proven for popup too); (3) chip-bg
// must clear FILL_SEPARATE_MIN against its own panel (bg2); (4) chip-fg must
// clear AA against chip-bg; (5)+(6) the new ai-chip-fg must clear AA against
// BOTH chip-bg (rest) and btn-hover (the pressable-chip hover swap chip-fg's
// own second COMPONENT_PAIR_SPEC row already covers) -- 6 assertions per
// theme (14 pilots x mode).
{
  const pilotCache3 = new Map();
  const loadPilot3 = (slug) => {
    if (!pilotCache3.has(slug)) {
      pilotCache3.set(slug, JSON.parse(readFileSync(new URL(`../docs/theme-surface/pilots/${slug}.tokens.json`, import.meta.url), "utf8")));
    }
    return pilotCache3.get(slug);
  };
  let chipAssertionCount = 0;
  for (const entry of POPUP_THEME_MAP) {
    const tk = loadPilot3(entry.pilot);
    const map = composePopupThemeMap(tk, entry.mode, entry.useDarkMode);
    const chipBgRgb = hexToRgb(map["chip-bg"]);
    const btnBgRgb = hexToRgb(map["btn-bg"]);
    const panelRgb = hexToRgb(map.bg2);

    check(map["chip-bg"] !== "transparent" && /^#[0-9a-f]{6}$/i.test(map["chip-bg"]),
      `popup theme=${entry.id} pilot=${entry.pilot} mode=${entry.mode} chip-bg=${map["chip-bg"]} must be a real hex, never the literal transparent`);
    chipAssertionCount++;

    const de = deltaE2000(chipBgRgb, btnBgRgb);
    check(de >= TIER_DISTINCT_MIN_DE,
      `popup theme=${entry.id} pilot=${entry.pilot} mode=${entry.mode} chip-bg (${map["chip-bg"]}) vs btn-bg (${map["btn-bg"]}) ΔE=${de.toFixed(2)}, need >= ${TIER_DISTINCT_MIN_DE}`);
    chipAssertionCount++;

    const crPanel = contrast(chipBgRgb, panelRgb);
    check(crPanel >= FILL_SEPARATE_MIN,
      `popup theme=${entry.id} pilot=${entry.pilot} mode=${entry.mode} chip-bg (${map["chip-bg"]}) vs panel/bg2 (${map.bg2}) = ${crPanel.toFixed(3)}, need >= ${FILL_SEPARATE_MIN}`);
    chipAssertionCount++;

    const cChipFg = ratio(map["chip-fg"], map["chip-bg"]);
    check(cChipFg >= 4.5,
      `popup theme=${entry.id} pilot=${entry.pilot} mode=${entry.mode} chip-fg=${map["chip-fg"]} vs chip-bg=${map["chip-bg"]} = ${cChipFg.toFixed(3)}, need 4.5`);
    chipAssertionCount++;

    for (const hostRole of ["chip-bg", "btn-hover"]) {
      const c = ratio(map["ai-chip-fg"], map[hostRole]);
      check(c >= 4.5,
        `popup theme=${entry.id} pilot=${entry.pilot} mode=${entry.mode} ai-chip-fg=${map["ai-chip-fg"]} vs ${hostRole}=${map[hostRole]} = ${c.toFixed(3)}, need 4.5`);
      chipAssertionCount++;
    }
  }
  // Guard against the loop silently degenerating to zero iterations. 4 single
  // assertions per theme (hex-shape, ΔE, panel-contrast, chip-fg) + 2 more
  // (ai-chip-fg x [chip-bg, btn-hover]) = 6 per theme.
  check(chipAssertionCount === POPUP_THEME_MAP.length * 6,
    `expected ${POPUP_THEME_MAP.length * 6} assertions, ran ${chipAssertionCount}`);
}

// --- ai-chip-fg LITERAL-HEX check on one adversarial palette where the RAW
// accent2 is well below AA on a light chip (2.14:1 vs chip-bg, 1.89:1 vs
// btn-hover) -- independently computed expectation (#714bba), not a second
// call of fgToAAMulti (the function under test) at assertion time: the value
// below was computed once, out of band, by running fgToAAMulti(hexToRgb(
// "#b19cd9"), [hexToRgb("#eef0f5"), hexToRgb("#dfe3ec")]) and is pinned here
// as a literal, same technique as the btn-fg-muted literal-hex check above.
// This exercises the EXACT shape popup-chrome.mjs's ai-chip-fg derivation
// calls (fgToAAMulti(accent2, [chip-bg, btn-hover])) directly on adversarial
// literals, rather than threading a synthetic full pilot through
// composePopupThemeMap (which needs a much larger, easy-to-typo palette
// object just to reach expandPalette/deriveUiColors without crashing) --
// the category loop above already proves the real composer wiring end to
// end on all 14 real pilots; this pins the FORMULA'S shape independent of
// any pilot file. ---
{
  const accent2Adv = hexToRgb("#b19cd9"), chipBgAdv = hexToRgb("#eef0f5"), btnHoverAdv = hexToRgb("#dfe3ec");
  check(contrast(accent2Adv, chipBgAdv) < 4.5 && contrast(accent2Adv, btnHoverAdv) < 4.5,
    "sanity: this adversarial accent2 must actually fail AA on both hosts pre-derivation, or it has stopped discriminating anything");
  const aiChipFgAdv = rgbToHex(fgToAAMulti(accent2Adv, [chipBgAdv, btnHoverAdv]));
  const expectedAiChipFg = "#714bba";
  check(aiChipFgAdv === expectedAiChipFg,
    `ai-chip-fg must match the independently precomputed golden value for this adversarial palette -- got ${aiChipFgAdv}, expected ${expectedAiChipFg}`);
}

// --- ai-chip-fg MUTANT proof for the category loop above -- NOT a permanent
// part of this suite. Verified manually during authorship by temporarily
// narrowing popup-chrome.mjs's `ui["ai-chip-fg"] = rgbToHex(fgToAAMulti(
// hexToRgb(ui["accent2"]), [hexToRgb(ui["chip-bg"]), hexToRgb(ui["btn-hover"])]))`
// to derive against `[hexToRgb(ui["chip-bg"])]` only (dropping the btn-hover
// host): the category loop's `vs btn-hover` assertions went RED on 2/14
// pilots (the two closest to the 4.5 margin once only one host is
// satisfied) --
//   FAIL popup theme=flexoki-dark pilot=flexoki mode=dark ai-chip-fg=#9e93d1 vs btn-hover=#363532 = 4.408, need 4.5
//   FAIL popup theme=github-light pilot=github-light mode=light ai-chip-fg=#7c47dd vs btn-hover=#d0e5f0 = 4.247, need 4.5
// -- then the file was restored byte-for-byte (verified via md5sum before/
// after) and the suite went GREEN again. Left as a comment, not code, same
// reason (c) above documents for btn-fg-muted: a self-mutating test would
// have to un-import/re-import the module under test at runtime, which this
// file's other tests do not do either.

// --- ai-chip-fg DEFAULT-SURFACE literal check (Ruling 25, 2026-09-23,
// taste-uplift-batch3 ledger). popup-chrome.mjs's DEFAULT_LIGHT is a
// hand-authored literal block (not run through composePopupThemeMap's
// finalizeUiControlRoles pipeline -- see that file's own comment on
// DEFAULT_LIGHT), so nothing before this test independently verified its
// `ai-chip-fg` entry actually equals what the SAME formula the themed-block
// derivation uses would produce from the default surface's own hosts. Reads
// the real SHIPPED popup.css (not a re-imported copy of DEFAULT_LIGHT, which
// isn't exported) so this stays honest if a future edit changes any of the
// three inputs: --pp-accent2 (hand-maintained top-of-file :root) and
// --pp-chip-bg/--pp-btn-hover (the generated default :root block, the last
// `:root { ... }` before the `@generated:ui-themes end` sentinel -- same
// block auditComponentPairsDefault's `foldSelectorBlocks(text, ":root")`
// reads in contrast-audit.mjs).
{
  const popupCssPath = new URL("../popup.css", import.meta.url);
  const popupCssText = readFileSync(popupCssPath, "utf8");
  const popupSurface = SURFACES.find((s) => s.name === "popup");
  const genStartIdx = popupSurface ? popupCssText.indexOf(popupSurface.start) : -1;
  const genEndIdx = popupSurface && genStartIdx !== -1
    ? popupCssText.indexOf(popupSurface.end, genStartIdx + popupSurface.start.length)
    : -1;
  check(genStartIdx !== -1 && genEndIdx > genStartIdx, "popup.css must still carry the @generated:ui-themes sentinels");
  const genRegion = genStartIdx !== -1 && genEndIdx > genStartIdx
    ? popupCssText.slice(genStartIdx + popupSurface.start.length, genEndIdx)
    : "";
  const genRoots = parseStyleRules(genRegion).filter((r) => r.context.length === 0 && r.selectors.includes(":root"));
  check(genRoots.length >= 1, "popup.css must have a :root block inside @generated:ui-themes");
  const defaultDecls = new Map(genRoots.length ? parseDeclarations(genRoots.at(-1).body).map((d) => [d.property, d.value]) : []);
  const allRootDecls = new Map();
  for (const r of parseStyleRules(popupCssText)) {
    if (r.context.length !== 0 || !r.selectors.includes(":root")) continue;
    for (const d of parseDeclarations(r.body)) allRootDecls.set(d.property, d.value);
  }
  const hex6 = (v) => (typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? v : null);
  const accent2Hex = hex6(allRootDecls.get("--pp-accent2"));
  const chipBgHex = hex6(defaultDecls.get("--pp-chip-bg"));
  const btnHoverHex = hex6(defaultDecls.get("--pp-btn-hover"));
  const aiChipFgHex = hex6(defaultDecls.get("--pp-ai-chip-fg"));
  check(accent2Hex && chipBgHex && btnHoverHex && aiChipFgHex,
    `popup.css must declare --pp-accent2 (${accent2Hex}), and the default block must declare --pp-chip-bg (${chipBgHex}), --pp-btn-hover (${btnHoverHex}), and --pp-ai-chip-fg (${aiChipFgHex})`);
  if (accent2Hex && chipBgHex && btnHoverHex && aiChipFgHex) {
    const expected = rgbToHex(fgToAAMulti(hexToRgb(accent2Hex), [hexToRgb(chipBgHex), hexToRgb(btnHoverHex)]));
    check(aiChipFgHex.toLowerCase() === expected.toLowerCase(),
      `popup.css's default-surface --pp-ai-chip-fg (${aiChipFgHex}) must equal fgToAAMulti(accent2=${accent2Hex}, [chip-bg=${chipBgHex}, btn-hover=${btnHoverHex}]) = ${expected}, the same formula the themed-block derivation uses (popup-chrome.mjs)`);
  }
}

// --- resolveOpaqueBg direct coverage (Ruling 25, 2026-09-23). Every prior
// use of this exported function was indirect (through contrast-audit.mjs's
// own CLI run, or through resolveChipBg/finalizeUiControlRoles's internal
// calls) -- nothing in this suite imported and called it directly, so a
// regression in its own three branches (opaque hex passthrough, 8-digit
// alpha-hex compositing, anything-else falls through to the fallback) could
// only ever be caught as a downstream contrast-number shift, not attributed
// to this function. Three branches, one assertion each. ---
{
  // (1) A plain opaque hex is returned unchanged -- no compositing needed.
  const opaque = resolveOpaqueBg("#33589f", [1, 2, 3]);
  check(opaque[0] === 0x33 && opaque[1] === 0x58 && opaque[2] === 0x9f,
    `resolveOpaqueBg must pass an opaque hex through unchanged -- got [${opaque}]`);

  // (2) An 8-digit RRGGBBAA hex is alpha-blended over the fallback -- uses
  // terminal's real pilot value (#33ff3340, its border/selection-bg) so this
  // is not a synthetic shape nothing in the codebase actually emits.
  const fallback = [10, 10, 10];
  const composited = resolveOpaqueBg("#33ff3340", fallback);
  const expectedComposite = mix(fallback, hexToRgb("#33ff33"), 0x40 / 255);
  check(composited.every((c, i) => Math.abs(c - expectedComposite[i]) < 1e-9),
    `resolveOpaqueBg must alpha-composite an 8-digit hex over the fallback -- got [${composited}], expected [${expectedComposite}]`);

  // (3) Anything else (the literal keyword "transparent", or any other
  // non-hex value) is treated as fully transparent: the fallback verbatim.
  const fellThrough = resolveOpaqueBg("transparent", [200, 150, 100]);
  check(fellThrough[0] === 200 && fellThrough[1] === 150 && fellThrough[2] === 100,
    `resolveOpaqueBg must fall through to the fallback verbatim for a non-hex value -- got [${fellThrough}]`);
}

// --- DEFAULT_SURFACE_OPTIONAL_ROLE_REASONS cross-check (final fix wave,
// Ruling 29 F3). contrast-audit.mjs's comment above that object has, since
// Ruling 25, promised that this file cross-checks it against
// COMPONENT_PAIR_SPEC -- until now that promise was prose only: nothing
// actually ran the comparison, so a role could fall through BOTH
// isOutputRoleForDefault() (not a UI_DERIVED_OUTPUT_ROLES member) and this
// object (no reason entry) and the default-block audit would silently SKIP
// it forever, exactly the class of gap Ruling 25 closed for the strict
// path. themedOnly rows are excluded: contrast-audit.mjs's own
// auditComponentPairs skips them entirely for the non-strict (default)
// path (`if (themedOnly && !strict) continue;`, :565) because their
// default-surface counterpart is a differently-named token -- they never
// reach isOutputRoleForDefault()/this object's territory at all, so
// requiring either here would be checking a promise contrast-audit.mjs
// itself never makes.
{
  const NS_LIST = ["pp", "opt", "lib"];
  const roleKeys = new Set(); // `${ns}|${role}`
  for (const [fgRole, bgRole, , onlyNs, themedOnly] of COMPONENT_PAIR_SPEC) {
    if (themedOnly) continue;
    for (const ns of (onlyNs || NS_LIST)) {
      roleKeys.add(`${ns}|${fgRole}`);
      roleKeys.add(`${ns}|${bgRole}`);
    }
  }
  const isCovered = (ns, role, reasons) =>
    isOutputRoleForDefault(ns, role) || Object.prototype.hasOwnProperty.call(reasons, role);
  for (const key of roleKeys) {
    const [ns, role] = key.split("|");
    check(isCovered(ns, role, DEFAULT_SURFACE_OPTIONAL_ROLE_REASONS),
      `DEFAULT_SURFACE_OPTIONAL_ROLE_REASONS cross-check: role "${role}" (ns=${ns}) is a ` +
      `COMPONENT_PAIR_SPEC member that applies to a default (:root) block, but is neither a ` +
      `UI_DERIVED_OUTPUT_ROLES member (isOutputRoleForDefault) nor listed in ` +
      `DEFAULT_SURFACE_OPTIONAL_ROLE_REASONS -- contrast-audit.mjs's default-block audit will ` +
      `silently SKIP it forever (Ruling 25's own failure mode, for a role this file never re-checked).`);
  }

  // Negative control: the assertion above must be capable of failing. Drop
  // ONE real reason ("bg", chosen because it is not also a
  // UI_DERIVED_OUTPUT_ROLES member on any surface) from a shallow copy and
  // confirm the SAME coverage predicate the loop above uses now reads false
  // for it -- proves this is not a vacuous check that would pass no matter
  // what DEFAULT_SURFACE_OPTIONAL_ROLE_REASONS contained.
  const reasonsMissingBg = { ...DEFAULT_SURFACE_OPTIONAL_ROLE_REASONS };
  delete reasonsMissingBg.bg;
  check(roleKeys.has("opt|bg"),
    "negative control setup: \"opt|bg\" must be a role this cross-check actually visits, or the control below proves nothing");
  check(isCovered("opt", "bg", reasonsMissingBg) === false,
    "negative control: removing DEFAULT_SURFACE_OPTIONAL_ROLE_REASONS.bg must make the coverage " +
    "predicate return false for opt/bg (proves the cross-check above is not vacuous)");
}

// R13 minimality (follow-up 7c), shared by the unit fixtures and the
// pipeline walk. deriveFieldRoles' documented order is: (1) move the
// placeholder toward the fills "as far as >= 4.5:1 on BOTH fills allows",
// then (2) only if typed text is still within FIELD_TEXT_PLACEHOLDER_MIN,
// push field-fg away from the fills along HSL lightness (hue + saturation
// kept) in .005 steps "until it clears it". The category checks elsewhere
// only prove the END state (>= 1.4, >= 4.5); these prove neither step
// overshoots or stops short: (1) the shipped placeholder is on the mix path
// from the plain AA placeholder toward the fills' pole and the NEXT distinct
// point on that path fails 4.5:1 on a fill; (2) the shipped field-fg is on the
// fg lightness path and the point one step closer to fg is still under the
// floor. Returns what it proved, so callers can assert coverage.
// `inputs` = the map deriveFieldRoles read (fg, fg-hint); `out` = its roles.
function r13MinimalityFailures(id, inputs, out) {
  const bad = [];
  const fgRgb = hexToRgb(String(inputs.fg).trim());
  const fgHex = rgbToHex(fgRgb);
  const fills = [hexToRgb(out["field-bg"]), hexToRgb(out["field-bg-hover"])];
  const clears45 = (hex) => fills.every((f) => contrast(hexToRgb(hex), f) >= 4.5);
  const p0 = rgbToHex(fgToAAMulti(hexToRgb(String(inputs["fg-hint"]).trim()), fills, 4.5));
  if (contrast(fgRgb, hexToRgb(p0)) >= FIELD_TEXT_PLACEHOLDER_MIN) {
    return { bad, placeholderMoved: false, pushed: false }; // R13 branch not taken; the category checks pin "no move"
  }
  // (1) placeholder: on the path, and maximal.
  const pole = relLum(hexToRgb(p0)) < relLum(fills[0]) ? [255, 255, 255] : [0, 0, 0];
  const path = [p0];
  for (let i = 1; i <= 1000; i++) path.push(rgbToHex(mix(hexToRgb(p0), pole, i / 1000)));
  const at = path.lastIndexOf(out["field-placeholder"]);
  if (at < 0) bad.push(`${id}: field-placeholder ${out["field-placeholder"]} is not on the documented path from ${p0} toward ${rgbToHex(pole)}`);
  else {
    const next = path.slice(at + 1).find((c) => c !== out["field-placeholder"]);
    if (next && clears45(next)) bad.push(`${id}: the placeholder stopped early at ${out["field-placeholder"]} -- the next point ${next} still clears 4.5:1 on both fills, so field-fg is pushed further than the rule needs`);
  }
  // (2) field-fg: on the HSL lightness path from fg, and minimal.
  if (out["field-fg"] === fgHex) return { bad, placeholderMoved: out["field-placeholder"] !== p0, pushed: false };
  const [h, sat, l0] = rgbToHsl(fgRgb);
  const darker = relLum(hexToRgb(out["field-fg"])) < relLum(fgRgb);
  const steps = [fgHex];
  for (let l = l0, i = 0; i < 400; i++) {
    l = darker ? Math.max(0, l - 0.005) : Math.min(1, l + 0.005);
    steps.push(rgbToHex(hslToRgb([h, sat, l])));
    if (l <= 0 || l >= 1) break;
  }
  const k = steps.indexOf(out["field-fg"]);
  if (k < 1) bad.push(`${id}: field-fg ${out["field-fg"]} is not on fg ${fgHex}'s HSL lightness path (hue/saturation kept, .005 steps)`);
  else if (ratio(steps[k - 1], out["field-placeholder"]) >= FIELD_TEXT_PLACEHOLDER_MIN) {
    bad.push(`${id}: field-fg over-pushed to ${out["field-fg"]} -- one step less (${steps[k - 1]}) is already ${ratio(steps[k - 1], out["field-placeholder"]).toFixed(3)}:1 from the placeholder ${out["field-placeholder"]} (floor ${FIELD_TEXT_PLACEHOLDER_MIN})`);
  }
  return { bad, placeholderMoved: true, pushed: true };
}

// F8 / F8b (stage 4 spec 2026-09-30 §2.3): a framed value box whose fill is
// not separated from its hosts announces hover with its frame alone, so the
// hover frame has to be >= F8_MIN_RATIO and >= F8_MIN_DE from the rest frame
// and stronger on the fill it is painted on than the rest frame is on its
// own (both fills are the same pilot fill here); and the rest frame has to
// stand off every host by >= FIELD_FRAME_HOST_MIN (contrast-audit gates the
// same floor on the shipped CSS). Not a contrast-audit pair row: an unframed
// frame IS the fill, whose hover step is only 1.10 by design.
const F8_MIN_RATIO = 1.30;
const F8_MIN_DE = 6;
function f8Failures(id, out, hosts) {
  const bad = [];
  const rest = out["field-border"], hover = out["field-border-hover"];
  const r = ratio(hover, rest), de = deltaE2000(hexToRgb(hover), hexToRgb(rest));
  if (r < F8_MIN_RATIO) bad.push(`${id}: hover frame ${hover} is ${r.toFixed(3)}:1 from the rest frame ${rest} (F8 floor ${F8_MIN_RATIO})`);
  if (de < F8_MIN_DE) bad.push(`${id}: hover frame ${hover} is ΔE2000 ${de.toFixed(2)} from the rest frame ${rest} (F8 floor ${F8_MIN_DE})`);
  if (!(ratio(hover, out["field-bg-hover"]) > ratio(rest, out["field-bg"]))) {
    bad.push(`${id}: hover frame on the hover fill (${ratio(hover, out["field-bg-hover"]).toFixed(3)}) is not stronger than the rest frame on the rest fill (${ratio(rest, out["field-bg"]).toFixed(3)})`);
  }
  for (const h of hosts) {
    if (ratio(rest, h) < FIELD_FRAME_HOST_MIN) bad.push(`${id}: rest frame ${rest} is ${ratio(rest, h).toFixed(3)}:1 from host ${h} (F8b floor ${FIELD_FRAME_HOST_MIN})`);
  }
  return bad;
}

// --- Soft Fill field family: deriveFieldRoles unit cases (stage 4 spec
// docs/superpowers/specs/2026-09-30-ui-fields-stage4-design.md §2). ---
{
  const throwsNaming = (fn, roles) => {
    try { fn(); } catch (e) { return roles.every((r) => String(e?.message ?? e).includes(r)); }
    return false;
  };
  check(!Object.keys(finalizeUiControlRoles(base, palette)).some((k) => k.startsWith("field-")),
    "finalizeUiControlRoles with the default config (fieldRoles unset) must not emit any field-* role, field-chevron included -- all three composers opt in explicitly; the stage-4 walk below re-derives each surface's field roles from its composed map");
  check(FIELD_ROLES.length === 8 && !FIELD_ROLES.some((r) => /^field-(edge|chevron)/.test(r)),
    `FIELD_ROLES must be the eight colour roles of the fill-only value box -- no retired field-edge role, and not the field-chevron url() (got ${JSON.stringify(FIELD_ROLES)})`);
  // The shared `base` fixture has no fg-hint / pf-bg: add both, so the smoke
  // check below proves eight REAL values, not placeholders read off
  // hexToRgb(undefined) (which silently parses as #000000).
  const fieldBase = { ...base, "fg-hint": "#666666", "pf-bg": "#f9f9f6" };
  const withFields = finalizeUiControlRoles(fieldBase, palette, {}, { fieldRoles: true });
  check(FIELD_ROLES.every((r) => /^#[0-9a-f]{6}$/.test(withFields[r] ?? "")) && !("field-chevron" in withFields),
    "fieldRoles: true must emit all eight field-* roles as 6-digit hex, and no field-chevron unless fieldChevron is also set");
  check(throwsNaming(() => finalizeUiControlRoles(base, palette, {}, { fieldRoles: true }), ["fg-hint"]),
    "fieldRoles: true over a map without fg-hint must throw naming the missing role, not derive the placeholder from #000000");
  const withChevron = finalizeUiControlRoles(fieldBase, palette, {}, { fieldRoles: true, fieldChevron: true });
  check(withChevron["field-chevron"] === fieldChevronUri(withChevron["field-placeholder"]),
    "fieldChevron: true must emit field-chevron = fieldChevronUri(field-placeholder)");
  check(throwsNaming(() => finalizeUiControlRoles(fieldBase, palette, {}, { fieldChevron: true }), ["fieldChevron", "fieldRoles"]),
    "fieldChevron without fieldRoles must throw (the chevron strokes field-placeholder)");
  // fieldHostRoles reaches the deriver: fieldBase's pf-bg (#f9f9f6) sits
  // close enough to the fill to steer the default [panel, pf-bg] output, and
  // a [panel]-only host list ignores pf-bg whatever its value.
  const pick = (o) => JSON.stringify(FIELD_ROLES.map((r) => o[r]));
  const onPanel = finalizeUiControlRoles(fieldBase, palette, {}, { fieldRoles: true, fieldHostRoles: ["panel"] });
  const onPanelBlackPf = finalizeUiControlRoles({ ...fieldBase, "pf-bg": "#000000" }, palette, {}, { fieldRoles: true, fieldHostRoles: ["panel"] });
  check(pick(withFields) !== pick(onPanel) && pick(onPanel) === pick(onPanelBlackPf),
    "finalizeUiControlRoles must hand fieldHostRoles to deriveFieldRoles (pf-bg steers the default hosts and is ignored by [panel])");
  // fieldChevronUri: today's chevron geometry, a %23 stroke, never a ";" or a bare "#".
  const chev = fieldChevronUri("#abc");
  check(/^url\("data:image\/svg\+xml,%3Csvg /.test(chev) && chev.endsWith('%3C/svg%3E")') &&
    chev.includes("viewBox='0 0 12 12'") && chev.includes("d='M3 4.5 6 7.5 9 4.5'") && chev.includes("stroke-width='1.5'") &&
    chev.includes("stroke-linecap='round'") && chev.includes("stroke-linejoin='round'") &&
    chev.includes("stroke='%23aabbcc'") && !chev.includes(";") && !chev.includes("#"),
    `fieldChevronUri must keep the chevron geometry, stroke %23rrggbb and contain no ";" or "#" (got ${chev})`);
  // The two attributes that make the URI PAINT as a stroked chevron (stage 4
  // Task 4, from the Task 3 review): an image-context SVG without the SVG
  // namespace renders nothing at all, and the open path without fill='none'
  // fills as a solid black wedge. Pinned on the literal output -- the
  // shipped-block checks below compare the generator with itself and cannot
  // see a format regression. (Task 4's chevron probe showed the pixels.)
  check(chev.includes("%3Csvg xmlns='http://www.w3.org/2000/svg' ") && chev.includes(" fill='none' "),
    `fieldChevronUri must declare xmlns='http://www.w3.org/2000/svg' on the <svg> and fill='none' on the path (got ${chev})`);
  for (const bad of [undefined, "transparent", "#33ff3340", "var(--opt-fg)"]) {
    check(throwsNaming(() => fieldChevronUri(bad), ["fieldChevronUri"]), `fieldChevronUri(${JSON.stringify(bad)}) must throw`);
  }

  const light = { fg: "#333333", "fg-hint": "#666666", panel: "#ffffff", "pf-bg": "#f9f9f6", "input-bg": "#ffffff",
    border: "#858585", "focus-bd": "#5d88c2", accent: "#4477bb" };
  const { "fg-hint": _droppedHint, ...lightNoHint } = light;
  check(throwsNaming(() => deriveFieldRoles(lightNoHint), ["fg-hint"]),
    "deriveFieldRoles without fg-hint must throw and name fg-hint");
  const REQUIRED = ["fg", "fg-hint", "input-bg", "focus-bd", "accent", ...FIELD_HOST_ROLES.opt];
  check(throwsNaming(() => deriveFieldRoles({}), REQUIRED),
    `deriveFieldRoles over an empty map must throw listing every missing required input, the default hosts included (${REQUIRED.join(", ")})`);
  // hostRoles [bg] (popup's hosts): the missing-role list after the colon,
  // read as whole role names -- a substring test for "bg" would pass on
  // "input-bg" alone, which is always in the list.
  const ppMissing = (() => { try { deriveFieldRoles({}, null, FIELD_HOST_ROLES.pp); return ""; } catch (e) { return String(e?.message ?? e); } })();
  const ppRoles = ppMissing.includes(": ") ? ppMissing.slice(ppMissing.lastIndexOf(": ") + 2).split(", ") : [];
  check(JSON.stringify(ppRoles) === JSON.stringify(["fg", "fg-hint", "input-bg", "focus-bd", "accent", "bg"]) &&
    ppRoles.includes("bg") && !ppRoles.includes("panel") && !ppRoles.includes("pf-bg"),
    `deriveFieldRoles with hostRoles [bg] must require exactly fg, fg-hint, input-bg, focus-bd, accent, bg -- bg as a role of its own, neither panel nor pf-bg (got: ${ppMissing})`);
  for (const bad of [[], "panel", [""], null]) {
    check(throwsNaming(() => deriveFieldRoles(light, null, bad), ["hostRoles"]),
      `deriveFieldRoles must reject hostRoles ${JSON.stringify(bad)} by name`);
  }
  // `border` is not an input any more: it only fed the retired bottom edge.
  const { border: _droppedBorder, ...lightNoBorder } = light;
  check(JSON.stringify(deriveFieldRoles(lightNoBorder)) === JSON.stringify(deriveFieldRoles(light)),
    "deriveFieldRoles must not read border any more (dropping it must change nothing)");
  check(throwsNaming(() => deriveFieldRoles(lightNoBorder, "var(--opt-border)"), ["border"]),
    "a var(--opt-border) frame still needs border in the map, and must throw naming it");
  // pf-bg fallback. The fixture has to be one where the host actually steers
  // an output, or the check is vacuous: on a light fixture a #000000 host
  // (what hexToRgb(undefined) silently yields once the fallback is gone)
  // constrains nothing, so "no pf-bg" and "pf-bg = panel" agree either way.
  // Here the fill is framed and dark: a black pf-bg host leaves the rest fill
  // only 1.08:1 from it (unseparated -> no hover fill step), while against the
  // panel it sits at 1.28:1 (separated -> the hover fill deepens).
  const pfFx = { fg: "#e0e0e0", "fg-hint": "#a0a0a0", panel: "#262626", "input-bg": "#0d0d0d", border: "#5a5a5a",
    "focus-bd": "#7aa2f7", accent: "#7aa2f7" };
  const pfFrame = "#444444";
  // Hosts are explicit (FIELD_HOST_ROLES): pf-bg has no silent fallback any
  // more, and a missing host throws like any other required input.
  const pfAsPanel = JSON.stringify(deriveFieldRoles({ ...pfFx, "pf-bg": pfFx.panel }, pfFrame));
  check(JSON.stringify(deriveFieldRoles({ ...pfFx, "pf-bg": "#000000" }, pfFrame)) !== pfAsPanel,
    "host precondition: a #000000 pf-bg host must change this fixture's output, or the checks below prove nothing");
  check(throwsNaming(() => deriveFieldRoles(pfFx, pfFrame), ["pf-bg"]),
    "deriveFieldRoles with the default options hosts and no pf-bg must throw naming pf-bg (not fall back, not read hexToRgb(undefined) = #000000)");
  check(JSON.stringify(deriveFieldRoles(pfFx, pfFrame, ["panel"])) === pfAsPanel,
    "one host must derive exactly what that host listed twice derives -- hostRoles alone decides the hosts");
  check(throwsNaming(() => deriveFieldRoles({ ...pfFx, "pf-bg": "transparent" }, pfFrame), ["pf-bg", "transparent"]),
    "a non-hex host must throw naming the role and its value");

  const f = deriveFieldRoles(light);
  const hosts = [light.panel, light["pf-bg"]];
  check(hosts.every((h) => ratio(f["field-bg"], h) >= FILL_SEPARATE_MIN),
    "an unframed field fill must separate from the panel AND the provider-card pf-bg");
  check(f["field-border"] === f["field-bg"] && f["field-border-hover"] === f["field-bg-hover"],
    "an unframed frame collapses into its fill at rest and on hover (§9.1 law 1)");
  check(f["field-bg-focus"] === f["field-bg"], "focus must not repaint the fill (fusedStateStable depends on it)");
  check(ratio(f["field-bg-hover"], f["field-bg"]) >= FILL_SEPARATE_MIN, "the hover fill is one separated step deeper");
  check(Object.keys(f).sort().join() === [...FIELD_ROLES].sort().join(),
    `deriveFieldRoles must return exactly FIELD_ROLES -- no retired field-edge role (got ${Object.keys(f).join(", ")})`);
  check([f["field-bg"], f["field-bg-hover"]].every((h) => ratio(f["field-placeholder"], h) >= 4.5),
    "the placeholder ink clears 4.5:1 on the rest and hover fills");
  check(ratio(f["field-border-focus"], f["field-bg"]) >= 3, "the focus border clears 3:1 on the fill");

  // terminal's shape: framed, fill == panel (unseparated) -> no hover fill step.
  const term = { ...light, fg: "#33ff33", "fg-hint": "#21b621", panel: "#111111", "pf-bg": "#111111",
    "input-bg": "#111111", border: "#267326", "focus-bd": "#33ff33", accent: "#33ff33" };
  const t = deriveFieldRoles(term, "#33ff3340");
  check(t["field-bg"] === "#111111" && t["field-bg-hover"] === "#111111",
    "an unseparated framed fill keeps its pilot value and takes no hover fill step (the frame carries hover)");
  check(t["field-border"] === "#1a4d1a", "a translucent pilot frame is composited over the field fill (#33ff3340 on #111111)");
  check(t["field-border-hover"] === rgbToHex(mix(hexToRgb(t["field-border"]), hexToRgb(term.fg), FRAMED_HOVER_FG_MIX)) &&
    t["field-border-hover"] === "#228222",
    `an unseparated framed box's hover frame must be mix(frame, fg, FRAMED_HOVER_FG_MIX) = #228222 (got ${t["field-border-hover"]})`);
  f8Failures("terminal fixture", t, [term.panel, term["pf-bg"]]).forEach((b) => check(false, b));
  // dracula's shape: framed, but the fill already clears FILL_SEPARATE_MIN
  // from both hosts -> the fill steps on hover, and the frame keeps its one
  // fillSeparate step (FRAMED_HOVER_FG_MIX does not apply).
  const sepFramed = { fg: "#f8f8f2", "fg-hint": "#8995ba", panel: "#21222c", "pf-bg": "#21222c", "input-bg": "#44475a",
    "focus-bd": "#6ba0b4", accent: "#8be9fd" };
  const sf = deriveFieldRoles(sepFramed, "#6272a4");
  check(sf["field-bg"] === "#44475a" && sf["field-bg-hover"] !== sf["field-bg"] && ratio(sf["field-bg-hover"], sf["field-bg"]) >= FILL_SEPARATE_MIN,
    `a separated framed fill keeps its pilot value at rest and steps on hover (got ${sf["field-bg"]} -> ${sf["field-bg-hover"]})`);
  check(sf["field-border-hover"] === rgbToHex(fillSeparate(hexToRgb("#6272a4"), [hexToRgb("#6272a4")], hexToRgb(sepFramed.fg))) &&
    sf["field-border-hover"] === "#6a79a8",
    `a separated framed box's hover frame keeps the one fillSeparate step (#6a79a8), not the FRAMED_HOVER_FG_MIX mix (got ${sf["field-border-hover"]})`);

  const byRef = deriveFieldRoles(light, "var(--opt-border)");
  check(byRef["field-border"] === "#858585", "a var(--opt-<role>) frame must resolve through the map, not collapse to the fill");
  // A frame the deriver cannot resolve must throw, never collapse silently into
  // the fill (resolveOpaqueBg reads anything unparseable as transparent).
  // input-border is not a required input, so the required-input check cannot
  // pre-empt the missing-var-target throw here.
  check(!("input-border" in light) && throwsNaming(() => deriveFieldRoles(light, "var(--opt-input-border)"), ["input-border"]),
    "a var(--opt-<role>) frame whose role is absent from the map must throw and name the role");
  // "rebeccapurple", not "red": "red" is a substring of "required", so a
  // missing-input throw would have satisfied throwsNaming vacuously.
  for (const bad of ["rgba(0,0,0,.5)", "var(--opt-border, #ccc)", "rebeccapurple"]) {
    check(throwsNaming(() => deriveFieldRoles(light, bad), [bad]),
      `an unparseable framed value (${bad}) must throw with the value in the message, not collapse into the fill`);
  }

  // Required inputs must be a hex the deriver reads correctly (final fix
  // wave, alignment F1): hexToRgb parses any other spelling as #000000.
  check(throwsNaming(() => deriveFieldRoles({ ...light, "input-bg": "rgb(234, 234, 234)" }), ["input-bg", "rgb(234, 234, 234)"]),
    "a non-hex required input (input-bg: rgb()) must throw naming the role and its value, not derive the fill from #000000");
  check(throwsNaming(() => deriveFieldRoles({ ...light, fg: "#333333cc" }), ["fg", "#333333cc"]),
    "an 8-digit ink (fg) must throw -- hexToRgb reads an 8-digit hex's bytes wrongly; only a framed border is composited");
  check(!(() => { try { deriveFieldRoles(light, "#85858580"); return false; } catch { return true; } })(),
    "an 8-digit framed border stays valid (it is composited over the fill by resolveOpaqueBg)");
  check(JSON.stringify(deriveFieldRoles({ ...light, "input-bg": " #ffffff ", fg: " #333333 " })) === JSON.stringify(deriveFieldRoles(light)),
    "surrounding whitespace on a required input is trimmed before parsing (hexToRgb strips '#' before trimming: ' #ffffff ' would read as #000000)");
  // Frame value with surrounding spaces: trimmed before resolveOpaqueBg, so it
  // resolves exactly like the unspaced value (it used to pass the frame check
  // and come out #000000) ...
  const spacedFrame = deriveFieldRoles(light, " #6272a4 ");
  check(spacedFrame["field-border"] === "#6272a4" && JSON.stringify(spacedFrame) === JSON.stringify(deriveFieldRoles(light, "#6272a4")),
    `a framed border with surrounding spaces must resolve like the unspaced value (got field-border ${spacedFrame["field-border"]})`);
  // ... and a spaced value that is not a hex still throws, naming it.
  check(throwsNaming(() => deriveFieldRoles(light, " rebeccapurple "), [" rebeccapurple "]),
    "a framed border with surrounding spaces that is not a hex must throw with the value in the message");

  // R12: the hover fill steps AWAY from its hosts. A recessed well (a fill
  // DARKER than its panel on a dark theme, gruvbox-dark's shape) must darken
  // on hover; mixing toward its light fg would walk it back into the panel.
  const well = { fg: "#ebdbb2", "fg-hint": "#a89984", panel: "#3c3836", "pf-bg": "#3c3836", "input-bg": "#302f2e",
    border: "#9f958f", "focus-bd": "#7e9e92", accent: "#83a598" };
  const w = deriveFieldRoles(well);
  const wellHosts = [well.panel, well["pf-bg"]];
  check(ratio(w["field-bg"], well.panel) >= FILL_SEPARATE_MIN && relLum(hexToRgb(w["field-bg"])) < relLum(hexToRgb(well.panel)),
    "recessed-well fixture precondition: the rest fill is separated and darker than its host");
  check(relLum(hexToRgb(w["field-bg-hover"])) < relLum(hexToRgb(w["field-bg"])),
    `a recessed well must DARKEN on hover (away from its lighter host), got ${w["field-bg"]} -> ${w["field-bg-hover"]}`);
  check(ratio(w["field-bg-hover"], w["field-bg"]) >= FILL_SEPARATE_MIN &&
    wellHosts.every((h) => ratio(w["field-bg-hover"], h) >= FILL_SEPARATE_MIN && ratio(w["field-bg-hover"], h) >= ratio(w["field-bg"], h)),
    "a well's hover fill separates from the rest fill and from every host, and no less than the rest fill does");
  check(w["field-border-hover"] === w["field-bg-hover"], "an unframed well's frame follows its hover fill");
  // The mirror: a dark theme whose field is RAISED above its panel lightens
  // (toward its light fg, the pre-R12 behaviour, byte-identical there).
  const raised = { ...well, "input-bg": "#4a4644" };
  const rz = deriveFieldRoles(raised);
  check(relLum(hexToRgb(rz["field-bg"])) > relLum(hexToRgb(raised.panel)) &&
    relLum(hexToRgb(rz["field-bg-hover"])) > relLum(hexToRgb(rz["field-bg"])) &&
    rz["field-bg-hover"] === rgbToHex(fillSeparate(hexToRgb(rz["field-bg"]), [hexToRgb(rz["field-bg"])], hexToRgb(raised.fg))),
    "a raised dark field lightens on hover, exactly as the pre-R12 toward-fg step");

  // R13: typed text must be tellable apart from the placeholder.
  // (a) fg already clears the floor -> field-fg is fg and the placeholder is
  //     the untouched fgToAAMulti(fg-hint) result (the default :root's shape).
  check(f["field-fg"] === "#333333" && ratio(f["field-fg"], f["field-placeholder"]) >= FIELD_TEXT_PLACEHOLDER_MIN &&
    f["field-placeholder"] === rgbToHex(fgToAAMulti(hexToRgb(light["fg-hint"]), [hexToRgb(f["field-bg"]), hexToRgb(f["field-bg-hover"])], 4.5)),
    "where fg already clears FIELD_TEXT_PLACEHOLDER_MIN, field-fg = fg and the placeholder is not moved");
  // (b) a placeholder with head-room above 4.5:1 moves toward the fills far
  //     enough on its own -- typed text keeps fg.
  const roomy = deriveFieldRoles({ ...light, "fg-hint": "#444444" });
  check(ratio("#333333", "#444444") < FIELD_TEXT_PLACEHOLDER_MIN && roomy["field-fg"] === "#333333" &&
    ratio(roomy["field-fg"], roomy["field-placeholder"]) >= FIELD_TEXT_PLACEHOLDER_MIN &&
    relLum(hexToRgb(roomy["field-placeholder"])) > relLum(hexToRgb("#444444")) &&
    [roomy["field-bg"], roomy["field-bg-hover"]].every((h) => ratio(roomy["field-placeholder"], h) >= 4.5),
    `a placeholder with room above 4.5:1 must lighten toward the (light) fills until typed text (fg) is >= ${FIELD_TEXT_PLACEHOLDER_MIN}:1 from it, staying >= 4.5:1 on both fills (got ${roomy["field-placeholder"]}, field-fg ${roomy["field-fg"]})`);
  // (c) solarized-light's shape: the placeholder already sits at 4.5:1 on the
  //     hover fill and cannot move, so typed text darkens (away from the
  //     light fills) until it clears the floor.
  const lowC = { fg: "#4a5c61", "fg-hint": "#5b686a", panel: "#eee8d5", "pf-bg": "#eee8d5", "input-bg": "#e1decf",
    border: "#88774b", "focus-bd": "#4784ad", accent: "#1e6ca4" };
  const lc = deriveFieldRoles(lowC);
  check(ratio(lc["field-fg"], lc["field-placeholder"]) >= FIELD_TEXT_PLACEHOLDER_MIN &&
    relLum(hexToRgb(lc["field-fg"])) < relLum(hexToRgb(lowC.fg)) &&
    [lc["field-bg"], lc["field-bg-hover"]].every((h) => ratio(lc["field-placeholder"], h) >= 4.5 && ratio(lc["field-fg"], h) >= 4.5),
    `low-contrast fixture: field-fg must darken away from the light fills until >= ${FIELD_TEXT_PLACEHOLDER_MIN}:1 from the placeholder (got ${lc["field-fg"]} vs ${lc["field-placeholder"]})`);
  // (d) the dark mirror: typed text LIGHTENS away from dark fills.
  const lowD = { fg: "#aeb9b9", "fg-hint": "#8e9e9f", panel: "#073642", "pf-bg": "#073642", "input-bg": "#163d46",
    border: "#1191ad", "focus-bd": "#268bd2", accent: "#268bd2" };
  const ld = deriveFieldRoles(lowD);
  check(ratio(ld["field-fg"], ld["field-placeholder"]) >= FIELD_TEXT_PLACEHOLDER_MIN && relLum(hexToRgb(ld["field-fg"])) > relLum(hexToRgb(lowD.fg)),
    `low-contrast dark fixture: field-fg must lighten away from the dark fills (got ${ld["field-fg"]})`);

  // R13 minimality on the unit fixtures (follow-up 7c): the light and dark
  // push cases really push, the roomy one only moves the placeholder.
  {
    const lcMin = r13MinimalityFailures("lowC", lowC, lc);
    const ldMin = r13MinimalityFailures("lowD", lowD, ld);
    const roomyMin = r13MinimalityFailures("roomy", { ...light, "fg-hint": "#444444" }, roomy);
    [lcMin, ldMin, roomyMin].forEach((m) => m.bad.forEach((b) => check(false, b)));
    check(lcMin.pushed && ldMin.pushed && !roomyMin.pushed && roomyMin.placeholderMoved,
      `R13 minimality fixtures no longer exercise both steps (lowC pushed=${lcMin.pushed}, lowD pushed=${ldMin.pushed}, roomy pushed=${roomyMin.pushed} / placeholder moved=${roomyMin.placeholderMoved})`);
  }

  // A fill lying BETWEEN its two hosts' luminances (follow-up 7b). Stepping
  // away from BOTH is impossible there -- WCAG contrast is monotone in
  // luminance, so any step raises the separation from one host and lowers it
  // from the other. The documented rule (deriveFieldRoles' header): step away
  // from the NEARER host (lower contrast), toward fg when fg lies on that
  // side, else toward that side's pole; the step still clears
  // FILL_SEPARATE_MIN against the rest fill and against BOTH hosts. All four
  // shapes: dark/light theme x nearer host lighter/darker, which covers both
  // targets in both directions. `target` is the hand-labelled expectation;
  // the fgs are tinted so a fg target and a pole target land on different
  // bytes (with a grey fg both reach the same hex and the check is blind).
  {
    const bx = { "fg-hint": "#9a9a9a", border: "#8a8a8a", "focus-bd": "#7aa2f7", accent: "#7aa2f7" };
    const BETWEEN = [
      { id: "dark, nearer host darker", fx: { ...bx, fg: "#a0c0e0", panel: "#4a4a4a", "pf-bg": "#1a1a1a", "input-bg": "#333333" }, target: "fg" },
      { id: "dark, nearer host lighter", fx: { ...bx, fg: "#a0c0e0", panel: "#505050", "pf-bg": "#1a1a1a", "input-bg": "#3d3d3d" }, target: "#000000" },
      { id: "light, nearer host darker", fx: { ...bx, fg: "#204060", "fg-hint": "#666666", panel: "#ffffff", "pf-bg": "#c8c8c8", "input-bg": "#dadada" }, target: "#ffffff" },
      { id: "light, nearer host lighter", fx: { ...bx, fg: "#204060", "fg-hint": "#666666", panel: "#f8f8f8", "pf-bg": "#b0b0b0", "input-bg": "#d4d4d4" }, target: "fg" },
    ];
    for (const { id, fx, target } of BETWEEN) {
      const out = deriveFieldRoles(fx);
      const rest = out["field-bg"], hover = out["field-bg-hover"];
      const lum = (x) => relLum(hexToRgb(x));
      const [near, far] = [fx.panel, fx["pf-bg"]].sort((a, b) => ratio(rest, a) - ratio(rest, b));
      check((lum(rest) - lum(fx.panel)) * (lum(rest) - lum(fx["pf-bg"])) < 0 &&
        [fx.panel, fx["pf-bg"]].every((hh) => ratio(rest, hh) >= FILL_SEPARATE_MIN) && ratio(rest, near) < ratio(rest, far),
        `between-hosts fixture (${id}) precondition: the rest fill ${rest} must sit strictly between its hosts, separated from both, with one strictly nearer`);
      check(ratio(hover, near) > ratio(rest, near) && ratio(hover, far) < ratio(rest, far),
        `between-hosts (${id}): the hover step must move AWAY from the nearer host ${near} (and so, unavoidably, toward ${far}) -- rest ${rest} -> hover ${hover}: near ${ratio(rest, near).toFixed(3)} -> ${ratio(hover, near).toFixed(3)}, far ${ratio(rest, far).toFixed(3)} -> ${ratio(hover, far).toFixed(3)}`);
      check(ratio(hover, rest) >= FILL_SEPARATE_MIN && [near, far].every((hh) => ratio(hover, hh) >= FILL_SEPARATE_MIN),
        `between-hosts (${id}): the hover fill ${hover} must clear FILL_SEPARATE_MIN against the rest fill and against BOTH hosts`);
      const t = target === "fg" ? hexToRgb(fx.fg) : hexToRgb(target);
      check(hover === rgbToHex(fillSeparate(hexToRgb(rest), [hexToRgb(rest), hexToRgb(fx.panel), hexToRgb(fx["pf-bg"])], t)),
        `between-hosts (${id}): the hover step must mix toward ${target === "fg" ? `fg ${fx.fg}` : target} (fg when it lies on the side away from the nearer host, else that side's pole) -- got ${hover}`);
    }
  }

  const weakFocus = deriveFieldRoles({ ...light, "focus-bd": "#c8d6ea" });
  check(weakFocus["field-border-focus"] !== "#c8d6ea" && ratio(weakFocus["field-border-focus"], weakFocus["field-bg"]) >= 3,
    "a focus-bd under 3:1 on the field fill must be re-derived with focusBdToAA");
}

// --- Soft Fill field family over the real composer pipeline, every options
// theme. Category assertions (not per-theme literals): the same invariants
// contrast-audit gates on the shipped CSS, run against composeOptionsThemeMap
// so a deriver change is caught before sync-all writes it. ---
{
  const hex6 = (v) => rgbToHex(hexToRgb(String(v).trim()));
  const lum = (v) => relLum(hexToRgb(v));
  // Class membership (stage 4 spec §2.4): which blocks take the framed-
  // unseparated branch (fill frozen, frame carries hover), the framed-but-
  // separated branch, and the between-two-hosts branch (floors only, no
  // direction). Each class is decided by measured ratios, so one drifting
  // theme could change class silently -- the equality guards after the walk
  // pin every member.
  const classes = { unseparatedFramed: [], separatedFramed: [], between: [], searchFramedUnseparated: [] };
  // Category assertions shared by the 14 themed maps and the default :root.
  // `framed` = the pilot declares ui.options.<mode>.input-border (§9.5).
  const fieldCategory = (id, map, framed) => {
    check(FIELD_ROLES.every((r) => /^#[0-9a-f]{6}$/.test(map[r] ?? "")), `${id}: options map lacks a field-* role`);
    check(!Object.keys(map).some((k) => /^field-edge/.test(k)), `${id}: options map still carries a retired field-edge role`);
    check(isHex(map["field-placeholder"]) && map["field-chevron"] === fieldChevronUri(map["field-placeholder"]),
      `${id}: field-chevron is not fieldChevronUri(field-placeholder ${map["field-placeholder"]}) -- got ${map["field-chevron"]}`);
    const hosts = FIELD_HOST_ROLES.opt.map((r) => map[r]);
    check(map["field-bg-focus"] === map["field-bg"], `${id}: focus repaints the fill`);
    // The value boxes on --opt-bg -- the sidebar search box and the narrow-
    // screen tab picker (stage 4 Task 4 + fix round 1; contrast-audit's
    // auditSidebarSearchSeparation gates the shipped CSS the same way, host
    // SIDEBAR_SEARCH_HOST) -- sit on the page, not on a field host, and paint
    // the same field-bg / field-border at rest. Their class is read against
    // that one host: framed with the fill under FILL_SEPARATE_MIN from it ->
    // the rest frame carries the boundary (F8b); otherwise the fill does (F1).
    const onBg = map[SIDEBAR_SEARCH_HOST], boxes = OPT_BG_VALUE_BOXES.join(" + ");
    if (framed && ratio(map["field-bg"], onBg) < FILL_SEPARATE_MIN) {
      classes.searchFramedUnseparated.push(`opt:${id}`);
      check(ratio(map["field-border"], onBg) >= FIELD_FRAME_HOST_MIN,
        `${id}: the ${boxes} frame ${map["field-border"]} is ${ratio(map["field-border"], onBg).toFixed(3)}:1 from --opt-${SIDEBAR_SEARCH_HOST} ${onBg} (F8b floor ${FIELD_FRAME_HOST_MIN})`);
    } else {
      check(ratio(map["field-bg"], onBg) >= FILL_SEPARATE_MIN,
        `${id}: the ${boxes} fill ${map["field-bg"]} is ${ratio(map["field-bg"], onBg).toFixed(3)}:1 from --opt-${SIDEBAR_SEARCH_HOST} ${onBg} (F1 floor FILL_SEPARATE_MIN ${FILL_SEPARATE_MIN})`);
    }
    // contrast-audit classifies a block as framed by field-border != field-bg;
    // that has to agree with the pilot actually declaring a frame.
    check(framed === (map["field-border"] !== map["field-bg"]),
      `${id}: the pilot ${framed ? "declares" : "declares no"} input-border, but field-border ${map["field-border"]} ${framed ? "equals" : "differs from"} field-bg ${map["field-bg"]}`);
    const unseparated = hosts.some((h) => ratio(map["field-bg"], h) < FILL_SEPARATE_MIN);
    // F1: an unframed fill always separates from every host.
    check(framed || !unseparated,
      `${id}: unframed fill ${map["field-bg"]} is under FILL_SEPARATE_MIN from a host (${hosts.map((h) => ratio(map["field-bg"], h).toFixed(3)).join(" / ")})`);
    if (!framed) {
      check(map["field-border"] === map["field-bg"] && map["field-border-hover"] === map["field-bg-hover"],
        `${id}: an unframed frame must collapse into its fill at rest and on hover (§9.1 law 1)`);
    }
    check((framed && unseparated) === (map["field-bg-hover"] === map["field-bg"]),
      `${id}: framed-and-unseparated (${framed && unseparated}) must hold exactly when field-bg-hover == field-bg (${map["field-bg-hover"]} vs ${map["field-bg"]})`);
    if (framed && unseparated) {
      classes.unseparatedFramed.push(`opt:${id}`);
      // F8 / F8b: the frame alone carries hover.
      check(map["field-border-hover"] === rgbToHex(mix(hexToRgb(map["field-border"]), hexToRgb(hex6(map.fg)), FRAMED_HOVER_FG_MIX)),
        `${id}: an unseparated framed box's hover frame ${map["field-border-hover"]} is not mix(frame ${map["field-border"]}, fg ${map.fg}, FRAMED_HOVER_FG_MIX)`);
      f8Failures(id, map, hosts).forEach((b) => check(false, b));
    } else {
      if (framed) {
        classes.separatedFramed.push(`opt:${id}`);
        const frame = hexToRgb(map["field-border"]);
        check(map["field-border-hover"] === rgbToHex(fillSeparate(frame, [frame], hexToRgb(hex6(map.fg)))),
          `${id}: a separated framed box's hover frame ${map["field-border-hover"]} is not the one fillSeparate step from ${map["field-border"]}`);
      }
      // F2 / F3, and R12's direction: the hover fill steps away from every
      // host -- except for a fill lying between two hosts, which can only
      // move away from the nearer one (floors only there).
      const between = hosts.some((h) => lum(h) > lum(map["field-bg"])) && hosts.some((h) => lum(h) < lum(map["field-bg"]));
      if (between) classes.between.push(`opt:${id}`);
      check(ratio(map["field-bg-hover"], map["field-bg"]) >= FILL_SEPARATE_MIN,
        `${id}: the hover fill ${map["field-bg-hover"]} is under FILL_SEPARATE_MIN from the rest fill ${map["field-bg"]}`);
      for (const h of hosts) {
        check(ratio(map["field-bg-hover"], h) >= FILL_SEPARATE_MIN && (between || ratio(map["field-bg-hover"], h) >= ratio(map["field-bg"], h)),
          `${id}: the hover fill ${map["field-bg-hover"]} steps toward host ${h} (${ratio(map["field-bg-hover"], h).toFixed(3)} vs rest ${ratio(map["field-bg"], h).toFixed(3)}; floor ${FILL_SEPARATE_MIN})`);
      }
    }
    // R13: typed text vs placeholder.
    check(ratio(map["field-fg"], map["field-placeholder"]) >= FIELD_TEXT_PLACEHOLDER_MIN,
      `${id}: field-fg ${map["field-fg"]} is ${ratio(map["field-fg"], map["field-placeholder"]).toFixed(3)}:1 from the placeholder ${map["field-placeholder"]} (floor ${FIELD_TEXT_PLACEHOLDER_MIN})`);
    check(ratio(hex6(map.fg), map["field-placeholder"]) < FIELD_TEXT_PLACEHOLDER_MIN || map["field-fg"] === hex6(map.fg),
      `${id}: fg ${map.fg} already clears the floor against the placeholder, so field-fg must be fg (got ${map["field-fg"]})`);
    // ...and the placeholder only moves when it has to: where fg already
    // clears the floor against the plain AA placeholder, that is what ships.
    const p0 = rgbToHex(fgToAAMulti(hexToRgb(map["fg-hint"].trim()), [hexToRgb(map["field-bg"]), hexToRgb(map["field-bg-hover"])], 4.5));
    check(ratio(hex6(map.fg), p0) < FIELD_TEXT_PLACEHOLDER_MIN || (map["field-placeholder"] === p0 && map["field-fg"] === hex6(map.fg)),
      `${id}: fg ${map.fg} already clears the floor against the AA placeholder ${p0}, so neither ink may move (got placeholder ${map["field-placeholder"]}, field-fg ${map["field-fg"]})`);
    check([map["field-bg"], map["field-bg-hover"]].every((h) => ratio(map["field-fg"], h) >= 4.5),
      `${id}: field-fg ${map["field-fg"]} under 4.5:1 on a field fill`);
    check([map["field-bg"], map["field-bg-hover"]].every((h) => ratio(map["field-placeholder"], h) >= 4.5),
      `${id}: field-placeholder ${map["field-placeholder"]} under 4.5:1 on a field fill`);
    // R13 minimality (follow-up 7c): neither step of the R13 move overshoots.
    const min = r13MinimalityFailures(id, map, map);
    min.bad.forEach((b) => check(false, b));
    if (min.pushed) r13Pushed.push(id);
  };
  const r13Pushed = [];
  let walked = 0;
  for (const entry of POPUP_THEME_MAP) {
    const tk = JSON.parse(readFileSync(new URL(`../docs/theme-surface/pilots/${entry.pilot}.tokens.json`, import.meta.url), "utf8"));
    const { map } = composeOptionsThemeMap(tk, entry.mode, entry.useDarkMode);
    walked++;
    fieldCategory(entry.id, map, tk.ui?.options?.[entry.mode]?.["input-border"] != null);
  }
  check(walked === POPUP_THEME_MAP.length &&
    POPUP_THEME_MAP.some(e => e.id === "platinum-light") &&
    POPUP_THEME_MAP.some(e => e.id === "platinum-dark"),
    `field-family pipeline walk visited ${walked} themes, expected every interface theme including Platinum light/dark`);
  // The 15th block: the default :root (never framed), folded from the shipped
  // CSS the same way the re-derivation block below reads it.
  const rootCss = readFileSync(new URL("../options.css", import.meta.url), "utf8");
  const rootDict = {};
  for (const rule of parseStyleRules(rootCss)) {
    if (rule.context.length !== 0 || !rule.selectors.includes(":root")) continue;
    for (const d of parseDeclarations(rule.body)) {
      if (d.property.startsWith("--opt-")) rootDict[d.property.slice(6)] = d.value;
    }
  }
  check(FIELD_ROLES.every((r) => r in rootDict) && "field-chevron" in rootDict,
    "field-family pipeline walk: the folded default :root lacks a field-* role or field-chevron");
  fieldCategory(":root", rootDict, false);
  // The shipped themes must exercise the field-fg push, or the minimality
  // check above ran on nothing but the unit fixtures.
  check(r13Pushed.length >= 1, `R13 minimality: no shipped options theme pushes field-fg away from fg (pushed: ${JSON.stringify(r13Pushed)}) -- the pipeline half of the check is vacuous`);
  // §2.4 class guards: equality, not "at least", so a theme cannot drift into
  // or out of a floor-exempt branch without this failing.
  const members = (a) => [...a].sort().join(", ");
  check(members(classes.unseparatedFramed) === "opt:rose-pine, opt:terminal",
    `framed-and-unseparated blocks (fill frozen on hover, frame carries it) must be exactly {opt:rose-pine, opt:terminal}, got {${members(classes.unseparatedFramed)}}`);
  check(members(classes.separatedFramed) === "opt:dracula, opt:nord-night",
    `framed-but-separated blocks must be exactly {opt:dracula, opt:nord-night}, got {${members(classes.separatedFramed)}}`);
  check(members(classes.between) === "",
    `no options block may have a fill between its two hosts (floors-only branch), got {${members(classes.between)}}`);
  check(members(classes.searchFramedUnseparated) === "opt:terminal",
    `--opt-${SIDEBAR_SEARCH_HOST} value boxes (${OPT_BG_VALUE_BOXES.join(", ")}) whose frame carries the boundary (framed, fill under FILL_SEPARATE_MIN from the page) must be exactly {opt:terminal}, got {${members(classes.searchFramedUnseparated)}}`);
  check(SIDEBAR_SEARCH_HOST === "bg" && OPT_BG_VALUE_BOXES.join() === "sidebar search,tab picker",
    `contrast-audit's --opt-bg value-box host / list drifted (${SIDEBAR_SEARCH_HOST} / ${OPT_BG_VALUE_BOXES.join(", ")}) -- options.css puts the sidebar search box and the narrow-screen tab picker on the body's --opt-bg`);
  // The shipped themes must actually exercise both R12 branches, or the
  // category checks above prove nothing about the direction rule.
  const WELLS = ["gruvbox-dark", "catppuccin-mocha"];
  let darkened = 0;
  for (const entry of POPUP_THEME_MAP.filter((e) => WELLS.includes(e.id))) {
    const tk = JSON.parse(readFileSync(new URL(`../docs/theme-surface/pilots/${entry.pilot}.tokens.json`, import.meta.url), "utf8"));
    const { map } = composeOptionsThemeMap(tk, entry.mode, entry.useDarkMode);
    if (relLum(hexToRgb(map["field-bg"])) < relLum(hexToRgb(map.panel)) && relLum(hexToRgb(map["field-bg-hover"])) < relLum(hexToRgb(map["field-bg"]))) darkened++;
  }
  check(darkened === WELLS.length, `recessed wells (${WELLS.join(", ")}) must be darker than their panel and darken on hover -- ${darkened}/${WELLS.length}`);
}

// --- Host tables and orphan keying (stage 4 spec §2.4 / §5.1).
// contrast-audit lists the field hosts per CSS prefix itself (never through
// ROLE_ALIAS); every surface that derives field roles must have an entry,
// and it must be the deriver's own FIELD_HOST_ROLES -- otherwise the
// fill-vs-host floors are audited against the wrong surface, or not at all. ---
{
  const SURFACE_OF = { pp: "popup", opt: "options", lib: "library" };
  for (const [ns, surface] of Object.entries(SURFACE_OF)) {
    const derives = UI_DERIVED_OUTPUT_ROLES[surface].includes("field-bg");
    const audited = Object.prototype.hasOwnProperty.call(FIELD_SEPARATION_HOSTS, ns);
    check(derives === audited,
      `${ns}: ${derives ? "derives field roles but contrast-audit's FIELD_SEPARATION_HOSTS has no entry, so its fill-vs-host floors go unaudited" : "has a FIELD_SEPARATION_HOSTS entry but derives no field roles"}`);
    if (audited) {
      check(JSON.stringify(FIELD_SEPARATION_HOSTS[ns]) === JSON.stringify(FIELD_HOST_ROLES[ns]),
        `${ns}: contrast-audit's FIELD_SEPARATION_HOSTS ${JSON.stringify(FIELD_SEPARATION_HOSTS[ns])} differs from _ui-derive.mjs's FIELD_HOST_ROLES ${JSON.stringify(FIELD_HOST_ROLES[ns])}`);
    }
  }
  // The loop above is keyed on the REGISTRY: a composer that starts emitting
  // field roles while UI_DERIVED_OUTPUT_ROLES does not list them reads as
  // "derives nothing, audits nothing" there and stays green -- so would
  // validate-contracts (it would let a pilot override the role) and
  // contrast-audit's default block (it would SKIP a missing role). This half
  // is keyed on what each surface ACTUALLY ships: every theme map its
  // composer returns, and the shipped generated region (which also carries
  // the hand-carried DEFAULT_LIGHT :root). Any field-* role found there must
  // be registered, and the prefix must have a FIELD_SEPARATION_HOSTS entry
  // (stage 4 Task 3 review handoff to Task 5).
  const COMPOSE = {
    pp: (tk, e) => composePopupThemeMap(tk, e.mode, e.useDarkMode),
    opt: (tk, e) => composeOptionsThemeMap(tk, e.mode, e.useDarkMode).map,
    lib: (tk, e) => composeLibraryThemeMap(tk, e.mode, e.useDarkMode).map,
  };
  const CSS_OF = { pp: "../popup.css", opt: "../options.css", lib: "../library.css" };
  for (const [ns, surface] of Object.entries(SURFACE_OF)) {
    const emitted = new Set();
    for (const entry of POPUP_THEME_MAP) {
      const tk = JSON.parse(readFileSync(new URL(`../docs/theme-surface/pilots/${entry.pilot}.tokens.json`, import.meta.url), "utf8"));
      for (const k of Object.keys(COMPOSE[ns](tk, entry))) if (k.startsWith("field-")) emitted.add(k);
    }
    const css = readFileSync(new URL(CSS_OF[ns], import.meta.url), "utf8");
    const surfaceEntry = SURFACES.find((s) => s.name === surface);
    const start = surfaceEntry ? css.indexOf(surfaceEntry.start) : -1;
    const end = surfaceEntry && start !== -1 ? css.indexOf(surfaceEntry.end, start + surfaceEntry.start.length) : -1;
    check(start !== -1 && end > start, `${surface}.css: missing @generated:ui-themes markers`);
    const region = start !== -1 && end > start ? css.slice(start + surfaceEntry.start.length, end) : "";
    for (const rule of parseStyleRules(region)) {
      for (const d of parseDeclarations(rule.body)) if (d.property.startsWith(`--${ns}-field-`)) emitted.add(d.property.slice(ns.length + 3));
    }
    if (!emitted.size) continue;
    const unregistered = [...emitted].filter((r) => !UI_DERIVED_OUTPUT_ROLES[surface].includes(r)).sort();
    check(!unregistered.length,
      `${ns}: the ${surface} composer / generated region ships ${unregistered.join(", ")} but UI_DERIVED_OUTPUT_ROLES.${surface} does not list it -- validate-contracts would accept a pilot override and contrast-audit's default block would SKIP it`);
    check(Object.prototype.hasOwnProperty.call(FIELD_SEPARATION_HOSTS, ns),
      `${ns}: the ${surface} composer / generated region ships field-* roles but contrast-audit's FIELD_SEPARATION_HOSTS has no "${ns}" entry -- its fill-vs-host floors (F1-F3 / F8b) go unaudited`);
  }
  // The orphan guard's coverage set is keyed by surface: a pp-only row covers
  // pp:<role> and nothing on the other two surfaces.
  check(COMPONENT_PAIR_ROLES.has("pp:ai-chip-fg") && !COMPONENT_PAIR_ROLES.has("opt:ai-chip-fg") &&
    !COMPONENT_PAIR_ROLES.has("lib:ai-chip-fg") && !COMPONENT_PAIR_ROLES.has("ai-chip-fg"),
    "contrast-audit's COMPONENT_PAIR_ROLES must be keyed `${ns}:${role}` over each row's onlyNs (a popup-only row must not cover options/library)");
}

// --- Stage 4 field family, all three surfaces, over the real composer
// pipeline (spec docs/superpowers/specs/2026-09-30-ui-fields-stage4-design.md
// §2.2-§2.4). Category assertions per block, then equality guards on the
// class memberships the relaxations hang on (§2.4): a theme drifting into a
// different class must fail here, not quietly switch which checks it gets.
// Hosts come from FIELD_HOST_ROLES (what finalizeUiControlRoles hands
// deriveFieldRoles), never from contrast-audit's ROLE_ALIAS (pp panel = bg2
// is not the popup value boxes' host). ---
{
  const hex6 = (v) => rgbToHex(hexToRgb(String(v).trim()));
  const pilotOf = (entry) => JSON.parse(readFileSync(new URL(`../docs/theme-surface/pilots/${entry.pilot}.tokens.json`, import.meta.url), "utf8"));
  // New roles each surface must carry after stage 4 (hand-listed, not read
  // back from UI_DERIVED_OUTPUT_ROLES: the test states the contract, the
  // registry is checked against it below).
  const NEW_ROLES = {
    opt: [...FIELD_ROLES, "field-chevron"],
    pp: [...FIELD_ROLES, "tag-chip-fg", "tag-chip-icon", "tag-chip-icon-hover"],
    lib: [...FIELD_ROLES],
  };
  const FIELD_SURFACES = [
    { ns: "opt", surface: "options", frameKey: "input-border", compose: (tk, e) => composeOptionsThemeMap(tk, e.mode, e.useDarkMode).map },
    { ns: "pp", surface: "popup", frameKey: "input-bd", compose: (tk, e) => composePopupThemeMap(tk, e.mode, e.useDarkMode) },
    { ns: "lib", surface: "library", frameKey: "input-border", compose: (tk, e) => composeLibraryThemeMap(tk, e.mode, e.useDarkMode).map },
  ];
  for (const { ns, surface } of FIELD_SURFACES) {
    const outputs = new Set(UI_DERIVED_OUTPUT_ROLES[surface]);
    check(NEW_ROLES[ns].every((r) => outputs.has(r)),
      `UI_DERIVED_OUTPUT_ROLES.${surface} lacks a stage-4 role (${NEW_ROLES[ns].filter((r) => !outputs.has(r)).join(", ")}) -- validate-contracts would let a pilot override it and contrast-audit's default block would SKIP it`);
  }
  check(!UI_DERIVED_OUTPUT_ROLES.popup.includes("field-chevron"),
    "UI_DERIVED_OUTPUT_ROLES.popup lists field-chevron -- popup has no <select> (spec §2.2)");
  check(!UI_DERIVED_OUTPUT_ROLES.library.includes("field-chevron"),
    "UI_DERIVED_OUTPUT_ROLES.library lists field-chevron -- library has no native <select> since the 2026-10-03 redesign (final review #8)");
  const sets = { unseparatedFramed: [], sandwich: [], well: [], r13Pushed: [] };
  let walked = 0;
  for (const S of FIELD_SURFACES) {
    for (const entry of POPUP_THEME_MAP) {
      const tk = pilotOf(entry);
      const map = S.compose(tk, entry);
      const id = `${S.ns}:${entry.id}`;
      walked++;
      const missing = NEW_ROLES[S.ns].filter((r) => typeof map[r] !== "string" || map[r] === "");
      check(!missing.length, `${id}: composed map lacks ${missing.join(", ")}`);
      const stray = Object.keys(map).filter((k) => /^field-edge/.test(k) || (S.ns !== "opt" && k === "field-chevron"));
      check(!stray.length, `${id}: composed map carries retired or foreign role(s) ${stray.join(", ")}`);
      if (missing.length) continue;
      const hosts = FIELD_HOST_ROLES[S.ns].map((r) => map[r]);
      const frame = tk.ui?.[S.surface]?.[entry.mode]?.[S.frameKey] ?? null;
      const framed = frame != null;
      if (S.ns !== "opt") {
        // The composer really hands the deriver this surface's hosts and the
        // pilot frame: re-deriving from the final map must reproduce every
        // field role (nothing the deriver reads changes after finalization).
        const again = deriveFieldRoles(map, frame, FIELD_HOST_ROLES[S.ns]);
        check(FIELD_ROLES.every((r) => again[r] === map[r]),
          `${id}: the composed field roles are not deriveFieldRoles(final map, pilot frame, FIELD_HOST_ROLES.${S.ns}) -- the composer passes other hosts or another frame`);
      }
      const bg = map["field-bg"], hover = map["field-bg-hover"], border = map["field-border"], borderHover = map["field-border-hover"];
      const unseparated = hosts.some((h) => ratio(bg, h) < FILL_SEPARATE_MIN);
      const lum = (x) => relLum(hexToRgb(x));
      const between = hosts.length === 2 && (lum(bg) - lum(hosts[0])) * (lum(bg) - lum(hosts[1])) < 0;
      if (framed && unseparated) sets.unseparatedFramed.push(id);
      if (between) sets.sandwich.push(id);
      if (entry.mode === "dark" && hosts.every((h) => lum(bg) < lum(h)) && lum(hover) < lum(bg)) sets.well.push(id);
      // Every block: focus keeps the fill; F4-F7.
      check(map["field-bg-focus"] === bg, `${id}: focus repaints the fill`);
      check([bg, hover].every((f) => ratio(map["field-placeholder"], f) >= 4.5), `${id}: F4 field-placeholder under 4.5:1 on a field fill`);
      check([bg, hover].every((f) => ratio(map["field-fg"], f) >= 4.5), `${id}: F5 field-fg under 4.5:1 on a field fill`);
      check(ratio(map["field-fg"], map["field-placeholder"]) >= FIELD_TEXT_PLACEHOLDER_MIN, `${id}: F6 field-fg within ${FIELD_TEXT_PLACEHOLDER_MIN}:1 of the placeholder`);
      check(ratio(map["field-border-focus"], bg) >= 3, `${id}: F7 field-border-focus under 3:1 on the fill`);
      if (!framed) {
        check(border === bg && borderHover === hover, `${id}: an unframed frame must collapse into its fill at rest and on hover`);
      }
      if (framed && unseparated) {
        // The frame carries hover (F8), the fill does not move.
        check(hover === bg, `${id}: an unseparated framed fill must keep its fill on hover (${bg} -> ${hover})`);
        check(borderHover === rgbToHex(mix(hexToRgb(border), hexToRgb(hex6(map.fg)), FRAMED_HOVER_FG_MIX)),
          `${id}: field-border-hover ${borderHover} is not mix(field-border, fg, FRAMED_HOVER_FG_MIX)`);
        check(ratio(borderHover, border) >= 1.30 && deltaE2000(hexToRgb(borderHover), hexToRgb(border)) >= 6 &&
          ratio(borderHover, hover) > ratio(border, bg),
          `${id}: F8 hover frame ${borderHover} vs rest frame ${border}: ${ratio(borderHover, border).toFixed(3)}:1 (min 1.30), ΔE ${deltaE2000(hexToRgb(borderHover), hexToRgb(border)).toFixed(2)} (min 6), on-fill ${ratio(borderHover, hover).toFixed(3)} vs ${ratio(border, bg).toFixed(3)} (must be stronger)`);
        check(hosts.every((h) => ratio(border, h) >= 1.5), `${id}: F8b the rest frame ${border} is under 1.5:1 against a host`);
      } else {
        // F1-F3: the fill itself is the boundary and the hover signal.
        check(hosts.every((h) => ratio(bg, h) >= FILL_SEPARATE_MIN), `${id}: F1 field-bg ${bg} under ${FILL_SEPARATE_MIN}:1 against a host`);
        check(ratio(hover, bg) >= FILL_SEPARATE_MIN, `${id}: F2 field-bg-hover ${hover} under ${FILL_SEPARATE_MIN}:1 from the rest fill`);
        check(hosts.every((h) => ratio(hover, h) >= FILL_SEPARATE_MIN), `${id}: F3 field-bg-hover ${hover} under ${FILL_SEPARATE_MIN}:1 against a host`);
        // R12 direction, except for a fill sandwiched between two hosts
        // (D2): there any step nears one host, so only the floor applies.
        if (!between) {
          check(hosts.every((h) => ratio(hover, h) >= ratio(bg, h)), `${id}: the hover fill ${hover} steps toward a host`);
        }
      }
      // R13 minimality on the shipped maps of every surface (the helper above).
      const r13 = r13MinimalityFailures(id, map, map);
      r13.bad.forEach((m) => check(false, m));
      if (r13.pushed) sets.r13Pushed.push(id);
      if (NEW_ROLES[S.ns].includes("field-chevron")) {
        const uri = map["field-chevron"];
        check(uri === fieldChevronUri(map["field-placeholder"]) && uri.includes(`%23${map["field-placeholder"].slice(1)}`) && !uri.includes(";"),
          `${id}: field-chevron is not fieldChevronUri(field-placeholder ${map["field-placeholder"]}) (stroke must be the placeholder ink, no ";" in the value)`);
      }
      if (S.ns === "pp") {
        // F9: chip ink on every backdrop a chip is painted on -- the shell at
        // rest, the shell hovered, and the chip's own hover fill over the
        // hovered shell. A transparent chip shows the shell through.
        const shellRest = hexToRgb(bg), shellHover = hexToRgb(hover);
        const backdrops = [resolveOpaqueBg(map["tag-bg"], shellRest), resolveOpaqueBg(map["tag-bg"], shellHover), resolveOpaqueBg(map["tag-hover"], shellHover)];
        const worst = (ink) => Math.min(...backdrops.map((b) => contrast(hexToRgb(ink), b)));
        check(worst(map["tag-chip-fg"]) >= 4.5, `${id}: F9 tag-chip-fg ${map["tag-chip-fg"]} is ${worst(map["tag-chip-fg"]).toFixed(3)}:1 on its worst backdrop (min 4.5)`);
        check(worst(map["tag-chip-icon"]) >= 3, `${id}: F9 tag-chip-icon ${map["tag-chip-icon"]} is ${worst(map["tag-chip-icon"]).toFixed(3)}:1 on its worst backdrop (min 3)`);
        check(worst(map["tag-chip-icon-hover"]) >= 3, `${id}: F9 tag-chip-icon-hover ${map["tag-chip-icon-hover"]} is ${worst(map["tag-chip-icon-hover"]).toFixed(3)}:1 on its worst backdrop (min 3)`);
        // Identity where the seed already clears: no gratuitous recolour.
        check(worst(hex6(map["tag-fg"])) < 4.5 || map["tag-chip-fg"] === hex6(map["tag-fg"]), `${id}: tag-fg already clears 4.5:1 on every backdrop, so tag-chip-fg must equal it (got ${map["tag-chip-fg"]})`);
        check(worst(hex6(map["fg-muted"])) < 3 || map["tag-chip-icon"] === hex6(map["fg-muted"]), `${id}: fg-muted already clears 3:1 on every backdrop, so tag-chip-icon must equal it (got ${map["tag-chip-icon"]})`);
        check(worst(hex6(map["danger"])) < 3 || map["tag-chip-icon-hover"] === hex6(map["danger"]), `${id}: danger already clears 3:1 on every backdrop, so tag-chip-icon-hover must equal it (got ${map["tag-chip-icon-hover"]})`);
      }
    }
  }
  check(walked === POPUP_THEME_MAP.length * 3, `stage-4 field walk visited ${walked} blocks, expected three per registered theme`);
  check(sets.r13Pushed.some((id) => id.startsWith("pp:")) && sets.r13Pushed.some((id) => id.startsWith("lib:")),
    `R13 minimality: no shipped popup or library block pushes field-fg (pushed: ${JSON.stringify(sets.r13Pushed)}) -- the pipeline half is vacuous there`);
  const eq = (got, want) => JSON.stringify([...got].sort()) === JSON.stringify([...want].sort());
  check(eq(sets.unseparatedFramed, ["opt:terminal", "opt:rose-pine", "pp:terminal", "lib:terminal"]),
    `unseparated framed blocks changed: ${JSON.stringify(sets.unseparatedFramed)} (spec §2.4: opt terminal, opt rose-pine, pp terminal, lib terminal)`);
  check(eq(sets.sandwich, ["lib:catppuccin-mocha", "lib:gruvbox-dark"]),
    `sandwiched fills changed: ${JSON.stringify(sets.sandwich)} (spec §2.4: lib catppuccin-mocha, lib gruvbox-dark)`);
  check(eq(sets.well, ["opt:gruvbox-dark", "opt:catppuccin-mocha", "pp:gruvbox-dark"]),
    `dark recessed wells (fill darker than every host, darkening on hover) changed: ${JSON.stringify(sets.well)} -- after D1a popup mocha is raised, not a well`);

  // D1a (spec §2.2): popup catppuccin-mocha no longer overrides input-bg;
  // the other four popup input-bg overrides are deliberate and stay.
  const inputBgOverrides = [];
  for (const entry of POPUP_THEME_MAP) {
    const v = pilotOf(entry).ui?.popup?.[entry.mode]?.["input-bg"];
    if (v != null) inputBgOverrides.push(`${entry.pilot}:${entry.mode}`);
  }
  check(eq(new Set(inputBgOverrides), ["catppuccin-latte:light", "flexoki:light", "gruvbox-dark:dark", "solarized-light:light"]),
    `ui.popup.<mode>.input-bg overrides changed: ${JSON.stringify([...new Set(inputBgOverrides)])} -- D1a removes only catppuccin-mocha's`);
  {
    const entry = POPUP_THEME_MAP.find((e) => e.id === "catppuccin-mocha");
    const tk = pilotOf(entry);
    const now = composePopupThemeMap(tk, entry.mode, entry.useDarkMode);
    check(now["input-bg"] === "#262637" && now["input-bd"] === "#262637" && now["field-bg"] === "#262637" && now["field-bg-hover"] === "#2d2d3f",
      `D1a: popup mocha input-bg/input-bd/field-bg/field-bg-hover = ${now["input-bg"]}/${now["input-bd"]}/${now["field-bg"]}/${now["field-bg-hover"]}, expected #262637/#262637/#262637/#2d2d3f`);
    const restored = structuredClone(tk);
    restored.ui.popup.dark["input-bg"] = "#11111b";
    const before = composePopupThemeMap(restored, entry.mode, entry.useDarkMode);
    const skip = new Set(NEW_ROLES.pp);
    const moved = Object.keys(now).filter((k) => !skip.has(k) && now[k] !== before[k]).sort();
    check(eq(moved, ["input-bd", "input-bg"]),
      `D1a blast radius: removing the override must move only input-bg and input-bd outside the stage-4 roles, moved ${JSON.stringify(moved)}`);
  }
}

// --- Shipped CSS: every generated block of popup.css / library.css declares
// every stage-4 role (spec §2.2). Replaces the stage-3 "options-only" guard,
// which asserted the opposite. Per block and per role: ui-token-coverage
// only reports tokens that are CONSUMED and undefined, and the new roles have
// no consumer until the popup/library consumer tasks, so an emitPp whitelist
// that dropped one role would otherwise ship green. ---
{
  const REQUIRED = {
    pp: [...FIELD_ROLES, "tag-chip-fg", "tag-chip-icon", "tag-chip-icon-hover"],
    lib: [...FIELD_ROLES],
  };
  for (const [ns, file, surfaceName] of [["pp", "../popup.css", "popup"], ["lib", "../library.css", "library"]]) {
    const css = readFileSync(new URL(file, import.meta.url), "utf8");
    const surfaceEntry = SURFACES.find((s) => s.name === surfaceName);
    const start = surfaceEntry ? css.indexOf(surfaceEntry.start) : -1;
    const end = surfaceEntry && start !== -1 ? css.indexOf(surfaceEntry.end, start + surfaceEntry.start.length) : -1;
    check(start !== -1 && end > start, `${file}: missing @generated:ui-themes markers`);
    const region = start !== -1 && end > start ? css.slice(start + surfaceEntry.start.length, end) : "";
    const blocks = parseStyleRules(region).filter((r) => r.context.length === 0 &&
      r.selectors.length === 1 && /^(?:html\[data-theme="[a-z-]+"\]|:root)$/.test(r.selectors[0]));
    check(blocks.length === POPUP_THEME_MAP.length + 1, `${file}: expected one generated block per registered theme and :root, found ${blocks.length}`);
    for (const block of blocks) {
      const declared = new Set(parseDeclarations(block.body).map((d) => d.property));
      const absent = REQUIRED[ns].filter((r) => !declared.has(`--${ns}-${r}`));
      check(!absent.length, `${file} ${block.selectors[0]}: missing ${absent.map((r) => `--${ns}-${r}`).join(", ")}`);
      const stray = [...declared].filter((p) => p.startsWith(`--${ns}-field-edge`) || p === "--pp-field-chevron" || p === "--lib-field-chevron");
      check(!stray.length, `${file} ${block.selectors[0]}: declares retired or foreign role(s) ${stray.join(", ")}`);
    }
  }
}

// --- The default :root literals (popup-chrome.mjs / library-chrome.mjs
// DEFAULT_LIGHT) are the deriver's output over the folded shipped :root, not
// hand picks -- same contract as the options :root block below. ---
{
  const fold = (file, ns) => {
    const css = readFileSync(new URL(file, import.meta.url), "utf8");
    const dict = {};
    for (const rule of parseStyleRules(css)) {
      if (rule.context.length !== 0 || !rule.selectors.includes(":root")) continue;
      for (const d of parseDeclarations(rule.body)) if (d.property.startsWith(`--${ns}-`)) dict[d.property.slice(ns.length + 3)] = d.value;
    }
    return dict;
  };
  const pp = fold("../popup.css", "pp");
  const lib = fold("../library.css", "lib");
  const absent = (dict, roles) => roles.filter((r) => typeof dict[r] !== "string");
  const ppAbsent = absent(pp, [...FIELD_ROLES, "tag-chip-fg", "tag-chip-icon", "tag-chip-icon-hover"]);
  const libAbsent = absent(lib, [...FIELD_ROLES]);
  check(!ppAbsent.length, `popup.css default :root (folded) lacks ${ppAbsent.map((r) => `--pp-${r}`).join(", ")} -- popup-chrome.mjs DEFAULT_LIGHT`);
  check(!libAbsent.length, `library.css default :root (folded) lacks ${libAbsent.map((r) => `--lib-${r}`).join(", ")} -- library-chrome.mjs DEFAULT_LIGHT`);
  if (!ppAbsent.length) {
    const want = deriveFieldRoles(pp, null, FIELD_HOST_ROLES.pp);
    for (const role of FIELD_ROLES) {
      check(pp[role] === want[role], `default :root --pp-${role}=${pp[role]} is not deriveFieldRoles(folded :root, hosts [bg])=${want[role]} -- update popup-chrome.mjs DEFAULT_LIGHT`);
    }
    const backdrops = [resolveOpaqueBg(pp["tag-bg"], hexToRgb(pp["field-bg"])), resolveOpaqueBg(pp["tag-bg"], hexToRgb(pp["field-bg-hover"])), resolveOpaqueBg(pp["tag-hover"], hexToRgb(pp["field-bg-hover"]))];
    check(pp["tag-chip-fg"] === rgbToHex(fgToAAMulti(hexToRgb(pp["tag-fg"]), backdrops, 4.5)) &&
      pp["tag-chip-icon"] === rgbToHex(fgToAAMulti(hexToRgb(pp["fg-muted"]), backdrops, 3)) &&
      pp["tag-chip-icon-hover"] === rgbToHex(fgToAAMulti(hexToRgb(pp["danger"]), backdrops, 3)),
      `default :root --pp-tag-chip-fg/--pp-tag-chip-icon (${pp["tag-chip-fg"]}/${pp["tag-chip-icon"]}) are not the chip derivation over the folded :root -- update popup-chrome.mjs DEFAULT_LIGHT`);
  }
  if (!libAbsent.length) {
    const want = deriveFieldRoles(lib, null, FIELD_HOST_ROLES.lib);
    for (const role of FIELD_ROLES) {
      check(lib[role] === want[role], `default :root --lib-${role}=${lib[role]} is not deriveFieldRoles(folded :root, hosts [panel, bg])=${want[role]} -- update library-chrome.mjs DEFAULT_LIGHT`);
    }
    check(!("field-chevron" in lib), "default :root still declares --lib-field-chevron -- library has no native <select> to read it (final review #8)");
  }
}

// --- Anchors (popup + library): read back from the SHIPPED generated
// region, exact. popup terminal's frame follows --pp-border (pilot
// `input-bd: var(--pp-border)`), so a border re-derivation moves it and
// must land here visibly; popup mocha pins D1a; library mocha / gruvbox-dark
// pin the two sandwiched fills. Order: FIELD_ROLES. ---
{
  const ANCHORS = {
    pp: {
      ":root": ["#e9ecf0", "#e9ecf0", "#dee1e6", "#dee1e6", "#e9ecf0", "#5686de", "#5c6167", "#2a2d33"],
      'html[data-theme="terminal"]': ["#111111", "#267326", "#111111", "#2a9d2a", "#111111", "#33ff33", "#21b621", "#33ff33"],
      'html[data-theme="catppuccin-mocha"]': ["#262637", "#262637", "#2d2d3f", "#2d2d3f", "#262637", "#6684b8", "#999fb6", "#cdd6f4"],
    },
    lib: {
      ":root": ["#ececed", "#ececed", "#e0e0e2", "#e0e0e2", "#ececed", "#3e88e9", "#5c636a", "#1a1a2e"],
      'html[data-theme="terminal"]': ["#111111", "#1a4d1a", "#111111", "#228222", "#111111", "#33ff33", "#5bae5b", "#33ff33"],
      'html[data-theme="catppuccin-mocha"]': ["#262637", "#262637", "#38394c", "#38394c", "#262637", "#6784b8", "#a2a4b5", "#cdd6f4"],
      'html[data-theme="gruvbox-dark"]': ["#302f2e", "#302f2e", "#423f3b", "#423f3b", "#302f2e", "#749085", "#b6ada7", "#ebdbb2"],
    },
  };
  let compared = 0;
  for (const [ns, file, surfaceName] of [["pp", "../popup.css", "popup"], ["lib", "../library.css", "library"]]) {
    const css = readFileSync(new URL(file, import.meta.url), "utf8");
    const surfaceEntry = SURFACES.find((s) => s.name === surfaceName);
    const start = surfaceEntry ? css.indexOf(surfaceEntry.start) : -1;
    const end = surfaceEntry && start !== -1 ? css.indexOf(surfaceEntry.end, start + surfaceEntry.start.length) : -1;
    check(start !== -1 && end > start, `${file}: missing @generated:ui-themes markers`);
    const region = start !== -1 && end > start ? css.slice(start + surfaceEntry.start.length, end) : "";
    const rules = parseStyleRules(region).filter((r) => r.context.length === 0);
    for (const [selector, values] of Object.entries(ANCHORS[ns])) {
      const rule = rules.find((r) => r.selectors.length === 1 && r.selectors[0] === selector);
      check(!!rule, `anchor block ${selector} not found in ${file} @generated:ui-themes`);
      const decls = new Map(rule ? parseDeclarations(rule.body).map((d) => [d.property, d.value]) : []);
      FIELD_ROLES.forEach((role, i) => {
        compared++;
        check(decls.get(`--${ns}-${role}`) === values[i], `${file} ${selector} --${ns}-${role}=${decls.get(`--${ns}-${role}`)} drifted from the anchor ${values[i]} -- a deriver, emit or pilot change; re-derive deliberately and update ANCHORS`);
      });
    }
  }
  check(compared === 56, `stage-4 anchor block made ${compared} comparisons, expected 56 (7 blocks x 8 roles)`);
}

// --- contrast-audit's popup chip-ink check (F9, spec §2.3) as a pure
// function: negative controls, so a check that drops a backdrop or measures
// the wrong fill fails here and not only on a future theme. (The F1-F3 / F8b
// half, fieldSeparationRows, has its own block below.) ---
{
  // F9: a transparent chip shows the shell through, so its ink is measured on
  // the shell's rest and hover fills and on tag-hover over the hovered shell.
  const chip = { "pp-field-bg": "#e2decd", "pp-field-bg-hover": "#d6d4c5", "pp-tag-bg": "transparent", "pp-tag-hover": "#eee8d5",
    "pp-tag-chip-fg": "#1e746d", "pp-tag-chip-icon": "#54696f", "pp-tag-chip-icon-hover": "#dc322f" };
  const rows = tagChipInkRows(chip);
  check(rows.length === TAG_CHIP_INK_SPEC.length * 3 && TAG_CHIP_INK_SPEC.every(([role]) => rows.filter((r) => r.label.startsWith(`${role} vs `)).length === 3),
    `tagChipInkRows must measure every TAG_CHIP_INK_SPEC role on three backdrops (got ${JSON.stringify(rows.map((r) => r.label))})`);
  check(JSON.stringify(TAG_CHIP_INK_SPEC) === JSON.stringify([["tag-chip-fg", 4.5], ["tag-chip-icon", 3], ["tag-chip-icon-hover", 3]]),
    `TAG_CHIP_INK_SPEC changed: ${JSON.stringify(TAG_CHIP_INK_SPEC)} (chip text 4.5:1, remove-x icon 3:1 at rest and on hover)`);
  const hov = rows.find((r) => r.label === "tag-chip-fg vs tag-bg/field-bg-hover (F9)");
  check(!!hov && hov.ratio < 4.5 && Math.abs(hov.ratio - contrast(hexToRgb("#1e746d"), hexToRgb("#d6d4c5"))) < 1e-9,
    `a transparent chip's text must be measured on the hovered shell fill (solarized-light's pre-stage-4 #1e746d is 3.73:1 there) -- got ${JSON.stringify(hov)}`);
  const onTagHover = rows.find((r) => r.label === "tag-chip-icon vs tag-hover/field-bg-hover (F9)");
  check(!!onTagHover && Math.abs(onTagHover.ratio - contrast(hexToRgb("#54696f"), hexToRgb("#eee8d5"))) < 1e-9 && onTagHover.min === 3,
    `the remove-x icon must be measured on tag-hover over the hovered shell at 3:1 -- got ${JSON.stringify(onTagHover)}`);
  const opaque = tagChipInkRows({ ...chip, "pp-tag-bg": "#dce0e8", "pp-tag-chip-fg": "#116e73" });
  check(opaque.find((r) => r.label === "tag-chip-fg vs tag-bg/field-bg (F9)")?.ratio === contrast(hexToRgb("#116e73"), hexToRgb("#dce0e8")),
    "an opaque chip's text must be measured on its own tag-bg, not on the shell");
  check(tagChipInkRows({ ...chip, "pp-tag-chip-icon": undefined })[0]?.missing?.includes("tag-chip-icon"), "a missing chip ink role must come back as a missing row");
  check(tagChipInkRows({ ...chip, "pp-field-bg-hover": "transparent" })[0]?.missing?.includes("field-bg-hover"), "a non-hex shell fill must come back as a missing row, not be measured as black");
  // The two chip fills: resolveOpaqueBg reads every spelling other than
  // #rgb / #rrggbb / #rrggbbaa as transparent, i.e. as the shell itself, so
  // an rgba(), a var(), a named colour or garbage would be measured on the
  // wrong backdrop and F9 would go green on it. tag-bg may also be the
  // literal `transparent` (8/14 blocks); tag-hover is always a real fill.
  // The audit must report such a value as missing, and the composer (the
  // derivation reads the same backdrops) must throw, naming the role and the
  // value, so sync-all aborts instead of shipping a guessed ink.
  const BAD_BACKDROPS = [["tag-hover", "rgba(205,214,244,0.9)"], ["tag-hover", "var(--pp-bg2)"], ["tag-bg", "not-a-colour"],
    ["tag-hover", "transparent"], ["tag-bg", "color-mix(in srgb, #ffffff 50%, #000000)"], ["tag-bg", "white"]];
  const probeEntry = POPUP_THEME_MAP.find((e) => e.id === "modern-card");
  const probePilot = JSON.parse(readFileSync(new URL(`../docs/theme-surface/pilots/${probeEntry.pilot}.tokens.json`, import.meta.url), "utf8"));
  for (const [role, bad] of BAD_BACKDROPS) {
    const got = tagChipInkRows({ ...chip, [`pp-${role}`]: bad });
    check(got.length === 1 && got[0].missing?.includes(role),
      `tagChipInkRows must report --pp-${role}: ${bad} as missing, not measure it as the shell showing through (got ${JSON.stringify(got)})`);
    const tk = structuredClone(probePilot);
    tk.ui ??= {};
    tk.ui.popup ??= {};
    tk.ui.popup[probeEntry.mode] = { ...(tk.ui.popup[probeEntry.mode] ?? {}), [role]: bad };
    let thrown = null;
    try { composePopupThemeMap(tk, probeEntry.mode, probeEntry.useDarkMode); } catch (e) { thrown = String(e?.message ?? e); }
    check(thrown !== null && thrown.includes(role) && thrown.includes(bad),
      `composePopupThemeMap must throw naming ${role} and ${JSON.stringify(bad)} (tagChipBackdrops), got ${thrown === null ? "no throw" : JSON.stringify(thrown)}`);
  }
  // Controls: the shapes that ARE read faithfully stay measured.
  check(tagChipInkRows({ ...chip, "pp-tag-bg": "TRANSPARENT" }).every((r) => !r.missing),
    "the keyword transparent (any case) is a valid tag-bg: the shell shows through");
  const alphaHover = tagChipInkRows({ ...chip, "pp-tag-hover": "#eee8d580" });
  const alphaRow = alphaHover.find((r) => r.label === "tag-chip-fg vs tag-hover/field-bg-hover (F9)");
  check(!!alphaRow && Math.abs(alphaRow.ratio - contrast(hexToRgb("#1e746d"), resolveOpaqueBg("#eee8d580", hexToRgb("#d6d4c5")))) < 1e-9,
    `an #rrggbbaa tag-hover must be composited over the hovered shell, not refused (got ${JSON.stringify(alphaRow)})`);
}

// --- contrast-audit's field host-separation section (F1-F3 / F8b, spec
// §2.3 / §2.4) as the pure function its printer runs (fieldSeparationRows;
// auditFieldSeparation only prints and records these rows). Persistent
// counter-examples for the per-prefix behaviour: which hosts are read, one
// row per host, which class gets which rows, and the unregistered prefix. ---
{
  const labels = (rows) => rows.map((r) => r.label);
  const failing = (r) => !!r.fail || r.equal === false || (typeof r.ratio === "number" && r.ratio < r.min);
  // (a) popup's host is bg, never ROLE_ALIAS's bg2: a fill that equals bg
  // must fail F1 even though it is far from bg2, and bg2 is never read.
  const ppA = { "pp-field-bg": "#ffffff", "pp-field-border": "#ffffff", "pp-field-bg-hover": "#e8e8e8", "pp-field-border-hover": "#e8e8e8", "pp-bg": "#ffffff", "pp-bg2": "#000000" };
  const a = fieldSeparationRows("pp", ppA);
  const aF1 = a.find((r) => r.label === "field-bg vs bg");
  check(!!aF1 && aF1.ratio < aF1.min && aF1.min === FILL_SEPARATE_MIN,
    `(a) fieldSeparationRows("pp") must measure F1 against --pp-bg and fail a fill equal to it (got ${JSON.stringify(a)})`);
  check(!a.some((r) => /\bbg2\b/.test(r.label)), `(a) fieldSeparationRows("pp") must not read --pp-bg2 as a field host (got ${JSON.stringify(labels(a))})`);
  // (b) library has two hosts: one F1 and one F3 row per host, in
  // FIELD_SEPARATION_HOSTS order, after the unframed identity row.
  const libB = { "lib-field-bg": "#ececed", "lib-field-border": "#ececed", "lib-field-bg-hover": "#e0e0e2", "lib-field-border-hover": "#e0e0e2", "lib-panel": "#ffffff", "lib-bg": "#f7f7f8" };
  const b = fieldSeparationRows("lib", libB);
  check(JSON.stringify(labels(b)) === JSON.stringify(["field-border-hover == field-bg-hover", "field-bg vs panel", "field-bg vs bg", "field-bg-hover vs field-bg", "field-bg-hover vs panel", "field-bg-hover vs bg"]) && !b.some(failing),
    `(b) fieldSeparationRows("lib") must give the identity row, F1 and F3 once per host (panel, bg) and F2, all passing here (got ${JSON.stringify(b)})`);
  const libMissing = fieldSeparationRows("lib", { ...libB, "lib-bg": undefined });
  check(libMissing.length === 1 && libMissing[0].fail?.includes("--lib-bg"), `(b) a missing library host must come back as one failing row naming it (got ${JSON.stringify(libMissing)})`);
  // (c) framed and unseparated (terminal's shape): only the "fill keeps
  // still" identity and F8b per host -- no F1-F3.
  const term = { "pp-field-bg": "#111111", "pp-field-border": "#267326", "pp-field-bg-hover": "#111111", "pp-field-border-hover": "#2a9d2a", "pp-bg": "#0a0a0a" };
  const c = fieldSeparationRows("pp", term);
  check(JSON.stringify(labels(c)) === JSON.stringify(["field-bg-hover == field-bg", "field-border vs bg"]) && c[0].equal === true &&
    c[1].min === FIELD_FRAME_HOST_MIN && c[1].ratio >= FIELD_FRAME_HOST_MIN,
    `(c) an unseparated framed block must get exactly the identity row and F8b (got ${JSON.stringify(c)})`);
  const cMoved = fieldSeparationRows("pp", { ...term, "pp-field-bg-hover": "#1c1c1c" });
  check(cMoved[0]?.label === "field-bg-hover == field-bg" && cMoved[0].equal === false, `(c) an unseparated framed fill that moves on hover must fail the identity row (got ${JSON.stringify(cMoved)})`);
  // (d) unframed and unseparated is a real failure, not the framed
  // exemption: F1 runs and fails, and neither the exemption's identity row
  // nor F8b appears.
  const d = fieldSeparationRows("pp", { ...term, "pp-field-border": "#111111", "pp-field-bg-hover": "#1c1c1c", "pp-field-border-hover": "#1c1c1c" });
  const dF1 = d.find((r) => r.label === "field-bg vs bg");
  check(!!dF1 && dF1.ratio < dF1.min && !d.some((r) => r.label === "field-bg-hover == field-bg" || /^field-border vs /.test(r.label)),
    `(d) an unframed fill that does not separate from its host must fail F1 and not fall into the framed exemption (got ${JSON.stringify(d)})`);
  // (e) a prefix that declares the field family but has no
  // FIELD_SEPARATION_HOSTS entry fails; one that declares none is N/A.
  check(!Object.prototype.hasOwnProperty.call(FIELD_SEPARATION_HOSTS, "zz"), "the (e) fixture prefix zz must stay unregistered");
  const e = fieldSeparationRows("zz", { "zz-field-bg": "#ffffff", "zz-bg": "#ffffff" });
  check(e.length === 1 && failing(e[0]) && /FIELD_SEPARATION_HOSTS/.test(e[0].fail ?? "") && e[0].fail.includes("--zz-field-bg"),
    `(e) a prefix that declares field roles without a FIELD_SEPARATION_HOSTS entry must fail, naming the roles (got ${JSON.stringify(e)})`);
  check(fieldSeparationRows("zz", { "zz-bg": "#ffffff" }).length === 0, "(e) a prefix with no hosts entry and no field role is not applicable (no rows)");
}

// --- The default :root literals (options-chrome.mjs DEFAULT_LIGHT) are the
// deriver's output over the folded shipped :root blocks, not hand picks. ---
{
  const css = readFileSync(new URL("../options.css", import.meta.url), "utf8");
  const dict = {};
  for (const rule of parseStyleRules(css)) {
    if (rule.context.length !== 0 || !rule.selectors.includes(":root")) continue;
    for (const d of parseDeclarations(rule.body)) {
      if (d.property.startsWith("--opt-")) dict[d.property.slice(6)] = d.value;
    }
  }
  const want = deriveFieldRoles(dict);
  for (const role of FIELD_ROLES) {
    check(dict[role] === want[role],
      `default :root --opt-${role}=${dict[role]} is not deriveFieldRoles(folded :root)=${want[role]} -- DEFAULT_LIGHT drifted from its hand :root inputs (fg / fg-hint / pf-bg / focus-bd / accent), or FRAMED_HOVER_FG_MIX / the deriver changed -- re-run sync-all and update DEFAULT_LIGHT and ANCHORS`);
  }
  check(dict["field-chevron"] === fieldChevronUri(want["field-placeholder"]),
    `default :root --opt-field-chevron is not fieldChevronUri(${want["field-placeholder"]}) -- DEFAULT_LIGHT's field-chevron drifted from its field-placeholder`);
}

// --- Anchors: 6 blocks x 8 roles read back from the SHIPPED generated region
// (not from the deriver), +-1 per channel -- a drift anywhere between
// deriveFieldRoles and options.css (wiring, emit, a hand edit) fails here.
// The fill / border columns are the research values the user approved (the
// B+ comparison page https://claude.ai/artifact/EBpjZuxTmXQLjcvzqskvsX); the
// others are the derivation, pinned so it cannot move silently. Stage 4
// (spec 2026-09-30 §2.2): the two field-edge columns are gone with the
// roles; terminal's and rose-pine's hover frames are mix(frame, fg,
// FRAMED_HOVER_FG_MIX) (#1b551b -> #228222, #474459 -> #706d83; rose-pine
// joins the table to pin it); nord-night, a framed but separated block,
// keeps its fillSeparate hover frame #535d70. Every block's field-chevron is
// checked below against its own field-placeholder. ---
{
  const css = readFileSync(new URL("../options.css", import.meta.url), "utf8");
  const optSurface = SURFACES.find((s) => s.name === "options");
  const start = optSurface ? css.indexOf(optSurface.start) : -1;
  const end = optSurface && start !== -1 ? css.indexOf(optSurface.end, start + optSurface.start.length) : -1;
  check(start !== -1 && end > start, "options.css: missing @generated:ui-themes markers");
  const region = start !== -1 && end > start ? css.slice(start + optSurface.start.length, end) : "";
  const topRules = parseStyleRules(region).filter((r) => r.context.length === 0 && r.selectors.length === 1);
  const themedAndRootRules = topRules.filter((r) => /^(?:html\[data-theme="[^"]+"\]|:root)$/.test(r.selectors[0]));
  check(themedAndRootRules.length === POPUP_THEME_MAP.length + 1,
    `options.css: expected ${POPUP_THEME_MAP.length + 1} non-duplicate theme/:root blocks, found ${themedAndRootRules.length}`);
  const declsBySelector = new Map(topRules.map((r) => [
    r.selectors[0],
    new Map(parseDeclarations(r.body).map((d) => [d.property, d.value])),
  ]));
  const near = (a, b) => isHex(a) && hexToRgb(a).every((c, i) => Math.abs(c - hexToRgb(b)[i]) <= 1);
  const ANCHORS = {
    ":root": ["#eaeaea", "#eaeaea", "#dfdfdf", "#dfdfdf", "#eaeaea", "#5d88c2", "#616161", "#333333"],
    'html[data-theme="terminal"]': ["#111111", "#1a4d1a", "#111111", "#228222", "#111111", "#33ff33", "#21b621", "#33ff33"],
    'html[data-theme="paper-ink"]': ["#e6e5e3", "#e6e5e3", "#dbdad8", "#dbdad8", "#e6e5e3", "#1a3a5c", "#5c5c5c", "#2c2c2c"],
    'html[data-theme="nord-night"]': ["#434c5e", "#4c566a", "#4a5364", "#535d70", "#434c5e", "#75a0b0", "#c0c6d2", "#e5e9f0"],
    'html[data-theme="gruvbox-dark"]': ["#302f2e", "#302f2e", "#292828", "#292828", "#302f2e", "#7e9e92", "#aca093", "#ebdbb2"],
    'html[data-theme="rose-pine"]': ["#26233a", "#403d52", "#26233a", "#706d83", "#26233a", "#7d6c99", "#8e8ba3", "#e0def4"],
  };
  let compared = 0;
  for (const [selector, values] of Object.entries(ANCHORS)) {
    const decls = declsBySelector.get(selector);
    check(!!decls, `anchor block ${selector} not found in options.css @generated:ui-themes`);
    FIELD_ROLES.forEach((role, i) => {
      const got = decls?.get(`--opt-${role}`);
      compared++;
      check(near(got, values[i]), `${selector} --opt-${role}=${got} drifted from the anchor ${values[i]} (+-1/channel) -- a wiring/emit/hand-edit drift, or FRAMED_HOVER_FG_MIX / the deriver changed -- re-run sync-all and update DEFAULT_LIGHT and ANCHORS`);
    });
  }
  check(compared === 48, `field anchor block made ${compared} comparisons, expected 48 (6 blocks x 8 roles)`);
  // field-chevron, every shipped block: its stroke is that block's own
  // field-placeholder (spec §2.2), in the ";"-free data-URI form.
  let chevrons = 0;
  for (const [sel, decls] of declsBySelector) {
    if (!/^(?:html\[data-theme="[^"]+"\]|:root)$/.test(sel)) continue;
    const placeholder = decls.get("--opt-field-placeholder");
    const chevron = decls.get("--opt-field-chevron");
    chevrons++;
    check(isHex(placeholder) && chevron === fieldChevronUri(placeholder),
      `${sel} --opt-field-chevron ${chevron} is not fieldChevronUri(its --opt-field-placeholder ${placeholder})`);
  }
  check(chevrons === POPUP_THEME_MAP.length + 1, `field-chevron check visited ${chevrons} options blocks, expected one per interface theme and :root`);
}

// --- Highlighter marks (spec docs/superpowers/specs/2026-10-03-library-
// redesign-design.md §5.4 / §6.4): deriveNoteMarks' contract -- start at the
// target alpha rounded to /255, step down 1/255 until fg clears 4.5:1 on the
// hex-rounded composite over bg, throw under the floor -- plus the two faces
// the spec states in numbers: the default light :root (no hue capped) and the
// default dark preset flexoki-dark (yellow capped to 0x69 = 41%). The floor is
// the 10-03 D1 ruling (0.14; spec said 0.25, which leaves solarized-dark with
// no answer). The per-theme CATEGORY block lives further down (T8b) and never
// calls deriveNoteMarks. ---
{
  const throws = (fn) => { try { fn(); return false; } catch { return true; } };
  const LIGHT_HUES = ["#facc15", "#4ade80", "#60a5fa", "#f87171", "#c084fc"].map((h) => hexToRgbLoose(h));
  const DARK_HUES = ["#D9A441", "#5E9C69", "#5689B6", "#B86F8C", "#8B72AF"].map((h) => hexToRgbLoose(h));
  const DARK_TARGETS = [0, 0, 0, 0, 0].map(() => NOTE_MARK_ALPHA_DARK);
  check(JSON.stringify(NOTE_MARK_ALPHA_LIGHT) === "[0.45,0.4,0.4,0.4,0.4]" && Object.isFrozen(NOTE_MARK_ALPHA_LIGHT) &&
    NOTE_MARK_ALPHA_DARK === 0.45 && NOTE_MARK_ALPHA_FLOOR === 0.14,
    `highlighter constants drifted from spec §6.4 / ruling D1: ${JSON.stringify([NOTE_MARK_ALPHA_LIGHT, NOTE_MARK_ALPHA_DARK, NOTE_MARK_ALPHA_FLOOR])}`);
  const light = deriveNoteMarks(hexToRgbLoose("#f7f7f8"), hexToRgbLoose("#1a1a2e"), LIGHT_HUES, NOTE_MARK_ALPHA_LIGHT);
  check(JSON.stringify(light) === JSON.stringify(["#facc1573", "#4ade8066", "#60a5fa66", "#f8717166", "#c084fc66"]),
    `deriveNoteMarks over the default light :root (bg #f7f7f8, fg #1a1a2e) must keep every target (45 / 40 / 40 / 40 / 40 %); got ${light.join(" ")}`);
  const dark = deriveNoteMarks(hexToRgbLoose("#1c1b1a"), hexToRgbLoose("#cecdc3"), DARK_HUES, DARK_TARGETS);
  check(JSON.stringify(dark) === JSON.stringify(["#d9a44169", "#5e9c6973", "#5689b673", "#b86f8c73", "#8b72af73"]),
    `deriveNoteMarks over flexoki-dark (bg #1c1b1a, fg #cecdc3) must cap yellow to 0x69 (45% gives 4.15:1) and keep the other four at 0x73; got ${dark.join(" ")}`);
  // The floor case must throw THE floor error, not just any error: a TypeError
  // / RangeError here would mean the input guards fired first and the stepping
  // loop never ran, so "it threw" would prove nothing about the floor.
  const floorError = (() => {
    try { deriveNoteMarks([0, 0, 0], [0x77, 0x77, 0x77], [0, 0, 0, 0, 0].map(() => [255, 255, 255]), DARK_TARGETS); return null; } catch (e) { return e; }
  })();
  const floorAlpha = Math.ceil(NOTE_MARK_ALPHA_FLOOR * 255);
  check(floorError instanceof Error && !(floorError instanceof TypeError) && !(floorError instanceof RangeError) &&
    String(floorError.message).includes(`down to ${floorAlpha}/255`),
    `deriveNoteMarks must throw the floor error (plain Error naming "down to ${floorAlpha}/255") when even the floor alpha drops fg under 4.5:1 -- never fall back to some fixed alpha; got ${floorError ? `${floorError.name}: ${floorError.message}` : "no throw"}`);
  check(throws(() => deriveNoteMarks([0, 0, 0], [255, 255, 255], LIGHT_HUES.slice(0, 4), NOTE_MARK_ALPHA_LIGHT)) &&
    throws(() => deriveNoteMarks([0, 0, 0], [255, 255, 255], LIGHT_HUES, [0.45, 0.4, 0.4, 0.4])) &&
    throws(() => deriveNoteMarks("#000000", [255, 255, 255], LIGHT_HUES, NOTE_MARK_ALPHA_LIGHT)) &&
    throws(() => deriveNoteMarks([0, 0, 0], [255, 255, 255], LIGHT_HUES, [0.1, 0.4, 0.4, 0.4, 0.4])) &&
    throws(() => deriveNoteMarks([0, 0, 0], [255, 255, 255], LIGHT_HUES, [1.2, 0.4, 0.4, 0.4, 0.4])),
    "deriveNoteMarks must reject anything but five hues, five targets in [floor, 1] and [r, g, b] colours");
}

// --- Highlighter marks, CATEGORY assertions over the shipped pipeline (spec
// §6.4 / §9.3): every library block -- the 14 composed theme maps plus the
// folded default :root (hand :root + the generated DEFAULT_LIGHT block) --
// carries five #rrggbbaa marks; each mark's hue is its mode's hue, its alpha
// never exceeds the target nor drops under the floor, fg clears 4.5:1 on the
// mark composited over bg, and the alpha is MAXIMAL (one more 1/255 already
// fails, unless it sits at the target). Computed independently: deriveNoteMarks
// is never called here. Anchors pin the spec's numbers and the D1 ruling. ---
{
  const ROLES = [1, 2, 3, 4, 5].map((n) => `note-mark-c${n}`);
  check(ROLES.every((r) => UI_DERIVED_OUTPUT_ROLES.library.includes(r)),
    `UI_DERIVED_OUTPUT_ROLES.library lacks a highlighter role (${ROLES.filter((r) => !UI_DERIVED_OUTPUT_ROLES.library.includes(r)).join(", ")}) -- validate-contracts would let a pilot override it`);
  const HUES = {
    light: ["#facc15", "#4ade80", "#60a5fa", "#f87171", "#c084fc"],
    dark: ["#d9a441", "#5e9c69", "#5689b6", "#b86f8c", "#8b72af"],
  };
  const TARGET = {
    light: NOTE_MARK_ALPHA_LIGHT.map((t) => Math.round(t * 255)),
    dark: [0, 0, 0, 0, 0].map(() => Math.round(NOTE_MARK_ALPHA_DARK * 255)),
  };
  const FLOOR = Math.ceil(NOTE_MARK_ALPHA_FLOOR * 255);
  const parts = (v) => {
    const m = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(String(v ?? "").trim());
    return m ? { hue: "#" + m[1].toLowerCase(), a: parseInt(m[2], 16) } : null;
  };
  const over = (hue, a, bg) => {
    const h = hexToRgb(hue), b = hexToRgb(bg);
    return rgbToHex(h.map((c, k) => Math.round((a / 255) * c + (1 - a / 255) * b[k])));
  };
  const pilots = new Map();
  const pilot = (slug) => {
    if (!pilots.has(slug)) pilots.set(slug, JSON.parse(readFileSync(new URL(`../docs/theme-surface/pilots/${slug}.tokens.json`, import.meta.url), "utf8")));
    return pilots.get(slug);
  };
  const blocks = POPUP_THEME_MAP.map((e) => [e.id, e.mode, composeLibraryThemeMap(pilot(e.pilot), e.mode, e.useDarkMode).map]);
  const root = {};
  for (const rule of parseStyleRules(readFileSync(new URL("../library.css", import.meta.url), "utf8"))) {
    if (rule.context.length !== 0 || !rule.selectors.includes(":root")) continue;
    for (const d of parseDeclarations(rule.body)) if (d.property.startsWith("--lib-")) root[d.property.slice(6)] = d.value;
  }
  blocks.push([":root", "light", root]);
  let measured = 0;
  for (const [id, mode, m] of blocks) {
    const label = `library ${id}`;
    if (!isHex(m.bg ?? "") || !isHex(m.fg ?? "")) { check(false, `${label}: bg / fg missing or not #rgb / #rrggbb`); continue; }
    ROLES.forEach((role, i) => {
      const p = parts(m[role]);
      if (!p) { check(false, `${label}: --lib-${role} ${m[role]} is not #rrggbbaa`); return; }
      measured++;
      check(p.hue === HUES[mode][i], `${label}: --lib-${role} hue ${p.hue} is not the ${mode} hue ${HUES[mode][i]}`);
      check(p.a <= TARGET[mode][i] && p.a >= FLOOR, `${label}: --lib-${role} alpha ${p.a}/255 is outside [${FLOOR}, ${TARGET[mode][i]}]`);
      const r = ratio(m.fg, over(p.hue, p.a, m.bg));
      check(r >= 4.5, `${label}: fg ${m.fg} on --lib-${role} over bg ${m.bg} = ${r.toFixed(2)}:1, need 4.5`);
      if (p.a < TARGET[mode][i]) {
        const next = ratio(m.fg, over(p.hue, p.a + 1, m.bg));
        check(next < 4.5, `${label}: --lib-${role} alpha ${p.a}/255 is not maximal -- ${p.a + 1}/255 still gives ${next.toFixed(2)}:1`);
      }
    });
  }
  check(measured === (POPUP_THEME_MAP.length + 1) * 5, `highlighter category block measured ${measured} marks, expected ${(POPUP_THEME_MAP.length + 1) * 5} (15 blocks x 5)`);
  const byId = Object.fromEntries(blocks.map(([id, , m]) => [id, m]));
  const ANCHORS = {
    ":root": ["#facc1573", "#4ade8066", "#60a5fa66", "#f8717166", "#c084fc66"],
    "flexoki-dark": ["#d9a44169", "#5e9c6973", "#5689b673", "#b86f8c73", "#8b72af73"],
    "solarized-light": ["#facc1573", "#4ade8066", "#60a5fa4d", "#f8717144", "#c084fc4a"],
    "solarized-dark": ["#d9a44125", "#5e9c692c", "#5689b62f", "#b86f8c36", "#8b72af37"],
  };
  for (const [id, want] of Object.entries(ANCHORS)) {
    const got = ROLES.map((r) => String(byId[id]?.[r] ?? "").trim().toLowerCase());
    check(JSON.stringify(got) === JSON.stringify(want), `${id} highlighter marks drifted from the spec / D1 anchors: ${got.join(" ")} (want ${want.join(" ")})`);
  }
}

// --- Options text-link ink (2026-10-15 options critique). Category check over
// the 14 composed options maps + the folded shipped default :root: --opt-link
// clears 4.5:1 on every host a text link sits on, is the accent itself when
// the accent already clears them all (no gratuitous recolour), and keeps the
// accent's hue when it has to move. The default face is pinned to a golden
// hex computed out of band so a drifted default accent goes red here. ---
{
  check(UI_DERIVED_OUTPUT_ROLES.options.includes("link"),
    "UI_DERIVED_OUTPUT_ROLES.options lacks link -- validate-contracts would let a pilot override a derived role");
  check(JSON.stringify(LINK_HOST_ROLES) === JSON.stringify(["panel", "bg", "pf-bg"]),
    `options link hosts drifted: ${LINK_HOST_ROLES.join(", ")} -- contrast-audit's three link rows audit panel / bg / pf-bg`);
  const pilotsL = new Map();
  const pilotL = (slug) => {
    if (!pilotsL.has(slug)) pilotsL.set(slug, JSON.parse(readFileSync(new URL(`../docs/theme-surface/pilots/${slug}.tokens.json`, import.meta.url), "utf8")));
    return pilotsL.get(slug);
  };
  const blocksL = POPUP_THEME_MAP.map((e) => [e.id, composeOptionsThemeMap(pilotL(e.pilot), e.mode, e.useDarkMode).map]);
  const rootL = {};
  for (const rule of parseStyleRules(readFileSync(new URL("../options.css", import.meta.url), "utf8"))) {
    if (rule.context.length !== 0 || !rule.selectors.includes(":root")) continue;
    for (const d of parseDeclarations(rule.body)) if (d.property.startsWith("--opt-")) rootL[d.property.slice(6)] = d.value.trim();
  }
  blocksL.push([":root", rootL]);
  check(String(rootL.link).toLowerCase() === "#3f6dac",
    `default :root --opt-link drifted from the golden #3f6dac (fgToAAMulti(#4477bb, [#ffffff, #f5f5f0, #f9f9f6])): ${rootL.link}`);
  for (const [id, m] of blocksL) {
    const roles = ["accent", "link", ...LINK_HOST_ROLES];
    const bad = roles.filter((r) => !isHex(String(m[r] ?? "")));
    if (bad.length) { check(false, `options ${id}: link roles missing or not hex: ${bad.join(", ")}`); continue; }
    const worst = Math.min(...LINK_HOST_ROLES.map((r) => ratio(m.link, m[r])));
    check(worst >= 4.5, `options ${id}: --opt-link ${m.link} is only ${worst.toFixed(2)}:1 on its worst host`);
    const accentClears = LINK_HOST_ROLES.every((r) => ratio(m.accent, m[r]) >= 4.5);
    if (accentClears) check(m.link.toLowerCase() === m.accent.toLowerCase(), `options ${id}: accent ${m.accent} already clears every host, link must equal it (got ${m.link})`);
    else {
      const [ha] = rgbToHsl(hexToRgbLoose(m.accent)), [hl] = rgbToHsl(hexToRgbLoose(m.link));
      const dh = Math.min(Math.abs(ha - hl), 360 - Math.abs(ha - hl)); // rgbToHsl hue is in degrees
      check(dh < 3, `options ${id}: link ${m.link} drifted off the accent hue ${m.accent} (${dh.toFixed(2)} deg)`);
    }
  }
}

if (failures.length) {
  console.error(failures.map((message) => `FAIL ${message}`).join("\n"));
  process.exit(1);
}

console.log("theme UI derivation tests ok");
