// ============================================================
// Pinboard Bookmark Enhanced - md-preview user-text highlighting.
// Loaded ONLY by md-preview.html (after md-ask.js). This top section
// is PURE (no DOM / chrome.* / fetch) so tests/md-ai-tests.html can
// load the file on file://. Design: docs/superpowers/specs/
// 2026-07-03-md-preview-highlights-design.md section 3 (anchor +
// restore) and section 5 (H2 export). Later plan tasks append:
// storage (pbp_hl_<urlKey>), the floating bar, the edit card, and the
// CSS Highlight registry wiring (spec sections 1, 2, 4, 6).
// ============================================================

// ---- Anchor generation (spec 3): {quote, prefix, suffix} from a
// block's plain text and a [startOff, endOff) selection range.
// prefix/suffix are each clamped to <= 32 chars AND to the block's
// own bounds -- a selection near either edge naturally yields a
// shorter affix, never padding.
function pbpHlSelectorOf(blockText, startOff, endOff) {
  const text = typeof blockText === "string" ? blockText : "";
  const s = Math.max(0, Math.min(startOff, text.length));
  const e = Math.max(s, Math.min(endOff, text.length));
  return {
    quote: text.slice(s, e),
    prefix: text.slice(Math.max(0, s - 32), s),
    suffix: text.slice(e, Math.min(text.length, e + 32)),
  };
}

// Shrink a [start, end) selection past whitespace at either edge; null when
// nothing but whitespace is left. A selection that stops at the very start of
// the next block (triple-click, or a drag released just past the line end)
// still intersects that block through the newline marked puts before its first
// child -- without this, one gesture stored a second, blank highlight
// (2026-10-21).
function pbpHlTrimOffsets(blockText, start, end) {
  const text = typeof blockText === "string" ? blockText : "";
  let s = start, e = end;
  while (s < e && /\s/.test(text[s])) s++;
  while (e > s && /\s/.test(text[e - 1])) e--;
  return e > s ? { start: s, end: e } : null;
}

// Longest common SUFFIX of a and b (scores how well the text
// immediately BEFORE a candidate occurrence matches the recorded
// prefix).
function _pbpHlCommonSuffixLen(a, b) {
  let i = a.length, j = b.length, n = 0;
  while (i > 0 && j > 0 && a[i - 1] === b[j - 1]) { i--; j--; n++; }
  return n;
}

// Longest common PREFIX of a and b (scores how well the text
// immediately AFTER a candidate occurrence matches the recorded
// suffix).
function _pbpHlCommonPrefixLen(a, b) {
  let i = 0;
  const n = Math.min(a.length, b.length);
  while (i < n && a[i] === b[i]) i++;
  return i;
}

// ---- Restore-time relocation (spec 3): find item.quote in the
// CURRENT blockText. Zero occurrences -> null (caller degrades to a
// whole-block highlight). One occurrence -> that one. Multiple ->
// score every occurrence by how much of item.prefix/item.suffix it
// reproduces immediately outside the match, take the highest score;
// a tie keeps the FIRST occurrence (deterministic across reloads,
// no randomness).
function pbpHlLocate(blockText, item) {
  const text = typeof blockText === "string" ? blockText : "";
  const quote = item && typeof item.quote === "string" ? item.quote : "";
  if (!quote) return null;
  const prefix = (item && typeof item.prefix === "string") ? item.prefix : "";
  const suffix = (item && typeof item.suffix === "string") ? item.suffix : "";
  const hits = [];
  let idx = text.indexOf(quote);
  while (idx !== -1) {
    hits.push(idx);
    idx = text.indexOf(quote, idx + 1);
  }
  if (!hits.length) return null;
  if (hits.length === 1) return { start: hits[0], end: hits[0] + quote.length };
  let best = hits[0];
  let bestScore = -1;
  for (const start of hits) {
    const end = start + quote.length;
    const score = _pbpHlCommonSuffixLen(text.slice(0, start), prefix)
      + _pbpHlCommonPrefixLen(text.slice(end), suffix);
    if (score > bestScore) {
      bestScore = score;
      best = start;
    }
  }
  return { start: best, end: best + quote.length };
}

// ---- Content-drift relocation layer (anchoring round, pure/testable).
// Restore used to trust item.n unconditionally: after the source page
// drifts (a paragraph inserted shifts every later block's n), the quote
// either vanished (silent skip), degraded to highlighting a WRONG whole
// block, or -- worst -- exact-matched inside an unrelated block that
// inherited the old n. The three functions below give restore a way to
// re-find the quote ANYWHERE with strict acceptance rules instead. ----

// Fingerprint of a block list as [[tag, text], ...] pairs. JSON-encoded
// before hashing so block BOUNDARIES are part of the identity -- the ask
// subsystem's pbpAiBlocksFingerprint joins texts with "\n", under which
// one "a\nb" block and two "a"/"b" blocks collide, which is exactly the
// structural change this fingerprint exists to detect (Codex review).
// Depends on md-ai-core.js's pbpAiHash (the tests page loads both files).
function pbpHlFpOfBlocks(pairs) {
  if (typeof pbpAiHash !== "function") return "";
  try { return pbpAiHash(JSON.stringify(Array.isArray(pairs) ? pairs : [])); } catch (_) { /* swallow-ok: block fingerprint hash fallback on unserializable pair input */  return ""; }
}

// Global EXACT relocation: search item.quote across every {n, text} block.
// Strictness contract (Codex review): a lone candidate wins; multiple
// candidates only if ONE has the strictly highest prefix/suffix context
// score; any tie -> null (caller orphans). Unlike pbpHlLocate's in-block
// tie-keeps-first (bounded ambiguity: the user's own block), first-wins
// across arbitrary blocks would be a silent mis-anchor. Block distance to
// the stored n is deliberately NOT a tie-breaker -- it manufactures false
// confidence for short/repeated quotes anchoring to whichever twin sits
// nearest.
function pbpHlGlobalLocate(blocks, item) {
  const quote = item && typeof item.quote === "string" ? item.quote : "";
  if (!quote) return null;
  const prefix = (item && typeof item.prefix === "string") ? item.prefix : "";
  const suffix = (item && typeof item.suffix === "string") ? item.suffix : "";
  const cands = [];
  for (const b of (Array.isArray(blocks) ? blocks : [])) {
    const text = (b && typeof b.text === "string") ? b.text : "";
    let idx = text.indexOf(quote);
    while (idx !== -1) {
      const end = idx + quote.length;
      cands.push({
        n: b.n, start: idx, end,
        score: _pbpHlCommonSuffixLen(text.slice(0, idx), prefix)
          + _pbpHlCommonPrefixLen(text.slice(end), suffix),
      });
      if (cands.length > 200) return null; // pathological repetition (1-char quotes etc.): inherently ambiguous
      idx = text.indexOf(quote, idx + 1);
    }
  }
  if (!cands.length) return null;
  if (cands.length === 1) return cands[0];
  cands.sort((a, b) => b.score - a.score);
  return cands[0].score > cands[1].score ? cands[0] : null;
}

// Whitespace-collapse normalizer with an offset map back into the original
// string: norm[i] came from text[map[i]]. Runs of whitespace (any \s,
// newlines included) collapse to one space so a quote saved as "foo bar"
// still matches text re-extracted as "foo\nbar". Pure; the map is what
// keeps the eventual Range on ORIGINAL offsets.
function pbpHlWsNormalize(text) {
  const t = typeof text === "string" ? text : "";
  let norm = "";
  const map = [];
  let inWs = false;
  for (let i = 0; i < t.length; i++) {
    if (/\s/.test(t[i])) {
      if (!inWs) { norm += " "; map.push(i); inWs = true; }
    } else {
      norm += t[i];
      map.push(i);
      inWs = false;
    }
  }
  return { norm, map };
}

// Whitespace-normalized fallback for pbpHlGlobalLocate: same strict
// acceptance rules, run over normalized text, hit mapped back to original
// offsets. NOT skipped when the quote itself has no collapsible runs --
// the BLOCK text may still differ from the quote only in whitespace shape
// ("foo bar" vs "foo\nbar"), which is exactly the case this rescues.
//
// K15: pbpHlRestore (md-highlight.js) calls this once PER highlight item in
// its restore loop, always passing the same origBlocks() array for every
// item in one restore pass -- rebuilding the whole-article normalized pool
// K times (K = item count) was the O(items x article length) cost this
// module-level cache removes. Cached by the `blocks` ARRAY'S REFERENCE
// IDENTITY, not a deep-equality or content hash: origBlocks() builds
// `_origBlocks` exactly once per pbpHlRestore call and hands back that same
// object to every item, so same-reference IS "same restore pass, pool still
// valid" and a new reference (the next pbpHlRestore, which always builds a
// fresh `_origBlocks` array) IS "article/blocks may have changed, rebuild"
// -- no explicit invalidation needed, and nothing outlives the blocks array
// itself (no WeakMap needed either: a single slot is enough since only ONE
// blocks array is ever "current" within a restore pass).
// Sentinel is a private object, not null: a null/undefined `blocks` argument
// must never compare equal to "no pool yet" and skip the build.
const _PBP_HL_NORM_POOL_UNSET = {};
let _pbpHlNormPoolSrc = _PBP_HL_NORM_POOL_UNSET;
let _pbpHlNormPool = null;
function pbpHlGlobalLocateNormalized(blocks, item) {
  const qn = pbpHlWsNormalize(item && item.quote).norm;
  if (!qn) return null;
  const pn = pbpHlWsNormalize(item && item.prefix).norm;
  const sn = pbpHlWsNormalize(item && item.suffix).norm;
  if (blocks !== _pbpHlNormPoolSrc) {
    const normBlocks = [];
    const maps = new Map();
    for (const b of (Array.isArray(blocks) ? blocks : [])) {
      const { norm, map } = pbpHlWsNormalize(b && b.text);
      normBlocks.push({ n: b.n, text: norm });
      maps.set(b.n, map);
    }
    _pbpHlNormPoolSrc = blocks;
    _pbpHlNormPool = { normBlocks, maps };
  }
  const { normBlocks, maps } = _pbpHlNormPool;
  const hit = pbpHlGlobalLocate(normBlocks, { quote: qn, prefix: pn, suffix: sn });
  if (!hit) return null;
  const map = maps.get(hit.n);
  if (!map || hit.end < 1 || hit.end > map.length) return null;
  return { n: hit.n, start: map[hit.start], end: map[hit.end - 1] + 1 };
}

// ---- AI-punctuation tolerant relocation (pure/testable). Used by exactly
// ONE caller: pbpHlRestore, and only for an article produced by the video AI
// punctuation pass (pbp:article-replaced with reason "video-ai-punctuation").
//
// Why it is sound there and nowhere else: that pass is conservation-gated
// upstream by pbpVideoPunctConserved (md-video.js), which accepts a
// punctuated batch ONLY when its non-punctuation character stream is
// byte-identical to the original's, and falls back to the unpunctuated batch
// otherwise. So for that one article, "same reduced stream" really does mean
// "the same words". For any OTHER reason -- above all a subtitle TRACK
// SWITCH, which usually swaps the language outright -- no such guarantee
// exists and this tier must never run: an unmatched highlight belongs in the
// Notebook as an orphan, not mis-anchored into another language's text.
//
// The mark class below must be a SUPERSET of the class pbpVideoPunctConserved
// strips before comparing (PBP_VIDEO_MARK_RE, md-video.js). That gate decides
// which characters the AI tier may insert, so every mark it lets through has
// to reduce away here too -- otherwise a batch the gate accepted as conserved
// still moves the quote out of reach and the highlight orphans. Only the drift
// in THAT direction is dangerous: widening this class past the gate merely
// makes the reducer more lenient, and the gate has already refused any batch
// that touched a real word. Equality is not the invariant and cannot be -- the
// gate exempts word-internal middle dots, apostrophes, periods and hyphens
// (pbpVideoIsIntraMark) which this class always strips.
// tests/md-ai-tests.html pins the superset relation.
// Written with \u escapes (project rule: no literal non-ASCII in .js source):
// full-width comma, ideographic full stop, full-width ! ? ; :, ideographic
// comma, curly quotes, full-width parens, double angle brackets, lenticular
// brackets, corner brackets, white corner brackets, ellipsis, em dash,
// katakana middle dot, wave dash, full-width tilde, middle dot. The corner
// brackets, the katakana middle dot and the two tildes joined the gate a day
// after this class was written (08a8118: CJK models punctuate with them
// routinely) and were missing here until the pair was re-aligned.
const PBP_HL_PUNCT_RE = /[\s\uFF0C\u3002\uFF01\uFF1F\uFF1B\uFF1A\u3001\u201C\u201D\u2018\u2019\uFF08\uFF09\u300A\u300B\u3010\u3011\u300C\u300D\u300E\u300F\u2026\u2014\u30FB\u301C\uFF5E,.!?;:'"()\[\]{}\u00B7-]/;

// text -> {reduced, map}: every punctuation/whitespace character dropped, and
// reduced[i] came from text[map[i]]. The map is the whole point -- it is what
// turns a match on the reduced stream back into REAL offsets, so the eventual
// Range still covers the live text (marks included) rather than a phantom
// string. Same shape as pbpHlWsNormalize, deliberately.
function pbpHlPunctReduce(text) {
  const t = typeof text === "string" ? text : "";
  let reduced = "";
  const map = [];
  for (let i = 0; i < t.length; i++) {
    if (PBP_HL_PUNCT_RE.test(t[i])) continue;
    reduced += t[i];
    map.push(i);
  }
  return { reduced, map };
}

// Occurrence scan on the reduced stream. Returns {start, end, count} where
// start/end are REAL offsets into `text` for the FIRST occurrence and count is
// capped at 2 (the only question anyone asks is "exactly one?"; walking a
// pathological stream past that buys nothing). An empty reduced quote -- a
// quote made entirely of punctuation -- reports count 0 rather than matching
// at offset 0, which is what indexOf("") would otherwise hand back.
function _pbpHlPunctScan(text, quote) {
  const miss = { start: -1, end: -1, count: 0 };
  const a = pbpHlPunctReduce(text);
  const q = pbpHlPunctReduce(quote);
  if (!q.reduced || !a.reduced) return miss;
  let idx = a.reduced.indexOf(q.reduced);
  if (idx === -1) return miss;
  const first = idx;
  const count = a.reduced.indexOf(q.reduced, idx + 1) === -1 ? 1 : 2;
  return { start: a.map[first], end: a.map[first + q.reduced.length - 1] + 1, count };
}

// Public single-text form (the testable seam): real-text offsets for a quote
// that differs from articleText only in punctuation/whitespace, or null.
// STRICT uniqueness -- two occurrences are an ambiguity this tier refuses to
// guess at, exactly like pbpHlGlobalLocate's tie rule.
function pbpHlPunctTolerantFind(articleText, quote) {
  const r = _pbpHlPunctScan(articleText, quote);
  return r.count === 1 ? { start: r.start, end: r.end } : null;
}

// Block-pool form, mirroring pbpHlGlobalLocate's signature. Uniqueness is
// GLOBAL: a second occurrence anywhere in the pool -- same block or another
// one -- disqualifies the whole search. A per-block "unique here" rule would
// happily anchor to block B while block A held two equally good candidates.
function pbpHlPunctTolerantLocate(blocks, item) {
  const quote = item && typeof item.quote === "string" ? item.quote : "";
  if (!quote) return null;
  let hit = null;
  let total = 0;
  for (const b of (Array.isArray(blocks) ? blocks : [])) {
    const r = _pbpHlPunctScan((b && typeof b.text === "string") ? b.text : "", quote);
    if (!r.count) continue;
    total += r.count;
    if (total > 1) return null;
    hit = { n: b.n, start: r.start, end: r.end };
  }
  return total === 1 ? hit : null;
}

// ---- H5 translated-side paint gate (spec 1.3, pure/testable). An
// original-side item (no side, or side !== "tr") is always eligible here --
// its own block-existence check lives in the DOM layer. A translated-side
// item paints ONLY when the language it was recorded in (item.lang) still
// matches the language the .pb-tr block currently displays (blockTrLang, read
// off the element's data-pb-tr-lang by the DOM caller -- memo-immune, never
// from the stale settings promise).
function pbpHlItemPaints(item, blockTrLang) {
  if (!item || item.side !== "tr") return true;
  return typeof item.lang === "string" && item.lang.length > 0 && item.lang === blockTrLang;
}

// ---- H5 block-level mirror color (spec 1.5, pure/testable). Among the
// highlights in block n anchored to `side` ("orig"|"tr") that would actually
// paint (tr items gated by blockTrLang), return the color (1..5) of the
// newest by ts, else 0. pbpHlSyncMirror uses it cross-side: the .pb-tr shows
// the ORIGINAL side's color, the original block shows the TRANSLATED side's.
function pbpHlLatestColorOnSide(items, n, side, blockTrLang) {
  const list = Array.isArray(items) ? items : [];
  let best = null;
  for (const it of list) {
    if (!it || (Number(it.n) || 0) !== n) continue;
    const itSide = it.side === "tr" ? "tr" : "orig";
    if (itSide !== side) continue;
    if (side === "tr" && !pbpHlItemPaints(it, blockTrLang)) continue;
    if (!best || (Number(it.ts) || 0) > (Number(best.ts) || 0)) best = it;
  }
  if (!best) return 0;
  const c = Number(best.color) | 0;
  return (c >= 1 && c <= 5) ? c : 1;
}

// ---- H2 export: aggregation section (spec 5). Tag slugs are FIXED
// English strings (a markdown interchange format, like frontmatter)
// -- i18n only touches UI labels, never these.
const PBP_HL_SLUGS = ["#hl-yellow", "#hl-green", "#hl-blue", "#hl-red", "#hl-purple"];

// Blockquote a possibly-multi-line string: prefix every line with
// "> " (a bare "> " would print a trailing space, so an empty line
// gets just ">" instead -- both are valid CommonMark blockquote
// lines).
function _pbpHlQuoteLines(text) {
  return String(text).split("\n").map((line) => (line ? "> " + line : ">")).join("\n");
}

// items -> "## Highlights" section: one blockquote (+ optional note
// paragraph, via spec 5's blank quoted "> " line trick for a second
// paragraph) and a fixed-slug tag line per item. Empty/missing items
// -> "" (no heading at all) so Task 6's composeExport
// "no highlights -> byte-identical output" regression guard holds
// trivially.
function pbpHlComposeSection(items) {
  const list = Array.isArray(items) ? items.filter((it) => it && typeof it.quote === "string" && it.quote) : [];
  if (!list.length) return "";
  const groups = list.map((it) => {
    let block = _pbpHlQuoteLines(it.quote);
    if (it.note) block += "\n>\n" + _pbpHlQuoteLines(it.note);
    const slug = PBP_HL_SLUGS[(Number(it.color) | 0) - 1] || PBP_HL_SLUGS[0];
    // H5 (spec 1.6): a translated-side highlight prints its own-language quote,
    // tagged so a mixed-language export is unambiguous. Original items get no
    // tag -> byte-identical to today (regression guard holds).
    const tag = (it.side === "tr" && it.lang) ? " [tr:" + it.lang + "]" : "";
    return block + "\n\n" + slug + tag;
  });
  return "## Highlights\n\n" + groups.join("\n\n");
}

// ---- Opportunistic inline marking (spec 5). "Protected" spans are
// fenced code blocks (```...```) and inline code spans (`...`) --
// matches inside either are never wrapped. ponytail: this is a
// substring/regex scan, not a real CommonMark tokenizer (no nested
// fence-length counting, no multi-line inline spans); good enough
// for "is this quote inside SOME code span" -- upgrade to
// md-convert's real parser only if that ceiling is ever hit in
// practice. Trap (Important-1): an UNCLOSED fence at EOF has no
// closing ``` for the first branch to find, so WITHOUT a dedicated
// branch the alternation falls through to the inline-code branch,
// which greedily swallows just the fence opener's first two
// backticks as an empty `` span -- leaving everything after the
// fence opener (to end of document) completely unprotected. Per
// CommonMark, an unclosed fence runs to end of document, so the
// middle branch below closes that gap; it MUST stay ordered AFTER
// the closed-fence branch so a real closer still wins when one
// exists (alternation tries branches left-to-right per start index).
function _pbpHlProtectedRanges(md) {
  const ranges = [];
  const re = /```[\s\S]*?```|```[\s\S]*$|`[^`\n]*`/g;
  let m;
  while ((m = re.exec(md))) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

function _pbpHlInProtected(ranges, start, end) {
  return ranges.some(([a, b]) => start < b && end > a);
}

// md, items -> md with each item's quote wrapped in "==...==" IFF it
// matches verbatim exactly ONCE outside any protected span. Zero or
// multiple (ambiguous) matches -> that item is skipped (spec 5: the
// aggregation section is the always-complete record; this is
// best-effort on top, zero data loss either way). Overlapping wraps
// across items are resolved by keeping the earliest and dropping the
// rest -- also treated as "ambiguous".
function pbpHlInlineMark(md, items, view) {
  const text = typeof md === "string" ? md : "";
  let list = Array.isArray(items) ? items : [];
  // H5 (spec 1.6): filter by the translation view being exported. orig -> only
  // original-side items; tr -> only translated-side items (fixes the old
  // tr-only export silently dropping every == mark, because an orig-language
  // quote never matched the translated-only body); bilingual/undefined ->
  // both sides (each quote matches its own language's text in the interleaved
  // body). Legacy 2-arg callers pass view=undefined -> unchanged.
  if (view === "orig") list = list.filter((it) => it && it.side !== "tr");
  else if (view === "tr") list = list.filter((it) => it && it.side === "tr");
  if (!text || !list.length) return text;
  const protectedRanges = _pbpHlProtectedRanges(text);
  const wraps = [];
  for (const it of list) {
    if (!it || typeof it.quote !== "string" || !it.quote) continue;
    const quote = it.quote;
    let hit = null;
    let count = 0;
    let idx = text.indexOf(quote);
    while (idx !== -1) {
      const end = idx + quote.length;
      if (!_pbpHlInProtected(protectedRanges, idx, end)) {
        count++;
        hit = { start: idx, end };
      }
      idx = text.indexOf(quote, idx + 1);
    }
    if (count === 1) wraps.push(hit);
  }
  if (!wraps.length) return text;
  wraps.sort((a, b) => a.start - b.start);
  const kept = [];
  let lastEnd = -1;
  for (const w of wraps) {
    if (w.start >= lastEnd) {
      kept.push(w);
      lastEnd = w.end;
    }
  }
  let out = "";
  let pos = 0;
  for (const w of kept) {
    out += text.slice(pos, w.start) + "==" + text.slice(w.start, w.end) + "==";
    pos = w.end;
  }
  out += text.slice(pos);
  return out;
}

// ---- Notebook list model (spec 2.1, pure/testable): document order (n asc,
// ts asc within the same block) -> optional color filter -> excerpt
// truncation. Never touches Ranges/Highlights/DOM -- the DOM layer below
// (_pbpHlNotebookRender) maps this over live blockEl lookups separately.
const PBP_HL_EXCERPT_LEN = 60;

// First line of a possibly-multi-line string, truncated to
// PBP_HL_EXCERPT_LEN chars with a trailing ellipsis (U+2026, \u escape per
// the iron rule -- no literal non-ASCII in code) ONLY when it actually
// exceeds the limit; exactly at the limit stays bare (spec: truncate + ellipsis
// only past the 60-char cutoff, not at it).
function _pbpHlExcerpt(text) {
  const first = String(text).split("\n")[0];
  return first.length > PBP_HL_EXCERPT_LEN
    ? first.slice(0, PBP_HL_EXCERPT_LEN) + "\u2026"
    : first;
}

// items -> notebook rows, document order, optionally filtered by color.
// colorFilter: a Set of enabled colors (1..5), or null/undefined meaning
// "all colors" (spec 2.2 default all-on). noteExcerpt is null (not "")
// when the item's note is empty, so DOM callers can tell "no note line"
// from "an empty-string note line" with one falsy check.
function pbpHlNotebookModel(items, colorFilter) {
  const list = Array.isArray(items) ? items.filter((it) => it && typeof it.quote === "string") : [];
  const filtered = colorFilter
    ? list.filter((it) => colorFilter.has((it.color >= 1 && it.color <= 5) ? it.color : 1))
    : list.slice();
  filtered.sort((a, b) => {
    const dn = (Number(a.n) || 0) - (Number(b.n) || 0);
    return dn !== 0 ? dn : (Number(a.ts) || 0) - (Number(b.ts) || 0);
  });
  return filtered.map((it) => ({
    id: it.id,
    item: it,
    color: (it.color >= 1 && it.color <= 5) ? it.color : 1,
    excerpt: _pbpHlExcerpt(it.quote),
    noteExcerpt: it.note ? _pbpHlExcerpt(it.note) : null,
  }));
}

// ---- Save-answer-as-note text join (H4 spec 2.2, pure/testable): appended
// to an item's note by the DOM-layer pbpHlAttachNote below. A blank note (or
// one that is only whitespace) is replaced outright; a non-empty note gets
// the new answer appended after a blank line, so multiple saved answers read
// as separate paragraphs.
function pbpHlAppendNoteText(existing, answer) {
  const e = typeof existing === "string" ? existing : "";
  const a = typeof answer === "string" ? answer : "";
  return e.trim() ? e + "\n\n" + a : a;
}

// ---- Account scoping (roadmap #19, approved 2026-08-29). Each item MAY carry
// a non-secret owner scope (pbpDictOwnerScope shape, "acct_<name>"). Rule:
// ownerless items (legacy, or made while logged out) are visible to everyone;
// owned items only to their owner. Filtering happens at DISPLAY time only —
// _pbpHlCommit's read-modify-write always carries the full stored array, so a
// filtered view can never write another account's items out of storage. Pure.
function pbpHlItemVisibleFor(item, owner) {
  const o = (item && typeof item.owner === "string") ? item.owner : "";
  return !o || o === String(owner || "");
}
function pbpHlVisibleItems(items, owner) {
  return Array.isArray(items) ? items.filter((it) => pbpHlItemVisibleFor(it, owner)) : [];
}

// ---- Cross-writer change detection (pure/testable). storage.onChanged fires
// for THIS page's own writes too, and absorbing one of those would re-derive
// every Range on every save. Compared field by field over everything a writer
// can change after creation (id / n / quote / color / note / owner); ts, fp,
// side and lang are stamped once at creation and travel with the id. owner is
// NOT in that immutable set: the one-shot claim migration rewrites it on
// existing items, and skipping that echo left an open reader's raw mirror
// stale — the account filter then kept showing the old account's items until
// reload (Codex retrospective Top 1). Order counts: a reordered list is a
// real rewrite by someone else, worth re-absorbing.
// Anything that is not a pair of arrays is "not the same" -- callers use this
// only to SKIP work, so the safe answer is to do the work.
function pbpHlItemsSame(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] || {};
    const y = b[i] || {};
    if (x.id !== y.id
      || (Number(x.n) || 0) !== (Number(y.n) || 0)
      || x.quote !== y.quote
      || (Number(x.color) || 0) !== (Number(y.color) || 0)
      || (x.note || "") !== (y.note || "")
      || (x.owner || "") !== (y.owner || "")) return false;
  }
  return true;
}

// ============================================================
// DOM / UI layer. Lazily mounted: pbpHlInit runs on "pbp:rendered"
// (same pattern as pbpTrInit / pbpAskInit).
// ============================================================

// ---- Storage (storage.local only; highlights are permanent user data,
// never routed through ai-cache.js's LRU/TTL cache) ----
function _pbpHlKey(url) {
  return "pbp_hl_" + pbpAiHash(String(url || ""));
}

// chrome.storage offers no compare-and-swap: get and set are two independent
// trips, so every read-modify-write has a lost-update window, and that window
// is not this page's to close alone. popup/background open a NEW reader tab per
// preview (they never reuse one) and library.html rewrites the same records, so
// two writers on one key is ordinary -- and a promise queue only orders the
// writer that owns it. Web Locks are origin-scoped and every extension page
// plus the MV3 worker share one origin (the same property shared.js's
// pbpWithSecretStorageLock relies on), so a lock NAMED AFTER THE RECORD makes
// get -> patch -> set atomic against every other context. Named per record, not
// once globally: highlighting article A must never wait on article B.
function _pbpHlLockName(url) {
  return "pbp-hl:" + _pbpHlKey(url);
}

let _pbpHlLockWarned = false;

// library-notes.js and options-backup.js hold the SAME name around their own
// writes; these files keep separate copies of this helper on purpose
// (isolated script contexts, no shared module) -- the contract between them
// is the lock NAME, so _pbpHlLockName, _pbpNotesRecordLockName and
// pbpBackupHighlightLockName must keep producing the same string for the
// same storage key. notes-sync.js uses the same prefix for remote merges and durable queue updates.
//
// Degrades to a bare call where Web Locks are missing (direct-open test pages,
// insecure contexts): this page's own queue still orders its own writes, which
// is exactly the guarantee that existed before. Says so once -- silently
// dropping to a weaker guarantee is the swallowed degradation the repo's
// leave-a-trace rule exists for.
function _pbpHlWithRecordLock(url, work) {
  const locks = typeof navigator !== "undefined" && navigator.locks;
  if (locks && typeof locks.request === "function") return locks.request(_pbpHlLockName(url), work);
  if (!_pbpHlLockWarned) {
    _pbpHlLockWarned = true;
    console.warn("[hl] Web Locks unavailable: highlight writes are serialised within this page only");
  }
  return Promise.resolve().then(work);
}

// Returns the record's items, [] when this page has no record yet, or NULL
// when the record must not be written -- the read ITSELF failed, chrome.storage
// is absent (as on file://), or a record EXISTS but has a shape this code
// cannot interpret. Only _pbpHlCommit wants that third answer, and it MUST have
// it: any of those degraded to [] would be patched and written straight back,
// erasing every highlight on the page -- the exact loss the commit path exists
// to prevent. Only `undefined` means "no record": that is what get() hands back
// for a key nobody has written, and it is the one case where starting from an
// empty list destroys nothing.
async function _pbpHlLoadStrict(url) {
  if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return null;
  try {
    const key = _pbpHlKey(url);
    const d = await chrome.storage.local.get(key);
    const rec = d && d[key];
    if (rec === undefined) return [];
    if (!rec || typeof rec !== "object" || Array.isArray(rec) || !Array.isArray(rec.items) ||
        rec.items.some((it) => !it || typeof it !== "object" || Array.isArray(it))) {
      // Shape only -- never the record's contents, which are reading notes.
      console.warn("[hl] stored highlight record has an unusable shape; refusing to overwrite it",
        Array.isArray(rec) ? "array" : typeof rec);
      return null;
    }
    if (!pbpHighlightArticleMatches(rec, url)) {
      console.warn("[hl] highlight slot belongs to another article; refusing to overwrite it");
      return null;
    }
    return rec.items;
  } catch (e) {
    console.warn("[hl] highlight read failed", e && e.name, e && e.message);
    return null;
  }
}

// Degrades to [] on any storage failure or when chrome.storage is absent
// (file:// tests) -- spec 6: a storage read failure silently disables
// highlighting for this page instead of crashing. Mount path only; a WRITE
// must go through _pbpHlLoadStrict.
async function _pbpHlLoad(url) {
  return (await _pbpHlLoadStrict(url)) || [];
}

// Single-key read-modify-write: caller passes the FULL current items array.
// Synced deletions retain an invisible record carrying their tombstones;
// records never enrolled in sync can still be removed outright. On write
// failure, toasts via btn if given, else the #copy-status live region;
// never throws.
async function _pbpHlSave(url, items, btn, owner = _pbpHlOwner) {
  if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return false;
  const key = _pbpHlKey(url);
  try {
    // url/title ride the record because the key is a one-way hash of the url:
    // without them an aggregate "all pages with notes" view cannot name the
    // page. Records saved before this field existed self-heal on next save.
    const title = (_pbpHlState && _pbpHlState.title) || "";
    const record = { v: 1, url: String(url || ""), title, items };
    if (typeof pbpNotesWriteRecord === "function") {
      const revision = _pbpHlOwnerRevision;
      await pbpNotesWriteRecord(key,record,owner,{locked:true,getCurrentOwner:async()=>{
        const current=await _pbpHlLiveOwner();
        return current !== null && !_pbpHlOwnerPending && revision===_pbpHlOwnerRevision ? current : null;
      }});
    } else if (!items.length) await chrome.storage.local.remove(key);
    else await chrome.storage.local.set({ [key]: record });
    return true;
  } catch (_diagErr) { console.warn("[md-highlight] save failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error"); 
    _pbpHlFailure("hlSaveFailed", btn);
    return false;
  }
}

// Owner scope for stamping and display filtering. Resolved in pbpHlInit and
// refreshed by the account-switch branch at the bottom of this file; "" =
// logged out ("ownerless" normalizes to it). Pending or failed resolution
// hides even legacy items and blocks edits until a fresh read succeeds.
// This is a DISPLAY cache: no write may trust it, because the refresh is
// async and its own re-read can fail — _pbpHlLiveOwner gates every commit.
let _pbpHlOwner = "";
let _pbpHlOwnerRevision = 0;
let _pbpHlOwnerPending = false;
let _pbpHlAuthFlags = null;
// Last known FULL stored items array (unfiltered). The onChanged echo
// comparison must run raw-vs-raw: _pbpHlState.items is the filtered display
// set and would spuriously differ from every echo once foreign items exist.
let _pbpHlRawItems = null;

let _pbpHlWriteQueue = Promise.resolve();

function _pbpHlQueueWrite(fn) {
  const run = _pbpHlWriteQueue.catch(() => { /* swallow-ok: reset serial promise queue tail after handled operation */ }).then(fn);
  _pbpHlWriteQueue = run.catch(() => { /* swallow-ok: reset serial promise queue tail after handled operation */ });
  return run;
}

// The content this page most recently handed to storage. The onChanged echo of
// our own write can arrive BEFORE _pbpHlSave's promise resolves, so the
// listener at the bottom of this file cannot recognise it by comparing against
// _pbpHlState.items alone -- that array is only swapped in once the save
// returns.
let _pbpHlEchoItems = null;

// Invalidate synchronously, before either routing or owner storage can await.
// Only the newest refresh may publish; a failed refresh stays empty until a
// later successful read establishes the effective account again.
async function _pbpHlRefreshOwner() {
  const revision = ++_pbpHlOwnerRevision;
  _pbpHlOwnerPending = true;
  _pbpHlOwner = "";
  _pbpHlAuthFlags = null;
  _pbpHlEchoItems = null;
  // Clear the binding before hidePopover blurs the note textarea: this note
  // belongs to the account being left and must not be rescued into storage.
  _pbpHlCardItemId = null;
  if (_pbpHlCard) { try { _pbpHlCard.hidePopover(); } catch (_) { /* swallow-ok: popover state transition or selector guard on detached/closed element */ } }
  _pbpHlHideBar();
  _pbpHlBarRange = null;
  if (_pbpHlState) {
    _pbpHlState.items = [];
    try { pbpHlRestore(); } catch (_) { /* swallow-ok: clearing highlights during owner switch tolerates partial DOM state */ }
    try { _pbpHlNotebookRender(); } catch (_) { /* swallow-ok: clearing notebook list during owner switch tolerates partial DOM state */ }
  }
  try {
    const flags = await pbpReadSecretSyncState({ persistInferredState: false });
    if (revision !== _pbpHlOwnerRevision) return;
    _pbpHlAuthFlags = flags;
    const raw = await pbpVocabCurrentOwner();
    if (revision !== _pbpHlOwnerRevision) return;
    _pbpHlOwner = (raw && raw !== "ownerless") ? String(raw) : "";
    _pbpHlOwnerPending = false;
    for (const dk of [..._pbpHlUnsavedNotes.keys()]) {
      if (!dk.startsWith(_pbpHlOwner + "\u0000")) _pbpHlUnsavedNotes.delete(dk);
    }
    if (_pbpHlState) {
      _pbpHlState.items = pbpHlVisibleItems(_pbpHlRawItems || [], _pbpHlOwner);
      try { pbpHlRestore(); } catch (_) { /* swallow-ok: highlight restore after owner refresh tolerates partial DOM state */ }
      try { _pbpHlNotebookRender(); } catch (_) { /* swallow-ok: notebook render after owner refresh tolerates partial DOM state */ }
    }
  } catch (e) {
    if (revision !== _pbpHlOwnerRevision) return;
    console.warn("pbp: highlight owner read failed", e && e.name, e && e.message);
  }
}

// The account this page is allowed to write for, read live rather than taken
// from _pbpHlOwner: the switch branch that refreshes that cache is async, and
// its own settings read can fail outright, so a commit that trusted the cache
// could still land in the account the reader has already left. null means "the
// account could not be established" and callers treat it as a mismatch
// (fail-closed, same shape as md-dict.js's pre-write re-check). When the helper
// is absent altogether — a test page loading this file on its own — the cached
// scope stands: there is no account for it to disagree with.
// One settings read per commit, paid inside the record lock. That is the right
// trade at user-action frequency (a note saved, a colour switched, one delete),
// where the read is far cheaper than the storage round trip it guards. A future
// BATCH writer must not inherit it per item: hoist one read to the top of the
// batch and pass the owner in, or a hundred-item pass buys a hundred reads.
async function _pbpHlLiveOwner() {
  if (typeof pbpVocabCurrentOwner !== "function") return _pbpHlOwner;
  try {
    const raw = await pbpVocabCurrentOwner();
    return (raw && raw !== "ownerless") ? String(raw) : "";
  } catch (e) {
    console.warn("pbp: highlight owner re-read failed", e && e.name, e && e.message);
    return null;
  }
}

// Sole commit path: re-read storage INSIDE the queue and apply this page's
// intent by item.id. Never treat _pbpHlState.items as authoritative -- another
// reader tab (popup/background open a NEW tab per preview, they never reuse
// one) or library.html may have changed the record since this page loaded, and
// writing the in-memory array back wholesale would resurrect what they deleted
// and delete what they added. Same discipline as the fresh-read guard in
// library-notes.js's batch delete.
//
// patch(stored) -> the next full items array, or null to abandon the write.
// The queue still serialises this page's own writes; the re-read is what makes
// a write correct against every OTHER writer -- and the record lock around the
// whole read-modify-write is what keeps that re-read fresh until the set lands.
// A fresh read WITHOUT the lock only narrows the window: two contexts can still
// both read X, compute X+A and X+B, and have the later set erase the earlier.
async function _pbpHlCommit(patch, btn) {
  const ownerRevision = _pbpHlOwnerRevision;
  return _pbpHlQueueWrite(async () => {
    if (!_pbpHlState || _pbpHlOwnerPending || ownerRevision !== _pbpHlOwnerRevision) return false;
    const url = _pbpHlState.url;
    return _pbpHlWithRecordLock(url, async () => {
      // Mount can have swapped state out while we waited for the lock.
      if (!_pbpHlState || _pbpHlState.url !== url || _pbpHlOwnerPending || ownerRevision !== _pbpHlOwnerRevision) return false;
      const stored = await _pbpHlLoadStrict(url); // fresh, not pbpHlInit's snapshot
      if (!stored) { _pbpHlFailure("hlSaveFailed", btn); return false; } // unreadable: [] here would wipe the page
      const next = patch(stored);
      if (!next) return false;
      // Account gate on the WRITE, not only on the display (AGENTS.md: owner is
      // re-validated on reads, async write-backs and UI commits alike). The
      // display filter cannot cover this path -- patch() is handed the FULL
      // stored array and every edit path resolves its target by id inside it --
      // so a card, a bar or an in-flight AI answer left over from before an
      // account switch would otherwise still write a note, a colour or a delete
      // into the previous account's items, invisibly to the account now logged
      // in. Stated as an invariant instead of a per-caller check: whatever the
      // patch did, the items this account cannot SEE must come back byte-
      // identical, in the same order. Ownerless legacy items belong to whoever
      // is reading and stay editable (pbpHlItemVisibleFor's documented rule).
      const liveOwner = await _pbpHlLiveOwner();
      if (liveOwner === null || _pbpHlOwnerPending || ownerRevision !== _pbpHlOwnerRevision) return false;
      const hiddenBefore = stored.filter((it) => !pbpHlItemVisibleFor(it, liveOwner));
      const hiddenAfter = next.filter((it) => !pbpHlItemVisibleFor(it, liveOwner));
      if (!pbpHlItemsSame(hiddenBefore, hiddenAfter)) {
        // A refused write is otherwise indistinguishable from a no-op; leave a
        // trace. The reason only -- no ids, no owner, no quote or note text.
        console.warn("pbp: highlight write refused, it would change items owned by another account");
        return false;
      }
      _pbpHlEchoItems = next;
      const ok = await _pbpHlSave(url, next, btn, liveOwner);
      if (!ok) { _pbpHlEchoItems = null; return false; } // nothing was written: a later foreign write of this exact content is NOT an echo
      _pbpHlRawItems = next;
      _pbpHlState.items = _pbpHlOwnerPending ? [] : pbpHlVisibleItems(next, _pbpHlOwner);
      // A dispatched write may finish after an account refresh. Its caller
      // must not paint a newly created range or reopen the previous card.
      return !_pbpHlOwnerPending && ownerRevision === _pbpHlOwnerRevision;
    });
  });
}

async function _pbpHlLastColorGet() {
  if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return 1;
  try {
    const d = await chrome.storage.local.get({ pbp_hl_last_color: 1 });
    const c = Number(d.pbp_hl_last_color);
    return (c >= 1 && c <= 5) ? c : 1;
  } catch (_) { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */  return 1; }
}

async function _pbpHlLastColorSet(color) {
  if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
  try { await chrome.storage.local.set({ pbp_hl_last_color: Number(color) || 1 }); } catch (_) { /* swallow-ok: advisory local UI state/preference persistence degrades without interrupting reader */ }
}

// Write-failure toast (spec 6: a save failure must toast, not fail silently
// -- reuse the existing feedback mechanism). When a button is available
// (bar color dot / note button), reuse
// flashButtonLabel like send/X2 do. A keyboard write (H/N/1-5) pairs
// the page's existing #copy-status live region with a visual notice.
//
// Not every button can take that flash: flashButtonLabel writes .btn-label when
// the button has one and falls back to btn.textContent when it does not -- which
// on an icon-only button REPLACES the SVG with text and then "restores" it as
// "" (btn.textContent of an svg is empty), leaving the control permanently
// blank. Most buttons that reach this toast are icon-only (the bar's colour
// dots, the note/delete buttons), so flash only what survives it: a .btn-label
// wrapper, or a button whose label really is plain text. Everything else falls
// back to #copy-status -- the same live region flashButtonLabel itself
// announces through, so only the inline flash is lost.
//
// "Plain text" means text is actually there: the bar's colour dots
// (.pb-hl-dot) and the card's (.hl-card-dot) are EMPTY buttons -- a 22px
// swatch drawn by CSS background + a ::before hit pad, no child element and no
// text node -- so childElementCount === 0 alone would hand them the flash and
// stuff "save failed" into a round swatch (button content is not clipped, the
// dot row blows out for 1.5s). Require real text, not merely the absence of
// children.
function _pbpHlCanFlashLabel(btn) {
  if (!btn) return false;
  if (btn.querySelector(".btn-label")) return true;
  return btn.childElementCount === 0 && !!(btn.textContent || "").trim();
}

// Visible half of the fallback branch. #copy-status is .sr-only (1px +
// clip-path), so the announcement above reaches screen readers and NOBODY
// else -- and the fallback is where every highlight button ends up, which
// left a failed write with no on-screen trace at all: the swatch kept its
// old colour, the card stayed open, and the user just clicked again. Reuse
// the one-shot .xp-flash-fail inset border pulse md-preview.css already
// defines for exactly this ("icon-only foot buttons ... failure feedback is
// a fading border pulse plus the #copy-status announcement"), as md-dict.js
// and md-ask.js do on their own icon-only buttons. Buttons that CAN take
// flashButtonLabel never get here: the label swap is their visible half.
function _pbpHlFlashFail(btn) {
  if (!btn || !btn.classList) return;
  // The creation paths dismiss the selection bar before the write starts (the
  // selection dies the moment the popover takes over), so by the time a quota
  // or unreadable-record failure comes back its swatch is off screen and a
  // pulse there would be shown to nobody. Bring the bar back over the range it
  // was last shown for -- the popover and its buttons are memoized, so this is
  // the same node the caller handed us, and the retry lands on the same
  // selection. Only for the bar: every other anchor (card swatches, the
  // note/delete buttons) is already on screen when its failure returns.
  if (_pbpHlBarEl && _pbpHlBarLastShown && _pbpHlBarLastShown.range
    && _pbpHlBarEl.contains(btn) && !_pbpHlBarEl.matches(":popover-open")) {
    try { _pbpHlShowBar(_pbpHlBarLastShown.range, _pbpHlBarLastShown.timeline); } catch (_) { /* swallow-ok: popover state transition or selector guard on detached/closed element */ }
  }
  btn.classList.remove("xp-flash-fail");
  void btn.offsetWidth; // restart the pulse on a repeat failure
  btn.classList.add("xp-flash-fail");
}

// A keyboard write has no swatch or button to flash. Keep #copy-status
// as the only live region and leave other callers' inline feedback alone.
function _pbpHlFailure(key, btn) {
  const message = t(key);
  _pbpHlToast(message, btn);
  if (!btn) window.pbpReaderNotice?.("highlight", message, "error");
}

function _pbpHlToast(msg, btn) {
  if (typeof flashButtonLabel === "function" && _pbpHlCanFlashLabel(btn)) { flashButtonLabel(btn, msg); return; }
  const el = document.getElementById("copy-status");
  if (el) {
    el.textContent = msg;
    setTimeout(() => { if (el.textContent === msg) el.textContent = ""; }, 1500);
  }
  _pbpHlFlashFail(btn);
}

// ---- Init + restore ----
const PBP_HL_COLORS = [1, 2, 3, 4, 5];
// State shape: { url, title, items, ranges: {id -> {color, range}},
// degraded: {id -> true}, resolvedN: {id -> n'}, orphans: {id -> true} }.
// resolvedN/orphans are RUNTIME-ONLY re-anchoring results (anchoring
// round): resolvedN records which block an item actually painted in this
// render (usually item.n; different after global relocation), orphans
// marks orig-side items whose quote could not be found anywhere. Item
// STORAGE never learns about either -- writing a heuristic n' back would
// destroy the original selector on the first mis-anchor (highlights are
// permanent user data, see _pbpHlSave).
let _pbpHlState = null;
let _pbpHlInitInFlight = false; // pbpHlInit re-entry latch (T5 review F1)

// ---- In-place article replacement fences (see the two handlers at the
// bottom of this file). _pbpHlArticleRev counts replacements monotonically;
// _pbpHlPunctArmedRev records the revision an AI punctuation pass produced.
//
// The tolerant relocation tier is armed for a REVISION, not for a single
// restore pass, and that is deliberate: after the punctuation commit, every
// later pbpHlRestore in that article (a color switch, a delete, a translated
// layer rebuild) has to re-derive the same Ranges from the same stored
// quotes, so a one-shot arm would paint the highlights once and orphan them
// on the reader's next click. The moment ANY further replacement lands the
// counter advances and the arm no longer matches -- a track switch therefore
// disarms it before its (possibly different-language) article is ever
// searched.
let _pbpHlArticleRev = 0;
let _pbpHlPunctArmedRev = -1;
// "the page's one-shot article runtime actually ran" -- see the retry gate in
// _pbpHlOnArticleReplaced.
let _pbpHlRendered = false;

function _pbpHlPunctTolerant() {
  return _pbpHlPunctArmedRev === _pbpHlArticleRev;
}

// Effective block for an item THIS render: the relocation result when one
// exists, else the stored n. Every DOM consumer (jump/card/rect/observer
// re-anchor) must resolve through this, or the paint lands in the new
// block while clicks chase the old one.
function _pbpHlEffN(item) {
  const r = _pbpHlState && _pbpHlState.resolvedN;
  const id = item && item.id;
  return (r && id && r[id] != null) ? r[id] : (item ? item.n : 0);
}

// Fingerprint of the CURRENT render's block list, from the same frozen
// pbpAiTextOf snapshots used at creation time (never live textContent --
// hljs/KaTeX rewrites would make creation-fp and restore-fp of identical
// content disagree). Computed once per restore pass / per creation batch.
function _pbpHlCurrentFp() {
  try {
    return pbpHlFpOfBlocks(pbpAiBlocks().map((b) => {
      const el = pbpAiBlockEl(b.n);
      return [(el && el.tagName) || "", pbpAiTextOf(b.n)];
    }));
  } catch (_) { /* swallow-ok: callee manages its own UI error state and owner fences; suppress duplicate unhandled rejection */  return ""; }
}

async function pbpHlInit(detail) {
  const view = document.getElementById("rendered-view");
  // _pbpHlState is only assigned AFTER the storage read below, so two calls
  // landing inside one read (a second article-replaced during the first's
  // await -- reachable since the replaced retry, T5 review F1) would both
  // pass the state guard and both reach _pbpHlBindInteractions, duplicating
  // its anonymous listeners. The in-flight latch closes that window; it
  // releases in finally so a bailed init never wedges the retry path.
  if (!view || _pbpHlState || _pbpHlInitInFlight) return;
  // D10 guard 2 (never unconditionally re-index): only take the first-index
  // path when there is BOTH no index yet AND no .pb-tr sentinel (meaning
  // translation never ran and never indexed either); otherwise, if the
  // index is still empty after that, bail without mounting rather than
  // touching pbpAiIndexBlocks a second time.
  if (!pbpAiBlocks().length) {
    if (!view.querySelector(".pb-tr")) pbpAiIndexBlocks(view);
    if (!pbpAiBlocks().length) return;
  }
  _pbpHlCurrentFp(); // Freeze pre-KaTeX block snapshots synchronously before storage awaits yield to rAF
  _pbpHlInitInFlight = true;
  try {
    const url = String((detail && detail.url) || "");
    const title = String((detail && detail.title) || "");
    // Mount the rail section NOW, in the same task as pbp:rendered (the other
    // rail sections mount there too): waiting for the reads below would let
    // the article paint first and then push Export and Contents down. It
    // renders in its pending shape until _pbpHlState exists.
    try { _pbpHlNotebookRender(); } catch (_) { /* swallow-ok: optional cross-module UI sync or DOM restore guard during article/view transitions */ }
    await _pbpHlRefreshOwner();
    _pbpHlRawItems = await _pbpHlLoad(url);
    const items = _pbpHlOwnerPending ? [] : pbpHlVisibleItems(_pbpHlRawItems, _pbpHlOwner);
    _pbpHlState = { url, title, items, ranges: Object.create(null), degraded: Object.create(null), resolvedN: Object.create(null), orphans: Object.create(null) };
    pbpHlRestore();
    // Restored-from-storage highlights must reach the rail list right away --
    // storage.local.get fires no onChanged, so without this call the section
    // would sit in its pending shape until the session's first mutation.
    _pbpHlNotebookRender();
    _pbpHlBindInteractions(view); // Task 4
  } finally {
    _pbpHlInitInFlight = false;
  }
}

// Build (or rebuild) one item's Range: locate the quote in blockText, map
// the found offsets to a live Range via ask's _pbpAskRangeFromOffsets
// (md-ask.js:697); zero/no match degrades to the whole block (spec 3).
// blockText is passed in by the caller so normal restore (frozen
// pbpAiTextOf cache) and re-anchor (live blockEl.textContent) share this
// one code path with the correct text source for each (spec 3: anchor
// text and mapping text must always come from the same source).
function _pbpHlBuildRange(item, blockEl, blockText) {
  const loc = pbpHlLocate(blockText, item);
  let range = loc ? _pbpAskRangeFromOffsets(blockEl, loc.start, loc.end) : null;
  if (!range) {
    range = document.createRange();
    range.selectNodeContents(blockEl);
    _pbpHlState.degraded[item.id] = true;
  } else {
    delete _pbpHlState.degraded[item.id];
  }
  return range;
}

// M1 hardening (spec sec.3): the locate-text source for a FULL pbpHlRestore
// rebuild pass. A block flagged dataset.pbHlWatched contains pre/math and
// may already have been rewritten by hljs/KaTeX (or may be rewritten
// shortly) -- either way its blockEl.textContent, not the frozen
// pbpAiTextOf(n) snapshot taken before any such rewrite, is the source of
// truth once the flag is set: relocating a quote against the frozen text
// while _pbpAskRangeFromOffsets maps the result onto the LIVE tree can
// mis-anchor or wrongly degrade. Mirrors _pbpHlReanchorBlock's own
// textContent discipline (line 418 in this file) so both rebuild paths
// agree on which text is authoritative for a watched block. Plain
// (non-watched) blocks are byte-for-byte unaffected: they still resolve to
// pbpAiTextOf, exactly as before this change.
function _pbpHlLocateTextFor(blockEl, n) {
  return (blockEl.dataset.pbHlWatched || (blockEl.querySelector && blockEl.querySelector(".katex, math")))
    ? (blockEl.textContent || "")
    : pbpAiTextOf(n);
}

// Idempotent full rebuild (spec 3): clears every pbp-hl-* Highlight and
// rebuilds all 5 from _pbpHlState.items. Safe to call more than once (a
// second call just re-clears + re-derives from the same items array).
function pbpHlRestore() {
  if (typeof Highlight !== "function" || typeof CSS === "undefined" || !("highlights" in CSS)) return;
  for (const c of PBP_HL_COLORS) CSS.highlights.delete("pbp-hl-" + c);
  if (!_pbpHlState) return;
  _pbpHlState.ranges = Object.create(null);
  _pbpHlState.degraded = Object.create(null);
  _pbpHlState.resolvedN = Object.create(null);
  _pbpHlState.orphans = Object.create(null);
  // Anchoring round: item.fp (creation-time block fingerprint) picks the
  // orig-side path. fp EQUAL -> content unchanged, trust item.n exactly as
  // before (0-hit still whole-block degrades: only the hljs-rewrite edge
  // can cause it). fp DIFFERENT -> the page drifted; item.n is not
  // trustworthy even when the quote happens to occur there (an unrelated
  // block may have inherited the old n), so go straight to the strict
  // global search. LEGACY (no fp) -> unknown drift: keep the old in-block
  // behavior when it finds the quote (unchanged pages keep painting
  // exactly as before this round), but a miss now falls through to the
  // global search instead of mis-painting a whole possibly-wrong block.
  // Global search failure = orphan (runtime flag; storage untouched,
  // surfaced by the Notebook's count-gated note instead of vanishing).
  const currentFp = _pbpHlCurrentFp();
  let _origBlocks = null; // lazy: most restores never need the global pool
  // Pool text via _pbpHlLocateTextFor, NOT bare pbpAiTextOf: a watched
  // (hljs/KaTeX-rewritten) block's frozen snapshot can yield offsets that
  // are valid against the LIVE tree but point at the wrong characters
  // (Codex acceptance HIGH-2) -- same same-source rule the single-block
  // paths already follow.
  const origBlocks = () => _origBlocks
    || (_origBlocks = pbpAiBlocks().map((b) => {
      const el = pbpAiBlockEl(b.n);
      return { n: b.n, text: el ? _pbpHlLocateTextFor(el, b.n) : "" };
    }));
  const byColor = { 1: [], 2: [], 3: [], 4: [], 5: [] };
  for (const item of _pbpHlState.items) {
    let range = null;
    let effN = item.n;
    const isTr = item.side === "tr";
    if (isTr) {
      // H5 restore (spec 1.3): resolve the .pb-tr sibling; paint gate = it
      // exists AND still displays item.lang. Otherwise the item is
      // Notebook-only (regray + lang badge, Task 2) -- no range, no paint,
      // no error, and NEVER an orphan (an absent/other-language tr layer is
      // "not currently visible", not "lost"). Global relocation deliberately
      // does not apply to the tr side: its blocks are per-render generated
      // text keyed to source blocks, not durable content to re-find.
      const { trEl: blockEl } = _pbpHlBlockPair(item.n);
      if (!blockEl || !pbpHlItemPaints(item, blockEl.dataset.pbTrLang || "")) continue;
      // _pbpHlBuildRange degrades a 0-hit locate to the whole .pb-tr (spec 1.3).
      range = _pbpHlBuildRange(item, blockEl, blockEl.textContent || "");
    } else {
      const blockEl = pbpAiBlockEl(item.n);
      const fpEqual = typeof item.fp === "string" && item.fp && item.fp === currentFp;
      const legacy = !(typeof item.fp === "string" && item.fp);
      if (blockEl && fpEqual) {
        range = _pbpHlBuildRange(item, blockEl, _pbpHlLocateTextFor(blockEl, item.n));
      } else {
        if (blockEl && legacy) {
          const loc = pbpHlLocate(_pbpHlLocateTextFor(blockEl, item.n), item);
          if (loc) range = _pbpAskRangeFromOffsets(blockEl, loc.start, loc.end);
        }
        if (!range) {
          let g = pbpHlGlobalLocate(origBlocks(), item) || pbpHlGlobalLocateNormalized(origBlocks(), item);
          // Third and last tier, armed ONLY while the article on screen is the
          // one an AI punctuation pass produced (see _pbpHlPunctTolerant).
          // Reached only after both exact and whitespace-normalized search
          // have failed, so a highlight that still matches literally is
          // completely unaffected by it.
          let viaPunct = false;
          if (!g && _pbpHlPunctTolerant()) {
            g = pbpHlPunctTolerantLocate(origBlocks(), item);
            viaPunct = !!g;
          }
          const gEl = g ? pbpAiBlockEl(g.n) : null;
          if (gEl) {
            effN = g.n;
            range = _pbpAskRangeFromOffsets(gEl, g.start, g.end);
            // Accept only a Range whose actual text IS the quote (compared
            // whitespace-normalized, so normalized-path hits pass too): a
            // rewrite landing between pool build and mapping can produce
            // offsets that are in-bounds yet point at the wrong characters
            // (Codex acceptance HIGH-2's verification half). A punct-tier hit
            // is verified on the REDUCED stream instead -- its whole premise
            // is that the live text carries marks the stored quote predates,
            // so the whitespace-normalized comparison would reject every one
            // of them.
            const sameText = viaPunct
              ? pbpHlPunctReduce(range && range.toString()).reduced === pbpHlPunctReduce(item.quote).reduced
              : pbpHlWsNormalize(range && range.toString()).norm === pbpHlWsNormalize(item.quote).norm;
            if (range && !sameText) range = null;
            if (!range) {
              // Confident relocation but the live tree diverged from the
              // frozen snapshot (hljs/KaTeX rewrite in the NEW block):
              // whole-block degrade at the relocated position beats orphaning
              // a hit the strict rules already accepted.
              range = document.createRange();
              range.selectNodeContents(gEl);
              _pbpHlState.degraded[item.id] = true;
            }
          }
        }
        if (!range) {
          _pbpHlState.orphans[item.id] = true;
          continue;
        }
      }
    }
    const col = (item.color >= 1 && item.color <= 5) ? item.color : 1;
    byColor[col].push(range);
    _pbpHlState.ranges[item.id] = { color: col, range };
    _pbpHlState.resolvedN[item.id] = effN;
    // Only original blocks arm the hljs/KaTeX watcher (on the block the item
    // actually painted in); .pb-tr re-anchors via pbpHlReanchorTr (Step 6).
    if (!isTr) _pbpHlArmBlockObserver(pbpAiBlockEl(effN), effN);
  }
  for (const c of PBP_HL_COLORS) {
    if (byColor[c].length) CSS.highlights.set("pbp-hl-" + c, new Highlight(...byColor[c]));
  }
  if (typeof pbpHlSyncMirrorAll === "function") pbpHlSyncMirrorAll(); // H5 (spec 1.5)
}

// hljs/KaTeX rewrite pre/math blocks' text nodes on their own rAF-deferred
// pass; a Range built against pre-rewrite text detaches silently (spec 3).
// One-shot per block: arm a MutationObserver, disconnect on its first
// firing, double-rAF then re-anchor ONLY that block's items (spec 3: rebuild
// just that block's Ranges locally, never a full-page rerun). dataset flag
// guards against re-arming an already-watched block on a later
// pbpHlRestore() call.
function _pbpHlNeedsWatch(blockEl) {
  return !!(blockEl.querySelector("pre code, .katex, math") || /\$\$[\s\S]+?\$\$|\$[^$\n]+\$/.test(blockEl.textContent || ""));
}

function _pbpHlArmBlockObserver(blockEl, n) {
  if (!_pbpHlNeedsWatch(blockEl) || blockEl.dataset.pbHlWatched) return;
  blockEl.dataset.pbHlWatched = "1";
  const obs = new MutationObserver(() => {
    obs.disconnect();
    requestAnimationFrame(() => requestAnimationFrame(() => _pbpHlReanchorBlock(n)));
  });
  obs.observe(blockEl, { childList: true, subtree: true });
}

function _pbpHlReanchorBlock(n) {
  if (!_pbpHlState || typeof Highlight !== "function" || typeof CSS === "undefined" || !("highlights" in CSS)) return;
  const blockEl = pbpAiBlockEl(n);
  if (!blockEl) return;
  const liveText = blockEl.textContent || ""; // NOT pbpAiTextOf(n): that cache may be frozen pre-hljs/KaTeX (spec 3)
  for (const item of _pbpHlState.items) {
    if (item.side === "tr" || _pbpHlEffN(item) !== n) continue; // effN: a relocated item belongs to the block it PAINTED in
    // An orphan has NO resolvedN, so effN falls back to its stale item.n --
    // which can equal this n when the old block still exists with unrelated
    // content. Without this skip, _pbpHlBuildRange would degrade the orphan
    // to a whole-block paint on that wrong block while the Notebook still
    // says "couldn't be located" (Codex acceptance HIGH-1). Orphan verdicts
    // are only revisited by a full pbpHlRestore, never by this local pass.
    if (_pbpHlState.orphans[item.id]) continue;
    const prev = _pbpHlState.ranges[item.id];
    if (prev) {
      const h = CSS.highlights.get("pbp-hl-" + prev.color);
      if (h) h.delete(prev.range);
    }
    const range = _pbpHlBuildRange(item, blockEl, liveText);
    const col = (item.color >= 1 && item.color <= 5) ? item.color : 1;
    let h = CSS.highlights.get("pbp-hl-" + col);
    if (!h) { h = new Highlight(); CSS.highlights.set("pbp-hl-" + col, h); }
    h.add(range);
    _pbpHlState.ranges[item.id] = { color: col, range };
  }
}

// ---- H5 translated-layer lifecycle (spec 1.3). md-translate.js calls the
// two window hooks below via typeof guards; it never hard-depends on this
// file. All work is wrapped so a highlight failure can never break the
// translation main flow (spec 7.2). ----

// ---- H5 block-level mirror bars (spec 1.5). data-pb-hl-mirror="<1..5>" on
// the paired element; the CSS (md-preview.css) draws a 3px left border in the
// matching --hl-N color, ONLY under body.tr-bilingual / body.tr-only, so the
// original view is pixel-unchanged (spec 1.5 / 3). Cross-side: the .pb-tr
// mirrors the ORIGINAL side's highlights, the original block mirrors the
// TRANSLATED side's paintable highlights. ----
function _pbpHlSetMirror(el, color) {
  if (!el) return;
  if (color >= 1 && color <= 5) el.dataset.pbHlMirror = String(color);
  else if (el.dataset && "pbHlMirror" in el.dataset) delete el.dataset.pbHlMirror;
}

// _pbpTrFill inserts the translation immediately after the indexed source.
// Resolve the live pair once per fill: a document search here scans a growing
// article on every cache hit, and a retained node would go stale on retry.
function _pbpHlBlockPair(n) {
  const origEl = pbpAiBlockEl(n);
  const next = origEl?.nextElementSibling;
  const trEl = next?.isConnected && next.classList.contains("pb-tr")
    && next.dataset.pbTr === String(n) ? next : null;
  return { origEl, trEl };
}

function pbpHlSyncMirror(n, pair) {
  if (!_pbpHlState) return;
  const items = _pbpHlState.items;
  const { origEl, trEl } = pair || _pbpHlBlockPair(n);
  const trLang = trEl ? (trEl.dataset.pbTrLang || "") : "";
  const origColor = pbpHlLatestColorOnSide(items, n, "orig", trLang); // -> shown on the .pb-tr
  const trColor = pbpHlLatestColorOnSide(items, n, "tr", trLang);     // -> shown on the original block
  _pbpHlSetMirror(trEl, origColor);
  _pbpHlSetMirror(origEl, trColor);
}

function pbpHlSyncMirrorAll() {
  if (!_pbpHlState) return;
  // Items can vanish (account switch, delete in another tab) without their
  // blocks ever being visited below, so drop every bar first, then recompute.
  document.querySelectorAll("#rendered-view [data-pb-hl-mirror]").forEach((el) => {
    delete el.dataset.pbHlMirror;
  });
  const seen = new Set();
  for (const it of _pbpHlState.items) {
    const n = Number(it.n) || 0;
    if (!n || seen.has(n)) continue;
    seen.add(n);
    pbpHlSyncMirror(n);
  }
}

// Incremental re-anchor of block n's translated-side highlights against the
// just-(re)built .pb-tr. Mirrors _pbpHlReanchorBlock but for the tr side:
// resolve the .pb-tr, read the language it now shows, and for each tr item in
// this block delete any stale range then rebuild IFF the paint gate passes.
function _pbpHlReanchorTrBlock(n, trEl) {
  if (!_pbpHlState || typeof Highlight !== "function" || typeof CSS === "undefined" || !("highlights" in CSS)) return;
  const lang = trEl ? (trEl.dataset.pbTrLang || "") : "";
  let liveText;
  for (const item of _pbpHlState.items) {
    if (item.side !== "tr" || item.n !== n) continue;
    const prev = _pbpHlState.ranges[item.id];
    if (prev) {
      const h = CSS.highlights.get("pbp-hl-" + prev.color);
      if (h) h.delete(prev.range);
      delete _pbpHlState.ranges[item.id];
    }
    if (!trEl || !pbpHlItemPaints(item, lang)) { delete _pbpHlState.degraded[item.id]; delete _pbpHlState.resolvedN[item.id]; continue; }
    liveText ??= trEl.textContent || "";
    const range = _pbpHlBuildRange(item, trEl, liveText);
    const col = (item.color >= 1 && item.color <= 5) ? item.color : 1;
    let h = CSS.highlights.get("pbp-hl-" + col);
    if (!h) { h = new Highlight(); CSS.highlights.set("pbp-hl-" + col, h); }
    h.add(range);
    _pbpHlState.ranges[item.id] = { color: col, range };
    _pbpHlState.resolvedN[item.id] = item.n;
  }
}

function _pbpHlRefreshTrBlock(n) {
  try {
    const pair = _pbpHlBlockPair(n);
    _pbpHlReanchorTrBlock(n, pair.trEl);
    pbpHlSyncMirror(n, pair);
  } catch (_) { /* swallow-ok: a detached block cannot prevent other highlights from restoring */ }
}

// Streaming and late math/code finishes pass one block. Cache replay
// publishes a set together, so only visit marked pairs and redraw once.
function pbpHlReanchorTr(blocks) {
  if (!_pbpHlState) return;
  try {
    const batch = blocks instanceof Set;
    if (batch) {
      const marked = new Set(_pbpHlState.items.map(item => Number(item.n)));
      for (const n of marked) if (blocks.has(n)) _pbpHlRefreshTrBlock(n);
    } else _pbpHlRefreshTrBlock(blocks);
    // Row visibility follows relocated originals, mirrors use stored numbers.
    const affected = _pbpHlState.items.some(item => {
      const n = Number(item.side === "tr" ? item.n : _pbpHlEffN(item));
      return batch ? blocks.has(n) : blocks === n;
    });
    if (affected) _pbpHlNotebookRender();
  } catch (_) { /* swallow-ok: optional cross-module UI sync or DOM restore guard during article/view transitions */ }
}
window.pbpHlReanchorTr = pbpHlReanchorTr; // explicit window attach: md-translate calls it by name.

// Hook 2 (called after _pbpTrApplyTargetLang removes the whole .pb-tr layer,
// via typeof guard): every translated-side range's host element is gone. Drop
// them all from CSS.highlights, clear their degraded flags, regray the
// Notebook, recompute mirrors. Item STORAGE is untouched -- switching back to
// the original language and retranslating revives them through Hook 1.
function pbpHlTrLayerCleared() {
  if (!_pbpHlState) return;
  try {
    const canHl = typeof CSS !== "undefined" && "highlights" in CSS;
    for (const item of _pbpHlState.items) {
      if (item.side !== "tr") continue;
      const prev = _pbpHlState.ranges[item.id];
      if (prev && canHl) {
        const h = CSS.highlights.get("pbp-hl-" + prev.color);
        if (h) h.delete(prev.range);
      }
      delete _pbpHlState.ranges[item.id];
      delete _pbpHlState.degraded[item.id];
      delete _pbpHlState.resolvedN[item.id];
    }
    _pbpHlNotebookRender();
    if (typeof pbpHlSyncMirrorAll === "function") pbpHlSyncMirrorAll();
  } catch (_) { /* swallow-ok: CSS Custom Highlight API unavailable or unsupported in current engine */ }
}
window.pbpHlTrLayerCleared = pbpHlTrLayerCleared; // explicit window attach: md-translate calls it by name.

// ---- In-place article replacement (video track switch / AI punctuation /
// first-authorization promotion). md-preview.js replaces #rendered-view's
// CHILDREN and brackets the swap with pbp:article-will-replace /
// pbp:article-replaced, sharing ONE frozen detail (never mutate it). The two
// events arrive back to back in a single synchronous task, so neither handler
// may park on an await and expect the DOM it started with.
//
// Nothing is re-bound here: mouseup lives on #rendered-view itself and the
// keydown/scroll/selectionchange listeners on document/window, and the element
// #rendered-view survives the swap intact.
function _pbpHlOnArticleWillReplace(detail) {
  window.pbpReaderNotice?.("highlight", "");
  const claimed = Number(detail && detail.revision);
  _pbpHlArticleRev = (Number.isFinite(claimed) && claimed > _pbpHlArticleRev)
    ? claimed : _pbpHlArticleRev + 1;
  // FIRST, while the card still describes the item the reader was typing
  // about: _pbpHlCommitNote reads the textarea SYNCHRONOUSLY and hands the
  // write to the serialized queue, so an unsaved note survives even though the
  // swap lands long before that write resolves. Doing this after the close
  // would lose it -- the close clears the binding this read needs.
  try { _pbpHlCommitNote(); } catch (_diagErr) { console.warn("[md-highlight] pre-swap note commit threw:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error"); }
  // Then every surface holding a Range into the DOM about to be detached.
  if (_pbpHlCard) { try { _pbpHlCard.hidePopover(); } catch (_) { /* swallow-ok: popover state transition or selector guard on detached/closed element */ } }
  // The card's own "toggle" listener also clears this, but toggle is QUEUED,
  // not synchronous -- it would still be set for the whole swap.
  _pbpHlCardItemId = null;
  _pbpHlHideBar();
  _pbpHlBarRange = null;
  // The live selection itself. Every creation path (the bar's dots, the h/1-5
  // hotkeys) reads window.getSelection(); after the swap its Range points at
  // detached nodes, so a highlight created from it would be anchored to text
  // that is no longer on the page.
  try {
    const sel = window.getSelection && window.getSelection();
    if (sel && sel.rangeCount) sel.removeAllRanges();
  } catch (_) { /* swallow-ok: live DOM Selection or Range boundary may invalidate across layout mutations */ }
}

function _pbpHlOnArticleReplaced(detail) {
  // Arm the punctuation-tolerant tier for THIS revision, before the restore
  // below reads it. Strictly reason-keyed: "video-track-switch" (a different
  // language, in general) and "video-promotion" must fall through to the
  // orphan path instead, so an old-language highlight shows up in the Notebook
  // as unlocatable rather than mis-anchored into the new text.
  if (detail && detail.reason === "video-ai-punctuation") _pbpHlPunctArmedRev = _pbpHlArticleRev;
  if (!_pbpHlState) {
    // Highlights never mounted for this page -- pbpHlInit bails when the block
    // index is empty, which is exactly what an empty/fallback first article
    // gives it. Without this retry the reader would have no highlighting for
    // the rest of the session on a page whose article only ARRIVED with the
    // captions. pbpHlInit's own `if (!view || _pbpHlState) return` makes the
    // retry a no-op once state exists, and it costs one IDB read, never a
    // request.
    //
    // Gated on the article runtime having actually started: md-preview.js
    // returns before that init on an empty / extraction-error shell, and a
    // module that mounted itself there would be exactly the "looks like an
    // article, half the page is dead" state the spec warns about (its phase-2
    // continuation owns that case, not this handler).
    if (_pbpHlRendered) pbpHlInit(detail || {}).catch(() => { /* swallow-ok: optional cross-module UI sync or DOM restore guard during article/view transitions */ });
    return;
  }
  // article-replaced fires even when the swap threw, so the article may be
  // missing or half-rendered: pbpHlRestore tolerates that by construction
  // (every item simply orphans against an empty pool). It is explicitly
  // re-runnable -- it clears all five Highlight registries and re-derives
  // everything from _pbpHlState.items.
  try { pbpHlRestore(); } catch (_) { /* swallow-ok: optional cross-module UI sync or DOM restore guard during article/view transitions */ }
  // Ranges, degraded flags and orphan verdicts all just changed, and the
  // Notebook renders exactly those; it lives in the rail, outside the swapped
  // subtree, so it survives with stale contents until this runs.
  try { _pbpHlNotebookRender(); } catch (_) { /* swallow-ok: optional cross-module UI sync or DOM restore guard during article/view transitions */ }
}

// Init hookup: top-level listener registration only (no other side effects;
// the tests page loads this file on file:// and never fires the event) --
// same idiom as md-ask.js:279-283 / md-translate.js:1650-1654.
if (typeof document !== "undefined") {
  document.addEventListener("pbp:rendered", (e) => {
    _pbpHlRendered = true;
    pbpHlInit((e && e.detail) || {}).catch(() => { /* swallow-ok: callee manages its own UI error state and owner fences; suppress duplicate unhandled rejection */ });
  }, { once: true });
  // Deliberately NOT {once:true}: one page life can see any number of
  // replacements (track switch, AI punctuation, promotion).
  document.addEventListener("pbp:article-will-replace", (e) => _pbpHlOnArticleWillReplace((e && e.detail) || {}));
  document.addEventListener("pbp:article-replaced", (e) => _pbpHlOnArticleReplaced((e && e.detail) || {}));
}

// ---- Range <-> block-text-offset seam (creation side; DOM layer, not the
// pure top section, since it takes live Range/Node arguments). No existing
// "Range -> offsets" helper exists anywhere in the repo (verified: only
// _pbpAskRangeFromOffsets, the opposite direction, exists in md-ask.js) --
// this is the first one, written once here and reused by both the mouseup
// and keyboard creation paths. ----

// A Range boundary's container can be a text node (offset = character
// index) or an element (offset = child index) -- e.g. triple-click / "select
// paragraph" boundaries land on the element. Normalize either shape to a
// concrete {node: TEXT_NODE, offset} pair so the walker below only ever
// compares against text nodes.
function _pbpHlNormalizeBoundary(container, offset) {
  if (container.nodeType === Node.TEXT_NODE) return { node: container, offset };
  const child = container.childNodes[offset];
  if (child) {
    if (child.nodeType === Node.TEXT_NODE) return { node: child, offset: 0 };
    const w = document.createTreeWalker(child, NodeFilter.SHOW_TEXT);
    const t = w.nextNode();
    if (t) return { node: t, offset: 0 };
  }
  // offset points past the last child (or nothing text-bearing under it):
  // fall back to the end of container's last text descendant.
  const w2 = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let last = null, n;
  while ((n = w2.nextNode())) last = n;
  return last ? { node: last, offset: last.nodeValue.length } : { node: container, offset: 0 };
}

// Map a live Range (already known to lie within blockEl) to blockEl's raw
// textContent [start, end) offsets -- the exact inverse of ask's
// _pbpAskRangeFromOffsets (md-ask.js:697), same TreeWalker-accumulation
// technique so the two stay symmetric.
function _pbpHlOffsetsFromRange(blockEl, range) {
  const startB = _pbpHlNormalizeBoundary(range.startContainer, range.startOffset);
  const endB = _pbpHlNormalizeBoundary(range.endContainer, range.endOffset);
  const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
  let pos = 0, start = null, end = null, node;
  while ((node = walker.nextNode())) {
    const len = node.nodeValue.length;
    if (start === null && node === startB.node) start = pos + startB.offset;
    if (node === endB.node) end = pos + endB.offset;
    pos += len;
  }
  if (start === null || end === null || end <= start) return null;
  return { start, end };
}

// Clip an arbitrary selection Range to blockEl's bounds (native
// Range.compareBoundaryPoints -- no hand-rolled boundary math). Used both to
// test intersection depth and to produce the per-block segment actually
// highlighted; this naturally drops any portion of the selection that falls
// in a non-indexed sibling like .pb-tr (spec 3: a selection spanning
// translated text must anchor only to the original-text block), since
// .pb-tr elements are never part of blockRange to begin with.
function _pbpHlClipRangeToBlock(range, blockEl) {
  const r = range.cloneRange();
  const blockRange = document.createRange();
  blockRange.selectNodeContents(blockEl);
  if (r.compareBoundaryPoints(Range.START_TO_START, blockRange) < 0) {
    r.setStart(blockRange.startContainer, blockRange.startOffset);
  }
  if (r.compareBoundaryPoints(Range.END_TO_END, blockRange) > 0) {
    r.setEnd(blockRange.endContainer, blockRange.endOffset);
  }
  return r;
}

// The index is dense and follows document order. A translation belongs
// to its source's slot. Trust only the live indexed node or its paired
// sibling, not an arbitrary data attribute in the article.
function _pbpHlEndpointBlock(node, blocks) {
  const el = (node.nodeType === 1 ? node : node.parentElement)?.closest("[data-pb], .pb-tr[data-pb-tr]");
  if (!el) return 0;
  const translated = el.matches(".pb-tr[data-pb-tr]");
  const n = Number(translated ? el.dataset.pbTr : el.dataset.pb);
  const orig = blocks[n - 1]?.el;
  return (translated ? orig?.nextElementSibling : orig) === el ? n : 0;
}

// Element offsets (including a selection clamped to the article), table
// wrappers and gaps have no block number. Find the first pair ending at or
// after the selection starts, or the first source starting past its end.
function _pbpHlSelectionEdge(range, blocks, end) {
  const n = _pbpHlEndpointBlock(end ? range.endContainer : range.startContainer, blocks);
  if (n) return end ? n : n - 1;
  const root = range.startContainer.getRootNode();
  let lo = 0, hi = blocks.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const b = blocks[mid];
    const el = end ? b.el : _pbpHlBlockPair(b.n).trEl || b.el;
    if (el.getRootNode() !== root) return end ? blocks.length : 0;
    const side = range.comparePoint(el, end ? 0 : el.childNodes.length);
    if (end ? side <= 0 : side < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function _pbpHlSelectionSegments(range) {
  const segments = [];
  const blocks = pbpAiBlocks();
  const start = _pbpHlSelectionEdge(range, blocks, false);
  const end = _pbpHlSelectionEdge(range, blocks, true);
  const candidates = blocks.slice(start, end);
  for (const b of candidates) {
    if (!range.intersectsNode(b.el)) continue;
    if (_pbpHlOrigHiddenInTrOnly(b.el)) continue; // invisible: let the .pb-tr fallback take it
    const seg = _pbpHlClipRangeToBlock(range, b.el);
    if (!seg || seg.collapsed) continue;
    segments.push({ n: b.n, el: b.el, range: seg });
  }
  // H5 (spec 1.2): a selection that touched NO indexed original block may
  // still lie inside one or more translated-side .pb-tr siblings (never part
  // of the block index -- D10). Clip to those ONLY when the original pass
  // produced nothing; a mixed selection spanning both sides stays
  // original-only (spec 1.2 / 9: no cross-side double highlight).
  if (!segments.length) {
    for (const b of candidates) {
      const tr = _pbpHlBlockPair(b.n).trEl;
      if (!tr || !range.intersectsNode(tr)) continue;
      const seg = _pbpHlClipRangeToBlock(range, tr);
      if (!seg || seg.collapsed) continue;
      segments.push({ n: b.n, el: tr, range: seg, side: "tr" });
    }
  }
  return segments;
}

// True for an original block that tr-only mode hides behind its translation
// (display:none via body.tr-only [data-pb-tr-done]:not(.pb-show-orig)).
function _pbpHlOrigHiddenInTrOnly(el) {
  return !!el && document.body.classList.contains("tr-only") &&
    el.hasAttribute("data-pb-tr-done") && !el.classList.contains("pb-show-orig");
}

function _pbpHlNewId() {
  return "h" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// ---- Floating creation bar (#pb-hl-bar). Native popover="auto" supplies
// top-layer + Esc + light-dismiss for this transient selection surface.
// explain-pop is manual so it can remain beside the bar while pinned.
// Positioned above the selection via pbpTrPeekPopPos (spec
// 4), horizontally clamped to the viewport the same way #explain-pop is. ----
let _pbpHlBarEl = null;
let _pbpHlBarShowTimer = 0;
// True while the current press began on a control (rail button, hamburger,
// Ask panel input...). A click there never makes a selection, so its mouseup
// must not re-raise the bar for a selection left over in the article.
let _pbpHlPressOnControl = false;
let _pbpHlBarRange = null;
// Last _pbpHlShowBar arguments, kept ACROSS the dismissal: _pbpHlBarRange is
// cleared by the popover's own "closed" toggle handler, and the creation paths
// dismiss the bar before their write even starts. _pbpHlFlashFail needs them to
// put the bar back when that write fails.
let _pbpHlBarLastShown = null;
// Settings snapshot taken at bar creation, for the dictionary-first ordering
// (translation target). md-ask.js keeps _pbpExplainSettings live across
// option changes and wins when present; this copy is the fallback.
let _pbpHlBarSettings = null;

function _pbpHlEnsureBar() {
  if (_pbpHlBarEl) return _pbpHlBarEl;
  const bar = document.createElement("div");
  bar.id = "pb-hl-bar";
  bar.setAttribute("popover", "auto");
  const names = PBP_HL_COLOR_KEYS.map((k) => t(k));
  for (let c = 1; c <= 5; c++) {
    const dot = document.createElement("button");
    dot.type = "button";
    dot.className = "pb-hl-dot pb-hl-dot-" + c;
    dot.dataset.color = String(c);
    dot.title = names[c - 1];
    dot.setAttribute("aria-label", names[c - 1]);
    // A plain swatch: the 1-5 digit that used to sit inside it was pulled on
    // device feedback (2026-08-25, "very ugly"). The shortcut stays live and
    // announced; the name rides title + aria-label.
    dot.setAttribute("aria-keyshortcuts", String(c));
    // Keep the live text selection alive through the click (mousedown on
    // any element normally clears window.getSelection()).
    dot.addEventListener("mousedown", (e) => e.preventDefault());
    dot.addEventListener("click", () => _pbpHlCreateFromSelection(c, dot));
    bar.appendChild(dot);
  }
  const noteBtn = document.createElement("button");
  noteBtn.type = "button";
  noteBtn.className = "pb-hl-note-btn";
  noteBtn.title = t("hlNoteBtn");
  noteBtn.setAttribute("aria-label", t("hlNoteBtn"));
  noteBtn.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS.pencil) || "";
  noteBtn.addEventListener("mousedown", (e) => e.preventDefault());
  noteBtn.addEventListener("click", () => _pbpHlCreateWithNote(noteBtn));
  bar.appendChild(noteBtn);
  // Explain entry fused into this bar (was a standalone #explain-pill,
  // md-ask.js): one floating control on selection instead of two. Icon is
  // md-ask.js's PBP_EXPLAIN_PILL_SVG constant (robot: explaining spends tokens). pbpExplainInvoke (md-ask.js) captures the live
  // selection itself and _pbpExplainOpenPop explicitly closes this bar, so
  // the click handler needs nothing else.
  const explainBtn = document.createElement("button");
  explainBtn.type = "button";
  explainBtn.className = "pb-hl-explain-btn";
  explainBtn.hidden = true;
  explainBtn.title = t("explainSelection");
  explainBtn.setAttribute("aria-label", t("explainSelection"));
  explainBtn.innerHTML = (typeof PBP_EXPLAIN_PILL_SVG === "string" && PBP_EXPLAIN_PILL_SVG) || "";
  explainBtn.addEventListener("mousedown", (e) => e.preventDefault());
  explainBtn.addEventListener("click", () => {
    if (typeof pbpExplainInvoke === "function") pbpExplainInvoke();
  });
  bar.appendChild(explainBtn);
  // Dedicated dictionary entry (real-device feedback): same box/behavior as
  // explainBtn, but jumps the popover straight to the dict tab instead of
  // defaulting to explain. PBP_DICT_BOOK_SVG is md-dict.js's constant.
  const dictBtn = document.createElement("button");
  dictBtn.type = "button";
  dictBtn.className = "pb-hl-dict-btn";
  dictBtn.hidden = true;
  dictBtn.title = t("dictLookupSelection");
  dictBtn.setAttribute("aria-label", t("dictLookupSelection"));
  dictBtn.innerHTML = (typeof PBP_DICT_BOOK_SVG === "string" && PBP_DICT_BOOK_SVG) || "";
  dictBtn.addEventListener("mousedown", (e) => e.preventDefault());
  dictBtn.addEventListener("click", () => {
    if (typeof pbpExplainInvoke === "function") pbpExplainInvoke("dict");
  });
  bar.appendChild(dictBtn);
  const quoteBtn = document.createElement("button");
  quoteBtn.type = "button";
  quoteBtn.className = "pb-hl-quote-btn";
  quoteBtn.title = t("hlCopyQuote");
  quoteBtn.setAttribute("aria-label", t("hlCopyQuote"));
  quoteBtn.setAttribute("aria-keyshortcuts", "y");
  quoteBtn.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS.quote) || "";
  quoteBtn.addEventListener("mousedown", (e) => e.preventDefault());
  quoteBtn.addEventListener("click", () => _pbpHlCopyQuoteFromSelection(null, quoteBtn));
  bar.appendChild(quoteBtn);
  // Timeline mode (research T2.2/T2.3): on a caption row the bar offers
  // lookup / explain / "play from here" and says where highlighting lives
  // -- rows are re-rendered by track switches and AI passes, so a row-level
  // anchor could never survive, and the honest answer is the hint rather
  // than a silent no-op. Both nodes stay hidden outside timeline mode
  // (md-preview.css keys off .pb-hl-bar--timeline).
  const seekBtn = document.createElement("button");
  seekBtn.type = "button";
  seekBtn.className = "pb-hl-seek-btn";
  seekBtn.title = t("hlSeekHere");
  seekBtn.setAttribute("aria-label", t("hlSeekHere"));
  seekBtn.innerHTML = (typeof PBP_ICONS !== "undefined" && PBP_ICONS.play) || ""; // shared contract icon (retro: the md-video const is IIFE-local)
  seekBtn.addEventListener("mousedown", (e) => e.preventDefault());
  seekBtn.addEventListener("click", () => {
    const r = _pbpHlBarRange;
    const sec = (r && typeof window.pbpVideoTimeForNode === "function") ? window.pbpVideoTimeForNode(r.startContainer) : null;
    // "Play from here" plays (Codex retro 1c: the label promised it, the
    // call kept the pause). The selection goes first: left standing, it
    // would re-trigger the lookup pause 150ms after the play.
    try { const s = window.getSelection(); if (s) s.removeAllRanges(); } catch (_) { /* swallow-ok: live DOM Selection or Range boundary may invalidate across layout mutations */ }
    if (sec != null && typeof window.pbpVideoSeek === "function") window.pbpVideoSeek(sec, true);
    _pbpHlHideBar();
  });
  bar.appendChild(seekBtn);
  const hint = document.createElement("span");
  hint.className = "pb-hl-hint";
  hint.textContent = t("hlTimelineHint");
  bar.appendChild(hint);
  // Visibility gate memoized once at bar creation (same accepted pattern as
  // the hl-card AI row, md-highlight.js:1111 -- see _pbpHlEnsureCard):
  // dict P1: the buttons open the dict-capable popover; AI availability no
  // longer gates the surface, only the trigger mode does. "hotkey"/"off"
  // trigger modes still see the bar without these buttons. A trigger-mode
  // change mid-session needs a reopen to update them (same known corner as
  // the card row). dictBtn additionally requires pbpDictRun to exist.
  pbpAiGetSettings().then((s) => {
    _pbpHlBarSettings = s;
    if ((s.selectionTrigger || "icon") === "icon") {
      explainBtn.hidden = false;
      dictBtn.hidden = typeof window.pbpDictRun !== "function";
      // The first selection of a page opens the bar before this read lands,
      // with both buttons still hidden -- order them now that they appear,
      // so that first word gets the same dictionary-first verdict.
      if (bar.matches(":popover-open")) _pbpHlOrderLookup(bar, _pbpHlBarRange);
    }
  }).catch(() => { /* swallow-ok: popover state transition or selector guard on detached/closed element */ });
  bar.addEventListener("toggle", (e) => { if (e.newState === "closed") _pbpHlBarRange = null; });
  if (typeof pbpBindPopoverFocusReturn === "function") {
    pbpBindPopoverFocusReturn(bar, () => {
      const n = _pbpHlBarRange && _pbpHlBarRange.startContainer;
      const host = (n && typeof pbpStudyHost === "function") ? pbpStudyHost(n) : null;
      return [
        host,
        document.getElementById("rendered-view"),
        document.getElementById("skip-link"),
      ];
    }, { captureOpener: false });
  }
  document.body.appendChild(bar);
  _pbpHlBarEl = bar;
  return bar;
}

// ---- Dictionary-first ordering (critique 2026-10-20 #2) ----
// One foreign word selected: the free dictionary is the likely want, so it
// leads the action pair and the paid robot moves after it. Everything else
// keeps explain first. Pure (no DOM): text + the language the selection sits
// in + the reader's own languages (UI and translation target) -> boolean.
// Built only from the dictionary's own routing pieces, so the bar and the
// dictionary agree on what a "word" and its language are:
//   * word = the dictionary's lookup candidate (pbpDictNormalizeTerm, then the
//     edge-punctuation clean pbpDictCleanCandidate applies to a drag that
//     took the full stop along) that pbpExplainIsTerm counts as one term AND
//     that contains no whitespace -- a spaceless run is one word, CJK capped
//     at 8 characters by that same term rule;
//   * its language = the selection-script rung (pbpDictScriptLang, CJK
//     corrected by the article's ja) for non-Latin scripts, else the
//     surrounding element's declared language when the word can be written
//     in it (pbpDictAcceptLang -- a Latin word inside a zh article is not zh).
// Still unknown (a Latin word, no Latin article language on record): foreign
// only when none of the reader's languages is written in the word's script,
// so an undeclared German page read by an en user keeps the default order.
// Any missing helper (stripped-down test page) -> false, the default order.
function pbpHlDictFirst(text, contextLang, readerLangs) {
  if (typeof pbpDictNormalizeTerm !== "function" || typeof pbpDictCleanCandidate !== "function"
      || typeof pbpExplainIsTerm !== "function" || typeof pbpDictScriptLang !== "function"
      || typeof pbpDictAcceptLang !== "function" || typeof pbpDictScriptCompatible !== "function"
      || typeof pbpDictPrimaryLang !== "function") return false;
  const term = pbpDictNormalizeTerm(text);
  // The clean step is language-independent; "en" only satisfies its gate.
  const word = pbpDictCleanCandidate(term, "en") || term;
  if (!word || /\s/.test(word) || !pbpExplainIsTerm(word)) return false;
  const readers = (Array.isArray(readerLangs) ? readerLangs : [])
    .map((l) => pbpDictPrimaryLang(l)).filter(Boolean);
  if (!readers.length) return false;
  const ctx = String(contextLang || "").replace(/^und$/i, "");
  const byScript = pbpDictScriptLang(word, "");
  const lang = byScript
    ? (typeof pbpDictCorrectCjkLang === "function" ? pbpDictCorrectCjkLang(byScript, ctx) : byScript)
    : pbpDictAcceptLang(ctx, word);
  if (lang) return !readers.includes(lang);
  // Unknown language: only a word made of letters can be foreign at all
  // (digits, symbols) -- pbpDictLatinFallback is the dictionary's own
  // "is this a Latin-letter word" test.
  if (typeof pbpDictLatinFallback !== "function" || !pbpDictLatinFallback(word, "", "")) return false;
  return readers.every((r) => !pbpDictScriptCompatible(r, word));
}

// The language the selection sits in: the nearest declared lang below <html>
// (#rendered-view's detected article language, or a .pb-tr's target
// language), never <html> itself -- that one is the UI locale.
function _pbpHlRangeLang(range) {
  let node = range && range.startContainer;
  if (node && node.nodeType !== 1) node = node.parentElement;
  const el = node && node.closest ? node.closest("[lang]") : null;
  return el && el !== document.documentElement ? el.getAttribute("lang") || "" : "";
}

// Minimal reorder: at most one insertBefore, only when the pair is not already
// in the wanted order, so repeated selections never rebuild or re-flash the
// bar. DOM order (not CSS order) so Tab walks the buttons as they read; the
// group divider follows whichever button leads (md-preview.css).
function _pbpHlOrderLookup(bar, range) {
  const explainBtn = bar.querySelector(".pb-hl-explain-btn");
  const dictBtn = bar.querySelector(".pb-hl-dict-btn");
  if (!explainBtn || !dictBtn) return;
  let dictFirst = false;
  if (!dictBtn.hidden && !explainBtn.hidden) {
    try {
      const s = (typeof _pbpExplainSettings !== "undefined" && _pbpExplainSettings) || _pbpHlBarSettings || {};
      const ui = typeof uiLangToBCP47 === "function" ? uiLangToBCP47() : "en";
      const target = typeof pbpTrResolveTargetLang === "function" ? pbpTrResolveTargetLang(s, ui).code : ui;
      dictFirst = pbpHlDictFirst(range ? range.toString() : "", _pbpHlRangeLang(range), [ui, target]);
    } catch (e) {
      console.warn("[hl] lookup order:", e && e.name, e && e.message);
    }
  }
  const first = dictFirst ? dictBtn : explainBtn;
  const second = dictFirst ? explainBtn : dictBtn;
  if (second.previousElementSibling !== first) bar.insertBefore(first, second);
}

function _pbpHlShowBar(range, timeline) {
  const bar = _pbpHlEnsureBar();
  bar.classList.toggle("pb-hl-bar--timeline", !!timeline);
  _pbpHlBarRange = range;
  _pbpHlBarLastShown = { range, timeline: !!timeline };
  if (typeof window.pbpExplainDismissIfUnpinned === "function") window.pbpExplainDismissIfUnpinned();
  try { bar.hidePopover(); } catch (_) { /* swallow-ok: popover state transition or selector guard on detached/closed element */ } // re-invoke while open: reset first (mirrors _pbpExplainOpenPop)
  _pbpHlOrderLookup(bar, range);
  bar.showPopover();
  const rawRect = range.getBoundingClientRect();
  const view = document.getElementById("rendered-view");
  const vis = typeof pbpClipRectToAncestors === "function"
    ? pbpClipRectToAncestors(rawRect, range.startContainer, view && view.parentElement)
    : { left: rawRect.left, top: rawRect.top, right: rawRect.right, bottom: rawRect.bottom, clippedOut: false, boundsLeft: -Infinity, boundsRight: Infinity };
  if (vis.clippedOut) {
    _pbpHlHideBar();
    return;
  }
  const pos = pbpTrPeekPopPos(vis, bar.offsetHeight, window.innerHeight);
  const bw = bar.offsetWidth;
  const minX = Math.max(8, Number.isFinite(vis.boundsLeft) ? vis.boundsLeft : 8);
  const maxRight = Math.min(window.innerWidth, Number.isFinite(vis.boundsRight) ? vis.boundsRight : window.innerWidth);
  const maxX = Math.max(minX, maxRight - bw - 8);
  const x = Math.min(Math.max(8, Math.min(Math.max(minX, vis.left), maxX)), Math.max(8, window.innerWidth - bw - 8));
  bar.style.left = x + "px";
  bar.style.top = pos.top + "px";
}

function _pbpHlHideBar() {
  clearTimeout(_pbpHlBarShowTimer);
  _pbpHlBarShowTimer = 0;
  if (_pbpHlBarEl) { try { _pbpHlBarEl.hidePopover(); } catch (_) { /* swallow-ok: popover state transition or selector guard on detached/closed element */ } }
}

// ---- Creation ----
// Creates one item per block the range intersects (spec 3: cross-block
// selections). Stores quote/prefix/suffix via the pure pbpHlSelectorOf
// (Task 1), but registers the ALREADY-SELECTED Range directly for immediate
// paint -- no locate round-trip needed for the item that was just created
// from a live selection (spec 4: register the new Range immediately,
// without a full pbpHlRestore rerun).
async function _pbpHlCreateFromRange(range, color, btn) {
  if (!_pbpHlState || _pbpHlOwnerPending) return [];
  const segments = _pbpHlSelectionSegments(range);
  const created = [];
  // One fingerprint per creation batch (anchoring round): stamps every item
  // of this multi-block selection with the SAME creation-time block-list
  // identity, so restore can tell "page unchanged, trust n" from "page
  // drifted, re-find the quote globally". Item-level (not record-level):
  // highlights on one page accumulate across visits/page versions, and the
  // record is rewritten whole on every save -- a record-level fp would be
  // overwritten by each new batch and mislabel older items (Codex review).
  const batchFp = _pbpHlCurrentFp();
  for (const seg of segments) {
    const raw = _pbpHlOffsetsFromRange(seg.el, seg.range);
    if (!raw) continue;
    // NOT pbpAiTextOf(seg.n): that cache may be frozen pre-hljs/KaTeX and can
    // diverge from the live DOM _pbpHlOffsetsFromRange just walked (same
    // same-source rule _pbpHlReanchorBlock already follows with
    // blockEl.textContent -- see its comment above).
    const blockText = seg.el.textContent || "";
    const offsets = pbpHlTrimOffsets(blockText, raw.start, raw.end);
    if (!offsets) continue;
    // The painted range follows the trimmed quote, so what shows is what restore will find.
    const range = (offsets.start === raw.start && offsets.end === raw.end)
      ? seg.range
      : (_pbpAskRangeFromOffsets(seg.el, offsets.start, offsets.end) || seg.range);
    const sel = pbpHlSelectorOf(blockText, offsets.start, offsets.end);
    const item = {
      id: _pbpHlNewId(),
      n: seg.n,
      quote: sel.quote,
      prefix: sel.prefix,
      suffix: sel.suffix,
      color,
      note: "",
      ts: Date.now(),
      fp: batchFp
    };
    // H5 (spec 1.1): translated-side highlights carry side + the language of
    // the .pb-tr they were drawn in (read straight off the element, so it is
    // exactly the shown language). Original items get NO extra fields --
    // legacy items and orig items stay identical (backward compat / spec 7.1).
    if (seg.side === "tr") {
      item.side = "tr";
      item.lang = (seg.el.dataset && seg.el.dataset.pbTrLang) || "";
    }
    // Account scope (roadmap #19): stamp the page-boot owner. Logged-out
    // creation stays fieldless — the legacy shape, visible to everyone.
    if (_pbpHlOwner) item.owner = _pbpHlOwner;
    created.push({ item, seg: { ...seg, range } });
  }
  if (!created.length) return [];
  // Append to what storage HOLDS, not to the in-memory array: anything another
  // reader tab added since this page loaded stays, anything it deleted stays
  // deleted (_pbpHlCommit).
  const ok = await _pbpHlCommit((stored) => stored.concat(created.map((x) => x.item)), btn);
  if (!ok || !_pbpHlState) return [];
  window.pbpReaderNotice?.("highlight", "");
  created.forEach(({ item, seg }) => {
    _pbpHlRegisterRange(item, seg.range.cloneRange());
    // .pb-tr re-anchors via pbpHlReanchorTr (fired from _pbpTrFill), NOT the
    // hljs/KaTeX watcher (which targets pbpAiBlockEl -- the original block).
    if (seg.side !== "tr") _pbpHlArmBlockObserver(seg.el, seg.n);
  });
  await _pbpHlLastColorSet(color);
  for (const { item } of created) pbpHlSyncMirror(item.n); // H5 (spec 1.5)
  _pbpHlNotebookRender();
  // Spec 1.3 trigger 4: the FIRST highlight created this session
  // auto-expands the rail's hl section (session-visual only, via
  // expand(temp) -- never persisted, never overwrites the user's
  // stored collapse preference). A restore from storage (pbpHlInit)
  // does NOT set this flag, only an actual creation does. The section is on
  // the rail from the first frame (2026-10-21), so this only ever opens one
  // the reader had folded; an open one is left alone.
  if (!_pbpHlAutoExpandedThisSession) {
    _pbpHlAutoExpandedThisSession = true;
    const handle = _pbpHlNbEls && _pbpHlNbEls.handle;
    if (handle && handle.isCollapsed()) handle.expand(true);
  }
  return created.map((x) => x.item);
}

function _pbpHlRegisterRange(item, range) {
  if (typeof Highlight !== "function" || typeof CSS === "undefined" || !("highlights" in CSS)) return;
  let h = CSS.highlights.get("pbp-hl-" + item.color);
  if (!h) { h = new Highlight(); CSS.highlights.set("pbp-hl-" + item.color, h); }
  h.add(range);
  _pbpHlState.ranges[item.id] = { color: item.color, range };
  _pbpHlState.resolvedN[item.id] = item.n; // fresh creation: painted exactly where recorded
}

// A failed write puts the bar back on screen so its swatch can pulse
// (_pbpHlFlashFail). Dropping the selection then would trip the
// selectionchange auto-hide below and take that feedback straight back off
// screen -- along with the selection the retry needs. An open bar therefore
// means "leave the selection alone"; the success and nothing-to-create paths
// find it closed and clear as before.
function _pbpHlBarBackAfterFailure() {
  return !!(_pbpHlBarEl && _pbpHlBarEl.matches(":popover-open"));
}

async function _pbpHlCreateFromSelection(color, btn) {
  const range = _pbpHlBarRange;
  _pbpHlHideBar();
  if (!range) return;
  await _pbpHlCreateFromRange(range, color, btn);
  if (_pbpHlBarBackAfterFailure()) return;
  const sel = window.getSelection();
  if (sel) sel.removeAllRanges();
}

async function _pbpHlCreateWithNote(btn) {
  const range = _pbpHlBarRange;
  _pbpHlHideBar();
  if (!range) return;
  const color = await _pbpHlLastColorGet();
  const created = await _pbpHlCreateFromRange(range, color, btn);
  if (!_pbpHlBarBackAfterFailure()) {
    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
  }
  if (created.length && typeof window._pbpHlOpenCard === "function") {
    window._pbpHlOpenCard(created[created.length - 1].id); // Task 5's card (window hook; no-op until Task 5 lands)
  }
}

function _pbpHlVerifiedPermalinkHref(rawHref, baseUrl) {
  const raw = String(rawHref || "").trim();
  if (!raw) return "";
  let abs = "";
  try {
    abs = baseUrl ? new URL(raw, baseUrl).href : new URL(raw).href;
  } catch (_) { /* swallow-ok: malformed permalink href ignored */
    return "";
  }
  if (!/^https?:\/\//i.test(abs)) return "";
  if (/#(?:discussion(?:comment)?-\d+|issuecomment-\d+|pullrequestreview-\d+|discussion_r\d+|r\d+|c_[A-Za-z0-9]+)$/i.test(abs)) {
    return abs;
  }
  if (/^https?:\/\/news\.ycombinator\.com\/item\?id=\d+$/i.test(abs)) return abs;
  if (/^https?:\/\/lobste\.rs\/c\/[A-Za-z0-9]+\/?$/i.test(abs)) return abs;
  if (/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[^/?#]+\/status\/\d+\/?$/i.test(abs)) return abs;
  return "";
}

function _pbpHlSamePageCommentPermalink(absHref, baseHref) {
  try {
    const uHit = new URL(absHref);
    const uBase = new URL(baseHref);
    return uHit.origin === uBase.origin && uHit.pathname === uBase.pathname;
  } catch (_) { /* swallow-ok: invalid URL pair fails same-page check */
    return false;
  }
}

function _pbpHlResolveQuoteSourceUrl(range, host, baseUrl, opts) {
  const cleanBase = /^https?:\/\//i.test(String(baseUrl || "").trim()) ? String(baseUrl).trim() : "";
  if (!cleanBase || !range) return "";
  const isTimeline = typeof pbpStudyHostIsTimeline === "function" && pbpStudyHostIsTimeline(host);
  if ((typeof document !== "undefined" && document.body && document.body.classList.contains("video-mode")) || isTimeline) {
    const sec = (typeof window !== "undefined" && typeof window.pbpVideoTimeForNode === "function")
      ? window.pbpVideoTimeForNode(range.startContainer)
      : null;
    if (sec != null && Number.isFinite(sec) && sec >= 0) {
      const deep = (typeof window !== "undefined" && typeof window.pbpVideoDeepLinkAt === "function" && window.pbpVideoDeepLinkAt(sec))
        || (typeof pbpVideoDeepLink === "function" ? pbpVideoDeepLink(cleanBase, sec) : "");
      if (deep && /^https?:\/\//i.test(deep)) return deep;
    }
  }
  let startEl = range.startContainer;
  if (startEl && startEl.nodeType !== 1) startEl = startEl.parentElement;
  if (!startEl || typeof startEl.closest !== "function") return cleanBase;

  const isForumContext = Boolean(
    (typeof document !== "undefined" && document.body && document.body.classList.contains("forum"))
    || (opts && opts.forum)
    || /^https?:\/\/(?:github\.com\/[^/]+\/[^/]+\/(?:issues|pull|discussions)\/\d+|news\.ycombinator\.com\/item\b|lobste\.rs\/s\/)/i.test(cleanBase)
  );
  const isXStatusContext = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[^/?#]+\/status\/\d+/i.test(cleanBase);

  // Nested forum/Q&A/quoted-post blockquotes: walk innermost-first so a reply
  // uses its own permalink rather than an outer thread parent's, while ordinary
  // prose blockquotes never hijack attribution from inline reference links.
  let bq = startEl.closest("blockquote");
  while (bq && (!host || host.contains(bq))) {
    const isQuotedPost = !!(bq.classList && bq.classList.contains("quoted-post"));
    const headP = bq.querySelector(":scope > p:first-child, :scope > .pb-comment-body:first-child > p:first-child");
    if (isForumContext && headP && headP.querySelector("strong")) {
      for (const a of headP.querySelectorAll("a[href]")) {
        const hit = _pbpHlVerifiedPermalinkHref(a.getAttribute("href"), cleanBase);
        if (!hit) continue;
        if (hit.includes("#") && !_pbpHlSamePageCommentPermalink(hit, cleanBase)) continue;
        return hit;
      }
    }
    if ((isXStatusContext || isQuotedPost) && headP && headP.children.length === 1 && headP.firstElementChild.tagName === "A" && headP.firstElementChild.querySelector("strong")) {
      const qHit = _pbpHlVerifiedPermalinkHref(headP.firstElementChild.getAttribute("href"), cleanBase);
      if (qHit && /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[^/?#]+\/status\/\d+\/?$/i.test(qHit)) return qHit;
    }
    if (isXStatusContext || isQuotedPost) {
      const tailP = bq.querySelector(":scope > p:last-child, :scope > .pb-comment-body > p:last-child");
      if (tailP && tailP.children.length === 1 && tailP.firstElementChild.tagName === "A") {
        const hit = _pbpHlVerifiedPermalinkHref(tailP.firstElementChild.getAttribute("href"), cleanBase);
        if (hit && /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[^/?#]+\/status\/\d+\/?$/i.test(hit)) return hit;
      }
    }
    bq = bq.parentElement ? bq.parentElement.closest("blockquote") : null;
  }

  // Zhihu multi-answer question pages: each answer renders as <h2>Author</h2>
  // followed by <p>N 赞同 · <a href=".../question/Q/answer/A">链接</a></p>.
  if (/zhihu\.com\/question\/\d+(?:\/?(?:[?#].*)?)?$/i.test(cleanBase) && host && host.id === "rendered-view") {
    let topBlock = startEl;
    while (topBlock && topBlock.parentElement && topBlock.parentElement !== host) {
      topBlock = topBlock.parentElement;
    }
    let cur = topBlock && topBlock.parentElement === host ? topBlock : null;
    while (cur) {
      if (cur.tagName === "P") {
        const prev = cur.previousElementSibling;
        if (prev && prev.tagName === "H2") {
          for (const a of cur.querySelectorAll('a[href*="/question/"][href*="/answer/"]')) {
            const href = a.getAttribute("href") || "";
            try {
              const abs = new URL(href, cleanBase).href;
              if (/^https?:\/\/(?:www\.)?zhihu\.com\/question\/\d+\/answer\/\d+$/i.test(abs)) return abs;
            } catch (_) { /* swallow-ok: malformed Zhihu answer link ignored */ }
          }
        }
      }
      if (cur.tagName === "H2" || cur.tagName === "H1") break;
      cur = cur.previousElementSibling;
    }
  }
  return cleanBase;
}

function _pbpHlDetectQuoteTrLang(range) {
  let startEl = range && range.startContainer;
  let endEl = range && range.endContainer;
  if (startEl && startEl.nodeType !== 1) startEl = startEl.parentElement;
  if (endEl && endEl.nodeType !== 1) endEl = endEl.parentElement;
  if (!startEl || !endEl || typeof startEl.closest !== "function" || typeof endEl.closest !== "function") return null;
  const sTr = startEl.closest(".pb-tr[data-pb-tr]");
  const eTr = endEl.closest(".pb-tr[data-pb-tr]");
  if (sTr && eTr) {
    return (sTr.dataset && sTr.dataset.pbTrLang) || sTr.getAttribute("lang") || "";
  }
  const sVTr = startEl.closest(".pbv-row--tr > .pbv-tr");
  const eVTr = endEl.closest(".pbv-row--tr > .pbv-tr");
  if (sVTr && eVTr) {
    return sVTr.getAttribute("lang") || "";
  }
  return null;
}

function _pbpHlSnapRangeForKatex(range) {
  if (!range || range.collapsed || typeof document === "undefined") return range;
  const sNode = range.startContainer;
  const eNode = range.endContainer;
  const sEl = sNode && sNode.nodeType !== 1 ? sNode.parentElement : sNode;
  const eEl = eNode && eNode.nodeType !== 1 ? eNode.parentElement : eNode;
  const sKatex = sEl && typeof sEl.closest === "function" ? sEl.closest(".katex") : null;
  const eKatex = eEl && typeof eEl.closest === "function" ? eEl.closest(".katex") : null;
  if (!sKatex && !eKatex) return range;
  const out = range.cloneRange();
  if (sKatex) {
    const kHtml = sKatex.querySelector(".katex-html");
    if (!kHtml || !kHtml.contains(sNode)) {
      out.setStartBefore(sKatex.closest(".katex-display") || sKatex);
    } else {
      const before = document.createRange();
      before.selectNodeContents(kHtml);
      before.setEnd(sNode, range.startOffset);
      if (!before.toString().trim()) {
        out.setStartBefore(sKatex.closest(".katex-display") || sKatex);
      }
    }
  }
  if (eKatex) {
    const kHtml = eKatex.querySelector(".katex-html");
    if (!kHtml || !kHtml.contains(eNode)) {
      out.setEndAfter(eKatex.closest(".katex-display") || eKatex);
    } else {
      const after = document.createRange();
      after.selectNodeContents(kHtml);
      after.setStart(eNode, range.endOffset);
      if (!after.toString().trim()) {
        out.setEndAfter(eKatex.closest(".katex-display") || eKatex);
      }
    }
  }
  return out;
}

function _pbpHlSelectionToMarkdown(range, host, baseUrl) {
  if (!range || range.collapsed) return "";
  const snappedRange = _pbpHlSnapRangeForKatex(range);
  let startEl = snappedRange.startContainer;
  let endEl = snappedRange.endContainer;
  if (startEl && startEl.nodeType !== 1) startEl = startEl.parentElement;
  if (endEl && endEl.nodeType !== 1) endEl = endEl.parentElement;
  const startPre = startEl && startEl.closest ? startEl.closest("pre") : null;
  const endPre = endEl && endEl.closest ? endEl.closest("pre") : null;

  const box = document.createElement("div");
  box.appendChild(snappedRange.cloneContents());
  if (typeof pbpRestoreReaderImages === "function") pbpRestoreReaderImages(box);
  box.querySelectorAll(".pb-copy-code, .pbp-img-fix-ui, .pb-tr-err, [hidden]").forEach((el) => el.remove());

  const body = document.body;
  const bilingual = !!(body && body.classList.contains("tr-bilingual"));
  const trOnly = !!(body && body.classList.contains("tr-only"));
  if (!bilingual && !trOnly) {
    box.querySelectorAll(".pb-tr:not([data-pb-show-tr]), .pbv-row--tr > .pbv-tr").forEach((el) => el.remove());
  } else if (trOnly) {
    box.querySelectorAll("[data-pb-tr-done]:not(.pb-show-orig), .pbv-row--tr > .pbv-text").forEach((el) => el.remove());
  }
  box.querySelectorAll("details:not([open])").forEach((det) => {
    let keptSummary = false;
    Array.from(det.children).forEach((ch) => {
      if (!keptSummary && ch.tagName === "SUMMARY") { keptSummary = true; return; }
      ch.remove();
    });
  });

  const katexStash = [];
  box.querySelectorAll(".katex-display").forEach((disp) => {
    const ann = disp.querySelector('.katex-mathml annotation[encoding="application/x-tex"]');
    const src = ann ? (ann.textContent || "").trim() : (disp.textContent || "").trim();
    const tok = "⟦PBPKTX" + katexStash.length + "⟧";
    katexStash.push("$$" + src + "$$");
    disp.replaceWith(document.createTextNode(tok));
  });
  box.querySelectorAll(".katex").forEach((k) => {
    const ann = k.querySelector('.katex-mathml annotation[encoding="application/x-tex"]');
    const src = ann ? (ann.textContent || "").trim() : (k.textContent || "").trim();
    const tok = "⟦PBPKTX" + katexStash.length + "⟧";
    katexStash.push("$" + src + "$");
    k.replaceWith(document.createTextNode(tok));
  });
  if (typeof _pbpAiMermaidPrepass === "function") _pbpAiMermaidPrepass(box);

  if (startPre && startPre === endPre && !box.querySelector("pre")) {
    const rawCode = (box.textContent || "").replace(/^\n+|\n+$/g, "");
    if (!rawCode.trim()) return "";
    const codeEl = startPre.querySelector("code");
    const cls = (codeEl && codeEl.getAttribute("class")) || "";
    const mLang = cls.match(/(?:^|\s)(?:language|lang)-([A-Za-z0-9_+-]+)/i);
    const lang = (mLang && mLang[1])
      || (codeEl && (codeEl.getAttribute("data-lang") || codeEl.getAttribute("data-language")))
      || startPre.getAttribute("data-lang")
      || "";
    const fence = rawCode.indexOf("```") !== -1 ? "~~~~" : "```";
    return fence + (lang ? String(lang).trim() : "") + "\n" + rawCode + "\n" + fence;
  }

  let md = "";
  if (typeof htmlToMarkdown === "function") {
    try {
      md = htmlToMarkdown(box.innerHTML, baseUrl ? { baseUrl } : undefined).trim();
    } catch (_) { /* swallow-ok: selection Turndown conversion falls back to plain text */ }
  }
  if (!md) md = (box.textContent || snappedRange.toString() || "").trim();
  if (katexStash.length) {
    md = md.replace(/⟦PBPKTX(\d+)⟧/g, (mm, idx) => (katexStash[+idx] !== undefined ? katexStash[+idx] : mm));
  }
  return md;
}

function pbpHlBuildSelectionQuote(range, opts) {
  if (!range || range.collapsed) return "";
  let workingRange = range;
  let host = (opts && opts.host) || null;
  if (!host && typeof pbpClampRangeToStudyHost === "function") {
    const clamped = pbpClampRangeToStudyHost(range);
    if (clamped) {
      host = clamped.host;
      workingRange = clamped.range;
    }
  }
  const rawUrl = String(
    (opts && opts.url !== undefined ? opts.url : (_pbpHlState && _pbpHlState.url))
    || (typeof _pbpExplainPage === "object" && _pbpExplainPage && _pbpExplainPage.url)
    || ""
  ).trim();
  const rawTitle = String(
    (opts && opts.title !== undefined ? opts.title : (_pbpHlState && _pbpHlState.title))
    || (typeof _pbpExplainPage === "object" && _pbpExplainPage && _pbpExplainPage.title)
    || (typeof document !== "undefined" ? document.title : "")
    || ""
  ).replace(/[\r\n]+/g, " ").trim();

  const cleanBase = /^https?:\/\//i.test(rawUrl) ? rawUrl : "";
  const resolvedUrl = _pbpHlResolveQuoteSourceUrl(workingRange, host, cleanBase, opts);
  const preciseUrl = (resolvedUrl && typeof pbpSanitizeExportUrl === "function")
    ? pbpSanitizeExportUrl(resolvedUrl)
    : resolvedUrl;
  const bodyMd = _pbpHlSelectionToMarkdown(workingRange, host, cleanBase);
  if (!bodyMd) return "";

  const quotedBody = _pbpHlQuoteLines(bodyMd);
  const trLang = _pbpHlDetectQuoteTrLang(workingRange);
  const trTag = trLang === null ? "" : (trLang ? " [tr:" + trLang + "]" : " [tr]");
  let sourcePart = "";
  if (preciseUrl) {
    const safeTitle = rawTitle ? rawTitle.replace(/([[\]])/g, "\\$1") : preciseUrl;
    const safeHref = preciseUrl.replace(/\)/g, "%29");
    sourcePart = "[" + safeTitle + "](" + safeHref + ")";
  } else if (rawTitle) {
    sourcePart = rawTitle;
  }
  if (!sourcePart && !trTag) return quotedBody;
  return quotedBody + "\n>\n> \u2014 " + (sourcePart || "").trim() + trTag;
}

function _pbpHlFlashQuoteBtn(btn, ok) {
  const msg = ok ? t("hlQuoteCopied") : t("mdPreviewFailed");
  const statusEl = document.getElementById("copy-status");
  if (statusEl) statusEl.textContent = msg;
  if (!btn) return;
  if (btn._quoteOrigHtml == null) {
    btn._quoteOrigHtml = btn.innerHTML;
    btn._quoteOrigTitle = btn.title;
  }
  btn.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS[ok ? "check" : "warning"]) || btn._quoteOrigHtml;
  btn.title = msg;
  clearTimeout(btn._quoteTimer);
  btn._quoteTimer = setTimeout(() => {
    btn.innerHTML = btn._quoteOrigHtml;
    btn.title = btn._quoteOrigTitle;
    btn._quoteOrigHtml = null;
    btn._quoteOrigTitle = null;
    if (statusEl && statusEl.textContent === msg) statusEl.textContent = "";
  }, 1200);
}

async function _pbpHlCopyQuoteFromSelection(rangeOverride, btnOverride) {
  let rawRange = rangeOverride || _pbpHlBarRange;
  if (!rawRange) {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount > 0) rawRange = sel.getRangeAt(0);
  }
  if (!rawRange || rawRange.collapsed) return false;
  let host = null;
  let workingRange = rawRange;
  if (typeof pbpClampRangeToStudyHost === "function") {
    const clamped = pbpClampRangeToStudyHost(rawRange);
    if (!clamped) return false;
    host = clamped.host;
    workingRange = clamped.range;
  }
  const md = pbpHlBuildSelectionQuote(workingRange, { host });
  if (!md) return false;
  const bar = _pbpHlEnsureBar();
  const btn = btnOverride || bar.querySelector(".pb-hl-quote-btn");
  if (!bar.matches(":popover-open")) {
    const timeline = typeof pbpStudyHostIsTimeline === "function" && pbpStudyHostIsTimeline(host);
    try { _pbpHlShowBar(workingRange, timeline); } catch (_) { /* swallow-ok: popover state guard on headless or detached test fixtures */ }
  }
  try {
    await navigator.clipboard.writeText(md);
    _pbpHlFlashQuoteBtn(btn, true);
    return true;
  } catch (_diagErr) {
    console.warn("[md-highlight] quote copy failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error");
    _pbpHlFlashQuoteBtn(btn, false);
    return false;
  }
}

// ---- Interaction binder: mouseup (show bar) + keydown (H/N/1-5 hotkeys) +
// scroll/selection-collapse hide. The native popover owns light-dismiss;
// Escape also cancels an opening that is still queued. ----
function _pbpHlOnMouseUp(e) {
  if (e.button !== 0) return;
  if (e.target.closest && e.target.closest("#pb-hl-bar, #pb-hl-card, #explain-pop")) return;
  clearTimeout(_pbpHlBarShowTimer);
  if (_pbpHlPressOnControl) { _pbpHlPressOnControl = false; _pbpHlHideBar(); return; }
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) { _pbpHlHideBar(); return; }
  const range = sel.getRangeAt(0).cloneRange();
  const revision = _pbpHlArticleRev, owner = _pbpHlOwner;
  // Chrome 153+ dismisses auto popovers during click, AFTER mouseup. Open
  // in the next task so the selection gesture cannot dismiss its own bar.
  // Endpoints, rather than the release target, allow a drag ending outside
  // the article. Revalidate the live selection and host after that delay.
  _pbpHlBarShowTimer = setTimeout(() => {
    _pbpHlBarShowTimer = 0;
    const live = window.getSelection();
    if (revision !== _pbpHlArticleRev || owner !== _pbpHlOwner ||
        !range.startContainer.isConnected || !range.endContainer.isConnected ||
        !live || live.isCollapsed || !live.rangeCount) return;
    const current = live.getRangeAt(0);
    if (current.startContainer !== range.startContainer || current.startOffset !== range.startOffset ||
        current.endContainer !== range.endContainer || current.endOffset !== range.endOffset) return;
    let host = null;
    let barRange = range;
    if (typeof pbpClampRangeToStudyHost === "function") {
      const clamped = pbpClampRangeToStudyHost(range);
      if (!clamped) { _pbpHlHideBar(); return; }
      host = clamped.host;
      barRange = clamped.range;
    } else {
      const hostOf = (node) => typeof pbpStudyHost === "function" ? pbpStudyHost(node)
        : (document.getElementById("rendered-view")?.contains(node) ? document.getElementById("rendered-view") : null);
      host = hostOf(range.startContainer);
      if (!host || host !== hostOf(range.endContainer)) { _pbpHlHideBar(); return; }
    }
    const timeline = typeof pbpStudyHostIsTimeline === "function" && pbpStudyHostIsTimeline(host);
    if (!timeline && !_pbpHlSelectionSegments(barRange).length) { _pbpHlHideBar(); return; }
    _pbpHlShowBar(barRange, timeline);
  }, 0);
}

// Same shared modifier/typing/raw-view gate as the t/v/e/d shortcuts:
// explicit e.shiftKey exclusion (not just case-
// sensitive e.key checks) so Caps Lock without Shift ("H", shiftKey=false)
// still fires while Shift+h ("H", shiftKey=true) does not.
//
// n is h's partner (K112, a11y): identical creation, but it opens the edit
// card afterwards. Free-text notes and a later colour change live ONLY in
// #pb-hl-card, whose two other entries are both pointer-bound (click
// hit-testing via caretRangeFromPoint, and the floating bar's note button,
// which only a mouseup can raise) -- so without n a keyboard reader can make
// highlights but can never write a note of their own on one.
function _pbpHlOnKeyDown(e) {
  const isQuoteKey = e.key === "y" || e.key === "Y";
  if (!isQuoteKey && e.key !== "h" && e.key !== "H" && e.key !== "n" && e.key !== "N" && !/^[1-5]$/.test(e.key)) return;
  const ae = document.activeElement;
  if (!pbpTrSingleKeyAllowed(e, ae && ae.tagName, !!(ae && ae.isContentEditable),
    document.body.classList.contains("raw-active"))) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
  const rawRange = sel.getRangeAt(0);
  let host = null;
  let range = rawRange;
  if (typeof pbpClampRangeToStudyHost === "function") {
    const clamped = pbpClampRangeToStudyHost(rawRange);
    if (!clamped) return;
    host = clamped.host;
    range = clamped.range;
  } else {
    host = (typeof pbpStudyHost === "function") ? pbpStudyHost(rawRange.commonAncestorContainer)
      : (document.getElementById("rendered-view") && document.getElementById("rendered-view").contains(rawRange.commonAncestorContainer)
        ? document.getElementById("rendered-view") : null);
    if (!host) return;
  }
  if (isQuoteKey) {
    const timeline = typeof pbpStudyHostIsTimeline === "function" && pbpStudyHostIsTimeline(host);
    if (!timeline && !_pbpHlSelectionSegments(range).length) return;
    e.preventDefault();
    void _pbpHlCopyQuoteFromSelection(range, null);
    return;
  }
  if (typeof pbpStudyHostIsTimeline === "function" && pbpStudyHostIsTimeline(host)) {
    // (research T2.3) h / n / 1-5 on a caption row: say where highlighting
    // works instead of doing nothing -- the timeline bar carries the hint.
    e.preventDefault();
    _pbpHlShowBar(range, true);
    return;
  }
  const segments = _pbpHlSelectionSegments(range);
  if (!segments.length) return;
  e.preventDefault();
  const color = /^[1-5]$/.test(e.key) ? Number(e.key) : null;
  // n takes the SAME colour as h (the null branch below -> _pbpHlLastColorGet),
  // not a colour of its own: the card it opens carries the five swatches, so a
  // wrong last colour is one keystroke away there, and sharing the colour rule
  // is what keeps h and n reading as one pair. 1-5 keep their explicit colour.
  const withCard = e.key === "n" || e.key === "N";
  (async () => {
    const c = color || await _pbpHlLastColorGet();
    const created = await _pbpHlCreateFromRange(range, c, null);
    // Leave a failed selection ready for retry, and never clear a new
    // selection the reader made while the write was pending.
    if (!created.length || !sel.rangeCount || sel.getRangeAt(0) !== rawRange) return;
    sel.removeAllRanges();
    _pbpHlHideBar();
    // Bar down before the card goes up -- the order _pbpHlCreateWithNote has
    // run on the mouse path all along. The card steals focus into its
    // textarea; a bar still open would be a second popover in the top layer
    // racing its own scroll / selectionchange auto-hide against it.
    if (withCard && typeof window._pbpHlOpenCard === "function") {
      window._pbpHlOpenCard(created[created.length - 1].id);
    }
  })();
}

function _pbpHlBindInteractions(view) {
  // Document-level: a caption list is a sibling of the article, and a drag
  // can finish outside either host. The deferred handler checks both ends
  // of the selection against the currently visible study host.
  document.addEventListener("mouseup", _pbpHlOnMouseUp);
  document.addEventListener("pointerdown", (e) => {
    clearTimeout(_pbpHlBarShowTimer);
    _pbpHlBarShowTimer = 0;
    _pbpHlPressOnControl = !!(e.target && e.target.closest && e.target.closest(
      'button, a[href], input, textarea, select, summary, label, [role="button"], [role="menuitem"], [role="tab"], [contenteditable="true"], [contenteditable=""]'));
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    // Once hidden, the panel's later handler can no longer see this layer.
    if (_pbpHlBarEl?.matches(":popover-open")) e.preventDefault();
    _pbpHlHideBar();
  });
  document.addEventListener("keydown", _pbpHlOnKeyDown);
  window.addEventListener("scroll", () => _pbpHlHideBar(), true);
  document.addEventListener("selectionchange", () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) _pbpHlHideBar();
  });
}

// ---- Cross-file accessor (md-preview.js reads this into buildExportOpts() -- Task 6). ----
// Returns a COPY so a caller can't mutate the live store by reference.
function pbpHlCurrentItems() {
  return _pbpHlState ? _pbpHlState.items.slice() : [];
}

// Capture the editor intent at the export click, then read the committed items
// in the same queue as writes. Blur starts an async save before the click, and
// keyboard activation may not blur at all. A failed save must not export the
// previous note as though the edit had succeeded.
function pbpHlExportItems() {
  const state = _pbpHlState;
  if (!state) return Promise.resolve([]);
  const revision = _pbpHlArticleRev, ownerRevision = _pbpHlOwnerRevision, owner = _pbpHlOwner;
  const pendingNote = _pbpHlCommitNote();
  const current = () => state === _pbpHlState && revision === _pbpHlArticleRev
    && ownerRevision === _pbpHlOwnerRevision && !_pbpHlOwnerPending && owner === _pbpHlOwner;
  return _pbpHlQueueWrite(async () => {
    if (pendingNote && !await pendingNote) throw new Error("highlight-save-failed");
    if (!current()) throw new Error("export-context-changed");
    const liveOwner = await _pbpHlLiveOwner();
    if (!current() || liveOwner === null || liveOwner !== owner) throw new Error("export-context-changed");
    return structuredClone(state.items);
  });
}

// ---- H6 (spec sec.2): cross-file accessor for md-reader.js's note-search
// hook -- the underlying Range lives in _pbpHlState.ranges, never exposed
// directly (md-reader.js must not reach into another file's private state).
function pbpHlRangeOf(id) {
  const e = _pbpHlState && _pbpHlState.ranges[id];
  return (e && e.range) || null;
}

// ---- Click hit-detection -> edit card (spec sec.4 "点已有高亮 → 卡片") ----
document.addEventListener("pbp:rendered", () => {
  const view = document.getElementById("rendered-view");
  if (!view) return;
  view.addEventListener("click", _pbpHlOnClick);
}, { once: true });

function _pbpHlOnClick(e) {
  // A just-finished drag selection reaching here means mouseup already handed off to
  // the floating bar (Task 4) -- don't also open the edit card underneath it.
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  if (typeof document.caretRangeFromPoint !== "function") return;
  if (!_pbpHlState) return;
  const caret = document.caretRangeFromPoint(e.clientX, e.clientY);
  if (!caret) return;
  const node = caret.startContainer;
  const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
  // H5 (spec 1.4): a click inside a .pb-tr resolves to that translated block
  // (data-pb-tr); original clicks still match [data-pb] first. The scan below
  // filters registered ranges by containment in this element, so tr ranges
  // (which live inside the .pb-tr) match correctly; tie still keeps newest ts.
  const blockEl = el && (el.closest("[data-pb]") || el.closest("[data-pb-tr]"));
  if (!blockEl) return;

  // Map the caret hit back to an item via the _pbpHlState.ranges[id] registry
  // (Range identity/boundary lookup) -- never via expandos stamped on Range
  // objects (Task 3 keeps no such expandos).
  let best = null; // {id, ts}
  for (const id in _pbpHlState.ranges) {
    const entry = _pbpHlState.ranges[id];
    const r = entry && entry.range;
    if (!r || !blockEl.contains(r.commonAncestorContainer)) continue;
    let hit;
    try { hit = r.isPointInRange(caret.startContainer, caret.startOffset); } catch (_) { /* swallow-ok: live DOM Selection or Range boundary may invalidate across layout mutations */  hit = false; }
    if (!hit) continue;
    const item = _pbpHlState.items.find((it) => it.id === id);
    const ts = item ? Number(item.ts) || 0 : 0;
    if (!best || ts > best.ts) best = { id, ts };
  }
  if (!best) return;
  _pbpHlOpenCard(best.id);
}

// ---- Save-answer-as-note bridge (H4 spec 2.2): explain/translate answers
// land on a highlight's note through this single entry point. target =
// { itemId } (card entry point, used by Task 3) or { range } (live-selection
// entry point, a frozen cloneRange() snapshot from md-ask.js's
// pbpExplainInvoke). The range path hit-tests the SAME isPointInRange
// primitive _pbpHlOnClick uses just above against every registered Range in
// _pbpHlState.ranges, tie -> newest item.ts. A miss creates a new highlight
// through the one creation path (_pbpHlCreateFromRange, last-used color) and
// the note lands on the LAST item that call created (mirrors
// _pbpHlCreateWithNote's own "open the last created item" choice). Persists
// via _pbpHlCommit + _pbpHlNotebookRender only (spec invariant 2). Returns
// false (after a hlSaveFailed toast) when creation fails so the caller's
// button can re-enable itself; _pbpHlSave toasts its own failures.
async function pbpHlAttachNote(target, answerText) {
  if (!_pbpHlState) { _pbpHlFailure("hlSaveFailed"); return false; }
  const answer = typeof answerText === "string" ? answerText : "";
  let item = null;
  let itemId = "";

  if (target && target.itemId) {
    item = _pbpHlState.items.find((it) => it.id === target.itemId) || null;
    // H4 (Task 3): the card's "save as note" now targets a stored itemId,
    // making a stale-id miss reachable (item deleted between card open and
    // the async round-trip finishing) -- mirror the null-state toast above
    // instead of failing silently.
    if (!item) { _pbpHlFailure("hlGoneElsewhere"); return false; }
    itemId = item.id;
  } else if (target && target.range) {
    const range = target.range;
    let best = null; // { ts, item }
    for (const id in _pbpHlState.ranges) {
      const entry = _pbpHlState.ranges[id];
      const r = entry && entry.range;
      if (!r) continue;
      let hit;
      try { hit = r.isPointInRange(range.startContainer, range.startOffset); } catch (_) { /* swallow-ok: live DOM Selection or Range boundary may invalidate across layout mutations */  hit = false; }
      if (!hit) continue;
      const it = _pbpHlState.items.find((x) => x.id === id);
      const ts = it ? Number(it.ts) || 0 : 0;
      if (!best || ts > best.ts) best = { ts, item: it };
    }
    if (best && best.item) {
      item = best.item;
    } else {
      const color = await _pbpHlLastColorGet();
      // ponytail: _pbpHlCreateFromRange already does its own _pbpHlCommit +
      // _pbpHlNotebookRender internally before returning, with the new item's
      // note still "". The append below then triggers a SECOND save + render
      // with the real note. That is one extra storage.local write and a
      // one-frame Notebook flash for this miss-branch only -- harmless, not
      // worth a bespoke non-persisting creation path (would violate the
      // single-creation-path invariant).
      const created = await _pbpHlCreateFromRange(range, color, null);
      if (!created.length) {
        _pbpHlFailure("hlSaveFailed");
        return false;
      }
      item = created[created.length - 1];
    }
    itemId = item.id;
  } else {
    return false;
  }

  const openNote = (_pbpHlCardItemId === itemId && _pbpHlCard) ? _pbpHlCard.querySelector(".hl-card-note") : null;
  const cardValueAtStart = openNote ? openNote.value : null;

  // The answer appends to the STORED note (another tab may have edited it
  // since this page read the item), and the item is patched by id -- an item
  // deleted elsewhere is abandoned, never re-inserted.
  let mergedNote = "";
  let gone = false;
  const ok = await _pbpHlCommit((stored) => {
    const current = stored.find((it) => it.id === itemId);
    if (!current) { gone = true; return null; }
    mergedNote = pbpHlAppendNoteText(current.note, answer);
    return stored.map((it) => (it.id === itemId ? { ...it, note: mergedNote } : it));
  }, null);
  if (!ok) {
    // Deleted elsewhere while the answer was streaming: say so rather than
    // silently dropping it. A real write failure already toasted in _pbpHlSave.
    if (gone) _pbpHlFailure("hlGoneElsewhere");
    return false;
  }
  window.pbpReaderNotice?.("highlight", "");
  _pbpHlNotebookRender();
  if (_pbpHlCard && _pbpHlCardItemId === itemId) {
    const noteEl = _pbpHlCard.querySelector(".hl-card-note");
    if (noteEl && _pbpHlNoteDirty) {
      noteEl.value = pbpHlAppendNoteText(noteEl.value, answer);
    } else if (noteEl && !_pbpHlNoteDirty && (cardValueAtStart === null || noteEl.value === cardValueAtStart)) {
      noteEl.value = mergedNote;
      _pbpHlCardBaseNote = mergedNote;
    }
  }
  return true;
}
window.pbpHlAttachNote = pbpHlAttachNote; // explicit window attach: makes the md-ask.js "Save as note" contract self-documenting.

// Read-only: which stored highlight covers this range's start point?
// Returns the newest covering item's id, or "". Used by md-dict.js to
// cross-reference a vocab save with an existing highlight (spec decision #4).
function pbpHlItemIdAtRange(range) {
  if (!_pbpHlState || !range) return "";
  let best = null; // { ts, id }
  for (const id in _pbpHlState.ranges) {
    const entry = _pbpHlState.ranges[id];
    const r = entry && entry.range;
    if (!r) continue;
    let hit;
    try { hit = r.isPointInRange(range.startContainer, range.startOffset); } catch (_) { /* swallow-ok: live DOM Selection or Range boundary may invalidate across layout mutations */  hit = false; }
    if (!hit) continue;
    const it = _pbpHlState.items.find((x) => x.id === id);
    const ts = it ? Number(it.ts) || 0 : 0;
    if (!best || ts > best.ts) best = { ts, id };
  }
  return best ? best.id : "";
}
window.pbpHlItemIdAtRange = pbpHlItemIdAtRange;

// ---- Edit card (spec sec.4). Native popover="auto": Esc + light-dismiss for
// this transient editor; a pinned manual explain-pop may remain open. ----
// 2026-10-20 user ruling: the five colours carry no meaning and are not user-nameable;
// their accessible names are plain colour words. index 0..4 = color 1..5.
const PBP_HL_COLOR_KEYS = ["hlColorYellow", "hlColorGreen", "hlColorBlue", "hlColorRed", "hlColorPurple"];
let _pbpHlCard = null;
let _pbpHlCardItemId = null;
let _pbpHlCardBaseNote = "";

function _pbpHlEnsureCard() {
  if (_pbpHlCard) return _pbpHlCard;
  const card = document.createElement("div");
  card.id = "pb-hl-card";
  card.className = "pop-panel";
  card.setAttribute("popover", "auto");

  const quote = document.createElement("blockquote");
  quote.className = "hl-card-quote";
  card.appendChild(quote);

  const degraded = document.createElement("div");
  degraded.className = "hl-card-degraded";
  degraded.hidden = true;
  card.appendChild(degraded);

  const toolbar = document.createElement("div");
  toolbar.className = "row";

  const dots = document.createElement("div");
  dots.className = "row";
  dots.setAttribute("role", "group");
  for (let color = 1; color <= 5; color++) {
    const dot = document.createElement("button");
    dot.type = "button";
    dot.className = "hl-card-dot hl-card-dot-" + color;
    dot.dataset.color = String(color);
    dot.addEventListener("click", () => _pbpHlSwitchColor(color));
    dots.appendChild(dot);
  }
  toolbar.appendChild(dots);

  // ---- H4: AI action group (explain / translate / ask), flush-right on the
  // same toolbar row as the five colour swatches (mirroring #pb-hl-bar's
  // compact [swatches | actions] grammar instead of stretching three icon-only
  // cells across a separate 320px row). Hidden until the async availability
  // check resolves; stays hidden forever when AI is unavailable. Sharing the
  // 26px toolbar row also eliminates the 34px first-open vertical jump when
  // pbpAiGetSettings() resolves.
  const aiRow = document.createElement("div");
  aiRow.className = "hl-card-ai";
  aiRow.setAttribute("role", "group");
  aiRow.hidden = true;
  const explainBtn = document.createElement("button");
  explainBtn.type = "button";
  explainBtn.className = "hl-card-ai-explain";
  explainBtn.addEventListener("click", () => _pbpHlCardAiOpen("explain"));
  aiRow.appendChild(explainBtn);
  const translateBtn = document.createElement("button");
  translateBtn.type = "button";
  translateBtn.className = "hl-card-ai-translate";
  translateBtn.addEventListener("click", () => _pbpHlCardAiOpen("translate"));
  aiRow.appendChild(translateBtn);
  const askBtn = document.createElement("button");
  askBtn.type = "button";
  askBtn.className = "hl-card-ai-ask";
  askBtn.addEventListener("click", _pbpHlCardAskCurrent);
  aiRow.appendChild(askBtn);
  toolbar.appendChild(aiRow);
  card.appendChild(toolbar);
  pbpAiGetSettings().then((s) => {
    if (!pbpAiAvailable(s)) return;
    aiRow.hidden = false;
    if (card.matches(":popover-open")) _pbpHlPlaceCard(card);
  }).catch(() => { /* swallow-ok: AI availability probe failure simply leaves optional card AI row hidden */ });

  const note = document.createElement("textarea");
  note.className = "hl-card-note";
  note.dir = "auto";
  note.rows = 4;
  note.addEventListener("blur", _pbpHlCommitNote);
  note.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    e.preventDefault();
    if (typeof window.pbpSpeechCancelTarget === "function") window.pbpSpeechCancelTarget("hl-note");
    const itemAtKey = _pbpHlCardItemId;
    const openSeq = _pbpHlCardOpenSeq;
    if (!itemAtKey || !_pbpHlState) return;
    const closeIfCurrent = () => {
      if (card.matches(":popover-open") && _pbpHlCardItemId === itemAtKey && _pbpHlCardOpenSeq === openSeq && !_pbpHlNoteDirty) {
        try { card.hidePopover(); } catch (_) { /* swallow-ok: popover state transition or selector guard on detached/closed element */ }
      }
    };
    const commit = _pbpHlCommitNote();
    if (commit) commit.then((ok) => { if (ok) closeIfCurrent(); });
    else closeIfCurrent();
  });
  card.appendChild(note);

  const voiceStatus = document.createElement("div");
  voiceStatus.className = "hl-card-voice-status";
  voiceStatus.setAttribute("role", "status");
  voiceStatus.setAttribute("aria-live", "polite");
  voiceStatus.hidden = true;
  card.appendChild(voiceStatus);

  const foot = document.createElement("div");
  foot.className = "hl-card-foot";
  // Delete left, Save right: the delete asks first (_pbpHlDeleteCurrent ->
  // showConfirmPopover), and margin-right:auto on Delete keeps it isolated on
  // the left even when the opt-in voice-input button sits beside Save.
  const del = document.createElement("button");
  del.type = "button";
  del.className = "hl-card-delete";
  del.addEventListener("click", _pbpHlDeleteCurrent);
  foot.appendChild(del);
  const mic = document.createElement("button");
  mic.type = "button";
  mic.className = "hl-card-mic";
  mic.hidden = true;
  mic.setAttribute("aria-pressed", "false");
  foot.appendChild(mic);
  const save = document.createElement("button");
  save.type = "button";
  save.className = "hl-card-save";
  save.addEventListener("click", () => {
    if (typeof window.pbpSpeechCancelTarget === "function") window.pbpSpeechCancelTarget("hl-note");
    const itemAtClick = _pbpHlCardItemId;
    const openSeq = _pbpHlCardOpenSeq;
    if (!itemAtClick || !_pbpHlState) return;
    const flashSaved = () => {
      if (typeof flashButtonLabel === "function" && card.matches(":popover-open") &&
          _pbpHlCardItemId === itemAtClick && _pbpHlCardOpenSeq === openSeq && !_pbpHlNoteDirty) {
        flashButtonLabel(save, t("readerBookmarkSaved"));
      }
    };
    const commit = _pbpHlCommitNote();
    if (commit) commit.then((ok) => { if (ok) flashSaved(); });
    else if (!_pbpHlNoteDirty) flashSaved();
  });
  foot.appendChild(save);
  card.appendChild(foot);

  if (typeof pbpBindPopoverFocusReturn === "function") {
    pbpBindPopoverFocusReturn(card, () => {
      let opener = _pbpHlCardOpener;
      if ((!opener || !opener.isConnected) && _pbpHlCardOpenerRowId && _pbpHlCardOpenerClass) {
        const list = document.getElementById("hl-list");
        if (list) {
          for (const row of list.querySelectorAll("li.hl-item")) {
            if (row.dataset.hlId === _pbpHlCardOpenerRowId) {
              opener = row.querySelector("." + _pbpHlCardOpenerClass) || opener;
              break;
            }
          }
        }
      }
      return [
        opener,
        document.getElementById("rendered-view"),
        document.getElementById("skip-link"),
      ];
    });
  }
  card.addEventListener("toggle", (e) => {
    if (e.newState === "closed") {
      if (typeof window.pbpSpeechCancelTarget === "function") window.pbpSpeechCancelTarget("hl-note");
      if (_pbpHlNoteDirty && _pbpHlCardItemId && !_pbpHlOwnerPending) {
        try { _pbpHlCommitNote(); } catch (_diagErr) { console.warn("[md-highlight] close note commit threw:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error"); }
      }
      _pbpHlCardItemId = null;
      _pbpHlCardOpener = null;
      _pbpHlCardOpenerRowId = "";
      _pbpHlCardOpenerClass = "";
    }
  });
  document.body.appendChild(card);
  _pbpHlCard = card;
  if (typeof window.pbpSpeechRegisterTarget === "function") {
    window.pbpSpeechRegisterTarget({
      id: "hl-note",
      button: mic,
      statusEl: voiceStatus,
      getTextarea: () => card.querySelector(".hl-card-note"),
      captureContext: () => ({ itemId: _pbpHlCardItemId }),
      isTargetValid: (ctx) => !!ctx.itemId && card.matches(":popover-open") && _pbpHlCardItemId === ctx.itemId,
      onLayoutChange: () => { if (card.matches(":popover-open")) _pbpHlPlaceCard(card); },
    });
  }
  return card;
}

// ---- H4: card AI row handlers (spec 2.3). Rect derivation mirrors
// _pbpHlOpenCard: the registered live Range's rect when this highlight isn't
// degraded, else the host block's rect. Returns null when the block can't be
// found (e.g. a stale item.n after re-extraction) so callers can bail
// silently instead of opening at a garbage position.
function _pbpHlTargetBlockEl(item) {
  if (!item) return null;
  const effN = _pbpHlEffN(item);
  if (item.side === "tr") {
    const trEl = document.querySelector('#rendered-view .pb-tr[data-pb-tr="' + effN + '"]');
    if (trEl && (trEl.offsetParent !== null || trEl.getClientRects().length > 0)) return trEl;
  }
  const origEl = pbpAiBlockEl(effN);
  if (!origEl) return null;
  return typeof trOnlyScrollTarget === "function" ? trOnlyScrollTarget(origEl) : origEl;
}

function _pbpHlItemRect(item) {
  const blockEl = _pbpHlTargetBlockEl(item);
  if (!blockEl) return null;
  let rect = blockEl.getBoundingClientRect();
  const degraded = !!(_pbpHlState && _pbpHlState.degraded[item.id]);
  if (!degraded) {
    const entry = _pbpHlState && _pbpHlState.ranges[item.id];
    if (entry && entry.range) {
      const rr = entry.range.getBoundingClientRect();
      if (rr.width || rr.height || (!rect.width && !rect.height)) rect = rr;
    }
  }
  return rect;
}

// Card "Explain"/"Translate" buttons -> window.pbpExplainOpenForItem
// (md-ask.js). No typeof guard needed: md-ask.js loads before md-highlight.js
// and defines it at parse time, not behind any async gate.
function _pbpHlCardAiOpen(action) {
  if (!_pbpHlState || !_pbpHlCardItemId) return;
  const item = _pbpHlState.items.find((it) => it.id === _pbpHlCardItemId);
  if (!item) return;
  if (_pbpHlState.orphans[item.id]) {
    // No trustworthy host block -> no AI context to hand over. Unreachable
    // by construction today (every card entry point already refuses
    // orphans), but a silent dead button is the wrong failure mode if a
    // future path opens the card anyway -- say why (Codex re-review).
    _pbpHlFailure("hlOrphanUnlocatable");
    return;
  }
  const rect = _pbpHlItemRect(item);
  if (!rect) return;
  if (_pbpHlCard) { try { _pbpHlCard.hidePopover(); } catch (_) { /* swallow-ok: popover state transition or selector guard on detached/closed element */ } } // two auto popovers must not overlap
  // effN, not item.n: md-ask reads the host block AND its neighbors for
  // context -- after relocation the stored n would feed the model an
  // unrelated old paragraph (Codex acceptance MEDIUM).
  window.pbpExplainOpenForItem({
    text: item.quote, n: _pbpHlEffN(item), itemId: item.id, rect, action,
    // Translated-side highlights recorded the language they were made in;
    // the dictionary uses it as selection metadata (original-side stays "").
    lang: item.side === "tr" ? (item.lang || "") : ""
  });
}

// Card "Ask" button -> window.pbpAskOpenPanel directly (typeof-guarded per
// the canonical contract). The row only shows once AI is available, but the
// guard costs one line and keeps this safe even if the ask-panel bootstrap
// failed.
function _pbpHlCardAskCurrent() {
  if (!_pbpHlState || !_pbpHlCardItemId) return;
  const item = _pbpHlState.items.find((it) => it.id === _pbpHlCardItemId);
  if (!item) return;
  if (_pbpHlCard) { try { _pbpHlCard.hidePopover(); } catch (_) { /* swallow-ok: popover state transition or selector guard on detached/closed element */ } }
  if (typeof window.pbpAskOpenPanel === "function") {
    window.pbpAskOpenPanel('"' + item.quote + '" ');
  }
}

// Re-applies i18n text to the card's static labels. Called on every open (cheap; the
// card is a singleton so this can't be a first-paint cost).
function _pbpHlApplyCardI18n(card) {
  card.querySelectorAll(".hl-card-dot").forEach((dot) => {
    const label = t(PBP_HL_COLOR_KEYS[Number(dot.dataset.color) - 1]);
    dot.title = label;
    dot.setAttribute("aria-label", label);
  });
  card.querySelector(".hl-card-note").placeholder = t("hlNotePlaceholder");
  const saveBtn = card.querySelector(".hl-card-save");
  if (saveBtn._copyTimer) {
    const cs = document.getElementById("copy-status");
    if (cs && cs.textContent === saveBtn.textContent) cs.textContent = "";
  }
  clearTimeout(saveBtn._copyTimer);
  saveBtn._copyTimer = null;
  saveBtn._copyOrig = null;
  saveBtn.classList.remove("copied");
  saveBtn.textContent = t("hlSave");
  // Icon-only controls (icon audit P0): delete folds to the shared cross
  // (matching the Notebook list's hl-item-del), and the AI trio wears the
  // same explain/translate/ask icons as the explain-pop. Labels ride
  // title/aria; static PBP_ICONS constants only.
  const _hlIconBtn = (sel, icon, label) => {
    const b = card.querySelector(sel);
    b.innerHTML = icon;
    b.title = label;
    b.setAttribute("aria-label", label);
  };
  _hlIconBtn(".hl-card-delete", PBP_ICONS.cross, t("hlDelete"));
  _hlIconBtn(".hl-card-ai-explain", PBP_ICONS.robot, t("hlCardExplain"));
  _hlIconBtn(".hl-card-ai-translate", PBP_ICONS.translate, t("hlCardTranslate"));
  _hlIconBtn(".hl-card-ai-ask", PBP_ICONS.ask, t("hlCardAsk"));
  if (typeof window.pbpSpeechReapplyI18n === "function") window.pbpSpeechReapplyI18n();
}

// Single entry point for both the click-hit-detection path (Step 2) and Task 4's
// note-button ("用上次色创建 + 直接打开卡片聚焦 textarea" -- spec sec.4). Re-derives
// position/rect from the item's id every time, so it never depends on the caller
// already having a live Range in hand.
function _pbpHlOpenCard(id, anchorOverride) {
  if (!_pbpHlState) return;
  const item = _pbpHlState.items.find((it) => it.id === id);
  if (!item) return;
  // Orphan invariant: the card never opens for an unlocatable item. Its
  // effN falls back to the stale item.n, whose block may still EXIST with
  // unrelated content -- positioning a card there would look anchored while
  // pointing at the wrong text. All entry points (text click: not painted;
  // notebook row: disabled; create flow: never orphan) already agree; this
  // guard makes it a hard invariant rather than an emergent one.
  if (_pbpHlState.orphans[item.id]) return;
  const blockEl = _pbpHlTargetBlockEl(item);
  if (!blockEl) return;

  const degraded = !!_pbpHlState.degraded[item.id];
  let rect = blockEl.getBoundingClientRect();
  const entry = _pbpHlState.ranges[id];
  if (!degraded && entry && entry.range) {
    const rr = entry.range.getBoundingClientRect();
    if (rr.width || rr.height || (!rect.width && !rect.height)) rect = rr;
  }
  if (anchorOverride && typeof anchorOverride.getBoundingClientRect === "function") {
    const hiddenSide = (item.side === "tr" && (!entry || !entry.range)) || (!rect.width && !rect.height);
    if (hiddenSide) {
      const ar = anchorOverride.getBoundingClientRect();
      if (ar.width || ar.height) rect = ar;
    }
  }

  const card = _pbpHlEnsureCard();
  if (_pbpHlCardItemId !== id && typeof window.pbpSpeechCancelTarget === "function") {
    window.pbpSpeechCancelTarget("hl-note");
  }
  _pbpHlApplyCardI18n(card);
  _pbpHlCardItemId = id;
  _pbpHlCardOpenSeq++;
  const quoteEl = card.querySelector(".hl-card-quote");
  quoteEl.textContent = item.quote || ""; // textContent only (spec sec.6)
  const quoteLang = item.side === "tr"
    ? (typeof pbpTrTargetLangAttr === "function" ? pbpTrTargetLangAttr(item.lang) : "")
    : ((document.getElementById("rendered-view") || {}).lang || "");
  if (quoteLang) quoteEl.lang = quoteLang;
  else quoteEl.removeAttribute("lang");
  quoteEl.dir = /^(?:ar|he|fa|ur|ps|ckb|ku|sd|ug|yi)(?:-|$)/i.test(quoteLang) ? "rtl" : "auto";
  card.dataset.color = String(item.color);
  card.querySelectorAll(".hl-card-dot").forEach((dot) => {
    const active = Number(dot.dataset.color) === Number(item.color);
    dot.classList.toggle("active", active);
    dot.setAttribute("aria-pressed", String(active));
  });
  const degradedEl = card.querySelector(".hl-card-degraded");
  degradedEl.hidden = !degraded;
  degradedEl.textContent = degraded ? t("hlDegraded") : "";
  const noteEl = card.querySelector(".hl-card-note");
  const draftEntry = !_pbpHlOwnerPending ? _pbpHlUnsavedNotes.get(_pbpHlDraftKey(_pbpHlOwner, _pbpHlState.url, id)) : null;
  noteEl.value = draftEntry ? draftEntry.note : (item.note || ""); // textContent-equivalent for a form control's value
  _pbpHlCardBaseNote = draftEntry ? draftEntry.baseNote : noteEl.value;
  _pbpHlNoteDirty = Boolean(draftEntry && draftEntry.dirty);

  const prevAe = anchorOverride || document.activeElement;
  if (prevAe && prevAe !== document.body && !card.contains(prevAe) && (!_pbpHlBarEl || !_pbpHlBarEl.contains(prevAe))) {
    _pbpHlCardOpener = prevAe;
    const rowEl = prevAe.closest ? prevAe.closest("#hl-list > li.hl-item") : null;
    if (rowEl && rowEl.dataset.hlId) {
      _pbpHlCardOpenerRowId = rowEl.dataset.hlId;
      _pbpHlCardOpenerClass = prevAe.classList.contains("hl-item-edit") ? "hl-item-edit" : "hl-item-main";
    } else {
      _pbpHlCardOpenerRowId = "";
      _pbpHlCardOpenerClass = "";
    }
  }
  if (typeof window.pbpExplainDismissIfUnpinned === "function") window.pbpExplainDismissIfUnpinned();
  if (!card.matches(":popover-open")) card.showPopover();
  // Position AFTER showPopover so offsetHeight is real (measure-then-place
  // two-step, same as the ask subsystem's #explain-pop pattern).
  const view = document.getElementById("rendered-view");
  const anchorNode = (!degraded && entry && entry.range) ? entry.range.startContainer : blockEl;
  const vis = typeof pbpClipRectToAncestors === "function"
    ? pbpClipRectToAncestors(rect, anchorNode, view && view.parentElement)
    : { left: rect.left, top: rect.top, bottom: rect.bottom, boundsLeft: -Infinity, boundsRight: Infinity };
  _pbpHlCardAnchor = { left: vis.left, top: vis.top, bottom: vis.bottom, boundsLeft: vis.boundsLeft, boundsRight: vis.boundsRight };
  _pbpHlPlaceCard(card);
  noteEl.focus();
  noteEl.setSelectionRange(noteEl.value.length, noteEl.value.length); // caret at end, no accidental select-all
  if (noteEl.scrollHeight <= noteEl.clientHeight + 4) noteEl.scrollTop = 0;
}

// The anchor rect of the open card, kept so a late height change (the AI row
// settling on first open) can re-place it against the same highlight.
let _pbpHlCardAnchor = null;
let _pbpHlCardOpenSeq = 0;
let _pbpHlCardOpener = null;
let _pbpHlCardOpenerRowId = "";
let _pbpHlCardOpenerClass = "";
function _pbpHlPlaceCard(card) {
  const rect = _pbpHlCardAnchor;
  if (!rect) return;
  const cw = card.offsetWidth;
  const hasClipBounds = Number.isFinite(rect.boundsLeft) && Number.isFinite(rect.boundsRight)
    && (rect.boundsRight - rect.boundsLeft) >= cw;
  const minX = hasClipBounds ? Math.max(8, rect.boundsLeft) : 8;
  const maxX = hasClipBounds
    ? Math.max(minX, Math.min(rect.boundsRight, window.innerWidth) - cw - 8)
    : Math.max(8, window.innerWidth - cw - 8);
  card.style.left = Math.max(minX, Math.min(rect.left, maxX)) + "px";
  const pos = pbpTrPeekPopPos(rect, card.offsetHeight, window.innerHeight);
  card.style.top = pos.top + "px";
}

window._pbpHlOpenCard = _pbpHlOpenCard; // explicit window attach: makes the "Task 4 calls it directly" contract self-documenting.

// Color switch: mutate + persist + full rebuild (pbpHlRestore is idempotent -- spec
// sec.3 -- so re-running it is the simplest correct way to move this item's Range from
// its old pbp-hl-N Highlight to the new one; no manual .delete()/.add() bookkeeping).
async function _pbpHlSwitchColor(color) {
  const pendingId = _pbpHlCardItemId;
  const card = _pbpHlCard;
  const btn = card && card.querySelector(".hl-card-dot-" + color);
  let gone = false;
  let unchanged = false;
  const ok = await _pbpHlCommit((stored) => {
    const item = stored.find((it) => it && it.id === pendingId);
    // Deleted elsewhere (library.html, another reader tab): abandon the edit.
    // Re-inserting the item to carry a colour change is how a deleted
    // highlight comes back from the dead.
    if (!item) { gone = true; return null; }
    if (item.color === color) { unchanged = true; return null; }
    return stored.map((it) => (it && it.id === pendingId ? { ...it, color } : it));
  }, btn);
  if (!ok) {
    if (unchanged) return;
    if (gone) _pbpHlToast(t("hlGoneElsewhere"), btn); // _pbpHlSave toasts real write failures itself
    // Re-render the card off whatever storage actually holds (its active dot
    // still shows the click). Guard: only if it is still the card on screen --
    // the user may have opened a different highlight's card while the save was
    // in flight (same bug class as the run-start-pill guards in 57642a2).
    if (_pbpHlCardItemId === pendingId) _pbpHlOpenCard(pendingId);
    return;
  }
  if (typeof pbpHlRestore === "function") pbpHlRestore();
  _pbpHlNotebookRender(); // list dot color + color-filter membership can both change
  if (_pbpHlCardItemId === pendingId) _pbpHlOpenCard(pendingId); // re-render the card's active dot + re-measure position
}

let _pbpHlNoteDirty = false;
let _pbpHlPendingNoteCommit = null;
const _pbpHlUnsavedNotes = new Map();
function _pbpHlDraftKey(owner, url, id) {
  return String(owner || "") + "\u0000" + String(url || "") + "\u0000" + String(id || "");
}
document.addEventListener("input", (e) => {
  if (e.target && e.target.classList && e.target.classList.contains("hl-card-note")) {
    _pbpHlNoteDirty = true;
    if (_pbpHlCardItemId && _pbpHlState && !_pbpHlOwnerPending) {
      const dk = _pbpHlDraftKey(_pbpHlOwner, _pbpHlState.url, _pbpHlCardItemId);
      const prev = _pbpHlUnsavedNotes.get(dk);
      _pbpHlUnsavedNotes.set(dk, {
        note: e.target.value,
        baseNote: prev ? prev.baseNote : (_pbpHlCardBaseNote || ""),
        dirty: true,
        pending: null,
      });
    }
  }
});

// Blur AND explicit Save button both route here (spec: "note textarea(失焦或保存钮落存储)").
function _pbpHlCommitNote() {
  if (!_pbpHlNoteDirty || !_pbpHlCardItemId || !_pbpHlState) return _pbpHlPendingNoteCommit;
  const pendingId = _pbpHlCardItemId;
  const card = _pbpHlCard;
  const noteEl = card && card.querySelector(".hl-card-note");
  if (!noteEl) return;
  const nextNote = noteEl.value;
  const baseNote = _pbpHlCardBaseNote || "";
  const draftOwner = _pbpHlOwner;
  const draftUrl = _pbpHlState.url;
  const draftKey = _pbpHlDraftKey(draftOwner, draftUrl, pendingId);
  const saveBtn = card && card.querySelector(".hl-card-save");
  _pbpHlNoteDirty = false;
  // no pbpHlRestore -- notes never touch the Range/Highlight, but the
  // list's note-excerpt line does need to reflect the edit.
  let mergedNote = nextNote;
  let gone = false;
  let pending = null;
  const markDraftFailed = () => {
    const curDraft = _pbpHlUnsavedNotes.get(draftKey);
    const ownsDraftSlot = !curDraft || curDraft.pending === pending;
    const ownerMovedAway = !_pbpHlOwnerPending && _pbpHlOwner !== draftOwner;
    if (gone || ownerMovedAway) {
      if (ownsDraftSlot) _pbpHlUnsavedNotes.delete(draftKey);
      if (gone) _pbpHlToast(t("hlGoneElsewhere"), saveBtn);
      return false;
    }
    if (ownsDraftSlot) {
      _pbpHlUnsavedNotes.set(draftKey, { note: nextNote, baseNote, dirty: true, pending: null });
    }
    if (_pbpHlCardItemId === pendingId && !_pbpHlOwnerPending && _pbpHlOwner === draftOwner) {
      _pbpHlNoteDirty = true; // a write failure is retryable, an abandoned edit is not
      _pbpHlCardBaseNote = baseNote;
      const currentNote = _pbpHlCard && _pbpHlCard.querySelector(".hl-card-note");
      if (currentNote && ownsDraftSlot && currentNote.value !== nextNote) currentNote.value = nextNote;
    }
    return false;
  };
  pending = _pbpHlCommit((stored) => {
    const item = stored.find((it) => it && it.id === pendingId);
    // Deleted elsewhere while this note was being typed: drop the edit rather
    // than re-inserting the item to carry it (the resurrection bug).
    if (!item) { gone = true; return null; }
    // The three-way merge's "theirs" side is the STORED note, never the
    // in-memory copy: another tab's edit lands in storage without this page's
    // item object ever hearing about it, and merging against the stale copy
    // would silently swallow it.
    const oldNote = item.note || "";
    mergedNote = nextNote;
    if (oldNote !== baseNote && oldNote !== nextNote) {
      if (oldNote.startsWith(baseNote)) {
        const suffix = oldNote.slice(baseNote.length);
        if (suffix && !mergedNote.endsWith(suffix)) {
          mergedNote = suffix.charAt(0) === "\n" ? mergedNote + suffix : pbpHlAppendNoteText(mergedNote, suffix);
        }
      } else {
        mergedNote = pbpHlAppendNoteText(mergedNote, oldNote);
      }
    }
    return stored.map((it) => (it && it.id === pendingId ? { ...it, note: mergedNote } : it));
  }, saveBtn).then((ok) => {
    if (!ok) return markDraftFailed();
    const curDraft = _pbpHlUnsavedNotes.get(draftKey);
    const ownsDraftSlot = !curDraft || curDraft.pending === pending;
    if (ownsDraftSlot) _pbpHlUnsavedNotes.delete(draftKey);
    _pbpHlNotebookRender();
    // The merge protects only the save it ran in unless the CARD adopts its
    // result too: leave the textarea showing the pre-merge text while the base
    // advances to mergedNote and the next commit sees stored === base, skips
    // the merge entirely, and writes the other tab's addition away. Same
    // both-halves sync pbpHlAttachNote does above.
    if (_pbpHlCardItemId === pendingId) {
      const noteEl = _pbpHlCard && _pbpHlCard.querySelector(".hl-card-note");
      // Adopt only into a card still showing exactly what this commit sent (or
      // already re-rendered to the merged text): typing since then must not be
      // overwritten, and neither must the caret be yanked to the end.
      const synced = !!noteEl && !_pbpHlNoteDirty && (noteEl.value === nextNote || noteEl.value === mergedNote);
      if (synced) noteEl.value = mergedNote;
      // The base has to stay an ancestor of BOTH sides. Synced: both are
      // mergedNote. Not synced: what the user holds is built on nextNote, and
      // the merge only ever appends to that -- claiming mergedNote would be
      // claiming their buffer already contains the other tab's addition.
      _pbpHlCardBaseNote = synced ? mergedNote : nextNote;
    }
    return true;
  }).catch((_diagErr) => {
    console.warn("[md-highlight] note commit rejected:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error");
    return markDraftFailed();
  });
  if (!_pbpHlOwnerPending) {
    _pbpHlUnsavedNotes.set(draftKey, { note: nextNote, baseNote, dirty: false, pending });
  }
  _pbpHlPendingNoteCommit = pending;
  const clearPending = () => { if (_pbpHlPendingNoteCommit === pending) _pbpHlPendingNoteCommit = null; };
  pending.then(clearPending, clearPending);
  return pending;
}

// Shared delete core (spec 2.1: the list's x button and the card's delete
// button MUST be the same code path). State cleanup (splice + persist +
// re-derive Ranges + re-render the notebook) runs unconditionally; only
// the UI action of hiding the CARD is guarded, because the user may have
// opened a DIFFERENT highlight's card while this delete's save was in
// flight, and that card must stay open (same bug class as the
// run-start-pill guards in 57642a2).
async function _pbpHlDeleteItem(id, btn) {
  let removedN = 0;
  // Removal by id over the STORED array: everything another tab added since
  // this page loaded survives. An id that is already absent (deleted there
  // first) is an idempotent no-op, NOT a failure -- the user's intent is
  // exactly the state storage is already in.
  const ok = await _pbpHlCommit((stored) => {
    const removed = stored.find((it) => it && it.id === id);
    if (removed) removedN = Number(removed.n) || 0;
    return stored.filter((it) => it && it.id !== id);
  }, btn);
  if (!ok) return false;
  if (_pbpHlState) _pbpHlUnsavedNotes.delete(_pbpHlDraftKey(_pbpHlOwner, _pbpHlState.url, id));
  if (removedN && typeof pbpHlSyncMirror === "function") pbpHlSyncMirror(removedN); // H5 (spec 1.5)
  if (typeof pbpHlRestore === "function") pbpHlRestore();
  _pbpHlNotebookRender();
  if (_pbpHlCard && _pbpHlCardItemId === id) _pbpHlCard.hidePopover();
  return true;
}

function _pbpHlDeleteCurrent() {
  if (!_pbpHlState || !_pbpHlCardItemId) return;
  if (typeof window.pbpSpeechCancelTarget === "function") window.pbpSpeechCancelTarget("hl-note");
  // Confirm before the only destructive action in the reader (highlight +
  // note, no undo) -- the same anchored popover every other surface uses.
  // shared.js promotes it into the top layer above this [popover] card.
  const btn = _pbpHlCard.querySelector(".hl-card-delete");
  const id = _pbpHlCardItemId;
  showConfirmPopover(btn, {
    msg: t("hlDeleteConfirm"),
    yesText: t("hlDelete"),
    noText: t("cancel"),
    onConfirm: () => _pbpHlDeleteItem(id, btn),
  });
}

// ---- Notebook list: collapsible "Highlights (N)" section (spec 2). N is
// ALWAYS the total item count, never the color-filtered count (spec 2.2:
// the badge must not read as "how many are showing"). Rebuilds on every
// mutation path (create/switch-color/commit-note/delete, all above) plus
// chrome.storage.onChanged below (cross-window fallback). Renamed from the
// old count-only _pbpHlUpdateRailCount; verified (grep, see plan) that its
// only 3 call sites are init/delete/onChanged, all in this file -- renamed
// directly below rather than keeping a now-pointless alias.
let _pbpHlColorFilter = new Set(PBP_HL_COLORS); // session-only, default all-on (spec 2.2 -- never persisted)
let _pbpHlNbEls = null; // {sec, list, filterBtns, emptyHint, startHint, copyBtn, openLib, handle} -- built once
let _pbpHlAutoExpandedThisSession = false; // spec 1.3 trigger 4 guard

// The section is on the rail from the article's first frame, at zero items
// too (2026-10-21): it used to appear with the first highlight, between Ask
// and Export, and push Export and Contents down by its whole height. At zero
// it shows "Highlights (0)" and one muted line saying how to make one; that
// line is as tall as one list row, so the first highlight REPLACES it and
// nothing below moves. Deleting the last highlight brings the line back.
// While pbpHlInit is still reading storage (_pbpHlState not yet set) the line
// keeps its height but stays invisible and the count is blank, so a page with
// stored highlights never flashes "(0)" and the hint.
function _pbpHlNotebookRender() {
  const rail = document.getElementById("rail");
  if (!rail) return;
  if (!_pbpHlNbEls) _pbpHlNbEls = _pbpHlBuildNotebookDom(rail);
  const nbSec = _pbpHlNbEls.sec;
  const nbList = _pbpHlNbEls.list;
  const focusedBeforeHide = document.activeElement;
  const focusedInNb = !!(focusedBeforeHide && nbSec && nbSec.contains(focusedBeforeHide));
  const focusedLi = (focusedBeforeHide && nbList.contains(focusedBeforeHide)) ? focusedBeforeHide.closest("li") : null;
  const pending = !_pbpHlState;
  const items = _pbpHlState ? _pbpHlState.items : [];
  const empty = items.length === 0;
  _pbpHlNbEls.startHint.hidden = !empty;
  _pbpHlNbEls.startHint.style.visibility = pending ? "hidden" : "";
  // Copy and "open in library" have nothing to act on at zero.
  _pbpHlNbEls.copyBtn.hidden = empty;
  if (_pbpHlNbEls.openLib) _pbpHlNbEls.openLib.hidden = empty;
  // Header count badge is TOTAL and always live. pbpRailCollapsible (Task 1)
  // reads opts.count ONCE at build to seed the .rail-sec-count span; keeping
  // it in sync on every mutation is this render's job (spec 2.3: render =
  // count + list), mirroring md-translate.js writing #tr-section
  // .rail-sec-progress by selector rather than relying on the engine to re-poll.
  const countEl = _pbpHlNbEls.sec.querySelector(".rail-sec-count");
  const countLabel = pending ? "" : "(" + items.length + ")";
  if (countEl && countEl.textContent !== countLabel) countEl.textContent = countLabel;
  // Progressive disclosure (2026-10-21): the colour filter appears once two
  // or more colours are in use, and offers only those colours. Five dots all
  // pressed over a one-colour list read as decoration, not a filter. A colour
  // with no highlights drops back to "on", so a later highlight in it is
  // never born filtered out of the list -- and with the row gone, no colour
  // can stay switched off with no control left on screen to undo it.
  // Out-of-range colours count as colour 1, as pbpHlNotebookModel files them.
  const inUse = new Set(items.map((it) => { const c = Number(it && it.color); return (c >= 1 && c <= 5) ? c : 1; }));
  PBP_HL_COLORS.forEach((c) => { if (!inUse.has(c)) _pbpHlColorFilter.add(c); });
  if (inUse.size < 2) PBP_HL_COLORS.forEach((c) => _pbpHlColorFilter.add(c));
  _pbpHlNbEls.filterRow.hidden = inUse.size < 2;
  _pbpHlNbEls.filterBtns.forEach((b) => {
    const c = Number(b.dataset.color);
    const on = _pbpHlColorFilter.has(c);
    b.hidden = !inUse.has(c);
    b.setAttribute("aria-pressed", String(on));
    b.classList.toggle("off", !on);
  });
  const model = pbpHlNotebookModel(items, _pbpHlColorFilter);
  // The rebuild drops whichever row button holds focus (a confirmed delete
  // hands focus back to the x, then the whole row is replaced). Note where it
  // was, and only if it was inside the list: a passive re-render must not
  // take focus from anywhere else.
  const current = nbList.querySelector("li[aria-current]");
  const focusSpec = focusedLi ? {
    id: focusedLi.dataset.hlId,
    legacy: focusedLi.pbpLegacySnapshot,
    cls: focusedBeforeHide.classList.contains("hl-item-del")
      ? "hl-item-del"
      : (focusedBeforeHide.classList.contains("hl-item-edit") ? "hl-item-edit" : "hl-item-main"),
    index: Array.prototype.indexOf.call(nbList.children, focusedLi),
  } : null;
  const rows = model.map(_pbpHlBuildItemEl);
  nbList.replaceChildren(...rows);
  if (current) _pbpHlNbFindRow(rows, current.dataset.hlId, current.pbpLegacySnapshot)?.setAttribute("aria-current", "true");
  if (focusSpec) _pbpHlNbFocusRow(focusSpec);
  else if (focusedInNb && (!document.activeElement || document.activeElement === document.body || focusedBeforeHide.closest("[hidden]"))) {
    const head = nbSec.querySelector(".rail-sec-head");
    if (head) { try { head.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: focus call on detached or non-focusable element is best-effort */ } }
  }
  _pbpHlNbEls.emptyHint.hidden = !(items.length > 0 && model.length === 0);
  // Orphan note (anchoring round): count-gated like Hypothesis's Orphans
  // tab -- present exactly while orphans exist, gone when healthy, never a
  // dismissible one-shot banner. TOTAL orphan count, independent of the
  // color filter (the filter narrows the list, not the fact that notes
  // failed to place).
  const orphanCount = _pbpHlState ? Object.keys(_pbpHlState.orphans || {}).length : 0;
  _pbpHlNbEls.orphanNote.hidden = orphanCount === 0;
  _pbpHlNbEls.orphanNote.textContent = orphanCount ? t("hlOrphanNote", String(orphanCount)) : "";
}

function _pbpHlNbFindRow(rows, id, legacy) {
  return rows.find(r => r.dataset.hlId === id && r.pbpLegacySnapshot === legacy)
    || (legacy === undefined ? null : rows.find(r => r.pbpLegacySnapshot === legacy));
}

// Put focus back on a notebook row after the list was rebuilt: the same row
// (by data-hl-id) and button class, else the row that took its place, else
// the one above, else the section header. spec = {id, cls, index}.
function _pbpHlNbFocusRow(spec) {
  if (!_pbpHlNbEls) return;
  const rows = Array.from(_pbpHlNbEls.list.children);
  let target = null;
  const same = _pbpHlNbFindRow(rows, spec.id, spec.legacy);
  if (same) {
    target = same.querySelector("." + spec.cls);
    if (!target || target.disabled) target = same.querySelector(".hl-item-del");
  } else if (rows.length) {
    // Row is gone: the one that took its place, else the one above.
    const near = rows[Math.min(Math.max(0, spec.index), rows.length - 1)];
    target = near.querySelector(".hl-item-del");
  } else {
    target = _pbpHlNbEls.sec.querySelector(".rail-sec-head");
  }
  if (target) { try { target.focus({ preventScroll: true }); } catch (_) { /* swallow-ok: focus call on detached or non-focusable element is best-effort */ } }
}

// Row x -> delete confirm. While the confirm is open another tab can rewrite
// the key and the list rebuilds, replacing the x the confirm would hand focus
// back to (shared dismiss then leaves focus on body). On close, if that x is
// gone and focus landed nowhere, find the row again by its id. A pointer
// press outside the confirm, or focus that already moved somewhere real
// (Tab out, a newer confirm that replaced this one), is left alone. Every
// close runs onDismiss, including the silent ones that skip onCancel (page
// scroll, pbpDismissActiveConfirm, a newer confirm), so the check lives there.
function _pbpHlNbConfirmDelete(del, id) {
  const li = del.closest("li");
  const index = li && li.parentNode ? Array.prototype.indexOf.call(li.parentNode.children, li) : 0;
  let pointerOutside = false;
  let confirmed = false;
  const onDown = (ev) => {
    if (!(ev.target instanceof Element && ev.target.closest(".confirm-popover"))) pointerOutside = true;
  };
  const refocus = () => {
    if (del.isConnected || pointerOutside) return;
    const a = document.activeElement;
    if (a && a !== document.body) return;
    _pbpHlNbFocusRow({ id: li.dataset.hlId, legacy: li.pbpLegacySnapshot, cls: "hl-item-del", index });
  };
  // Registered before the confirm's own capture listener so it still sees the
  // press that makes the confirm dismiss itself (and run onDismiss below).
  document.addEventListener("pointerdown", onDown, true);
  const opened = showConfirmPopover(del, {
    msg: t("hlDeleteConfirm"),
    yesText: t("hlDelete"),
    noText: t("cancel"),
    onDismiss: () => {
      document.removeEventListener("pointerdown", onDown, true);
      // Deferred one task: a Tab-out or a newer confirm has taken focus by
      // then. Delete refocuses after its own write instead (onConfirm runs
      // synchronously right after this, before the task fires).
      setTimeout(() => { if (!confirmed) refocus(); }, 0);
    },
    onConfirm: async () => {
      confirmed = true;
      try { return await _pbpHlDeleteItem(id, del); } finally { refocus(); }
    },
  });
  if (!opened) document.removeEventListener("pointerdown", onDown, true);
}

// One-time DOM build: filter row + list + zero-items hint + empty-filter hint
// + header actions, then installs the collapsible header via
// pbpRailCollapsible (Task 1, md-preview.js). Insert before Export so
// Contents remains near the title.
function _pbpHlBuildNotebookDom(rail) {
  const sec = document.createElement("div");
  sec.className = "rail-section";
  sec.id = "hl-rail-section";

  const filterRow = document.createElement("div");
  filterRow.className = "hl-filter-row";
  filterRow.hidden = true; // shown by _pbpHlNotebookRender once 2+ colours are in use
  filterRow.setAttribute("role", "group");
  filterRow.setAttribute("aria-label", t("hlFilterGroupAria"));
  const filterBtns = PBP_HL_COLORS.map((c) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "hl-filter-dot hl-filter-dot-" + c;
    b.dataset.color = String(c);
    const label = t(PBP_HL_COLOR_KEYS[c - 1]);
    b.title = label;
    b.setAttribute("aria-label", label);
    b.setAttribute("aria-pressed", "true");
    b.addEventListener("click", () => {
      if (_pbpHlColorFilter.has(c)) _pbpHlColorFilter.delete(c); else _pbpHlColorFilter.add(c);
      _pbpHlNotebookRender();
    });
    filterRow.appendChild(b);
    return b;
  });
  sec.appendChild(filterRow);

  const orphanNote = document.createElement("p");
  orphanNote.className = "hl-orphan-note";
  orphanNote.hidden = true;
  sec.appendChild(orphanNote);

  const list = document.createElement("ul");
  list.className = "hl-list";
  list.id = "hl-list";
  sec.appendChild(list);

  // Zero items: how to make one. One list row tall (md-preview.css), so the
  // first highlight takes its place without moving the rail below it.
  const startHint = document.createElement("p");
  startHint.className = "hl-start-hint";
  const startText = document.createElement("span");
  startText.textContent = t("hlStartHint");
  startHint.appendChild(startText);
  sec.appendChild(startHint);

  const emptyHint = document.createElement("p");
  emptyHint.className = "hl-filter-empty";
  emptyHint.textContent = t("hlFilterEmpty");
  emptyHint.hidden = true;
  sec.appendChild(emptyHint);

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.id = "hl-rail-copy";
  copyBtn.className = "rail-sec-open icon-only";
  copyBtn.innerHTML = PBP_ICONS.copy;
  copyBtn.title = t("hlCopyMd");
  copyBtn.setAttribute("aria-label", t("hlCopyMd"));
  copyBtn.addEventListener("click", async () => {
    try {
      const items = await pbpHlExportItems();
      await navigator.clipboard.writeText(pbpHlComposeSection(items));
      flashButtonLabel(copyBtn, t("hlCopied"));
    } catch (_diagErr) { console.warn("[md-highlight] notebook copy failed:", typeof pbpSafeErrorName === "function" ? pbpSafeErrorName(_diagErr) : "Error"); 
      flashButtonLabel(copyBtn, t("mdPreviewFailed"), false);
    }
  });
  sec.appendChild(copyBtn);

  const toc = document.getElementById("export-section") || document.getElementById("toc");
  if (toc) toc.insertAdjacentElement("beforebegin", sec);
  else rail.appendChild(sec);

  const handle = (typeof pbpRailCollapsible === "function")
    ? pbpRailCollapsible(sec, "hl", {
        label: t("hlSectionTitle"),
        count: () => (_pbpHlState ? "(" + _pbpHlState.items.length + ")" : ""),
        defaultCollapsed: false,
      })
    : null; // degrade: no collapsible header (file:// test harness has no #rail at all, never reaches here)

  // Keep the toggle and actions as independent siblings in one persistent
  // header. Only the list/filter content participates in folding.
  const headBtn = sec.querySelector(".rail-sec-head");
  let openLib = null;
  if (headBtn) {
    const toolbar = document.createElement("div");
    toolbar.className = "rail-sec-toolbar";
    headBtn.replaceWith(toolbar);
    const caption = document.createElement("span");
    caption.className = "rail-sec-caption";
    caption.append(headBtn.querySelector(".rail-sec-label"), headBtn.querySelector(".rail-sec-count"));
    headBtn.appendChild(caption);
    toolbar.append(headBtn, copyBtn);
    openLib = document.createElement("button");
    openLib.type = "button";
    openLib.className = "rail-sec-open";
    openLib.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS.library) || ""; // book is the dictionary glyph
    openLib.title = t("libraryOpen");
    openLib.setAttribute("aria-label", t("libraryOpen"));
    openLib.addEventListener("click", async () => {
      // Only activating a rail row chooses an excerpt. Otherwise start with
      // the first row in the rail's document order, including its colour filter.
      const row = list.querySelector("li[aria-current]") || list.firstElementChild;
      const url = row ? _pbpHlState?.url : "";
      const request = { url, recordKey: _pbpHlKey(url), itemId: row?.dataset.hlId,
        legacySnapshot: row?.pbpLegacySnapshot, owner: _pbpHlOwnerPending ? null : _pbpHlOwner };
      if (!await pbpOpenExtensionTab("library.html", request)) _pbpHlToast(t("mdPreviewFailed"), openLib);
    });
    toolbar.appendChild(openLib); // Tab order: fold, copy, library.
  }

  return { sec, list, filterRow, filterBtns, emptyHint, startHint, copyBtn, openLib, handle, orphanNote };
}

// One <li> per notebook entry (spec 2.1). textContent/title only for all
// user text -- zero innerHTML for user data, same rule as the edit card.
function _pbpHlBuildItemEl(m) {
  const full = m.item;
  const orphan = !!(full && _pbpHlState.orphans && _pbpHlState.orphans[full.id]);
  const blockEl = full ? pbpAiBlockEl(_pbpHlEffN(full)) : null; // effN: a relocated item's row must jump to where it painted
  // tr-only escape hatch mirrors md-translate.js's own visibility rule
  // (body.tr-only + [data-pb-tr-done] hides the original unless .pb-show-orig
  // is toggled on -- md-preview.css:1045). Dim, don't disable: the dim says
  // "in the hidden original"; a click opens that original in place and jumps
  // to it (_pbpHlNotebookJump, 2026-10-19 -- was spec 2.3's silent no-op).
  const isTr = !!full && full.side === "tr";
  const painted = !!(_pbpHlState.ranges && _pbpHlState.ranges[m.id]);
  const trVisible = document.body.classList.contains("tr-bilingual") || document.body.classList.contains("tr-only");
  const dimmed = isTr
    ? !(painted && trVisible)
    : (!!blockEl && document.body.classList.contains("tr-only")
        && blockEl.hasAttribute("data-pb-tr-done") && !blockEl.classList.contains("pb-show-orig"));

  const li = document.createElement("li");
  // Both pages index the owner-visible stored array before sorting or filtering
  // by colour. A legacy snapshot distinguishes a row if that array changes.
  li.dataset.hlId = m.id ?? "i" + _pbpHlState.items.indexOf(full);
  if (m.id == null) li.pbpLegacySnapshot = JSON.stringify(full);
  // Orphan (quote unlocatable in the current content) is visually distinct
  // from dim (temporarily hidden by the translation view): dashed edge +
  // muted, note text still fully readable -- the data outlives the anchor.
  li.className = "hl-item" + (dimmed ? " hl-item-dim" : "") + (orphan ? " hl-item-orphan" : "");

  const main = document.createElement("button");
  main.type = "button";
  main.className = "hl-item-main";
  const dot = document.createElement("span");
  dot.className = "hl-item-dot hl-item-dot-" + m.color;
  dot.setAttribute("aria-hidden", "true");
  main.appendChild(dot);
  const q = document.createElement("span");
  q.className = "hl-item-quote";
  q.textContent = m.excerpt;
  // Article text in a UI-language rail: the quote takes the language it was
  // drawn in -- the translation's for a translated-side item, else the
  // article's -- so its :lang() font stack matches the page (a Chinese quote
  // in a Japanese UI otherwise mixed Japanese and fallback glyphs).
  const quoteLang = isTr
    ? (typeof pbpTrTargetLangAttr === "function" ? pbpTrTargetLangAttr(full.lang) : "")
    : ((document.getElementById("rendered-view") || {}).lang || "");
  if (quoteLang) q.lang = quoteLang;
  main.appendChild(q);
  if (isTr) {
    const badge = document.createElement("span");
    badge.className = "hl-item-lang";
    badge.textContent = full.lang || "";
    badge.setAttribute("aria-label", t("hlTrBadgeAria", full.lang || ""));
    main.appendChild(badge);
  } else if (dimmed) {
    // An original-side highlight whose block tr-only is hiding. The tr side
    // already names its language, so only this side needs the chip.
    const where = document.createElement("span");
    where.className = "hl-item-lang";
    where.textContent = t("hlInOriginal");
    main.appendChild(where);
  }
  main.title = full ? full.quote : m.excerpt;
  if (!blockEl || orphan) {
    // Block gone OR quote unlocatable (orphan): both are permanent for this
    // render. An orphan's stored n may still name an EXISTING block that now
    // holds unrelated content -- jumping there would flash the wrong text,
    // so the row disables rather than mislead.
    main.disabled = true;
  } else {
    main.addEventListener("click", () => {
      li.parentElement.querySelector("li[aria-current]")?.removeAttribute("aria-current");
      li.setAttribute("aria-current", "true");
      _pbpHlNotebookJump(full);
    });
  }
  li.appendChild(main);

  if (full && full.id != null && blockEl && !orphan) {
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "hl-item-edit";
    const editLabel = t("hlEditNote");
    edit.title = editLabel;
    edit.setAttribute("aria-label", editLabel);
    edit.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS.pencil) || "";
    edit.addEventListener("click", () => {
      if (typeof window._pbpHlOpenCard === "function") window._pbpHlOpenCard(full.id, edit);
    });
    li.appendChild(edit);
  }

  const del = document.createElement("button");
  del.type = "button";
  del.className = "hl-item-del";
  const delLabel = t("hlDelete"); // reuse the existing card-delete label, per spec 2.1
  del.title = delLabel;
  del.setAttribute("aria-label", delLabel);
  del.innerHTML = (typeof PBP_ICONS === "object" && PBP_ICONS && PBP_ICONS.cross) || "";
  del.addEventListener("click", () => _pbpHlNbConfirmDelete(del, m.id));
  li.appendChild(del);

  if (m.noteExcerpt) {
    const note = document.createElement("div");
    note.className = "hl-item-note";
    note.textContent = m.noteExcerpt;
    li.appendChild(note);
  }
  return li;
}

// Item click: scroll + flash the source block, reusing ask's citation-jump
// flash verbatim (md-ask.js:730 _pbpAskFlash) -- no independent/third flash
// mechanism (spec 2.1). Re-checks tr-only visibility at click time (not just
// at last render) so a stale dim-class never causes an incorrect jump.
function _pbpHlNotebookJump(item) {
  if (!item) return;
  const effN = _pbpHlEffN(item);
  if (item.side === "tr") {
    const trEl = document.querySelector('#rendered-view .pb-tr[data-pb-tr="' + effN + '"]');
    if (trEl) {
      try { document.dispatchEvent(new CustomEvent("pbp:ensure-article-visible")); } catch (_) { /* swallow-ok: cross-module CustomEvent listener isolation */ }
      if (!document.body.classList.contains("tr-bilingual") && !document.body.classList.contains("tr-only")) {
        trEl.setAttribute("data-pb-show-tr", "1");
      }
      pbpFocusArticleTarget(trEl);
      const entry = _pbpHlState.ranges[item.id];
      pbpScrollArticleTarget(trEl, { range: entry?.range });
      const range = (entry && entry.range) || (() => { const r = document.createRange(); r.selectNode(trEl); return r; })();
      _pbpAskFlash(range, trEl);
      return;
    }
  }
  const blockEl = pbpAiBlockEl(effN); // effN: jump to where the highlight actually painted
  if (!blockEl) return;
  try { document.dispatchEvent(new CustomEvent("pbp:ensure-article-visible")); } catch (_) { /* swallow-ok: cross-module CustomEvent listener isolation */ }
  // Was a silent no-op (spec 2.3): the row looked dead (2026-10-19 reader
  // critique). Open the original in place -- the same .pb-show-orig peek a
  // click on its translation toggles (md-translate.js _pbpTrPeekToggle) --
  // then jump to it as usual.
  if (_pbpHlOrigHiddenInTrOnly(blockEl)) {
    blockEl.classList.add("pb-show-orig");
    if (typeof pbpTrSyncSharedImages === "function") pbpTrSyncSharedImages(blockEl.nextElementSibling);
  }
  pbpFocusArticleTarget(blockEl);
  const entry = _pbpHlState.ranges[item.id];
  pbpScrollArticleTarget(blockEl, { range: entry?.range });
  const range = (entry && entry.range) || (() => { const r = document.createRange(); r.selectNode(blockEl); return r; })();
  _pbpAskFlash(range, blockEl);
}

// Reactive trigger: fires on ANY write to this page's pbp_hl_<urlKey> key, regardless of
// which code path performed it -- and this page is NOT the only writer. library.html
// rewrites the same record, and popup/background open a fresh tab per preview, so two
// reader tabs on one URL are ordinary. So the record itself is absorbed here, not just
// re-rendered: without that, an item deleted elsewhere lingers as a ghost row that the
// next local write would resurrect. The runtime-only maps (degraded / resolvedN /
// orphans) live on _pbpHlState, not in storage, and pbpHlRestore rebuilds the whole set
// of them from the new items -- which is why absorbing needs no help from the record.
if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    // Library identity follows ordinary settings, never the token area. Unknown routing must take
    // the surfaces down and re-read; event values never establish an owner.
    if ((area === "local" || area === "sync") &&
        (changes.personalLibraryAccount || changes.optSyncEnabled) &&
        (!_pbpHlAuthFlags || (area === "local" && changes.optSyncEnabled) ||
          (area === (_pbpHlAuthFlags.optSyncEnabled ? "sync" : "local") && changes.personalLibraryAccount))) {
      _pbpHlRefreshOwner();
    }
    if (area !== "local" || !_pbpHlState) return;
    const c = changes[_pbpHlKey(_pbpHlState.url)];
    if (!c) return;
    const sameArticle = pbpHighlightArticleMatches(c.newValue, _pbpHlState.url);
    const next = sameArticle && Array.isArray(c.newValue?.items) ? c.newValue.items : [];
    // Self-write echo carries identical content; skip to avoid re-anchoring on
    // every save. Compared RAW vs RAW (_pbpHlRawItems mirrors the last known
    // full stored array): the display set is owner-filtered and would differ
    // from every echo once another account's items share the record.
    if (!pbpHlItemsSame(next, _pbpHlRawItems) && (!sameArticle || !pbpHlItemsSame(next, _pbpHlEchoItems))) {
      _pbpHlRawItems = next;
      _pbpHlState.items = _pbpHlOwnerPending ? [] : pbpHlVisibleItems(next, _pbpHlOwner);
      // Retire the echo: it has been overtaken, and keeping it would mask a
      // later foreign write that happens to restore that exact content.
      _pbpHlEchoItems = null;
      if (typeof pbpHlRestore === "function") pbpHlRestore();
    }
    _pbpHlNotebookRender();
  });
}

// H5 (spec 1.4 / 1.5): the Notebook dim state of tr rows and the mirror bars
// both depend on the current translation view (tr-bilingual / tr-only), which
// md-translate toggles as a body class (V key, mode buttons, peek). Re-render
// when those two classes actually change so this stays correct without
// md-translate calling us. md-translate.js's _pbpTrApplyMode (lines 2795-2796)
// is the only writer of tr-bilingual / tr-only; a new translation-related body
// class needs this snapshot updated too. Body class also flips for unrelated
// reasons (ask-open, rail-open, raw-active, zen) -- the guard below compares
// "did either of these two classes change", not "was the change one of these",
// so those flips are skipped for free instead of triggering a full Notebook
// rebuild + mirror re-anchor pass.
if (typeof MutationObserver === "function" && typeof document !== "undefined") {
  const startBodyObs = () => {
    if (!document.body) return;
    let lastBi = document.body.classList.contains("tr-bilingual");
    let lastOnly = document.body.classList.contains("tr-only");
    new MutationObserver(() => {
      const bi = document.body.classList.contains("tr-bilingual");
      const only = document.body.classList.contains("tr-only");
      // Snapshot before the not-ready gate below: a flip that happens while
      // _pbpHlState is still null must still be recorded, or the eventual
      // flip-back reads as "no change" and silently skips the render it needs.
      const changed = bi !== lastBi || only !== lastOnly;
      lastBi = bi;
      lastOnly = only;
      if (!changed) return;
      if (!_pbpHlState) return;
      _pbpHlNotebookRender();
      pbpHlSyncMirrorAll();
    }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  };
  if (document.body) startBodyObs();
  else document.addEventListener("DOMContentLoaded", startBodyObs, { once: true });
}
