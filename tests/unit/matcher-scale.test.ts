/**
 * Large notes: the matcher has no fold or comparison limit by default, and finishes because of
 * the exact skip, the per-run index and pacing by work units. Counts, yields and work units
 * only, never time.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as anchorsModule from "../../src/anchors";
import { anchorKey, buildAnchors, type Anchor, type AnchorParentRef } from "../../src/anchors";
import { addDormant } from "../../src/dormant";
import { HostComparisonBudget, planEmbedRematch } from "../../src/embed-rematch";
import { matchAnchors, type MatcherOptions, type MatchResult } from "../../src/matcher";
import * as similarityModule from "../../src/similarity";
import { appended, fullReword, largeNote, lightReword, render, seededRandom, spread, taskAnchors, without } from "../fixtures/large-note";

const candidatesOf = (text: string): Anchor[] => buildAnchors(text).map((block) => block.anchor);
const tiers = (results: MatchResult[]): Set<string> => new Set(results.map((r) => r.tier));

function counter(): { calls: number; yieldForWork: () => void } {
	const state = { calls: 0, yieldForWork: () => void state.calls++ };
	return state;
}

/** A list item at the top level. */
function item(text: string, siblingIndex = 0, parentChain: AnchorParentRef[] = []): Anchor {
	return { kind: "list", indent: 0, text, siblingIndex, parentChain };
}

afterEach(() => vi.restoreAllMocks());

describe("1,500 folds", () => {
	const note = largeNote(1, 1500, 10);
	const stored = taskAnchors(render(note));

	it("E12: unchanged block text is all exact, with no similarity() call, and yields", async () => {
		const spy = vi.spyOn(similarityModule, "similarity");
		const yields = counter();
		const results = await matchAnchors(stored, candidatesOf(appended(note)), {
			yieldForWork: yields.yieldForWork,
			workUnitsPerYield: 20_000,
		});
		expect(results).toHaveLength(1500);
		expect(tiers(results)).toEqual(new Set(["exact"]));
		expect(spy).not.toHaveBeenCalled();
		expect(yields.calls).toBeGreaterThan(3);
	});

	it("E13: every line lightly reworded: all placed, none capped", async () => {
		const results = await matchAnchors(stored, candidatesOf(render(lightReword(note, 2))));
		expect(results.filter((r) => r.tier === "none")).toEqual([]);
		expect(new Set(results.map((r) => (r.tier === "none" ? -1 : r.target))).size).toBe(1500);
	}, 60_000);

	it("E13: with 40 blocks also deleted, exactly those 40 miss", async () => {
		const gone = spread(1500, 40);
		const results = await matchAnchors(stored, candidatesOf(render(without(lightReword(note, 2), gone))));
		const missed = results.flatMap((r, i) => (r.tier === "none" ? [i] : []));
		expect(missed).toEqual(gone);
		expect(results.filter((r) => r.tier === "none" && r.reason === "capped")).toEqual([]);
	}, 60_000);

	it("E13: every word changed: every fold is searched, all miss, and the default pacing yields 10 times or more", async () => {
		const yields = counter();
		const results = await matchAnchors(stored, candidatesOf(render(fullReword(note, 3))), { yieldForWork: yields.yieldForWork });
		expect(tiers(results)).toEqual(new Set(["none"]));
		expect(results.filter((r) => r.tier === "none" && r.reason !== "below-threshold")).toEqual([]);
		expect(yields.calls).toBeGreaterThanOrEqual(10);
	}, 60_000);
});

describe("the exact skip", () => {
	/** A note with nested lists under headings, drawn from a few words so that ties and near
	 * misses are common, and an edited copy with words changed and blocks removed. */
	function randomPair(seed: number): { stored: Anchor[]; candidates: Anchor[] } {
		const random = seededRandom(seed);
		const vocabulary = ["ab", "cde", "fghij", "klm", "nopqrst", "uv", "wxyz", "lantern", "harbour"];
		const pick = (): string => vocabulary[Math.floor(random() * vocabulary.length)];
		const phrase = (): string => Array.from({ length: 1 + Math.floor(random() * 6) }, pick).join(" ");
		const lines: string[] = [];
		for (let h = 0; h < 3; h++) {
			lines.push(`## ${phrase()}`);
			for (let t = 0; t < 4; t++) {
				lines.push(`- ${phrase()}`, `\t- ${phrase()}`, `\t\t- ${phrase()}`);
			}
		}
		const edited = lines
			.filter(() => random() > 0.15)
			.map((line) => line.replace(/[a-z]+/g, (word) => (random() < 0.3 ? pick() : word)));
		return { stored: candidatesOf(lines.join("\n")), candidates: candidatesOf(edited.join("\n")) };
	}

	it("never changes a result, miss reasons included, over 60 seeded notes", async () => {
		const seen = new Set<string>();
		let withSkip = 0;
		let withoutSkip = 0;
		const spy = vi.spyOn(similarityModule, "similarity");
		for (let seed = 1; seed <= 60; seed++) {
			const { stored, candidates } = randomPair(seed);
			spy.mockClear();
			const on = await matchAnchors(stored, candidates);
			withSkip += spy.mock.calls.length;
			spy.mockClear();
			const off = await matchAnchors(stored, candidates, { skipUnreachable: false });
			withoutSkip += spy.mock.calls.length;
			expect(on, `seed ${seed}`).toEqual(off);
			for (const r of on) seen.add(r.tier === "none" ? r.reason : r.tier);
		}
		expect(withSkip).toBeLessThan(withoutSkip);
		expect([...seen].sort()).toEqual(["ambiguous", "below-threshold", "exact", "fuzzy", "no-candidate", "positional"]);
	}, 60_000);

	// Each pair's best possible score (real word overlap, smallest edit distance the lengths
	// allow) is exactly the bar.
	it.each([
		["0.4, no shared word", 0.4, "abcd", "abcde", 0],
		["0.6, 1 of 5 words shared", 0.6, "aa bb cc", "aa dd ee", 0],
		["0.8, 3 of 5 words shared", 0.8, "a b c d", "a b c e", 1],
		["0.75, a repeated word counted twice", 0.75, "go go x", "go go y", 0],
	])("compares a pair whose best score is the bar (%s) and skips it just above", async (_name, bar, a, b, siblingIndex) => {
		const spy = vi.spyOn(similarityModule, "similarity");
		const at = (value: number): MatcherOptions => ({ positionalThreshold: value, fuzzyThresholdShort: value, fuzzyThresholdLong: value });
		// siblingIndex 0 is the positional tier; 1 is the fuzzy tier.
		await matchAnchors([item(a)], [item(b, siblingIndex)], at(bar));
		expect(spy).toHaveBeenCalledTimes(1);
		spy.mockClear();
		await matchAnchors([item(a)], [item(b, siblingIndex)], at(bar + 0.001));
		expect(spy).not.toHaveBeenCalled();
	});

	it("empty text on either side never throws and never matches non-empty text", async () => {
		for (const [a, b] of [["", "abc"], ["abc", ""]]) {
			for (const skipUnreachable of [true, false]) {
				const [result] = await matchAnchors([item(a)], [item(b)], { skipUnreachable });
				expect(result.tier).toBe("none");
			}
		}
	});

	it("never skips a parent-chain tie-break comparison", async () => {
		const spy = vi.spyOn(similarityModule, "similarity");
		const under = (text: string): AnchorParentRef[] => [{ kind: "heading", text }];
		const [result] = await matchAnchors(
			[item("alpha beta gamma delta", 0, under("z"))],
			[
				item("alpha beta gamma delta x", 0, under("a much longer parent heading than the stored one")),
				item("alpha beta gamma delta x", 0, under("another long parent heading, different again")),
			],
		);
		expect(result.tier).toBe("positional");
		const chainCalls = spy.mock.calls.filter(([a]) => a === "heading:z");
		expect(chainCalls).toHaveLength(2);
	});
});

describe("pacing and cost", () => {
	async function unitsReported(stored: Anchor[], candidates: Anchor[]): Promise<number[]> {
		const units: number[] = [];
		await matchAnchors(stored, candidates, { workUnitsPerYield: 1, yieldForWork: (n) => void units.push(n) });
		return units;
	}

	it("a compared pair costs length x length + 200", async () => {
		const units = await unitsReported([item("alpha beta gamma")], [item("alpha beta gamme x")]);
		expect(units).toContain("alpha beta gamma".length * "alpha beta gamme x".length + 200);
	});

	it("a skipped pair costs 60 + 15 x the smaller number of distinct words", async () => {
		const spy = vi.spyOn(similarityModule, "similarity");
		// 3 distinct words (one repeated) against 5.
		const units = await unitsReported([item("aa bb bb cc")], [item("nn oo pp qq rr ss tt uu vv ww xx yy zz nn oo")]);
		expect(spy).not.toHaveBeenCalled();
		expect(units).toContain(60 + 15 * 3);
	});

	it("parent work alone yields: many reworded parents with exact children", async () => {
		const note = largeNote(4, 200, 200);
		const reworded = { headings: fullReword(note, 5).headings, tasks: note.tasks };
		const yields = counter();
		const results = await matchAnchors(taskAnchors(render(note)), candidatesOf(render(reworded)), {
			yieldForWork: yields.yieldForWork,
			workUnitsPerYield: 20_000,
		});
		expect(tiers(results)).toEqual(new Set(["exact"]));
		expect(yields.calls).toBeGreaterThan(10);
	});

	it("reads each candidate's parentChain once per run, however many folds there are", async () => {
		async function reads(size: number): Promise<{ reads: number; candidates: number }> {
			const note = largeNote(6, size, 4);
			let count = 0;
			const candidates = candidatesOf(render(note)).map((anchor) => {
				const { parentChain, ...rest } = anchor;
				return Object.defineProperty(rest, "parentChain", { get: () => (count++, parentChain) }) as Anchor;
			});
			await matchAnchors(taskAnchors(render(note)), candidates);
			return { reads: count, candidates: candidates.length };
		}
		for (const size of [200, 400]) {
			const got = await reads(size);
			expect(got.reads).toBe(got.candidates);
		}
	});

	it("addDormant works out each entry's key once for a pass of 1,500 misses", () => {
		const misses = taskAnchors(render(largeNote(7, 1500, 3)));
		const already = addDormant([], misses.slice(0, 500), 1);
		const before = already.slice();
		const spy = vi.spyOn(anchorsModule, "anchorKey");
		const result = addDormant(already, misses, 2);
		expect(spy.mock.calls.length).toBe(already.length + misses.length);
		spy.mockRestore();
		expect(already).toEqual(before);
		expect(result).toHaveLength(1500);
		const since = result.map((raw) => (raw as unknown as { dormantSince: number }).dormantSince);
		expect(since.slice(0, 500).every((t) => t === 1)).toBe(true);
		expect(since.slice(500).every((t) => t === 2)).toBe(true);
		expect(new Set(result.map((raw) => anchorKey(raw as unknown as Anchor))).size).toBe(1500);
	});

	it("an embed pass with nearly every pair skipped still yields to the host, at no cost to its budget", async () => {
		const note = largeNote(8, 100, 1);
		const reworded = render(fullReword(note, 9));
		const spy = vi.spyOn(similarityModule, "similarity");
		const budget = new HostComparisonBudget();
		let yields = 0;
		await planEmbedRematch({
			stored: taskAnchors(render(note)),
			storedHash: "old",
			sliceHash: "new",
			candidates: buildAnchors(reworded),
			budget,
			yieldToHost: () => void yields++,
			matcherOptions: { workUnitsPerYield: 20_000 },
		});
		// The one uncharged call is the reworded heading's own (a parent, not a stored fold).
		expect(budget.total - budget.remaining).toBe(spy.mock.calls.length - 1);
		expect(spy.mock.calls.length).toBeLessThan(250); // too few for the comparison counter to yield
		expect(yields).toBeGreaterThan(5);
	});
});
