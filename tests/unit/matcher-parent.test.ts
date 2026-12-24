/**
 * The matcher's parent rule: a stored block is looked for under its parent only when that parent
 * is sure, and in the whole file otherwise (see the file comment of src/matcher.ts).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { practiceText, storedFolds } from "../../scripts/seed-parent-match-vault.mjs";
import { buildAnchors, type Anchor, type AnchorParentRef } from "../../src/anchors";
import { MAX_DORMANT_AGE_MS } from "../../src/dormant";
import {
	FUZZY_THRESHOLD_LONG,
	FUZZY_THRESHOLD_SHORT,
	matchAnchors,
	POSITIONAL_THRESHOLD,
	SHORT_LONG_SPLIT,
	type MatcherOptions,
	type MatchResult,
} from "../../src/matcher";
import * as similarityModule from "../../src/similarity";

afterEach(() => vi.restoreAllMocks());

const fixture = (name: string): string => readFileSync(resolve(__dirname, "../fixtures", name), "utf8");
const BEFORE = fixture("parent-match-before.md");
const AFTER = fixture("parent-match-after.md");

/** A block's parent chain and own text, as one readable path. */
const path = (anchor: Anchor): string => [...anchor.parentChain.map((p) => p.text), anchor.text].join(" / ");

/** The stored anchor of the block of `text` at `at` (a `path`). */
function anchorAt(text: string, at: string): Anchor {
	const found = buildAnchors(text).filter((b) => path(b.anchor) === at);
	if (found.length !== 1) throw new Error(`${found.length} blocks at ${at}`);
	return found[0].anchor;
}

/** Where each of the folds `stored` (paths in `before`) lands in `after`, or why it does not. */
async function run(before: string, after: string, stored: string[], options?: MatcherOptions): Promise<{ to: string[]; results: MatchResult[] }> {
	const candidates = buildAnchors(after).map((b) => b.anchor);
	const results = await matchAnchors(
		stored.map((at) => anchorAt(before, at)),
		candidates,
		options,
	);
	return { to: results.map((r) => (r.tier === "none" ? r.reason : path(candidates[r.target]))), results };
}

const WEEK_1 = "plan / week 1";
const WEEKS_FOLDED = [
	`${WEEK_1} / call the plumber`,
	`${WEEK_1} / sort the bolts by size`,
	`${WEEK_1} / measure the long copper pipe twice`,
	"days / tuesday checklist / check the post",
	"drills / scales / practice set 2 on scales",
];

describe("the Weeks note", () => {
	it("E30: the reworded pipe line is found under Week 1 (done) by the fuzzy tier, not at the old position under Week 2", async () => {
		const { to, results } = await run(BEFORE, AFTER, WEEKS_FOLDED);
		expect(to[2]).toBe("plan / week 1 (done) / measure the long copper pipe twice again");
		expect(results[2].tier).toBe("fuzzy");
	});

	it("E30: the two items of Week 1 are found under Week 1 (done), never under Week 2", async () => {
		const { to } = await run(BEFORE, AFTER, WEEKS_FOLDED);
		expect(to.slice(0, 2)).toEqual(["plan / week 1 (done) / call the plumber", "plan / week 1 (done) / sort the bolts by size"]);
	});

	it("E31: Tuesday's deleted line is a miss, and nothing under Monday or Wednesday is taken", async () => {
		const { to, results } = await run(BEFORE, AFTER, WEEKS_FOLDED);
		expect(results[3].tier).toBe("none");
		expect(to.filter((at) => at.endsWith("/ check the post"))).toEqual([]);
	});

	it("E32 known limit (accepted, not desired): the deleted set 2's fold lands on set 3", async () => {
		const { to } = await run(BEFORE, AFTER, WEEKS_FOLDED);
		expect(to[4]).toBe("drills / scales / practice set 3 on scales");
	});
});

// Accepted limits, not desired behaviour: pinned so that a change to them is noticed.
describe("E32: known limits, the same as before the parent rule", () => {
	it("two parents that swap names: each fold follows the name, not its items", async () => {
		const named = (name: string, child: string): string => `## ${name}\n- [ ] Buy milk\n\t- ${child}\n`;
		const before = named("Kitchen", "oat") + named("Garage", "soy");
		const after = named("Garage", "oat") + named("Kitchen", "soy");
		const { results } = await run(before, after, ["kitchen / buy milk"]);
		// The item now under "Kitchen" (the second one), not the one that was folded.
		const items = buildAnchors(after).flatMap((b, i) => (b.anchor.kind === "task" ? [i] : []));
		expect(results).toEqual([{ tier: "exact", target: items[1] }]);
	});

	it("renumbered levels: the fold stays with the number", async () => {
		const level = (n: number, task: string): string => `## Level ${n}\n- [ ] Warm up\n\t- ${task}\n`;
		const before = level(1, "easy") + level(2, "hard");
		const after = level(1, "new") + level(2, "easy") + level(3, "hard");
		const { to } = await run(before, after, ["level 2 / warm up"]);
		expect(to).toEqual(["level 2 / warm up"]);
	});
});

const heading = (text: string): AnchorParentRef => ({ kind: "heading", text });
const task = (text: string, parentChain: AnchorParentRef[], siblingIndex = 0): Anchor => ({
	kind: "task",
	indent: 0,
	text,
	siblingIndex,
	parentChain,
});
const section = (text: string, siblingIndex = 0): Anchor => ({ kind: "heading", indent: 0, text, siblingIndex, parentChain: [] });

/** `similarity()` answers from `table` (keyed `a|b`, either way round); anything else scores 0. */
function fixedScores(table: Record<string, number>): void {
	vi.spyOn(similarityModule, "similarity").mockImplementation((a, b) => (a === b ? 1 : (table[`${a}|${b}`] ?? table[`${b}|${a}`] ?? 0)));
}
const FIXED: MatcherOptions = { skipUnreachable: false };

describe("a sure parent", () => {
	// The child sits under both headings; a sure parent decides which one is taken.
	const stored = task("oil the gate", [heading("old")]);
	const candidates = [section("first"), task("oil the gate", [heading("first")]), section("second", 1), task("oil the gate", [heading("second")])];

	it.each([
		["0.70 against 0.60", 0.7, 0.6, true],
		["0.69 against 0.60", 0.69, 0.6, false],
		["two equal scores", 0.7, 0.7, false],
		["a best below 0.4", 0.39, 0.1, false],
		["0.40 against 0.30", 0.4, 0.3, true],
	])("%s", async (_name, first, second, sure) => {
		fixedScores({ "old|first": first, "old|second": second });
		const [result] = await matchAnchors([stored], candidates, FIXED);
		// Not sure: the file is searched, both same-text blocks' chains score under the bar or tie.
		if (sure) expect(result).toEqual({ tier: "exact", target: 1 });
		else expect(result).toEqual({ tier: "none", reason: "ambiguous" });
	});

	it("one exact parent text wins with no margin check", async () => {
		fixedScores({ "old|older": 0.99 });
		const found = [section("older"), task("oil the gate", [heading("older")]), section("old", 1), task("oil the gate", [heading("old")])];
		const [result] = await matchAnchors([{ ...stored, siblingIndex: 1 }], found, FIXED);
		expect(result).toEqual({ tier: "exact", target: 3 });
		expect(similarityModule.similarity).not.toHaveBeenCalled();
	});

	it("two exact parent matches give no sure parent", async () => {
		const twice = [section("old"), task("oil the gate", [heading("old")]), section("old", 1), task("oil the gate", [heading("old")], 1)];
		const [result] = await matchAnchors([{ ...stored, siblingIndex: 2 }], twice);
		expect(result).toEqual({ tier: "none", reason: "ambiguous" });
	});
});

describe("step 3: the same text in several places with no sure parent", () => {
	const stored = task("oil the gate", [heading("top"), heading("shed")]);
	const at = (top: string, parent: string): Anchor => task("oil the gate", [heading(top), heading(parent)]);
	const chain = (top: string, parent: string): string => `heading:${top} > heading:${parent}`;
	const own = chain("top", "shed");
	// No heading is in the candidates, so no parent is sure.
	const candidates = [at("a", "barn"), at("b", "loft")];
	const scores = { [`${own}|${chain("a", "barn")}`]: 0.8, [`${own}|${chain("b", "loft")}`]: 0.5, "shed|barn": 0.4 };

	it("takes the block whose chain reads closest", async () => {
		fixedScores(scores);
		const [result] = await matchAnchors([stored], candidates, FIXED);
		expect(result).toEqual({ tier: "exact", target: 0 });
	});

	it("is ambiguous when the parent name scores under 0.4", async () => {
		fixedScores({ ...scores, "shed|barn": 0.39 });
		const [result] = await matchAnchors([stored], candidates, FIXED);
		expect(result).toEqual({ tier: "none", reason: "ambiguous" });
	});

	it("is ambiguous when two chains tie", async () => {
		fixedScores({ ...scores, [`${own}|${chain("b", "loft")}`]: 0.8, "shed|loft": 0.9 });
		const [result] = await matchAnchors([stored], candidates, FIXED);
		expect(result).toEqual({ tier: "none", reason: "ambiguous" });
	});

	it("is ambiguous when another stored parent chain reads as close", async () => {
		const other = task("something else", [heading("top"), heading("yard")]);
		fixedScores({ ...scores, [`${chain("top", "yard")}|${chain("a", "barn")}`]: 0.8 });
		const [result] = await matchAnchors([stored, other], candidates, FIXED);
		expect(result).toEqual({ tier: "none", reason: "ambiguous" });
	});

	it("gives one block to one of two folds with the same chain, and never a second same-text block to the other", async () => {
		fixedScores(scores);
		const results = await matchAnchors([stored, { ...stored, siblingIndex: 1 }], [candidates[0], { ...candidates[1], siblingIndex: 1 }], FIXED);
		expect(results).toEqual([
			{ tier: "exact", target: 0 },
			{ tier: "none", reason: "ambiguous" },
		]);
	});

	it("weeks 1 to 3, Week 1 deleted and Week 2 renamed: weeks 2 and 3 keep their folds, Week 1's is a miss", async () => {
		const week = (name: string): string => `## ${name}\n- [ ] Stretch\n\t- slowly\n`;
		const before = week("Week 1") + week("Week 2") + week("Week 3");
		const after = week("Week 2 (done)") + week("Week 3");
		const { to, results } = await run(before, after, ["week 1 / stretch", "week 2 / stretch", "week 3 / stretch"]);
		expect(results[0].tier).toBe("none");
		expect(to.slice(1)).toEqual(["week 2 (done) / stretch", "week 3 / stretch"]);
	});
});

describe("step 4: the last same-position try", () => {
	const stored = task("alpha", [heading("old")]);

	it("finds a lone item reworded to between 0.4 and 0.6 under a parent replaced outright", async () => {
		const before = "## Errands\n- [ ] Return the library books today\n\t- two\n";
		const after = "## Zzqx\n- [ ] Return the library DVDs by Friday\n\t- two\n";
		const score = similarityModule.similarity("return the library books today", "return the library dvds by friday");
		expect(score).toBeGreaterThanOrEqual(0.4);
		expect(score).toBeLessThan(0.6);
		const { to, results } = await run(before, after, ["errands / return the library books today"]);
		expect(to).toEqual(["zzqx / return the library dvds by friday"]);
		expect(results[0].tier).toBe("positional");
	});

	it("leaves a tied fold ambiguous", async () => {
		// Its fuzzy pool is tied, so the block at its own position is not tried for it.
		fixedScores({ "alpha|at": 0.5, "alpha|one": 0.9, "alpha|two": 0.9 });
		const candidates = [task("at", [heading("x")]), task("one", [heading("y")], 1), task("two", [heading("z")], 2)];
		const [result] = await matchAnchors([stored], candidates, FIXED);
		expect(result).toEqual({ tier: "none", reason: "ambiguous" });
	});

	it("never takes a block that is already matched", async () => {
		fixedScores({ "alpha|at": 0.5 });
		const taken = task("at", [heading("x")]);
		const results = await matchAnchors([stored, taken], [taken], FIXED);
		expect(results).toEqual([
			{ tier: "none", reason: "no-candidate" },
			{ tier: "exact", target: 0 },
		]);
	});
});

const lookAlike = () => ({
	stored: storedFolds() as Anchor[],
	candidates: buildAnchors(practiceText(true)).map((b) => b.anchor),
});

describe("GP8: the practice look-alike, fully rewritten", () => {
	it("gives all 992 folds a result, none on a wrong block, at least 868 right", async () => {
		const { stored, candidates } = lookAlike();
		const results = await matchAnchors(stored, candidates);
		expect(results).toHaveLength(992);
		let right = 0;
		const wrong: string[] = [];
		results.forEach((result, i) => {
			if (result.tier === "none") return;
			const was = stored[i];
			const now = candidates[result.target];
			// The same place in the same week and item, under their rewritten names.
			const same =
				now.indent === was.indent &&
				now.siblingIndex === was.siblingIndex &&
				now.parentChain[0].text === `${was.parentChain[0].text} (done)` &&
				(was.indent === 0
					? now.text.startsWith(`${was.text},`)
					: now.parentChain[1].text.startsWith(`${was.parentChain[1].text},`) && now.text === `${was.text} (due)`);
			if (same) right++;
			else wrong.push(`${path(was)} -> ${path(now)}`);
		});
		expect(wrong).toEqual([]);
		expect(right).toBeGreaterThanOrEqual(868);
		expect(new Set(results.flatMap((r) => (r.tier === "none" ? [] : [r.target]))).size).toBe(right);
	}, 60_000);
});

describe("search cost and pacing", () => {
	it.each([
		["the Weeks note", () => ({ stored: WEEKS_FOLDED.map((at) => anchorAt(BEFORE, at)), candidates: buildAnchors(AFTER).map((b) => b.anchor) })],
		["the look-alike", lookAlike],
	])("%s: the same results with the skip on and off", async (name, make) => {
		const { stored, candidates } = make();
		const spy = vi.spyOn(similarityModule, "similarity");
		const on = await matchAnchors(stored, candidates);
		const callsOn = spy.mock.calls.length;
		spy.mockClear();
		const off = await matchAnchors(stored, candidates, { skipUnreachable: false });
		expect(on).toEqual(off);
		if (name === "the look-alike") expect(callsOn).toBeLessThan(spy.mock.calls.length);
	}, 60_000);

	/** The work units handed to `yieldForWork` when every unit is its own yield. */
	async function units(stored: Anchor[], candidates: Anchor[]): Promise<number[]> {
		const spent: number[] = [];
		await matchAnchors(stored, candidates, { skipUnreachable: false, workUnitsPerYield: 5_000, yieldForWork: (n) => void spent.push(n) });
		return spent;
	}

	it("yields while the only work is parent comparisons", async () => {
		fixedScores({});
		const headings = Array.from({ length: 100 }, (_, i) => section(`h${i}`, i));
		// The block's text is nowhere, and no block is of its kind: only the parent is compared.
		expect(await units([task("gone", [heading("old")])], headings)).not.toHaveLength(0);
		expect(similarityModule.similarity).toHaveBeenCalledTimes(100);
	});

	it("yields during step 3 comparisons", async () => {
		fixedScores({});
		const candidates = Array.from({ length: 40 }, (_, i) => task("same", [heading(`p${i}`)], i));
		const spy = vi.mocked(similarityModule.similarity);
		let during = 0;
		await matchAnchors([task("same", [heading("old")], 99)], candidates, {
			skipUnreachable: false,
			workUnitsPerYield: 2_000,
			yieldForWork: () => {
				if (spy.mock.calls.length > 0 && spy.mock.calls.length < 40) during++;
			},
		});
		expect(spy).toHaveBeenCalledTimes(40);
		expect(during).toBeGreaterThan(0);
	});
});

describe("fence", () => {
	it("F4: the age limit and the bars are unchanged", () => {
		expect([MAX_DORMANT_AGE_MS, POSITIONAL_THRESHOLD, FUZZY_THRESHOLD_LONG, FUZZY_THRESHOLD_SHORT, SHORT_LONG_SPLIT]).toEqual([
			600_000, 0.4, 0.6, 0.8, 20,
		]);
	});

	it("F8: a parent is not found through its children", async () => {
		const item = (text: string): string => `- [ ] ${text}\n\t- note\n`;
		const before = `## Kitchen\n${item("Order the oak shelf")}${item("Call back")}## Garage\n${item("Call back")}`;
		const after = `## Upstairs rooms and hallway\n${item("Order the oak shelf")}${item("Call back")}## Garage\n${item("Call back")}`;
		const { to } = await run(before, after, ["kitchen / order the oak shelf", "kitchen / call back"]);
		expect(to).toEqual(["upstairs rooms and hallway / order the oak shelf", "ambiguous"]);
	});
});
