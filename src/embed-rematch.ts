/**
 * The pure embed re-match planner (ticket warkworth-21, PR-6, G3, G4, E2). When an embed
 * renders again, this decides where its stored folds now belong in the embed's slice, and what
 * the embed's record should say afterwards. The restorer (src/embed-fold-restorer.ts) gathers
 * the inputs, calls this, and applies the answer through the embed's own arrows.
 *
 * Plain data in, plain data out: no Obsidian, DOM, CodeMirror, store, file or timer imports.
 * The only scheduling it does is awaiting the `yieldToHost` it is handed.
 *
 * Two ways to place the stored folds:
 *  - Same slice (G4): the record's content hash equals the slice's hash and every stored anchor is
 *    found, unchanged, among the slice's blocks. The stored set is re-applied as it is. The
 *    matcher does not run and nothing is written.
 *  - Changed slice (G3): the stored anchors are matched against the blocks built from the new
 *    slice text only (never the whole target note), with `matchAnchors` unchanged: exact
 *    normalized text, then positional (>= POSITIONAL_THRESHOLD), then fuzzy (FUZZY_THRESHOLD_LONG
 *    on lines of SHORT_LONG_SPLIT characters or more, FUZZY_THRESHOLD_SHORT on shorter ones). The
 *    thresholds are the matcher's own exports, passed through explicitly. A tie folds neither
 *    candidate (E2) and each block is taken by at most one anchor, both decided inside the matcher.
 *
 * Every stored fold is looked for, however many there are. The matcher paces itself by work
 * units, yielding to the host, so typing is never blocked. A caller that passes a `queue` has the
 * matching of one host's embeds run one at a time, and one that passes `checkStopped` can end a
 * match whose result is no longer wanted.
 *
 * The record update (`update`) is built only from successful matches: a matched stored anchor is
 * replaced by the anchor of the block it landed on, so a second edit matches against the latest
 * state; an anchor with no confident match is kept exactly as stored (dormancy is PR-7's). A
 * block with no stored fold is never added (G16).
 */
import type { Anchor, AnchoredBlock } from "./anchors";
import { FUZZY_THRESHOLD_LONG, FUZZY_THRESHOLD_SHORT, POSITIONAL_THRESHOLD, SHORT_LONG_SPLIT, matchAnchors } from "./matcher";
import type { MatchResult, MatcherOptions } from "./matcher";

/** Runs one host's matches one at a time, in the order they were asked for. */
export class HostMatchQueue {
	private tail: Promise<unknown> = Promise.resolve();

	/** Runs `task` after every earlier `exclusive` task has finished, whether it succeeded or not. */
	exclusive<T>(task: () => Promise<T>): Promise<T> {
		const run = this.tail.then(task, task);
		this.tail = run.catch(() => undefined);
		return run;
	}
}

export interface RematchInput {
	/** The embed's stored folds, parsed, in stored order. */
	stored: readonly Anchor[];
	/** The content hash stored with them; undefined when the record has none. */
	storedHash: string | undefined;
	/** The hash of the slice as it is now. */
	sliceHash: string;
	/** The blocks of the embed's slice (`buildAnchors(sliceText)`), never of the whole target. */
	candidates: readonly AnchoredBlock[];
	/** Awaited each time the matcher has done its share of work. */
	yieldToHost: () => Promise<void> | void;
	/** The host's queue; without one the match starts at once. */
	queue?: HostMatchQueue;
	/** Throws to end the match. Called when its turn comes, before matching, and after every
	 * yield. What it throws comes out of `planEmbedRematch`. */
	checkStopped?: () => void;
	/** Test seam: overrides the matcher's thresholds and pacing. */
	matcherOptions?: MatcherOptions;
}

/** What the embed's record should hold after the re-match. */
export interface RematchUpdate {
	/** The new stored folds, in stored order. */
	folds: Anchor[];
	contentHash: string;
}

export interface RematchOutcome {
	/** One matcher-shaped result per stored anchor, in stored order, for `planEmbedRestore`. */
	matches: MatchResult[];
	/** False when the stored set was re-applied as it was (same slice). */
	usedMatcher: boolean;
	/** The record changes to write, or null when there is nothing to write. */
	update: RematchUpdate | null;
}

function sameAnchor(a: Anchor, b: Anchor): boolean {
	if (a.kind !== b.kind || a.indent !== b.indent || a.text !== b.text || a.siblingIndex !== b.siblingIndex) return false;
	if (a.parentChain.length !== b.parentChain.length) return false;
	return a.parentChain.every((ref, i) => ref.kind === b.parentChain[i].kind && ref.text === b.parentChain[i].text);
}

function dedupeKey(anchor: Anchor): string {
	return JSON.stringify([anchor.kind, anchor.indent, anchor.siblingIndex, anchor.text, anchor.parentChain.map((r) => [r.kind, r.text])]);
}

/** Places each stored anchor on the slice block it is, unchanged; null when any of them is not
 * there (the record and the slice disagree, so the matcher has to decide). */
function placeUnchanged(stored: readonly Anchor[], candidates: readonly AnchoredBlock[]): MatchResult[] | null {
	const taken = new Set<number>();
	const results: MatchResult[] = [];
	for (const anchor of stored) {
		const at = candidates.findIndex((c, j) => !taken.has(j) && sameAnchor(c.anchor, anchor));
		if (at === -1) return null;
		taken.add(at);
		results.push({ tier: "exact", target: at });
	}
	return results;
}

/** The record's folds after the re-match: each placed anchor swapped for its block's current
 * anchor, every other anchor as it was. Null when nothing was placed or nothing changed. */
function buildUpdate(input: RematchInput, matches: readonly MatchResult[]): RematchUpdate | null {
	let placed = 0;
	const seen = new Set<string>();
	const folds: Anchor[] = [];
	input.stored.forEach((anchor, i) => {
		const match = matches[i];
		let next = anchor;
		if (match !== undefined && match.tier !== "none") {
			const block = input.candidates[match.target];
			if (block !== undefined) {
				next = block.anchor;
				placed++;
			}
		}
		const key = dedupeKey(next);
		if (seen.has(key)) return;
		seen.add(key);
		folds.push(next);
	});
	if (placed === 0) return null;
	const unchanged = input.storedHash === input.sliceHash && folds.length === input.stored.length && folds.every((a, i) => sameAnchor(a, input.stored[i]));
	return unchanged ? null : { folds, contentHash: input.sliceHash };
}

/** Re-matches an embed's stored folds against its slice. See the file comment. Never throws on
 * empty input; an empty stored set plans nothing and writes nothing. */
export async function planEmbedRematch(input: RematchInput): Promise<RematchOutcome> {
	if (input.stored.length === 0) return { matches: [], usedMatcher: false, update: null };

	if (input.storedHash === input.sliceHash) {
		const unchanged = placeUnchanged(input.stored, input.candidates);
		if (unchanged !== null) return { matches: unchanged, usedMatcher: false, update: null };
	}

	const match = (): Promise<MatchResult[]> => {
		input.checkStopped?.();
		const pause = input.matcherOptions?.yieldForWork;
		const counted = input.matcherOptions?.yieldToHost;
		return matchAnchors([...input.stored], input.candidates.map((c) => c.anchor), {
			positionalThreshold: POSITIONAL_THRESHOLD,
			fuzzyThresholdLong: FUZZY_THRESHOLD_LONG,
			fuzzyThresholdShort: FUZZY_THRESHOLD_SHORT,
			shortLongSplit: SHORT_LONG_SPLIT,
			...input.matcherOptions,
			yieldForWork: async (units) => {
				await (pause === undefined ? input.yieldToHost() : pause(units));
				input.checkStopped?.();
			},
			yieldToHost:
				counted &&
				(async () => {
					await counted();
					input.checkStopped?.();
				}),
		});
	};
	const matches = input.queue === undefined ? await match() : await input.queue.exclusive(match);

	return { matches, usedMatcher: true, update: buildUpdate(input, matches) };
}
