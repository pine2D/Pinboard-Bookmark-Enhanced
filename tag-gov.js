// ============================================================
// Pinboard Bookmark Enhanced - Tag Governance Engine (Pure)
// ============================================================

// Test-only instrumentation hook: counts Levenshtein calls made by _findTypoGroups.
// Guarded so it is a no-op in production (window exists in popup/options, but only
// test pages set __PBP_TYPO_CMP_INC / __PBP_TYPO_CMP_COUNT).
if (typeof window !== "undefined" && !window.__PBP_TYPO_CMP_COUNT) {
  let _c = 0;
  window.__PBP_TYPO_CMP_INC = () => _c++;
  window.__PBP_TYPO_CMP_COUNT = () => _c;
}

// Pinboard tags/get returns an object mapping tag names to usage counts. Real
// clients have observed both JSON numbers and integer strings, so accept both
// and normalize once. Any malformed member rejects the WHOLE snapshot: tag
// governance uses this data as the safety backup before destructive changes.
function pbpTagGovNormalizeCounts(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const [tag, rawCount] of Object.entries(raw)) {
    if (!tag || (typeof rawCount !== "number" && typeof rawCount !== "string")) return null;
    if (typeof rawCount === "string" && !/^\d+$/.test(rawCount)) return null;
    const count = Number(rawCount);
    if (!Number.isSafeInteger(count) || count < 0) return null;
    // defineProperty keeps a legitimate tag named "__proto__" as data rather
    // than invoking Object.prototype's legacy setter.
    Object.defineProperty(out, tag, {
      value: count, enumerable: true, configurable: true, writable: true,
    });
  }
  return out;
}

// Returns 0 (equal), 1 (exactly one edit), or 2 (more than one edit; sentinel).
// Specialized Levenshtein for distance <= 1 detection only (no full DP).
// Callers must pass normalized (lowercased) strings.
function pbpTagGovLevenshtein(a, b) {
  if (a === b) return 0;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return 2;
  if (la === lb) {
    let diff = 0;
    for (let i = 0; i < la; i++) {
      if (a[i] !== b[i]) {
        if (++diff > 1) return 2;
      }
    }
    return diff === 0 ? 0 : 1;
  }
  // length differs by 1: check one-gap alignment (insertion/deletion)
  const s = la < lb ? a : b, l = la < lb ? b : a;
  let i = 0, j = 0, skipped = false;
  while (i < s.length && j < l.length) {
    if (s[i] === l[j]) {
      i++;
      j++;
    } else if (!skipped) {
      skipped = true;
      j++;
    } else {
      return 2;
    }
  }
  return 1;
}

// Find groups of related tags (plural, separator, typo).
// Returns [{id, kind, members, suggestedCanonical}, ...]
// Dot-tags ("."-prefixed) excluded from EVERYTHING.
// Kind priority: plural > separator > typo. Tags consumed by higher-priority groups
// are excluded from lower-priority groups.
// renderTagGov re-reads the tag counts from storage on every repaint, so the
// object is always new even when nothing changed (clicking "Ignore" repaints
// with the very same counts). The memo is therefore keyed on the CONTENT: every
// tag name and count in insertion order (the scan's pairing is order-dependent).
// One entry is enough; callers get copies because rows and merge flows own
// the group objects they are handed.
let _tagGovGroupsMemo = null;
function _tagGovCountsSignature(counts) {
  let sig = "";
  for (const tag of Object.keys(counts)) sig += tag + "\u0000" + counts[tag] + "\u0001";
  return sig;
}
function _tagGovCloneGroups(groups) {
  return groups.map(g => ({ ...g, members: g.members.map(m => ({ ...m })) }));
}
function pbpTagGovFindGroups(counts) {
  const sig = _tagGovCountsSignature(counts);
  if (_tagGovGroupsMemo && _tagGovGroupsMemo.sig === sig) return _tagGovCloneGroups(_tagGovGroupsMemo.groups);
  const groups = [];
  const used = new Set();

  // Pass 1: Plural detection via algorithmic suffix rules
  const pluralGroups = _findPluralGroups(counts, used);
  groups.push(...pluralGroups);

  // Pass 2: Separator detection via bucket-by-normalized-key
  const sepGroups = _findSeparatorGroups(counts, used);
  groups.push(...sepGroups);

  // Pass 3: Typo detection via pairwise distance (skip used tags)
  const typoGroups = _findTypoGroups(counts, used);
  groups.push(...typoGroups);

  _tagGovGroupsMemo = { sig, groups: _tagGovCloneGroups(groups) };
  return groups;
}

function _findPluralGroups(counts, used) {
  const groups = [];
  const tags = Object.keys(counts).filter(t => !t.startsWith("."));
  const processed = new Set();

  const lcIndex = new Map();
  for (const t of Object.keys(counts)) {
    if (!t.startsWith(".")) lcIndex.set(t.toLowerCase(), t);
  }

  for (const tag of tags) {
    if (used.has(tag) || processed.has(tag)) continue;
    const lc = tag.toLowerCase();
    const candidates = _pluralizeCandidates(lc);

    for (const cand of candidates) {
      const candTag = lcIndex.get(cand);
      if (candTag && !used.has(candTag) && !processed.has(candTag)) {
        const members = [
          { tag, count: counts[tag] },
          { tag: candTag, count: counts[candTag] }
        ];
        const canonical = members[0].count >= members[1].count ? tag : candTag;
        const group = {
          id: [tag, candTag].sort().join("|"),
          kind: "plural",
          members,
          suggestedCanonical: canonical
        };
        groups.push(group);
        used.add(tag);
        used.add(candTag);
        processed.add(tag);
        processed.add(candTag);
        break;
      }
    }
  }

  return groups;
}

function _pluralizeCandidates(tag) {
  const cands = [];

  // Rule: tag + "s" (require base length >= 3: avoids le/les, a/as junk pairs)
  if (tag.length >= 3) cands.push(tag + "s");

  // Rule: tag + "es" when ends in s, x, z, ch, sh
  if (/[sxz]$/.test(tag) || /ch$/.test(tag) || /sh$/.test(tag)) {
    cands.push(tag + "es");
  }

  // Rule: consonant + "y" -> stem + "ies" (require consonant before y, stem len >= 2)
  if (/[^aeiou]y$/.test(tag) && tag.length >= 2) {
    const stem = tag.slice(0, -1);
    if (stem.length >= 1) cands.push(stem + "ies");
  }

  // Reverse: if tag ends in "ies", try singular form (consonant + y)
  if (/ies$/.test(tag) && tag.length >= 4) {
    const stem = tag.slice(0, -3);
    if (stem.length >= 2) {
      // Only valid if stem ends in consonant (not a vowel before y)
      const lastChar = stem[stem.length - 1];
      if (!/[aeiou]/.test(lastChar)) {
        cands.push(stem + "y");
      }
    }
  }

  // Reverse: if tag ends in "es", try without it (for s/x/z/ch/sh cases)
  if (/es$/.test(tag) && tag.length >= 3) {
    const stem = tag.slice(0, -2);
    if (/[sxz]$/.test(stem) || /ch$/.test(stem) || /sh$/.test(stem)) {
      cands.push(stem);
    }
  }

  // Reverse: if tag ends in "s" (not "es"), try without it (same >=3 base guard)
  if (/[^e]s$/.test(tag) && tag.length >= 4) {
    cands.push(tag.slice(0, -1));
  }

  return cands;
}

function _findSeparatorGroups(counts, used) {
  const groups = [];
  const buckets = new Map();
  const tags = Object.keys(counts).filter(t => !t.startsWith(".") && !used.has(t));

  for (const tag of tags) {
    const norm = tag.toLowerCase().replace(/[-_.]/g, "");
    if (!norm) continue;
    if (!buckets.has(norm)) buckets.set(norm, []);
    buckets.get(norm).push(tag);
  }

  for (const [, bucket] of buckets) {
    // Members that only differ by case are the SAME tag server-side (Pinboard tags
    // are case-insensitive), so such a bucket has no executable rename —
    // pbpTagGovBuildPlan skips every case-only member and returns [], which the
    // Merge button turns into a silent no-op. Require at least two distinct
    // lowercase forms so mixed buckets ({my-tag, my_tag, My-Tag}) still surface.
    // Skipping deliberately does NOT claim the bucket into `used`: keeping case
    // fragments away from the typo pass is that pass's own job, because `used`
    // cannot see a fragment whose siblings the plural pass already took.
    const distinctLc = new Set(bucket.map((t) => t.toLowerCase()));
    if (bucket.length >= 2 && distinctLc.size >= 2) {
      const members = bucket.map(tag => ({ tag, count: counts[tag] }));
      members.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
      const canonical = members[0].tag;
      const group = {
        id: [...bucket].sort().join("|"),
        kind: "separator",
        members,
        suggestedCanonical: canonical
      };
      groups.push(group);
      bucket.forEach(t => used.add(t));
    }
  }

  return groups;
}

function _findTypoGroups(counts, used) {
  const groups = [];
  // Typo gate requires both tags length >= 5 AND edit-distance 1; distance 1
  // implies |len(a)-len(b)| <= 1, so bucket by length and only compare a bucket
  // with itself and its +1 length neighbor. Prunes the O(n^2) scan for heavy users.
  // Case fragments must never reach the rare-vs-common gate below. Two tags that
  // share a lowercase form are ONE tag server-side, so each spelling carries only
  // a fragment of the family's real count: {Sharing:2, sharing:40, shaving:12}
  // would read "Sharing" as a rare typo of "shaving", and because Pinboard filters
  // AND replaces case-insensitively, accepting that merge rewrites all 42
  // sharing/Sharing bookmarks to shaving. This has to be gated here rather than
  // by claiming case-only buckets into `used` upstream: when a higher-priority
  // pass eats part of the family ({Design:40, design:2, designs:1} — plural takes
  // Design+designs), the leftover fragment lands in a size-1 separator bucket with
  // no sibling left to recognise it by, and leaks to "design -> resign".
  const lcOf = new Map();
  const lcSeen = new Set();
  const lcDupes = new Set();
  for (const t of Object.keys(counts)) {
    if (t.startsWith(".")) continue;
    const lc = t.toLowerCase();
    lcOf.set(t, lc);
    if (lcSeen.has(lc)) lcDupes.add(lc);
    else lcSeen.add(lc);
  }

  const tags = Object.keys(counts)
    .filter(t => !t.startsWith(".") && !used.has(t) && t.length >= 5
      && !lcDupes.has(lcOf.get(t)));

  const byLen = new Map();
  for (const tag of tags) {
    const L = tag.length;
    if (!byLen.has(L)) byLen.set(L, []);
    byLen.get(L).push(tag);
  }
  const lengths = [...byLen.keys()].sort((a, b) => a - b);

  const tryPair = (tag1, tag2) => {
    if (used.has(tag1) || used.has(tag2)) return;
    const lc1 = lcOf.get(tag1), lc2 = lcOf.get(tag2);
    if (typeof window !== "undefined" && window.__PBP_TYPO_CMP_INC) window.__PBP_TYPO_CMP_INC();
    const dist = pbpTagGovLevenshtein(lc1, lc2);
    if (dist === 1 && lc1.length >= 5 && lc2.length >= 5) {
      const count1 = counts[tag1], count2 = counts[tag2];
      const minC = Math.min(count1, count2), maxC = Math.max(count1, count2);
      if (minC <= 2 && maxC >= 5 * minC) {
        const members = [
          { tag: tag1, count: count1 },
          { tag: tag2, count: count2 }
        ];
        members.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
        const canonical = members[0].tag;
        groups.push({
          id: [tag1, tag2].sort().join("|"),
          kind: "typo",
          members,
          suggestedCanonical: canonical
        });
        used.add(tag1);
        used.add(tag2);
      }
    }
  };

  for (const L of lengths) {
    const same = byLen.get(L);
    // within-bucket pairs (equal length → substitution only)
    for (let i = 0; i < same.length; i++) {
      for (let j = i + 1; j < same.length; j++) tryPair(same[i], same[j]);
    }
    // cross-bucket pairs with the +1 length neighbor only (insertion/deletion)
    const next = byLen.get(L + 1);
    if (next) {
      for (const a of same) for (const b of next) tryPair(a, b);
    }
  }

  return groups;
}

// Build a rename plan: members -> canonical.
// Returns [{op: "rename", old, new}, ...] one per non-canonical member.
// Returns [] if canonical empty, not in members, dot-tag present, or case-insensitive match.
function pbpTagGovBuildPlan(members, canonical) {
  // members: [{ tag, count }] per contract
  if (!canonical || !Array.isArray(members) || members.length === 0) return [];
  const tags = members.map((m) => m && m.tag).filter((t) => typeof t === "string" && t);
  if (tags.length !== members.length) { console.debug("[tag-gov] BuildPlan: malformed members"); return []; }
  if (!tags.includes(canonical)) { console.debug("[tag-gov] BuildPlan: canonical not in members"); return []; }
  if (tags.some((t) => t.startsWith("."))) { console.debug("[tag-gov] BuildPlan: dot-tag present"); return []; }

  const plan = [];
  for (const tag of tags) {
    if (tag === canonical) continue;
    // Pinboard tags are case-insensitive server-side: a case-only "rename" is a
    // no-op there. Skip just this member — rejecting the WHOLE plan also dropped
    // legitimate sibling renames (e.g. {my-tag, my_tag, My-Tag} lost my_tag too)
    // and left a Merge button that silently did nothing.
    if (tag.toLowerCase() === canonical.toLowerCase()) {
      console.debug("[tag-gov] BuildPlan: skipping case-only member:", tag);
      continue;
    }
    plan.push({ op: "rename", old: tag, new: canonical });
  }
  return plan;
}

// Build AI prompt for merging groups.
// capN: max tags to include (default 1500).
// Returns string demanding strict JSON [{members, canonical, reason}] format.
function pbpTagGovBuildAiPrompt(counts, capN = 1500) {
  const tags = Object.keys(counts).filter(t => !t.startsWith("."));
  const sorted = tags.sort((a, b) => counts[b] - counts[a]);
  const included = sorted.slice(0, capN);
  const truncated = sorted.length > capN;

  const tagList = included.map((t) => JSON.stringify(t)).join(", ");
  const truncationNote = truncated ? `\n\nNote: This list includes the top ${capN} tags by frequency. ${sorted.length - capN} lower-frequency tags were omitted.` : "";

  return `You are a tag governance expert. Analyze the following list of bookmark tags and identify groups that should be merged:

${tagList}${truncationNote}

For each group you identify, return a JSON array with objects like:
[
  {"members": ["tag1", "tag2"], "canonical": "tag1", "reason": "brief explanation"},
  ...
]

STRICT REQUIREMENTS:
- Return ONLY valid JSON. No markdown, no explanation, no extra text.
- Every member tag MUST exist in the list above. Do NOT invent tags.
- Canonical must be one of the members.
- Reason should be brief: "plural", "separator variant", "typo", etc.
- If no merges are needed, return an empty array: []

JSON output:`;
}

// Parse AI response and distinguish a valid JSON array (including empty [])
// from malformed/non-JSON output so callers never wipe previous suggestions on
// parse failure. Strips markdown code fences (including fenced JSON embedded in
// brief surrounding text). Drops groups with: member not in counts, dot-tag
// member, <2 members, canonical not in members.
function pbpTagGovParseAiResult(text, counts) {
  const groups = [];
  if (typeof text !== "string" || !text.trim()) return { ok: false, groups };
  let json = text.trim();

  // Strip outer markdown code fence or unwrap a single fenced JSON block
  const fence = json.match(/[`]{3}(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?[`]{3}/i);
  if (fence) json = fence[1].trim();
  else json = json.replace(/^[`]{3}(?:json)?\s*\r?\n?/, "").replace(/\r?\n?[`]{3}\s*$/, "").trim();

  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch (e) {
    console.debug("pbpTagGovParseAiResult: JSON parse failed", e.message);
    return { ok: false, groups };
  }

  if (!Array.isArray(parsed)) return { ok: false, groups };

  let validSchemaItems = 0;
  for (const item of parsed) {
    // A JSON array may hold null/primitives; a bare item.members deref on those
    // would throw and discard the entire batch (incl. already-valid groups),
    // violating the documented drop-malformed-groups contract. Skip non-objects.
    if (!item || typeof item !== "object") continue;
    if (!Array.isArray(item.members) || item.members.length < 2 || !item.members.every((m) => typeof m === "string")) continue;
    if (!item.canonical || typeof item.canonical !== "string") continue;
    validSchemaItems += 1;
    if (item.members.some(m => m.startsWith("."))) continue;
    if (item.members.indexOf(item.canonical) === -1) continue;
    if (!item.members.every(m => m in counts)) continue;

    const members = item.members.map(m => ({ tag: m, count: counts[m] }));
    const group = {
      id: [...item.members].sort().join("|"),
      kind: "ai",
      members,
      suggestedCanonical: item.canonical,
      reason: item.reason || ""
    };
    groups.push(group);
  }

  // A non-empty array where ZERO items even had the expected {members, canonical}
  // schema (e.g. `[{"tags":["js","javascript"]}]`) is a format failure, not a
  // clean "no suggestions" verdict.
  if (parsed.length > 0 && validSchemaItems === 0) return { ok: false, groups: [] };

  return { ok: true, groups };
}

function pbpTagGovParseAiResponse(text, counts) {
  return pbpTagGovParseAiResult(text, counts).groups;
}

// Return low-count tags: [{tag, count}, ...]
// count <= threshold (default 1); dot-tags excluded; sorted by tag asc.
function pbpTagGovLowCountTags(counts, threshold = 1) {
  const low = [];
  for (const [tag, count] of Object.entries(counts)) {
    if (tag.startsWith(".")) continue;
    if (count <= threshold) low.push({ tag, count });
  }
  low.sort((a, b) => a.tag.localeCompare(b.tag));
  return low;
}

// Native shift-click range semantics for a checkbox list: set every box in the
// inclusive index range [anchorIdx..clickIdx] to the CLICKED box's current checked
// state. `boxes` is any array of objects exposing a boolean `checked` (real <input>
// elements at runtime, plain stubs in tests). The caller tracks `anchorIdx` = the
// index of the last individually-clicked box.
function pbpTagGovApplyShiftRange(boxes, anchorIdx, clickIdx) {
  const lo = Math.min(anchorIdx, clickIdx);
  const hi = Math.max(anchorIdx, clickIdx);
  const state = boxes[clickIdx].checked;
  for (let i = lo; i <= hi; i++) boxes[i].checked = state;
}

// ---- Leftover HTML-entity tags (repair) ----
// Before 04690fc3 the extension wrote tags read back from posts/get|recent|all
// (which Pinboard returns HTML-escaped: `q"uote` -> `q&quot;uote`) straight back
// with replace=yes, so Pinboard may now store the entity literally, one layer
// deeper on every further write-back (`q&amp;quot;uote`). Same five names and the
// same table as shared.js PBP_PINBOARD_TAG_ENTITIES (this file stays standalone
// so the test page can load it alone; the options-side tests assert the two agree).
//
// Verified live 2026-11-04 (run 2743a0db, authorization 2026-11-04-pinboard-repair):
//  (1) posts/all?tag=<stored literal> matches the corrupted tag, and
//  (2) tags/get lists corrupted tags under their literal names (in ~10s);
// the repair saved clean tags and left the other bookmark fields unchanged.
// Verified live 2026-11-05 (run a96bbc): a multi-level `&amp;quot;` tag is listed and
// fully decoded in one repair, and a repaired name that collides with an existing clean
// tag merges into it without duplicates. Still UNVERIFIED live: cancelling midway.
// The repair still fails visibly if (1) ever stops holding (op.expectMatch).
const PBP_TAG_GOV_ENTITY_MAP = Object.freeze({ quot: '"', lt: "<", gt: ">", amp: "&", "#39": "'" });
const PBP_TAG_GOV_ENTITY_RE = /&(quot|lt|gt|amp|#39);/;
const PBP_TAG_GOV_ENTITY_RE_G = /&(quot|lt|gt|amp|#39);/g;

// Decode until no entity is left (each layer of write-back added one).
// Terminates: every changing pass strictly shortens the string.
function pbpTagGovDecodeEntities(tag) {
  let cur = String(tag);
  for (;;) {
    const next = cur.replace(PBP_TAG_GOV_ENTITY_RE_G, (_, name) => PBP_TAG_GOV_ENTITY_MAP[name]);
    if (next === cur) return cur;
    cur = next;
  }
}

// counts: tags/get snapshot { tag: count }. Returns [{ tag, repaired, count,
// mergeInto, mergeCount }] sorted by tag. `mergeInto` is the name of an
// already-existing (entity-free) tag the repaired name collides with under
// Pinboard's case-insensitive matching ("" when the repaired name is new); the
// bookmarks are then written with THAT tag's spelling, i.e. a merge into it.
function pbpTagGovFindEntityTags(counts) {
  if (!counts || typeof counts !== "object") return [];
  const clean = new Map(); // lowercase -> existing entity-free tag name
  const dirty = [];
  for (const tag of Object.keys(counts)) {
    if (PBP_TAG_GOV_ENTITY_RE.test(tag)) dirty.push(tag);
    else clean.set(tag.toLowerCase(), tag);
  }
  const out = [];
  for (const tag of dirty.sort()) {
    const repaired = pbpTagGovDecodeEntities(tag);
    if (!repaired || repaired === tag) continue;
    const existing = clean.get(repaired.toLowerCase()) || "";
    out.push({
      tag,
      repaired: existing || repaired,
      count: Number(counts[tag]) || 0,
      mergeInto: existing,
      mergeCount: existing ? Number(counts[existing]) || 0 : 0
    });
  }
  return out;
}

// Rename ops for runTagGovOps. expectMatch makes "the re-save found nothing to
// change" a visible failure instead of a silent success (guards the posts/all?tag= match verified 2026-11-04).
function pbpTagGovBuildEntityPlan(items) {
  return (Array.isArray(items) ? items : [])
    .filter((it) => it && typeof it.tag === "string" && it.tag && typeof it.repaired === "string" && it.repaired)
    .map((it) => ({ op: "rename", old: it.tag, new: it.repaired, expectMatch: true }));
}
