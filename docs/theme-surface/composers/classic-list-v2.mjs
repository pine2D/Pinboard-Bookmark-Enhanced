// Composer: classic-list-v2
// Rewritten after Sprint 2 pilot (pilots/FINDINGS.md) exposed 6.8% selector
// coverage. v2 emits the canonical bare + scoped selectors found in >=10/13
// shipped themes (see pilots/theme-census.json).
//
// Selector scoping strategy (three worlds):
//   1. `body#pinboard ...` — typed text defaults for logged-in app pages
//   2. `body:not(#pinboard) ...` — popup / save-bookmark / edit frame
//   3. bare (`.bookmark`, `a.tag`, `input[type=submit]` ...) — app-wide
//
// This composer is stateless — `compose(tokens) -> css string`.
// Call contract: tokens MUST validate against tokens.schema.json v1 + palette
// extensions below (success, muted-soft, private-accent, url-link-*).

import { baseLayer } from "./_base.mjs";
import { patternsLayer } from "./_patterns.mjs";
import { v } from "./_util.mjs";

export function compose(tokens) {
  return baseLayer(tokens) + emit(tokens) + patternsLayer(tokens);
}

// Derive light/dark from a theme's bg luminance so native form controls (checkbox/radio/select/
// scrollbar) render in the matching scheme. Independent of meta.mode, so Flexoki's dark-mode
// re-compose (merged palette.bg = #1C1B1A) yields "dark" automatically — no pilot edits.
function schemeFor(tokens) {
  const bg = (tokens.palette?.bg || "").trim();
  const m = bg.match(/^#?([0-9a-fA-F]{6})$/) || bg.match(/^#?([0-9a-fA-F]{3})$/);
  if (m) {
    let h = m[1];
    if (h.length === 3) h = h.split("").map(c => c + c).join("");
    const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return lum < 0.5 ? "dark" : "light";
  }
  return tokens.meta?.mode === "dark" ? "dark" : "light";
}

function emit(tokens) {
  const maxWidth = tokens.layout?.["max-width"];
  const bookmarkStyle = tokens.layout?.["bookmark-style"] || "flat"; // "flat" | "card"
  // Private-bookmark treatment moved to patterns.private-badge (emitted by _patterns.mjs).
  // Composer now only provides the tint-bg default; patterns overrides it if set.
  const sizeBase = tokens.typo?.["size-base"] || "13px";
  const sizeSm = tokens.typo?.["size-sm"] || sizeBase;
  const sizeXs = tokens.typo?.["size-xs"] || sizeSm;
  const sizeLg = tokens.typo?.["size-lg"] || sizeBase;
  // The widget preview's inline colors are the product being configured.
  // :where keeps the exclusion specificity-neutral for existing intent rules.
  const anchor = 'a:not(:where(#content:has(form[action="/widgets/tag_cloud"]) #right_column > div a))';
  // Optional sidebar roles follow the tag-navigation rules below so both
  // ordinary links and navigation text use the same state colors. Keep them
  // scoped to #right_bar / #search_right_bar; .tag retains its frequency/color treatment. The
  // explicit header path also beats legacy header overrides inside the sidebar.
  const sidebarLinks = [
    tokens.palette?.["sidebar-link-fg"] && `\n#right_bar a:not(.tag), #right_bar #tag_cloud_header a:not(.tag), #search_right_bar a:not(.tag) { color: ${v("sidebar-link-fg")} !important; }`,
    tokens.palette?.["sidebar-link-hover"] && `\n#right_bar a:not(.tag):hover, #right_bar #tag_cloud_header a:not(.tag):hover, #search_right_bar a:not(.tag):hover { color: ${v("sidebar-link-hover")} !important; }`,
  ].filter(Boolean).join("");

  return `
/* === composer: classic-list-v2 — canonical surface inventory === */

/* ---- App shell typography (body#pinboard) ---- */
body#pinboard {
  background: ${v("bg")} !important;
  color: ${v("fg")} !important;
  font-family: ${v("font-family")} !important;
  font-size: ${sizeBase} !important;
  line-height: ${v("line-height")} !important;
}
body#pinboard table, body#pinboard td, body#pinboard th,
body#pinboard p, body#pinboard b, body#pinboard strong,
body#pinboard label, body#pinboard span, body#pinboard li:not(.pin-ac li),
body#pinboard dd, body#pinboard dt { color: inherit !important; }

/* ---- Popup / iframe frame (body:not(#pinboard)) ---- */
body:not(#pinboard) {
  background: ${v("bg")} !important;
  color: ${v("fg")} !important;
  font-family: ${v("font-family")} !important;
}
body:not(#pinboard) table, body:not(#pinboard) td,
body:not(#pinboard) p, body:not(#pinboard) label,
body:not(#pinboard) span { color: inherit !important; }
body:not(#pinboard) #popup_header { background: transparent !important; color: ${v("fg")} !important; }

/* Native form controls (checkbox/radio/select/scrollbar) follow color-scheme (an INHERITED property),
   so set it on bare body to reach both body#pinboard and the body:not(#pinboard) save/add frame.
   body-level (not :root) keeps Flexoki's dark mode working: its dark re-compose prefixes to
   "html.pbp-dark body { color-scheme: dark }". Pairs with the existing input accent-color. */
body { color-scheme: ${schemeFor(tokens)} !important; }

/* ---- Global anchor rest-colour fallback: emitted FIRST, not last ----
   a:link is (0,1,1) — exactly the specificity of every a.CLASS / .CLASS a intent
   rule further down — so while this lived at the tail it won the source-order tie
   against ALL of them and repainted a.tag, a.url_link, a.delete, a.destroy,
   a.unread, a.help, .edit_links a, .rss_linkbox a, .colophon a and .settings_tab a
   with accent. (.bookmark a.when / .bookmark a.cached at (0,2,1) were written to
   escape exactly this.) Emitting it first lets every later intent rule win its own
   tie, with no specificity change — so the pilot overrides appended last still beat
   the composer, which is what keeps a.url_display on each pilot own shipped colour.
   Keep a:link at (0,1,1); only the preview exclusion belongs in :where(). */
${anchor} { color: ${v("anchor-fg")} !important; }
${anchor}:link { color: ${v("accent")} !important; }

/* ---- Banner & navigation ---- */
#banner { background: ${v("bg-surface")} !important; border-color: ${v("border")} !important; ${maxWidth && maxWidth !== "none" ? `max-width: ${maxWidth} !important; box-sizing: border-box !important;` : ""} }
#banner a, #top_menu a, .banner_username { color: ${v("accent")} !important; }
#banner a:hover, #top_menu a:hover { color: ${v("link-hover")} !important; }
#pinboard_name a { color: ${v("accent")} !important; font-weight: ${v("weight-heading")} !important; }
#sub_banner { background: ${v("bg-surface")} !important; border-color: ${v("border")} !important; }
#sub_banner a { color: ${v("muted")} !important; }
#sub_banner a:hover, #sub_banner a.selected { color: ${v("accent")} !important; }
#sub_banner a.selected, #sub_banner a.selected:hover { background: ${v("btn-bg")} !important; color: ${v("btn-fg")} !important; }

/* ---- User navbar: hosts [.small_username] [.bookmark_count_box] [#bmarks_page_nav] on a single row.
   Pinboard's vanilla layout uses float:left on the first two siblings + a block-level #bmarks_page_nav
   that lets inline content wrap around them. Switching #bmarks_page_nav to display:flex would create a
   BFC and clear those floats, dropping the filter row to a 2nd line. Solution: turn the OUTER .user_navbar
   into a flex container so all three siblings stay on one row, then nest a flex inside #bmarks_page_nav
   to pin the RSS chip right via margin-left:auto. ---- */
/* padding-left: 8px aligns .small_username with a.next_prev (Pinboard's pagination row underneath uses
   8px gutter from #main_column's left edge); padding-right: 0 keeps RSS chip flush with #main_column's
   right edge via the inner flex margin-left:auto. */
.user_navbar { display: flex !important; flex-wrap: nowrap !important; align-items: baseline !important; padding: 0 0 0 8px !important; box-sizing: border-box !important; }
.user_navbar > .small_username, .user_navbar > .bookmark_count_box { float: none !important; flex-shrink: 0 !important; }

/* ---- Bookmarks page nav (#bmarks_page_nav: all/private/public/unread/untagged/starred/...) ---- */
/* Inner flex container: filters flow inline, .rss_linkbox pinned right via margin-left:auto.
   Only the selected filter gets a pill with negative margin to neutralize its padding (zero inline drift).
   flex:1 + min-width:0 lets nav shrink to fit available space after the leftward siblings. */
#bmarks_page_nav { color: ${v("muted")} !important; flex: 1 !important; min-width: 0 !important; display: flex !important; flex-wrap: wrap !important; align-items: center !important; gap: 0 0.3em !important; box-sizing: border-box !important; }
#bmarks_page_nav .rss_linkbox { margin: 0 0 0 auto !important; padding-left: 12px !important; float: none !important; position: static !important; }
#bmarks_page_nav a.filter { color: ${v("muted")} !important; transition: color 0.15s ease !important; }
#bmarks_page_nav a.filter:hover { color: ${v("link-hover")} !important; }
/* In flex layout, no need for negative margin compensation — pills lay out as discrete flex items
   without affecting siblings. Negative margin would pull the adjacent " ‧ " text node under the pill bg. */
#bmarks_page_nav a.filter.selected { background: ${v("accent")} !important; color: ${v("on-accent")} !important; padding: 1px 5px !important; border-radius: ${v("radius-sm")} !important; font-weight: ${v("weight-heading")} !important; }
#bmarks_page_nav a.filter.selected:hover { background: ${v("link-hover")} !important; color: ${v("on-link-hover")} !important; }
/* RSS = feed export (semantically distinct from view-switch filters above): outlined chip in accent color. */
#bmarks_page_nav a.rss_link { color: ${v("accent")} !important; background: transparent !important; border: ${v("border-width")} ${v("border-style")} ${v("accent")} !important; padding: 0 6px !important; border-radius: ${v("radius-sm")} !important; font-size: ${sizeXs} !important; font-weight: ${v("weight-heading")} !important; text-transform: uppercase !important; letter-spacing: 0.5px !important; transition: background 0.15s ease, color 0.15s ease !important; }
#bmarks_page_nav a.rss_link:hover { color: ${v("on-accent")} !important; background: ${v("accent")} !important; }

/* ---- Search (banner + main) ---- */
#searchbox { margin-bottom: 12px !important; }
a.bundle { color: ${v("accent")} !important; }
a.bundle:hover { color: ${v("link-hover")} !important; }
#search_query_field { width: 100% !important; }
#search_query_field, #banner_searchbox input[type="text"] {
  background: ${v("input-bg")} !important;
  color: ${v("fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  box-sizing: border-box !important;
}
#search_query_field:focus, #banner_searchbox input[type="text"]:focus { border-color: ${v("accent")} !important; outline: none !important; }
.search_button input[type="submit"] {
  background: ${v("btn-bg")} !important;
  color: ${v("btn-fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("btn-bg")} !important;
  cursor: pointer !important;
}
.search_button input[type="submit"]:hover { background: ${v("btn-bg-hover")} !important; }

/* ---- Bookmark list ---- */${tokens.patterns?.["window-chrome"] === "platinum" ? "" : `
/* Native bookmark pages fix the main column at 700px. Keep the count
   together while allowing long titles and descriptions to wrap. */
@media (max-width: 760px) {
  #main_column:has(.bookmark) { max-width: 100% !important; }
  .bookmark .display { overflow-wrap: anywhere !important; }
  .bookmark a.url_link { white-space: nowrap !important; }
}`}
.bookmark {
  ${bookmarkStyle === "card"
    ? `background: ${v("bg-surface")} !important; border: ${v("border-width")} ${v("border-style")} ${v("border")} !important; border-radius: ${v("radius-md")} !important; padding: 12px 16px !important; margin-bottom: 6px !important;`
    : `background: transparent !important;`}
  display: flex !important;
  align-items: flex-start !important;
}
.bookmark { transition: box-shadow 0.2s ease !important; }
.bookmark .display { float: none !important; flex: 1 !important; width: auto !important; min-width: 0 !important; color: ${v("muted-soft")} !important; }
.star, .selected_star { margin-left: 0 !important; margin-right: 6px !important; float: none !important; flex-shrink: 0 !important; position: relative !important; top: -3px !important; }
.star { color: ${v("star-fg")} !important; }
.star:hover { color: ${v("accent")} !important; }
.selected_star { color: ${v("private-accent")} !important; }

a.bookmark_title { color: ${v("accent")} !important; font-size: ${sizeLg} !important; text-decoration: none !important; font-weight: ${v("weight-heading")} !important; }
a.bookmark_title:hover { color: ${v("link-hover")} !important; text-decoration: underline !important; }
a.url_display, a.when, a.cached { color: ${v("muted-soft")} !important; font-size: ${sizeXs} !important; }
/* Metadata strip (timestamp / cached): the muted intent above was eaten from
   day one by the trailing "Global anchor fallbacks" (same (0,1,1) specificity,
   later in source). These (0,2,1) rules win over every bare-anchor rule
   including :hover/:visited. Hover keeps the AA metadata color (link-hover
   fails 4.5:1 on six theme surfaces) and signals with an underline instead.
   url_display is NOT migrated: its per-pilot override colors are shipped
   visual identity. */
.bookmark a.when,
.bookmark a.cached { color: ${v("metadata-fg")} !important; font-size: ${sizeXs} !important; }
.bookmark a.when:hover,
.bookmark a.cached:hover { text-decoration: underline !important; }
a.url_link {
  color: ${v("url-link-fg")} !important;
  background: ${v("url-link-bg")} !important;
  padding: 1px 6px !important;
  border-radius: ${v("radius-lg")} !important;
  font-size: ${sizeXs} !important;
}
.bookmark .description { color: ${v("fg")} !important; opacity: 1 !important; line-height: ${v("line-height")} !important; }
.description blockquote { color: ${v("muted")} !important; border-left: 3px solid ${v("accent-alpha")} !important; padding-left: 10px !important; margin: 4px 0 !important; }

a.tag {
  color: ${v("tag-fg")} !important;
  background: transparent !important;
  padding: 0 4px !important;
  border-radius: 3px !important;
  text-decoration: none !important;
}
/* font-size scoped to per-bookmark tags so the sidebar #tag_cloud keeps Pinboard's
   inline frequency-based sizing (a bare a.tag font-size flattens the cloud). */
.bookmark a.tag { font-size: ${sizeXs} !important; }
/* :hover and .selected: owned by tag-style pattern in _patterns.mjs */
a.sort_order_selected { background: ${v("tag-bg")} !important; color: ${v("accent")} !important; }

/* Unread titles differ by weight only; no colour here on purpose (a:link tie, see git log). */
a.unread { font-weight: bold !important; }
.edit_links a, a.copy_link { color: ${v("muted-soft")} !important; }
.edit_links a:hover { color: ${v("fg")} !important; }
a.copy_link { color: ${v("accent")} !important; }
a.delete, a.destroy { color: ${v("destroy")} !important; }

/* ---- Private bookmarks ---- */
.bookmark.private,
.bookmark.private[style*="background"] { background: ${v("private-bg")} !important; box-shadow: inset 3px 0 0 ${v("private-accent")} !important; border-top-color: transparent !important; border-right-color: transparent !important; border-left-color: transparent !important; }

/* ---- Right bar (#right_bar & /search/ #search_right_bar) ---- */
#right_bar, #search_right_bar {
  background: ${v("bg-surface")} !important;
  color: ${v("fg")} !important;
  padding: ${v("space-right-bar-gap")} !important;
  box-sizing: border-box !important;
  overflow: hidden !important;
  word-wrap: break-word !important;
}
/* On /popular/, /network/popular/ etc. Pinboard nests #right_bar INSIDE #main_column
   (vs sibling-of-#main_column under #content on normal pages), so it gets trapped in
   the 700px column and wraps below #bookmarks. #main_column is position:relative, so
   absolutely position the mis-nested one into the right gutter — reproducing the native
   x:938/320px sidebar. Child combinator scopes this to ONLY the broken nesting; pages
   where #right_bar is a child of #content are untouched. */
#main_column > #right_bar {
  position: absolute !important;
  top: 0 !important;
  left: 710px !important;
  width: 320px !important;
  margin-left: 0 !important;
  box-sizing: border-box !important;
}
@media (max-width: 1060px) {
  #main_column > #right_bar {
    position: static !important;
    width: 100% !important;
    margin-top: 16px !important;
  }
}
#right_bar h3, #right_bar h4, #right_bar b,
#search_right_bar h3, #search_right_bar h4, #search_right_bar b { color: ${v("muted")} !important; }
#right_bar a:not(.tag), #search_right_bar a:not(.tag) { color: ${v("accent")} !important; }
#right_bar a:not(.tag):hover, #search_right_bar a:not(.tag):hover { color: ${v("link-hover")} !important; }
#right_bar table tr[onmouseover], #search_right_bar table tr[onmouseover] { background: transparent !important; }
#right_bar table tr[onmouseover]:hover, #search_right_bar table tr[onmouseover]:hover { background: ${v("row-hover")} !important; }
#right_bar table td a.delete, #search_right_bar table td a.delete { color: ${v("muted-soft")} !important; font-size: ${sizeXs} !important; opacity: 1 !important; transition: color 0.15s ease !important; }
#right_bar table tr:hover td a.delete, #search_right_bar table tr:hover td a.delete { color: ${v("table-destroy-hover")} !important; opacity: 1 !important; }
#right_bar input#key, #search_right_bar input#key {
  background: ${v("input-bg")} !important;
  color: ${v("fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  border-radius: ${v("radius-sm")} !important;
  padding: 4px 8px !important;
  box-sizing: border-box !important;
  font-size: ${sizeSm} !important;
}
#right_bar input#key:focus, #search_right_bar input#key:focus { border-color: ${v("accent")} !important; box-shadow: 0 0 0 2px ${v("accent-alpha")} !important; outline: none !important; }
#right_bar input[type="submit"], #search_right_bar input[type="submit"] {
  background: ${v("sidebar-btn-bg")} !important;
  color: ${v("sidebar-btn-fg")} !important;
  border: none !important;
  border-radius: ${v("radius-sm")} !important;
  padding: 4px 10px !important;
  margin-left: 6px !important;
  cursor: pointer !important;
  font-size: ${sizeSm} !important;
  transition: background 0.15s ease !important;
}
#right_bar input[type="submit"]:hover, #search_right_bar input[type="submit"]:hover { background: ${v("sidebar-btn-bg-hover")} !important; }
#search_right_bar .search_button input[type="submit"] { margin-left: 0 !important; }

/* ---- Tag cloud ---- */
#tag_cloud { max-width: 100% !important; overflow-wrap: break-word !important; }
/* Native list mode has two floated .tag_table wrappers. Sidebar padding must
   not push the second table below hundreds of tags in the first. Constrain
   those tables only; cloud mode keeps its inline, frequency-sized links. */
#tag_cloud .tag_table { width: 50% !important; margin-right: 0 !important; padding-right: 10px !important; box-sizing: border-box !important; }
#tag_cloud .tag_table table { width: 100% !important; table-layout: fixed !important; }
#tag_cloud .tag_table td { width: auto !important; overflow-wrap: anywhere !important; }
#tag_cloud a:not(.tag) { color: ${v("accent")} !important; }
#tag_cloud a:not(.tag):hover { color: ${v("link-hover")} !important; }
#tag_cloud_header a:not(.tag), a.tag_heading_selected { color: ${v("muted-soft")} !important; }
#tag_cloud_header a:not(.tag):hover { color: ${v("accent")} !important; }
/* 7px is intentionally small for visual subtlety. Windows fonts (Segoe UI Symbol)
   render ⊕/⊖ legibly at this size; Linux fonts (Noto/DejaVu) render them tiny.
   Accepted trade-off — these filter buttons are rarely clicked; bumping to 9px+
   would make them feel heavy on Windows. Decision: 2026-05-28. */
#tag_cloud_header a[href="#"]:not(.tag):not(.tag_heading_selected) { font-size: 7px !important; opacity: 0.7 !important; vertical-align: middle !important; margin-left: -2px !important; transition: opacity 0.15s ease, color 0.15s ease !important; }
#tag_cloud_header a[href="#"]:not(.tag):not(.tag_heading_selected):hover { opacity: 1 !important; }${sidebarLinks}

/* ---- Tweets page searchbox ---- */
#tweet_searchbox { margin-bottom: 12px !important; }
#tweet_searchbox form { display: flex !important; flex-direction: column !important; gap: ${v("space-form-gap")} !important; margin: 0 !important; }
#tweet_searchbox br { display: none !important; }
#tweet_searchbox #search_query_field {
  width: 100% !important; box-sizing: border-box !important;
  background: ${v("input-bg")} !important; color: ${v("fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  border-radius: ${v("radius-sm")} !important;
  padding: 6px 10px !important; font-size: 13px !important;
}
#tweet_searchbox #search_query_field:focus { border-color: ${v("accent")} !important; box-shadow: 0 0 0 2px ${v("accent-alpha")} !important; outline: none !important; }
#tweet_searchbox input[type="submit"] {
  background: ${v("sidebar-btn-bg")} !important; color: ${v("sidebar-btn-fg")} !important;
  border: none !important; border-radius: ${v("radius-sm")} !important;
  padding: 5px 14px !important; cursor: pointer !important;
  font-size: ${sizeSm} !important; align-self: flex-start !important;
  transition: background 0.15s ease !important;
}
#tweet_searchbox input[type="submit"]:hover { background: ${v("sidebar-btn-bg-hover")} !important; }

/* ---- Forms (global) ----
 * input/textarea/select share the EXACT same padding (5px 12px) +
 * border-radius + border-width + line-height with form.submit/form.cancel,
 * so their box-sizing:border-box heights match pixel-for-pixel. Any
 * deviation here causes input/button mis-alignment in inline forms. */
input[type="text"], input:not([type]), input[type="password"], textarea, select {
  background: ${v("input-bg")} !important; color: ${v("fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  box-sizing: border-box !important; max-width: 100% !important;
  padding: 5px 12px !important;
  border-radius: ${v("radius-sm")} !important;
  line-height: 1.4 !important;
}
/* Focus: accent border + 2px accent-alpha halo — the same house language as the sort-form
   inputs below and the P1 focus-ring searchboxes. The halo is what replaces the UA focus ring
   this rule suppresses; a 1px border-colour change alone leaves the add/edit-bookmark form
   (url / title / description / tags) with no visible keyboard focus. Themes overriding the
   ring keep winning from tokens.overrides.css on source order. */
input[type="text"]:focus, input:not([type]):focus, textarea:focus, select:focus { border-color: ${v("accent")} !important; box-shadow: 0 0 0 2px ${v("accent-alpha")} !important; outline: none !important; }
input[type="submit"], input[type="button"] {
  background: ${v("btn-bg")} !important; color: ${v("btn-fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("btn-bg")} !important;
  border-radius: ${v("radius-sm")} !important;
  padding: 5px 12px !important;
  line-height: 1.4 !important;
  cursor: pointer !important;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease !important;
}
input[type="submit"]:hover, input[type="button"]:hover { background: ${v("btn-bg-hover")} !important; border-color: ${v("btn-bg-hover")} !important; }
input[type="reset"], input[type="reset"].reset, button[type="reset"] {
  background: ${v("bg-surface")} !important; color: ${v("fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  border-radius: ${v("radius-sm")} !important;
  padding: 5px 12px !important;
  line-height: 1.4 !important;
  cursor: pointer !important;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease !important;
}
input[type="reset"]:hover, input[type="reset"].reset:hover, button[type="reset"]:hover { background: ${v("row-hover")} !important; border-color: ${v("accent")} !important; color: ${v("accent")} !important; }
input[type="checkbox"], input[type="radio"] { accent-color: ${v("accent")} !important; vertical-align: middle !important; }
select option { background: ${v("input-bg")} !important; color: ${v("fg")} !important; }

/* ---- File picker button (e.g. Choose File on /settings/import) ----
   Native ::file-selector-button is a light #efefef outset button — unthemed on dark themes.
   Style it as a SECONDARY button (mirrors input[type=reset] above), since the page's primary
   action is the Import submit. No font-family (consistent with other themed buttons). */
input[type="file"]::file-selector-button {
  background: ${v("bg-surface")} !important;
  color: ${v("fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  border-radius: ${v("radius-sm")} !important;
  padding: 5px 12px !important;
  margin-right: 8px !important;
  line-height: 1.4 !important;
  cursor: pointer !important;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease !important;
}
input[type="file"]::file-selector-button:hover {
  background: ${v("row-hover")} !important;
  border-color: ${v("accent")} !important;
  color: ${v("accent")} !important;
}
.suggested_tag { color: ${v("success")} !important; cursor: pointer !important; }
#edit_bookmark_form { background: ${v("bg-surface")} !important; color: ${v("fg")} !important; border: ${v("border-width")} ${v("border-style")} ${v("border")} !important; width: 100% !important; box-sizing: border-box !important; }
/* When EditForm mounts #edit_bookmark_form inside a flex .bookmark row next to .star (~20px),
   flex:1 1 0% + min-width:0 fits the remaining row width instead of overflowing #main_column by 20px. */
.bookmark > #edit_bookmark_form { flex: 1 1 0% !important; width: auto !important; min-width: 0 !important; max-width: 100% !important; }
#edit_bookmark_form p { color: ${v("muted")} !important; }
/* Pinboard fixes the form + its url/title/description/tags fields at 500/490px, leaving a gap on
   the right of the wider .bookmark row. Stretch the fields (all carry .edit_form_input) to fill. */
#edit_bookmark_form .edit_form_input { width: 100% !important; box-sizing: border-box !important; }

/* ---- Tag completion popup (Pin.Tags widget on /add/, edit-bookmark, note-add) ---- */
.pin-ac { z-index: 1000 !important; }
.pin-ac .bd {
  background: ${v("bg-surface")} !important;
  color: ${v("fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  border-radius: ${v("radius-sm")} !important;
  box-shadow: 0 2px 8px ${v("accent-alpha")} !important;
}
.pin-ac li {
  background: transparent !important;
  color: ${v("fg")} !important;
  padding: 4px 10px !important;
  font-size: ${sizeSm} !important;
}
.pin-ac li:hover { background: ${v("accent-alpha")} !important; color: ${v("fg")} !important; cursor: pointer !important; }
.pin-ac .active { background: ${v("selection-bg")} !important; color: ${v("selection-fg")} !important; }

/* ---- Settings page ---- */
#settings_panel { background: ${v("bg-surface")} !important; }
.settings_tabs { border-color: ${v("border")} !important; }
.settings_tab { color: ${v("muted")} !important; padding: 6px 12px !important; border-bottom-color: ${v("border")} !important; }
.settings_tab a { color: inherit !important; text-decoration: none !important; }
.settings_tab:hover { color: ${v("accent")} !important; }
.settings_tab_selected {
  color: ${v("accent")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  border-top: 2px solid ${v("accent")} !important;
  border-bottom-color: ${v("bg-surface")} !important;
  background: ${v("bg-surface")} !important;
  font-weight: bold !important;
  margin-bottom: -1px !important;
}
.settings_tab_selected a { color: ${v("accent")} !important; }
[class*="settings_tab_spacer"] { border-bottom-color: ${v("border")} !important; }
.settings_heading { color: ${v("muted")} !important; background: transparent !important; border-bottom: ${v("border-width")} ${v("border-style")} ${v("border")} !important; padding-bottom: 6px !important; }
a.help { color: ${v("help-fg")} !important; background: ${v("accent-soft")} !important; }
.email_secret { color: ${v("accent")} !important; }
body .api_token { color: ${v("fg")} !important; }
#settings_tab_panes { border: none !important; }
#settings_tab_panes table td { color: ${v("fg")} !important; }

/* Import form + history need 700 + 10 + 320px. Wrap according to the available
   column width, not an early viewport breakpoint that hides history below a
   long form even when both columns still fit. */
#main_column:has(> #import_history_table) {
  display: flex !important; flex-wrap: wrap !important; align-items: flex-start !important;
  column-gap: 10px !important; width: 1030px !important; max-width: 100% !important;
  box-sizing: border-box !important;
}
#main_column:has(> #import_history_table) > #settings_panel { flex: 1 1 700px !important; min-width: 0 !important; box-sizing: border-box !important; }
#main_column > #import_history_table {
  position: static !important; float: none !important;
  flex: 1 1 320px !important; width: 320px !important; max-width: 100% !important;
  margin: 13px 0 0 !important;
  box-sizing: border-box !important;
  background: ${v("bg-surface")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  border-radius: ${v("radius-md")} !important;
  padding: 8px 12px !important;
}
#main_column > #import_history_table td { color: ${v("fg")} !important; padding: 2px 6px !important; }

/* ---- Doc pages with a left TOC (/faq/, /tour/, ...) ---- */
/* Keep a long TOC beside the article as the content column shrinks. Native
   phone CSS hides the TOC at 640px; do not turn it into a full-width preamble.
   Pages without a TOC retain their native content column. */
#main_column:has(#left_toc) { display: flex !important; align-items: flex-start !important; width: 1030px !important; max-width: 100% !important; }
#main_column:has(#left_toc) > #left_toc { flex: 0 1 auto !important; min-width: 0 !important; overflow-wrap: anywhere !important; }
#main_column:has(#left_toc) > #content_column { flex: 1 1 780px !important; width: auto !important; min-width: 0 !important; max-width: 780px !important; box-sizing: border-box !important; }
#main_column:has(#left_toc) > #content_column img { max-width: 100% !important; height: auto !important; box-sizing: border-box !important; }
/* The native Tour screenshot's 34px indent sits outside its border box.
   Include it in the width budget, including just above the phone breakpoint
   when the TOC reappears, while preserving the original image alignment. */
#main_column:has(#left_toc) > #content_column img[style*="margin-left:34px"],
#main_column:has(#left_toc) > #content_column img[style*="margin-left: 34px"] { max-width: calc(100% - 34px) !important; }

/* Let these page containers shrink without forcing their children to stack. */
@media (max-width: 1100px) {
  #content:has(#import_history_table), #content:has(#left_toc) {
    width: auto !important; max-width: 100% !important; box-sizing: border-box !important;
  }
  #main_column:has(#import_history_table), #main_column:has(#left_toc) {
    width: 100% !important; max-width: 100% !important; margin-left: 0 !important;
    float: none !important; box-sizing: border-box !important;
  }
}

/* ---- Profile page ---- */
.service_box, .help_box, #profile_left_column > div:first-child:not(.service_box) {
  background: ${v("bg-surface")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  border-radius: ${v("radius-md")} !important;
  padding: 16px !important;
  box-sizing: border-box !important;
  margin-bottom: 12px !important;
}
.service_box .service_box { border: none !important; padding: 0 !important; margin: 0 !important; background: transparent !important; border-radius: 0 !important; width: auto !important; box-sizing: border-box !important; }
#profile_main_column .service_box:not(:has(*)) { display: none !important; }
#profile_left_column { margin-right: 20px !important; }
#profile_right_column { width: 430px !important; }
/* Cap the shrink-to-fit parent as well as its fixed-width details column.
   Retain the native left column and the existing desktop column balance. */
@media (max-width: 640px) {
  #profile_main_column, #profile_right_column { max-width: 100% !important; box-sizing: border-box !important; }
}
#profile_main_column h2, #profile_left_column h2, #profile_right_column h2 { color: ${v("muted")} !important; }
#profile_main_column table td, #profile_right_column table td { color: ${v("fg")} !important; }

/* ---- Notes ---- */
.note { border-bottom: ${v("border-width")} ${v("border-style")} ${v("border")} !important; }
blockquote.note { color: ${v("fg")} !important; }
.note a { color: ${v("accent")} !important; }
.note .note { border: none !important; padding: 0 !important; margin: 0 !important; background: transparent !important; border-radius: 0 !important; }
/* Pinboard's /notes/ index renders 20 unclosed <div class="note"> tags nested inside each other;
   move the row divider to each item's direct <span> wrapper so all 20 rows get clean rules. */
#notes > .note { border-bottom: none !important; padding: 0 !important; }
#notes .note > span:first-child { display: block !important; padding: 8px 0 !important; border-bottom: ${v("border-width")} ${v("border-style")} ${v("border")} !important; }
#note_right_column { background: ${v("bg-surface")} !important; color: ${v("fg")} !important; padding: 16px !important; border-left: ${v("border-width")} ${v("border-style")} ${v("border")} !important; }

/* ---- Bulk edit ---- */
#bulk_top_bar, #bulk_edit_box { background: ${v("bg-surface")} !important; border: ${v("border-width")} ${v("border-style")} ${v("border")} !important; color: ${v("fg")} !important; }
/* Native toggle writes #aaa when active and #fff when closed. Clear the light
   fallback in both states, then preserve the active cue with the button pair. */
#bulk_edit { background: transparent !important; border-color: transparent !important; }
#nextprev #bulk_edit[style*="170, 170, 170"] { background: ${v("btn-bg")} !important; color: ${v("btn-fg")} !important; border-color: ${v("btn-bg")} !important; }

/* ---- Save bookmark popup ---- */
#popup_header { background: ${v("bg-surface")} !important; color: ${v("fg")} !important; }
.formtable td { color: ${v("fg")} !important; }
.bookmark_count, .bookmark_count_box { color: ${v("muted")} !important; }
.user_navbar a { color: ${v("accent")} !important; }
.rss_link, .rss_linkbox a { color: ${v("muted-soft")} !important; }

/* ---- Bundles (P4-table) — /u/<user>/bundles/ ---- */
/* Native table is 830px inside a 690px wrapper. Give it that room instead of
   squeezing every bundle's tags into extra rows, and retain table density. */
#main_column:has(> form[name="sort"]) { width: 830px !important; max-width: 100% !important; }
#main_column form[name="sort"] > table { width: 100% !important; max-width: 830px !important; border-collapse: separate !important; border-spacing: 0 2px !important; margin-top: 8px !important; }
#main_column form[name="sort"] table tr { background: transparent !important; border-radius: ${v("radius-md")} !important; }
#main_column form[name="sort"] table tr:hover { background: ${v("bundle-row-hover")} !important; }
#main_column form[name="sort"] table td { padding: 1px 4px !important; line-height: normal !important; vertical-align: middle !important; border: none !important; }
/* Reserve room for names as well as tags: intrinsic sizing alone can squeeze
   long names into several lines, especially in monospace themes. */
#main_column form[name="sort"] table td[style*="text-align:right"] { width: 20% !important; white-space: normal !important; overflow-wrap: anywhere !important; }
#main_column form[name="sort"] table input[name^="id_"] {
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  background: ${v("input-bg")} !important;
  color: ${v("fg")} !important;
  width: 32px !important;
  min-width: 32px !important;
  max-width: 32px !important;
  padding: 2px !important;
  margin-right: 10px !important;
  font-size: 12px !important;
  line-height: 1.2 !important;
  font-weight: 600 !important;
  box-sizing: border-box !important;
  vertical-align: middle !important;
  border-radius: ${v("radius-sm")} !important;
  text-align: center !important;
}
#main_column form[name="sort"] table input[name^="id_"]:focus { border-color: ${v("accent")} !important; box-shadow: 0 0 0 2px ${v("accent-alpha")} !important; outline: none !important; }
#main_column form[name="sort"] table a.bundle { font-weight: ${v("weight-heading")} !important; font-style: normal !important; letter-spacing: 0.01em !important; padding: 2px 4px !important; border-radius: ${v("radius-sm")} !important; }
#main_column form[name="sort"] table a[style*="color:#aaa"],
#main_column form[name="sort"] table a[style*="color: #aaa"] { color: ${v("muted")} !important; opacity: 1 !important; text-decoration: none !important; font-size: ${sizeSm} !important; margin-left: 4px !important; }
#main_column form[name="sort"] table a[style*="color:#aaa"]:hover { color: ${v("accent")} !important; text-decoration: underline !important; }
#main_column form[name="sort"] table td a.edit { color: ${v("muted")} !important; opacity: 1 !important; transition: color 0.15s ease !important; }
#main_column form[name="sort"] table td a.destroy { color: ${v("destroy")} !important; opacity: 1 !important; font-weight: ${v("weight-heading")} !important; }
#main_column form[name="sort"] table tr:hover td a.edit { color: ${v("bundle-edit-hover")} !important; opacity: 1 !important; }
#main_column form[name="sort"] table tr:hover td a.destroy { color: ${v("table-destroy-hover")} !important; opacity: 1 !important; }

/* ---- Tag bundle editor — /u/<user>/bundle:<name>/edit/ (tagpicker.css + TagPicker.js) ----
 * Native tagpicker.css paints every tag state with a hardcoded light fill
 * (.tagNode #fec, .tagSelected #fa9, :hover #ffc / #acf, #bundle #fffaf7) while
 * the app-shell span rule above forces the text to fg — light-on-light on every
 * dark preset. All states are re-tokenized here: bundled = bundle-chip-bg (an
 * opaque accent tint derived to AA in _util.expandSitePalette), unbundled = bare text, selected = the solid button pair, hover = accent ring
 * (so it never introduces a third fill). Padding stays identical across states;
 * native trades 1px of padding for a dotted border on select, which jitters. */
#tagpicker .tagNode, #bundle .tagNode, #help_content .tagNode {
  background: ${v("bundle-chip-bg")} !important; color: ${v("fg")} !important;
  border: none !important; padding: 2px 5px !important; white-space: nowrap !important;
  border-radius: ${v("radius-sm")} !important;
}
#tagpicker .tagNode.unbundled { background: transparent !important; }
#tagpicker .tagNode:hover, #bundle .tagNode:hover, #help_content .tagNode:hover { box-shadow: inset 0 0 0 1px ${v("accent")} !important; }
#tagpicker .tagNode.tagSelected, #bundle .tagNode.tagSelected, #help_content .tagNode.tagSelected { background: ${v("btn-bg")} !important; color: ${v("btn-fg")} !important; }
#tagpicker .tagNode.tagSelected:hover, #bundle .tagNode.tagSelected:hover, #help_content .tagNode.tagSelected:hover { background: ${v("btn-bg-hover")} !important; box-shadow: none !important; }
#status_display { color: ${v("muted")} !important; }
#help_banner .logo { color: ${v("accent")} !important; }
#bundle {
  background: ${v("input-bg")} !important; color: ${v("fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  border-radius: ${v("radius-md")} !important;
  padding: 6px !important; box-sizing: border-box !important; width: 100% !important;
}
/* ...and the auto-layout table around it has to span the column, or the cell
   shrinks to the box and the "go to bundles list" / "select all" floats above
   it collide. */
#bundle_column > form > table { width: 100% !important; border-collapse: collapse !important; }
#bundle_column > form > table > tbody > tr > td { padding: 0 !important; }
/* Toolbar: native fixes #tagPickerNav at 30px and floats three blocks into it, so
   the themed 30px-tall filter field overran the rule line. Flex row, auto height. */
#tagPickerNav {
  display: flex !important; align-items: center !important; gap: 16px !important;
  height: auto !important; padding-bottom: 8px !important;
  border-bottom: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
}
#tagPickerFilterLinks, #tagPickerSelectLinks { float: none !important; margin: 0 !important; display: flex !important; align-items: center !important; gap: 4px !important; font-size: ${sizeSm} !important; white-space: nowrap !important; }
/* Let the filter field absorb wider font metrics without splitting the control groups. */
#tagPickerFilterLinks { gap: 6px !important; min-width: 0 !important; }
#tagPickerNav #typer_box { width: 140px !important; min-width: 0 !important; height: 26px !important; padding: 2px 8px !important; line-height: 1.2 !important; }
#tagPickerSelectLinks > span[style*="color:#aaa"], #bundle_column span[style*="color:#aaa"] { color: ${v("muted")} !important; }
/* hilight()/unhilight() write inline #ffffaa / #fff onto the show: all/unbundled links. */
#tagPickerSelectLinks a[style*="background"] { background: transparent !important; padding: 1px 4px !important; border-radius: ${v("radius-sm")} !important; }
#tagPickerSelectLinks a[style*="255, 255, 170"] { background: ${v("bundle-chip-bg")} !important; color: ${v("fg")} !important; }
/* Move ←/→: secondary weight (the input[type=reset] family) — they were the heaviest
   fill on the page, outweighing the save action. */
#tagPickerNav > div[style*="float:right"] { float: none !important; margin-left: auto !important; display: flex !important; gap: 6px !important; }
#tagPickerNav input[type="button"] {
  background: ${v("bg-surface")} !important; color: ${v("fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  height: 26px !important; padding: 0 12px !important; line-height: 1 !important; font-weight: ${v("weight-body")} !important;
}
#tagPickerNav input[type="button"]:hover { background: ${v("row-hover")} !important; border-color: ${v("accent")} !important; color: ${v("accent")} !important; }
/* Name + save row: two floats in a fixed 350px column with zero slack — the field's
   width comes from size="28" in whatever font the platform resolves, so save · cancel
   wrapped or not by a few pixels of font metrics. Flex lets the field absorb it. */
#bundle_column > form > div:first-of-type { display: flex !important; align-items: center !important; gap: 10px !important; }
#bundle_column > form > div:first-of-type > div { float: none !important; margin: 0 !important; }
#bundle_column > form > div:first-of-type > div:first-child { flex: 1 1 auto !important; min-width: 0 !important; display: flex !important; align-items: center !important; gap: 6px !important; }
#bundle_column > form > div:first-of-type > div:last-child { flex: none !important; white-space: nowrap !important; }
#bundle_column #name { flex: 1 1 0 !important; width: 0 !important; min-width: 0 !important; }
#save_changes_marker {
  background: ${v("btn-bg")} !important; color: ${v("btn-fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("btn-bg")} !important;
  border-radius: ${v("radius-sm")} !important;
  padding: 4px 12px !important; font-weight: 600 !important; text-decoration: none !important;
}
#save_changes_marker:hover { background: ${v("btn-bg-hover")} !important; border-color: ${v("btn-bg-hover")} !important; color: ${v("btn-fg")} !important; }

/* ---- Pagination & Cross-Page Float Containment ---- */
/* Pinboard's new_main.css floats table.next_prev_widget (width="200") left without a clearing element
   after #top_next_prev on /network/ and /search/, causing the first flex .bookmark (BFC) to shrink by
   200px on the left across all 15 themes (even when the 1-page search table is visually empty). */
#top_next_prev, #bottom_next_prev { float: none !important; clear: both !important; display: flow-root !important; width: 100% !important; box-sizing: border-box !important; }
#top_next_prev:not(:has(a)), #bottom_next_prev:not(:has(a)):not(:has(.per_page_widget)) { display: none !important; }
div:has(> .edit_checkbox), #bookmarks > .bookmark, #main_column > .bookmark { clear: both !important; }
.next_prev, .next_prev_widget a { color: ${v("accent")} !important; }
.next_prev:hover, .next_prev_widget a:hover { color: ${v("link-hover")} !important; }
#nextprev a.edit { color: ${v("muted-soft")} !important; }

/* ---- Saved tabs (/u:<user>/tabs/), /howto/ float containment, & empty .flash suppression ---- */
tr.tab_header, tr.tab_header td { background: ${v("bg-surface")} !important; color: ${v("fg-strong")} !important; }
#right_column:not(:has(a, p, div, ul, ol, table)) { display: none !important; }
#main_column:has(.howto_box) { display: flow-root !important; }
.flash:not(:has(p:not(:empty))) { display: none !important; }

/* ---- Logged-out landing page (https://pinboard.in/) ---- */
#main_welcome, .homepage_quad { color: ${v("fg")} !important; }
.homepage_heading { color: ${v("fg-strong")} !important; font-weight: ${v("weight-heading")} !important; }
.homepage_subheading { color: ${v("muted")} !important; }
.signup_button,
.signup_button[style*="background"] {
  background: ${v("btn-bg")} !important;
  color: ${v("btn-fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("btn-bg")} !important;
  border-radius: ${v("radius-sm")} !important;
  padding: 10px 16px !important;
  text-align: center !important;
  font-weight: ${v("weight-heading")} !important;
  cursor: pointer !important;
  transition: background 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease !important;
  /* defeat Pinboard landing.css legacy chrome: drop-shadow that reads as "sunken" on dark themes,
   * fixed 230×20 box that prevents vertical centering, asymmetric 5px/2px padding */
  box-shadow: none !important;
  width: auto !important;
  height: auto !important;
  -webkit-box-shadow: none !important;
  -moz-box-shadow: none !important;
}
.signup_button:hover { background: ${v("btn-bg-hover")} !important; border-color: ${v("btn-bg-hover")} !important; }
#blurb_div { color: ${v("fg")} !important; }
.blurb_column { color: ${v("fg")} !important; }
#blurb_div a { text-decoration: none !important; color: ${v("fg")} !important; display: block !important; }
.blurb_box {
  background: ${v("bg-surface")} !important;
  color: ${v("fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  border-radius: ${v("radius-md")} !important;
  padding: 12px 14px !important;
  margin-bottom: 10px !important;
  transition: background 0.15s ease, border-color 0.15s ease !important;
  /* defeat Pinboard landing.css fixed height:180px so taller quotes don't clip */
  height: auto !important;
  min-height: 180px !important;
}
.blurb_box:hover, #blurb_div a:hover .blurb_box { background: ${v("row-hover")} !important; border-color: ${v("accent-alpha")} !important; }
.magazine_title { color: ${v("accent")} !important; font-weight: ${v("weight-heading")} !important; }
.blurb { color: ${v("fg")} !important; opacity: 0.85 !important; }
#language_box { color: ${v("muted")} !important; }
#language_box p { margin: 2px 0 !important; }
#language_box a { color: ${v("muted")} !important; padding: 1px 6px !important; border-radius: ${v("radius-sm")} !important; text-decoration: none !important; }
#language_box a:hover { color: ${v("accent")} !important; background: ${v("accent-alpha")} !important; }
#language_box a[style*="background:#ffa"],
#language_box a[style*="background: #ffa"] { background: ${v("accent-alpha")} !important; color: ${v("accent")} !important; }
.nli { color: ${v("muted")} !important; }
.nav_nli { color: ${v("accent")} !important; text-decoration: none !important; }
.nav_nli:hover { color: ${v("link-hover")} !important; }

/* ---- URL detail page (https://pinboard.in/url:<hash>/) ---- */
#main_column > p > a[style*="font-size:140%"] {
  color: ${v("accent")} !important;
  word-break: break-all !important;
  display: inline-block !important;
  padding: 4px 0 !important;
  font-weight: ${v("weight-heading")} !important;
}
#main_column > p > a[style*="font-size:140%"]:hover { color: ${v("link-hover")} !important; }
#main_column > p {
  color: ${v("muted")} !important;
  font-size: ${sizeSm} !important;
  line-height: ${v("line-height")} !important;
  margin: 8px 0 !important;
}
#main_column > form[action="/url/"] {
  display: flex !important;
  gap: 8px !important;
  align-items: center !important;
  flex-wrap: wrap !important;
  margin: 8px 0 16px !important;
}
#main_column > form[action="/url/"] p {
  display: flex !important;
  gap: 8px !important;
  align-items: center !important;
  flex: 1 !important;
  margin: 0 !important;
}
#main_column > form[action="/url/"] input[type="text"][name="url"] {
  flex: 1 !important;
  min-width: 200px !important;
}
.source, .twitter_user {
  color: ${v("muted-soft")} !important;
  font-size: ${sizeXs} !important;
}
#right_bar:has(#tag_cloud:empty) {
  background: transparent !important;
  border: none !important;
  padding: 0 !important;
  box-shadow: none !important;
}

/* ---- Footer / colophon ---- */
#footer, .colophon, .colophon a { color: ${v("muted-soft")} !important; }

/* ---- Scrollbars (Webkit + Firefox standard) ----
 * thumb uses its OWN role (scrollbar-thumb, _util.mjs#deriveTextTiers) rather
 * than reading muted straight. Both used to be the same token, which is how
 * "raising muted would hurt the scrollbar" ended up parked in contrast-audit's
 * allowlist as an argument against fixing sub-AA prose. They are opposite
 * constraints — the thumb is a non-text UI part needing WCAG 1.4.11's 3:1
 * against its track (bg-surface), the prose needs 4.5:1 — so each derives to
 * its own floor and neither pins the other. scrollbar-thumb defaults to muted,
 * so themes whose muted already clears 3:1 render exactly as before. */
html, body, textarea, .description, .pin-ac .bd {
  scrollbar-width: thin !important;
  scrollbar-color: ${v("scrollbar-thumb")} ${v("bg-surface")} !important;
}
::-webkit-scrollbar { width: 10px !important; height: 10px !important; }
::-webkit-scrollbar-track { background: ${v("bg-surface")} !important; border-left: 1px solid ${v("border")} !important; }
::-webkit-scrollbar-thumb { background: ${v("scrollbar-thumb")} !important; border: 2px solid ${v("bg-surface")} !important; border-radius: 6px !important; }
::-webkit-scrollbar-thumb:hover { background: ${v("accent")} !important; }
::-webkit-scrollbar-corner { background: ${v("bg-surface")} !important; }

/* ---- Global anchor STATE fallbacks ----
   The rest-colour fallback is no longer here — it is emitted at the top of this
   composer (see "Global anchor rest-colour fallback"). Only :hover / :visited /
   :focus-visible stay at the tail, where they still beat the element+class rules
   above, so hover and visited behaviour is unchanged. */
${anchor}:hover { color: ${v("link-hover")} !important; }
${anchor}:visited { color: ${v("link-visited")} !important; }
a:focus-visible { outline: 2px solid ${v("focus-ring")} !important; outline-offset: 2px !important; }
h2 { color: ${v("muted")} !important; }
hr { border-color: ${v("border")} !important; }

/* ---- Code blocks (PGP key on /security/, doc samples) ---- */
/* Inline doc samples and bookmarklets use different native light fills from
   pre. Keep their compact geometry and use the same readable site roles. */
code, tt { color: ${v("fg")} !important; background: ${v("bg-surface")} !important; }
a.bookmarklet { background: ${v("bg-surface")} !important; color: ${v("accent")} !important; border-color: ${v("border")} !important; }
#content_column span.private, #content_column a.bundle.private { background: ${v("private-bg")} !important; border-color: ${v("border")} !important; }
#content_column a.bundle.private { color: ${v("accent")} !important; }
/* Pinboard's default <pre> is bare monospace in #3333aa with no surface. Theme it as a code panel.
   Font-family left as the <pre> default monospace. */
pre {
  background: ${v("bg-surface")} !important;
  color: ${v("fg")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  border-radius: ${v("radius-md")} !important;
  padding: 12px 14px !important;
  overflow-x: auto !important;
  box-sizing: border-box !important;
}

/* ---- blog.pinboard.in sidebar ---- */
/* #right_column has a hardcoded #ffffcc background — themed light text on yellow is unreadable.
   Theme it as a panel; its text/links already inherit themed fg/accent via body#pinboard + bare a.
   #right_column is shared by blog and widget pages (distinct from #right_bar).
   Keep its native 20px padding. */
#right_column {
  background: ${v("bg-surface")} !important;
  border: ${v("border-width")} ${v("border-style")} ${v("border")} !important;
  border-radius: ${v("radius-md")} !important;
  box-sizing: border-box !important;
}

/* ---- Bundle slot input override: already in inline_base_rules — redundant here ---- */

/* ---- ::selection (also in _base but themes may want explicit) ---- */
::selection { background: ${v("selection-bg")} !important; color: ${v("selection-fg")} !important; }
::-moz-selection { background: ${v("selection-bg")} !important; color: ${v("selection-fg")} !important; }
`;
}
