/**
 * The pure anchor matcher (PR-4). Given the anchors `stored` for a file (the user's currently
 * folded blocks) and the `candidates` extracted from the file's new text (every foldable block,
 * via `buildAnchors` — not just the folded ones), decides which candidate (if any) each stored
 * anchor now belongs to. No Obsidian, CodeMirror, DOM, file or network imports — plain data in,
 * plain data out (fence: F1/F8, enforced by tests/unit/matcher-purity.test.ts). This module does
 * not read or write the fold store, and it does not track moved blocks (F6): the only search
 * outside a stored anchor's matched parent is the G14 file-wide fallback, taken only when the
 * parent itself has no match.
 *
 * Before any tier, every stored anchor whose full identity (`anchorKey`: kind, indent, sibling
 * index, text, the whole parent chain and order number) names a block is paired with it, one block
 * each, as an exact match (`pairByKey`). The order of the stored list does not matter, and no tier
 * can take that block from it. Only the anchors left over go through the rules below, against the
 * blocks left over.
 *
 * Tiers run over *all* anchors in turn — every anchor's exact-text attempt first, then every
 * anchor's positional attempt, then every anchor's fuzzy attempt (G4, C9) — so a fuzzy match can
 * never take a candidate that another anchor already claimed exactly or positionally.
 *
 * Scope (G14 nesting, G7 moved blocks): a stored anchor's eligible candidate pool is "the
 * children of its matched parent", where a parent counts as matched when it has a unique match
 * at *any* tier — not only when its text reads identically. Resolving this is recursive and
 * level-by-level (`matchAncestor`/`scopeFor`): to find a match for one ancestor
 * (`AnchorParentRef`, which carries only `kind` + normalized `text` — no indent or sibling
 * index, so an ancestor can never use tier 2's siblingIndex-and-indent eligibility test the way a
 * real anchor does), first resolve *its own* parent the same way to get its search pool (every
 * candidate under the already-resolved grandparent, or every candidate file-wide once some
 * ancestor above it has no match), then look for a unique candidate of the same kind in that
 * pool: exact text wins outright with no `similarity()` call; otherwise the unique best-scoring
 * candidate at or above `positionalThreshold` wins (there is no separate "fuzzy" bar for an
 * ancestor — lacking any position signal, every same-kind candidate in its pool is already as
 * eligible as tier 2's "same position" set, so the lower bar is the only one that applies). A tie
 * at an ancestor's own best score resolves to no match for that ancestor, same as elsewhere.
 * Once a parent is resolved to a specific matched candidate, the next level's pool is exactly
 * that candidate's real children (by its *current* kind + text, not the stored anchor's possibly
 * stale memory of it) — so a parent that now reads differently (renamed, or itself found only
 * through a fallback) still scopes its own children correctly. A parent with no match at any
 * tier (renamed past its bar) does not demote its children to an empty pool: each child falls
 * back to the *entire* candidate list (G14's "file-wide" fallback), found only once it is itself
 * unique and above its own bar. That fallback is also what keeps a block moved to a different,
 * still-matching parent unclaimed (G7): the still-matching parent's pool stays scoped to its own
 * real children, so the moved block (now sitting under a different, unrelated parent) is simply
 * never in that pool — without this module ever growing a notion of "moved" (F6). The fallback is
 * the *only* out-of-scope search, reached exactly when, and only when, the immediate parent has
 * no match of its own.
 *
 * Within a pool, the three tiers differ only in which candidates are eligible and what threshold
 * applies:
 *  - exact: candidate's normalized text === stored's, same kind (string equality — no
 *    `similarity()` call). Duplicates (several stored anchors sharing one (scope, text)) pair by
 *    order against the candidates sharing that (scope, text), per E1 — not an E2 tie (C20). This
 *    order-pairing only ever applies within a *real* scope (a true top-level search, or the
 *    children of an actually-matched parent): inside a G14 *fallback* pool (the immediate parent
 *    itself had no match), the exact tier instead requires the match to be unique file-wide —
 *    two or more same-text candidates there are left ambiguous, never paired by order, so
 *    duplicates that happen to sit under two different (both-unresolved) parents never cross-pair
 *    (C18, R8).
 *  - positional: candidate has the same kind, sibling index and indent; score >= 40%.
 *  - fuzzy: candidate has the same kind but *not* the same sibling-index-and-indent pair; score
 *    >= 60% for lines of 20+ characters (the shorter of the two normalized strings), >= 80% for
 *    shorter lines (G4's "shorter text" — the shorter of the *two strings being compared*, not
 *    always the stored one).
 * A tie at the best score (within 1e-9), in either direction (one anchor vs several candidates,
 * or several anchors vs one candidate), folds nothing for the tied parties (E2) *unless* the
 * parent chains' own similarity differs between the tied options, in which case that breaks the
 * tie (C14, E2) — the parent chain only ever separates an *already-tied* match score; it never
 * raises a score or rescues a below-threshold candidate.
 *
 * Large notes. A run has no fold or comparison limit. Three things let it finish without holding
 * up the user's typing:
 *  - the exact skip: before `similarity()` is called for a pair that is held against a bar, the
 *    best score the pair could possibly get (its real word overlap, plus the smallest edit
 *    distance its two lengths allow) is worked out. A pair that cannot reach the bar is left
 *    out, which never changes a result. Tie-break scores are ranked, not held against a bar, so
 *    they are never skipped;
 *  - an index of the candidates, built once per run, for a parent's children and the same-text
 *    and same-position lookups;
 *  - pacing: each step adds its cost in work units, and `yieldForWork` is awaited each time
 *    `YIELD_EVERY_WORK_UNITS` have gone by.
 */
import * as similarityModule from "./similarity";
import { anchorKey, type Anchor, type AnchorParentRef } from "./anchors";

export type MatchTier = "exact" | "positional" | "fuzzy";
export type NoMatchReason = "no-candidate" | "below-threshold" | "ambiguous";

export type MatchResult = { tier: MatchTier; target: number } | { tier: "none"; reason: NoMatchReason };

/** Every threshold and pacing setting named in one place (C3), each overridable through
 * `options` so tests can shrink them to exercise boundary behaviour without huge fixtures. */
export interface MatcherOptions {
	/** G4 Tier 2: minimum similarity for a same-sibling-index-and-indent candidate. */
	positionalThreshold?: number;
	/** G4 Tier 3: minimum similarity for a changed-position candidate, when the *shorter* of the
	 * two normalized strings being compared has `shortLongSplit` characters or more. */
	fuzzyThresholdLong?: number;
	/** G4 Tier 3: minimum similarity for a changed-position candidate, when the shorter of the
	 * two normalized strings has fewer than `shortLongSplit` characters. */
	fuzzyThresholdShort?: number;
	/** The character-count split between the fuzzy tier's two bars, measured on the *shorter* of
	 * the two normalized strings being compared (G4: "shorter text"). */
	shortLongSplit?: number;
	/** `yieldToHost()` is awaited every this many tier-2 and tier-3 comparisons. */
	chunkSize?: number;
	/** The comparison counter's hook, awaited every `chunkSize` comparisons. A skipped pair is
	 * not a comparison and never counts here. Not the pacing hook (see `yieldForWork`). Defaults to a no-op. */
	yieldToHost?: () => Promise<void> | void;
	/** Leave out pairs that cannot reach their bar (the exact skip). On by default; a test that
	 * replaces `similarity()` with fixed scores turns it off. */
	skipUnreachable?: boolean;
	/** The pacing hook: awaited each time `workUnitsPerYield` work units have gone by, and handed
	 * the units spent since its last call. Injected so this stays a pure, timer-free module
	 * (F1/F8); the note restore passes and the embed planner supply the real scheduler. Defaults
	 * to a no-op. */
	yieldForWork?: (units: number) => Promise<void> | void;
	/** Tests only: work units between two `yieldForWork` calls. */
	workUnitsPerYield?: number;
}

export const POSITIONAL_THRESHOLD = 0.4;
export const FUZZY_THRESHOLD_LONG = 0.6;
export const FUZZY_THRESHOLD_SHORT = 0.8;
export const SHORT_LONG_SPLIT = 20;
export const CHUNK_SIZE = 250;
export const YIELD_EVERY_WORK_UNITS = 4_000_000;

/** Work units: a comparison costs length x length plus this. */
const COMPARISON_BASE_UNITS = 200;
/** A skipped pair costs this, plus `SKIP_WORD_UNITS` per distinct word of the side with fewer. */
const SKIP_BASE_UNITS = 60;
const SKIP_WORD_UNITS = 15;
/** One block's share of building the index, scoping and exact pairing. */
const BLOCK_UNITS = 50;

async function defaultYield(): Promise<void> {
	// No real host to yield to in a pure module — the callers inject the real one.
}

interface ResolvedOptions {
	positionalThreshold: number;
	fuzzyThresholdLong: number;
	fuzzyThresholdShort: number;
	shortLongSplit: number;
	chunkSize: number;
	yieldToHost: () => Promise<void> | void;
	skipUnreachable: boolean;
	yieldForWork: (units: number) => Promise<void> | void;
	workUnitsPerYield: number;
}

function resolveOptions(options: MatcherOptions | undefined): ResolvedOptions {
	return {
		positionalThreshold: options?.positionalThreshold ?? POSITIONAL_THRESHOLD,
		fuzzyThresholdLong: options?.fuzzyThresholdLong ?? FUZZY_THRESHOLD_LONG,
		fuzzyThresholdShort: options?.fuzzyThresholdShort ?? FUZZY_THRESHOLD_SHORT,
		shortLongSplit: options?.shortLongSplit ?? SHORT_LONG_SPLIT,
		chunkSize: options?.chunkSize ?? CHUNK_SIZE,
		yieldToHost: options?.yieldToHost ?? defaultYield,
		skipUnreachable: options?.skipUnreachable ?? true,
		yieldForWork: options?.yieldForWork ?? defaultYield,
		workUnitsPerYield: options?.workUnitsPerYield ?? YIELD_EVERY_WORK_UNITS,
	};
}

/** Tolerance for "tied" similarity scores (E2: "within 1e-9"). */
const TIE_EPSILON = 1e-9;

function tiedScores(a: number, b: number): boolean {
	return Math.abs(a - b) <= TIE_EPSILON;
}

/** A deterministic key for a full ancestor lineage (kind + normalized text at every level, as a
 * plain array of refs) — two chains sharing this key read as "the same still-recognizable
 * ancestry". Used both for a stored anchor's own (possibly stale) `parentChain` and, in
 * `CandidateIndex`, for a candidate's *current* chain. */
function chainKeyFromRefs(refs: { kind: string; text: string }[]): string {
	return JSON.stringify(refs.map((ref) => [ref.kind, ref.text]));
}

function chainKey(anchor: Anchor): string {
	return chainKeyFromRefs(anchor.parentChain);
}

/** Full parent-chain text, joined, for the C14/E2 tiebreak: comparing *this* (not either
 * candidate's raw block text again) is what lets a tie be broken only by how ancestry reads,
 * never by re-deciding the text match that was already tied. */
function chainTextFromRefs(refs: AnchorParentRef[]): string {
	return refs.map((ref) => `${ref.kind}:${ref.text}`).join(" > ");
}

function chainText(anchor: Anchor): string {
	return chainTextFromRefs(anchor.parentChain);
}

/** A string's words, split and counted the way `similarity()` counts them. */
interface Words {
	counts: Map<string, number>;
	total: number;
}

function countWords(text: string): Words {
	const counts = new Map<string, number>();
	let total = 0;
	for (const word of text.split(/\s+/)) {
		if (word.length === 0) continue;
		counts.set(word, (counts.get(word) ?? 0) + 1);
		total++;
	}
	return { counts, total };
}

/** Counts the work a run does and awaits the host's yield when enough of it has gone by. */
class WorkMeter {
	private units = 0;

	constructor(
		private readonly perYield: number,
		private readonly yieldForWork: (units: number) => Promise<void> | void,
	) {}

	add(units: number): void {
		this.units += units;
	}

	get due(): boolean {
		return this.units >= this.perYield;
	}

	async pause(): Promise<void> {
		const spent = this.units;
		this.units = 0;
		await this.yieldForWork(spent);
	}
}

/** The scope holding every candidate. Any other scope is one parent's children, named by the
 * chain key those children share. */
const FILE_WIDE = "";

/** Lookups over the candidates, built once per run. A "scope" is the set of candidates a search
 * may look in (`FILE_WIDE`, or one parent's children). Every list is in document order and must
 * not be changed by its readers. */
class CandidateIndex {
	private readonly parentChains: AnchorParentRef[][] = [];
	private readonly chainTexts: (string | undefined)[] = [];
	private readonly byKind = new Map<string, number[]>();
	private readonly byText = new Map<string, number[]>();
	private readonly byPosition = new Map<string, number[]>();

	private constructor(private readonly candidates: Anchor[]) {}

	static async build(candidates: Anchor[], meter: WorkMeter): Promise<CandidateIndex> {
		const index = new CandidateIndex(candidates);
		for (let i = 0; i < candidates.length; i++) {
			index.add(i);
			meter.add(BLOCK_UNITS);
			if (meter.due) await meter.pause();
		}
		return index;
	}

	private add(i: number): void {
		const candidate = this.candidates[i];
		const parentChain = candidate.parentChain;
		this.parentChains.push(parentChain);
		for (const scope of [FILE_WIDE, chainKeyFromRefs(parentChain)]) {
			append(this.byKind, kindKey(scope, candidate.kind), i);
			append(this.byText, textKey(scope, candidate.kind, candidate.text), i);
			append(this.byPosition, positionKey(scope, candidate), i);
		}
	}

	/** The scope of `parent`'s direct children, judged by its *current* chain, kind and text
	 * (not any stale memory of it), so a parent found only through a rename or a fallback still
	 * scopes its own children correctly. */
	childScope(parent: number): string {
		const { kind, text } = this.candidates[parent];
		return chainKeyFromRefs([...this.parentChains[parent], { kind, text }]);
	}

	sameKind(scope: string, kind: string): readonly number[] {
		return this.byKind.get(kindKey(scope, kind)) ?? [];
	}

	sameText(scope: string, kind: string, text: string): readonly number[] {
		return this.byText.get(textKey(scope, kind, text)) ?? [];
	}

	/** G4 Tier 2 eligibility: same kind, sibling index and indent as `anchor`. */
	samePosition(scope: string, anchor: Anchor): readonly number[] {
		return this.byPosition.get(positionKey(scope, anchor)) ?? [];
	}

	chainText(i: number): string {
		return (this.chainTexts[i] ??= chainTextFromRefs(this.parentChains[i]));
	}
}

function append<K>(map: Map<K, number[]>, key: K, value: number): void {
	const list = map.get(key);
	if (list === undefined) map.set(key, [value]);
	else list.push(value);
}

function kindKey(scope: string, kind: string): string {
	return `${scope}\u0000${kind}`;
}

function textKey(scope: string, kind: string, text: string): string {
	return `${scope}\u0000${kind}\u0000${text}`;
}

/** Sibling index is counted per-kind by `buildAnchors`, so the kind is part of a position — two
 * unrelated blocks of different kinds could otherwise coincide on a bare index number. */
function positionKey(scope: string, anchor: Anchor): string {
	return `${scope}\u0000${anchor.kind}\u0000${anchor.siblingIndex}\u0000${anchor.indent}`;
}

/** What one `matchAnchors` call shares between its steps. */
interface Run {
	stored: Anchor[];
	candidates: Anchor[];
	opts: ResolvedOptions;
	meter: WorkMeter;
	index: CandidateIndex;
	words: Map<string, Words>;
	ancestorMemo: Map<string, number | null>;
}

function wordsOf(run: Run, text: string): Words {
	let words = run.words.get(text);
	if (words === undefined) run.words.set(text, (words = countWords(text)));
	return words;
}

/** `similarity()`, with its cost added to the run's work. */
function compare(run: Run, a: string, b: string): number {
	run.meter.add(a.length * b.length + COMPARISON_BASE_UNITS);
	return similarityModule.similarity(a, b);
}

/** The exact skip: true when `similarity(a, b)` cannot reach `bar` whatever the edit distance
 * turns out to be. The bound uses the real word overlap and the smallest edit distance the two
 * lengths allow (their difference), blended evenly as src/similarity.ts does, so it is never
 * below the real score. A bound within `TIE_EPSILON` of the bar is compared. */
function skipUnreachable(run: Run, a: string, b: string, bar: number): boolean {
	if (!run.opts.skipUnreachable || a === b) return false;
	const wordsA = wordsOf(run, a);
	const wordsB = wordsOf(run, b);
	const [fewer, more] = wordsA.counts.size <= wordsB.counts.size ? [wordsA, wordsB] : [wordsB, wordsA];

	let best = 0;
	if (a.length > 0 && b.length > 0) {
		let shared = 0;
		for (const [word, count] of fewer.counts) shared += Math.min(count, more.counts.get(word) ?? 0);
		const union = wordsA.total + wordsB.total - shared;
		const edit = 1 - Math.abs(a.length - b.length) / Math.max(a.length, b.length);
		best = union === 0 ? 0 : 0.5 * (shared / union) + 0.5 * edit;
	}
	if (best >= bar - TIE_EPSILON) return false;

	run.meter.add(SKIP_BASE_UNITS + SKIP_WORD_UNITS * fewer.counts.size);
	return true;
}

/** Resolves one ancestor reference (`ref`) to a unique matching candidate within `scope`, or
 * `null` if none exists (R9). An ancestor has no indent or sibling index of its own (see the
 * file comment), so it skips straight from exact text to a single blended bar
 * (`positionalThreshold`) rather than running separate positional/fuzzy tiers — every same-kind
 * candidate in the scope is already as eligible as a real anchor's "same position" set would be,
 * since there is no position signal available to narrow it further. Not routed through
 * `ComparisonCounter`: like the parent-chain tiebreak elsewhere in this file, resolving an
 * ancestor's own identity is a prerequisite for *finding* a stored anchor's scope, not one of
 * that anchor's own tier-2/tier-3 comparisons, so these calls aren't counted by `chunkSize`.
 * They do count as work for pacing. */
async function resolveAncestorMatch(run: Run, ref: AnchorParentRef, scope: string): Promise<number | null> {
	const exact = run.index.sameText(scope, ref.kind, ref.text);
	if (exact.length === 1) return exact[0];
	if (exact.length > 1) return null; // duplicate ancestor text in one scope — ambiguous

	const bar = run.opts.positionalThreshold;
	let bestScore = Number.NEGATIVE_INFINITY;
	let bestIdx = -1;
	let tieCount = 0;
	for (const i of run.index.sameKind(scope, ref.kind)) {
		const text = run.candidates[i].text;
		if (!skipUnreachable(run, ref.text, text, bar)) {
			const score = compare(run, ref.text, text);
			if (score > bestScore + TIE_EPSILON) {
				bestScore = score;
				bestIdx = i;
				tieCount = 1;
			} else if (tiedScores(score, bestScore)) {
				tieCount++;
			}
		}
		if (run.meter.due) await run.meter.pause();
	}
	if (bestIdx !== -1 && tieCount === 1 && bestScore >= bar) return bestIdx;
	return null;
}

/** Resolves `chain` (an ancestor lineage prefix, outermost first) to the matched candidate for
 * its *last* entry, or `null` if that entry has no match. Recursive and memoized by the chain's
 * own content: resolving `chain[chain.length - 1]` first needs `chain`'s own parent (everything
 * but the last entry) resolved, to know whether to search its children or fall back file-wide. */
async function matchAncestor(run: Run, chain: AnchorParentRef[]): Promise<number | null> {
	const key = chainKeyFromRefs(chain);
	const cached = run.ancestorMemo.get(key);
	if (cached !== undefined) return cached;

	const { scope } = await scopeFor(run, chain.slice(0, -1));
	const result = await resolveAncestorMatch(run, chain[chain.length - 1], scope);

	run.ancestorMemo.set(key, result);
	return result;
}

/** The scope a block with parent chain `chain` is searched in (G14/G7, see the file comment),
 * plus whether that is the G14 file-wide fallback (R8: the fallback must require a *unique*
 * exact-text match in `runExactTier`, never an order-paired one). An empty chain has no parent
 * to match or fail, so it searches every candidate — and that is a real (non-fallback) scope. */
async function scopeFor(run: Run, chain: AnchorParentRef[]): Promise<{ scope: string; fallback: boolean }> {
	if (chain.length === 0) return { scope: FILE_WIDE, fallback: false };

	const matched = await matchAncestor(run, chain);
	if (matched === null) return { scope: FILE_WIDE, fallback: true };
	return { scope: run.index.childScope(matched), fallback: false };
}

interface PendingAnchor {
	/** Index into `stored`. */
	index: number;
	/** Where this anchor's candidates are looked for (before any tier-specific filter). */
	scope: string;
	/** True when `scope` is the G14 file-wide fallback (this anchor's immediate parent has no
	 * match of its own), rather than a real scope — see `runExactTier`'s uniqueness guard (R8). */
	fallback: boolean;
}

/** Pairs each stored anchor with the block that has its full identity (`anchorKey`), one block
 * each, and returns the indexes into `stored` of the anchors that found none. No `similarity()`
 * call. */
async function pairByKey(
	stored: Anchor[],
	candidates: Anchor[],
	consumed: boolean[],
	results: MatchResult[],
	meter: WorkMeter,
): Promise<number[]> {
	const byKey = new Map<string, number[]>();
	// Filled last-first, so `pop` gives document order.
	for (let i = candidates.length - 1; i >= 0; i--) {
		append(byKey, anchorKey(candidates[i]), i);
		meter.add(BLOCK_UNITS);
		if (meter.due) await meter.pause();
	}

	const unpaired: number[] = [];
	for (let i = 0; i < stored.length; i++) {
		const target = byKey.get(anchorKey(stored[i]))?.pop();
		if (target === undefined) {
			unpaired.push(i);
		} else {
			consumed[target] = true;
			results[i] = { tier: "exact", target };
		}
		meter.add(BLOCK_UNITS);
		if (meter.due) await meter.pause();
	}
	return unpaired;
}

/** Tier 1 (G4 exact, E1 duplicates): groups unresolved stored anchors and unconsumed candidates
 * sharing one (scope, normalized text, kind) and pairs them by order: within a group, a stored
 * duplicate is first paired with the candidate duplicate at the *same* `siblingIndex` (an
 * unchanged document pairs up trivially, and — the literal E1 example — "only the 2nd of three
 * folded" is recovered correctly because that stored anchor's own `siblingIndex` already says
 * "2nd", independent of how many *other* duplicates happen to be present in `stored`). Whatever
 * is left on both sides after that (e.g. duplicates removed, shifting the rest down) is then
 * paired by relative rank — both sides sorted by `siblingIndex` ascending and zipped position by
 * position — so a stored anchor past the end of its group's remaining candidates (E1: "fewer
 * duplicates now") is left pending here, never remapped onto a different duplicate and never
 * marked ambiguous — duplicates are E1 pairing, not an E2 tie (C20). No `similarity()` call:
 * exact text is plain string equality. */
async function runExactTier(run: Run, pending: PendingAnchor[], consumed: boolean[], results: MatchResult[]): Promise<PendingAnchor[]> {
	const { stored, candidates, meter } = run;
	const groups = new Map<string, { storedIdxs: number[]; candidateIdxs: readonly number[]; fallback: boolean }>();

	for (const p of pending) {
		const anchor = stored[p.index];
		const groupKey = `${chainKey(anchor)}\u0000${anchor.kind}\u0000${anchor.text}`;
		// Every member of a group shares the same (chainKey, kind, text), so any member's own
		// scope holds the same candidate set — looked up once per group. Blocks `pairByKey` already
		// took are in that set and are left out when the group is paired, below.
		let group = groups.get(groupKey);
		if (group === undefined) {
			group = { storedIdxs: [], candidateIdxs: run.index.sameText(p.scope, anchor.kind, anchor.text), fallback: p.fallback };
			groups.set(groupKey, group);
		}
		group.storedIdxs.push(p.index);
		meter.add(BLOCK_UNITS);
		if (meter.due) await meter.pause();
	}

	const resolvedStoredIdx = new Set<number>();
	for (const group of groups.values()) {
		// R8: inside a G14 fallback pool (this group's anchors have no matched parent of their
		// own), the exact tier must claim only a *unique* file-wide match — two or more
		// same-text candidates here are genuinely ambiguous (they may sit under two different,
		// unrelated, both-unresolved parents), never order-paired as if they were true E1
		// duplicates under one real parent (C18).
		if (group.fallback && group.candidateIdxs.length > 1) {
			for (const storedIdx of group.storedIdxs) {
				results[storedIdx] = { tier: "none", reason: "ambiguous" };
				resolvedStoredIdx.add(storedIdx);
			}
			continue;
		}

		const free = group.candidateIdxs.filter((c) => !consumed[c]);
		const pairs = new Map<number, number>(); // storedIdx -> candidateIdx
		const usedCandidates = new Set<number>();

		// The candidates of each sibling index, held last-first so `pop` gives document order.
		const bySibling = new Map<number, number[]>();
		for (let i = free.length - 1; i >= 0; i--) {
			const c = free[i];
			append(bySibling, candidates[c].siblingIndex, c);
		}

		for (const storedIdx of group.storedIdxs) {
			const direct = bySibling.get(stored[storedIdx].siblingIndex)?.pop();
			if (direct !== undefined) {
				pairs.set(storedIdx, direct);
				usedCandidates.add(direct);
			}
		}

		const leftoverStored = group.storedIdxs
			.filter((i) => !pairs.has(i))
			.sort((a, b) => stored[a].siblingIndex - stored[b].siblingIndex);
		const leftoverCandidates = free
			.filter((c) => !usedCandidates.has(c))
			.sort((a, b) => candidates[a].siblingIndex - candidates[b].siblingIndex);
		const n = Math.min(leftoverStored.length, leftoverCandidates.length);
		for (let i = 0; i < n; i++) pairs.set(leftoverStored[i], leftoverCandidates[i]);

		for (const [storedIdx, candidateIdx] of pairs) {
			consumed[candidateIdx] = true;
			results[storedIdx] = { tier: "exact", target: candidateIdx };
			resolvedStoredIdx.add(storedIdx);
		}
		meter.add(BLOCK_UNITS * group.storedIdxs.length);
		if (meter.due) await meter.pause();
	}

	return pending.filter((p) => !resolvedStoredIdx.has(p.index));
}

/** The counted source of `similarity()` scores for tiers 2 and 3. */
class ComparisonCounter {
	private count = 0;

	constructor(
		private readonly chunkSize: number,
		private readonly yieldToHost: () => Promise<void> | void,
	) {}

	async score(run: Run, textA: string, textB: string): Promise<number> {
		const value = compare(run, textA, textB);
		this.count++;
		if (this.count % this.chunkSize === 0) await this.yieldToHost();
		return value;
	}
}

interface ScoredCandidate {
	candidateIdx: number;
	score: number;
}

interface ScoredClaim {
	/** Index into `stored`/`results` (not into `pending`/`remaining`). */
	anchorIndex: number;
	candidateIdx: number;
	/** This claimant's own best score against `candidateIdx` — never the parent-chain score. */
	score: number;
}

/** The items tied at the best score. */
function atBest<T extends { score: number }>(items: T[]): T[] {
	const best = items.reduce((max, item) => Math.max(max, item.score), Number.NEGATIVE_INFINITY);
	return items.filter((item) => tiedScores(item.score, best));
}

/** Separates a group of items tied at the best score by comparing each one's own parent-chain
 * text against a fixed chain (E2/C14, both directions — see the file comment): the forward
 * direction fixes the anchor's chain and varies over tied candidates, the reverse direction
 * fixes the candidate's chain and varies over tied claimant anchors. A strictly higher chain
 * similarity (beyond `TIE_EPSILON`) wins outright; if the chain comparison is itself tied, or
 * nothing separates the group, nobody wins (null) — this never raises or invents a text score,
 * it only ever discriminates between options that already tied on one. These scores are ranked
 * against each other, not held against a bar, so none is ever skipped. */
async function breakTieByChain<T>(run: Run, tied: T[], chainTextFor: (item: T) => string, fixedChainText: string): Promise<T | null> {
	if (tied.length === 1) return tied[0];

	let bestChainScore = Number.NEGATIVE_INFINITY;
	let winners: T[] = [];
	for (const item of tied) {
		// Not counted by `chunkSize` — this is a tiebreak over already-tied text
		// scores, not a tier-2/tier-3 eligibility comparison (see the file comment).
		const chainScore = compare(run, fixedChainText, chainTextFor(item));
		if (chainScore > bestChainScore + TIE_EPSILON) {
			bestChainScore = chainScore;
			winners = [item];
		} else if (tiedScores(chainScore, bestChainScore)) {
			winners.push(item);
		}
		if (run.meter.due) await run.meter.pause();
	}
	return winners.length === 1 ? winners[0] : null;
}

/** Picks the single winner among one or more anchors that all proposed to the same candidate
 * (E2, reverse direction). A clear best text score wins outright; several anchors tied on their
 * own match score are separated by `breakTieByChain` — how well each one's own parent chain
 * reads against the candidate's — and if that is tied too, nobody wins this round. Never used to
 * decide a lone claimant, and never used to compare a lower text score against a higher one —
 * only to break an already-equal text score. */
async function pickWinner(run: Run, claimants: ScoredClaim[], candidateIdx: number): Promise<ScoredClaim | null> {
	if (claimants.length === 1) return claimants[0];

	return breakTieByChain(run, atBest(claimants), (claim) => chainText(run.stored[claim.anchorIndex]), run.index.chainText(candidateIdx));
}

/** One deferred-acceptance pass over `remaining`, repeated until no further progress is made:
 * every pending anchor proposes to its own best-scoring eligible, unconsumed candidate; a
 * candidate claimed by exactly one anchor is confirmed; one claimed by several anchors is
 * resolved by `pickWinner`. Anchors that lose a round (their candidate went to someone else, or
 * an unbroken tie left nobody confirmed) retry next round against whatever remains — so losing
 * a contested top choice can still end in a lower-scoring match, never in reusing a consumed
 * candidate. Converges because every pass either confirms at least one match or leaves the
 * state unchanged (which stops the loop), and the confirmed set only grows. An anchor's
 * candidates are scored once; later rounds reuse the ones that reached their bar. */
async function runScoredTier(
	run: Run,
	pending: PendingAnchor[],
	consumed: boolean[],
	results: MatchResult[],
	reasonHint: Map<number, NoMatchReason>,
	poolFor: (anchor: Anchor, scope: string) => readonly number[],
	eligible: (anchor: Anchor, candidate: Anchor) => boolean,
	thresholdFor: (anchor: Anchor, candidate: Anchor) => number,
	tier: "positional" | "fuzzy",
	counter: ComparisonCounter,
): Promise<PendingAnchor[]> {
	const { stored, candidates, meter } = run;
	let remaining = pending;
	/** Per anchor index: the candidates that reached their bar, once all have been looked at. */
	const scoredMemo = new Map<number, ScoredCandidate[]>();

	while (remaining.length > 0) {
		const perAnchorScored: ScoredCandidate[][] = [];

		for (const p of remaining) {
			const anchor = stored[p.index];
			const pool = poolFor(anchor, p.scope);
			const open = (c: number): boolean => !consumed[c] && eligible(anchor, candidates[c]);
			let scored = scoredMemo.get(p.index)?.filter((s) => !consumed[s.candidateIdx]);
			if (scored === undefined) {
				scored = [];
				for (const c of pool) {
					if (!open(c)) continue;
					const candidate = candidates[c];
					const bar = thresholdFor(anchor, candidate);
					if (!skipUnreachable(run, anchor.text, candidate.text, bar)) {
						const score = await counter.score(run, anchor.text, candidate.text);
						if (score >= bar) scored.push({ candidateIdx: c, score });
					}
					if (meter.due) await meter.pause();
				}
				scoredMemo.set(p.index, scored);
			} else {
				meter.add(BLOCK_UNITS);
				if (meter.due) await meter.pause();
			}
			if (scored.length === 0 && !reasonHint.has(p.index) && pool.some(open)) {
				reasonHint.set(p.index, "below-threshold");
			}
			perAnchorScored.push(scored);
		}

		const byCandidate = new Map<number, ScoredClaim[]>();
		for (let i = 0; i < remaining.length; i++) {
			const p = remaining[i];
			const scored = perAnchorScored[i];
			if (scored.length === 0) continue;
			// E2 forward direction: several candidates tied at this one anchor's own best score.
			// The parent chain (C14/C20) gets one chance to separate them — fixed on the
			// anchor's own chain, varying over the tied candidates — before falling back to
			// ambiguous; it never raises the tied text score, only discriminates between them.
			const winner = await breakTieByChain(run, atBest(scored), (s) => run.index.chainText(s.candidateIdx), chainText(stored[p.index]));
			if (winner === null) {
				reasonHint.set(p.index, "ambiguous");
				continue;
			}
			const claim = { anchorIndex: p.index, candidateIdx: winner.candidateIdx, score: winner.score };
			const list = byCandidate.get(claim.candidateIdx);
			if (list === undefined) byCandidate.set(claim.candidateIdx, [claim]);
			else list.push(claim);
		}

		const confirmed = new Set<number>();
		for (const [candidateIdx, claimants] of byCandidate) {
			const winner = await pickWinner(run, claimants, candidateIdx);
			if (winner !== null) {
				consumed[candidateIdx] = true;
				results[winner.anchorIndex] = { tier, target: candidateIdx };
				confirmed.add(winner.anchorIndex);
			} else {
				for (const c of claimants) reasonHint.set(c.anchorIndex, "ambiguous");
			}
		}

		if (confirmed.size === 0) break; // no progress possible — nothing left will converge
		remaining = remaining.filter((p) => !confirmed.has(p.index));
	}

	return remaining;
}

/** G4 Tier 3's two bars, chosen by the length of the *shorter* of the two normalized strings
 * being compared (not always the stored anchor's own text) — commented and tested per C8. */
function fuzzyThreshold(anchorText: string, candidateText: string, opts: ResolvedOptions): number {
	const shorterLength = Math.min(anchorText.length, candidateText.length);
	return shorterLength >= opts.shortLongSplit ? opts.fuzzyThresholdLong : opts.fuzzyThresholdShort;
}

/**
 * Matches every anchor in `stored` against `candidates`, returning one result per stored anchor
 * in input order. Never throws, including on empty `stored`, empty `candidates`, or both (C24).
 * See the file comment for the scoping, tiering, ambiguity and pacing rules.
 */
export async function matchAnchors(
	stored: Anchor[],
	candidates: Anchor[],
	options?: MatcherOptions,
): Promise<MatchResult[]> {
	const opts = resolveOptions(options);
	const results: MatchResult[] = stored.map((): MatchResult => ({ tier: "none", reason: "no-candidate" }));
	if (stored.length === 0) return results;

	const consumed = new Array<boolean>(candidates.length).fill(false);
	const reasonHint = new Map<number, NoMatchReason>();
	const meter = new WorkMeter(opts.workUnitsPerYield, opts.yieldForWork);
	const unpaired = await pairByKey(stored, candidates, consumed, results, meter);
	if (unpaired.length === 0) return results;

	const run: Run = {
		stored,
		candidates,
		opts,
		meter,
		index: await CandidateIndex.build(candidates, meter),
		words: new Map(),
		ancestorMemo: new Map(),
	};

	let pending: PendingAnchor[] = [];
	for (const i of unpaired) {
		const { scope, fallback } = await scopeFor(run, stored[i].parentChain);
		pending.push({ index: i, scope, fallback });
		meter.add(BLOCK_UNITS);
		if (meter.due) await meter.pause();
	}

	pending = await runExactTier(run, pending, consumed, results);
	if (pending.length === 0) return results;

	const counter = new ComparisonCounter(opts.chunkSize, opts.yieldToHost);

	pending = await runScoredTier(
		run,
		pending,
		consumed,
		results,
		reasonHint,
		(anchor, scope) => run.index.samePosition(scope, anchor),
		() => true,
		() => opts.positionalThreshold,
		"positional",
		counter,
	);

	if (pending.length > 0) {
		pending = await runScoredTier(
			run,
			pending,
			consumed,
			results,
			reasonHint,
			(anchor, scope) => run.index.sameKind(scope, anchor.kind),
			// Tier 3 is every same-kind block that is *not* at the same sibling index and indent
			// (that is Tier 2's territory), so the two tiers partition a scope cleanly.
			(anchor, candidate) => !(candidate.siblingIndex === anchor.siblingIndex && candidate.indent === anchor.indent),
			(anchor, candidate) => fuzzyThreshold(anchor.text, candidate.text, opts),
			"fuzzy",
			counter,
		);
	}

	for (const p of pending) {
		results[p.index] = { tier: "none", reason: reasonHint.get(p.index) ?? "no-candidate" };
	}

	return results;
}
