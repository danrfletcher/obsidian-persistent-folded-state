/**
 * src/embed-rematch.ts (ticket warkworth-21, PR-6): the pure re-match planner. Table-driven over
 * the tier rules (G3), ambiguity and tie rules (E2), the one-stored-anchor-per-block rule, the
 * absence of any fold or comparison limit, the host's match queue and pacing. Anchors are built
 * with the real extractor through tests/fixtures/matcher/build-anchors.ts. The boundary rows pin the similarity
 * score with a spy on `similarity.ts`, as tests/unit/matcher-tiers.test.ts does, so they are
 * about the thresholds and not about how two crafted strings happen to score.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as anchorsModule from "../../src/anchors";
import { buildAnchors } from "../../src/anchors";
import type { Anchor } from "../../src/anchors";
import { HostMatchQueue, planEmbedRematch } from "../../src/embed-rematch";
import type { RematchInput } from "../../src/embed-rematch";
import { hashText } from "../../src/fold-store";
import { FUZZY_THRESHOLD_LONG, FUZZY_THRESHOLD_SHORT, POSITIONAL_THRESHOLD, SHORT_LONG_SPLIT } from "../../src/matcher";
import * as similarityModule from "../../src/similarity";
import { anchorsFrom } from "../fixtures/matcher/build-anchors";

afterEach(() => {
	vi.restoreAllMocks();
});

const tasks = (labels: string[]): string => labels.map((label) => `- [ ] ${label}`).join("\n");

/** An input for a slice that changed: the record's hash is of `oldText`, the slice is `newText`. */
function changed(oldText: string, newText: string, pick: (anchors: Anchor[]) => Anchor[] = (a) => a): RematchInput {
	return {
		stored: pick(anchorsFrom(oldText)),
		storedHash: hashText(oldText),
		sliceHash: hashText(newText),
		candidates: buildAnchors(newText),
		yieldToHost: () => undefined,
	};
}

/** These tests replace `similarity()` with fixed scores, so the matcher's exact skip (which
 * reasons from the real text) is off. */
const FIXED_SCORES = { skipUnreachable: false };

describe("G3: the tiers and thresholds are the matcher's own", () => {
	it("re-exports nothing of its own: the constants the rows below use are the matcher's", () => {
		expect([POSITIONAL_THRESHOLD, FUZZY_THRESHOLD_LONG, FUZZY_THRESHOLD_SHORT, SHORT_LONG_SPLIT]).toEqual([0.4, 0.6, 0.8, 20]);
	});

	it("exact: identical normalized text places the fold with no similarity comparison", async () => {
		const spy = vi.spyOn(similarityModule, "similarity");
		const out = await planEmbedRematch(changed(tasks(["Draft proposal"]), tasks(["draft **proposal**"])));
		expect(out.matches).toEqual([{ tier: "exact", target: 0 }]);
		expect(spy).not.toHaveBeenCalled();
	});

	it.each([
		[POSITIONAL_THRESHOLD - 0.01, "none"],
		[POSITIONAL_THRESHOLD, "positional"],
		[POSITIONAL_THRESHOLD + 0.01, "positional"],
	])("positional (same sibling index and indent): similarity %s -> %s", async (score, tier) => {
		const spy = vi.spyOn(similarityModule, "similarity").mockReturnValue(score);
		const out = await planEmbedRematch({ ...changed(tasks(["alpha"]), tasks(["alpha renamed"])), matcherOptions: FIXED_SCORES });
		expect(out.matches[0].tier).toBe(tier);
		expect(out.update !== null).toBe(tier === "positional");
		expect(spy).toHaveBeenCalledTimes(1);
	});

	// The stored anchor is the 2nd task (sibling index 1); the slice holds only one task (index 0), so
	// the only candidate is at a changed position: the fuzzy tier, whose bar depends on line length.
	const LONG = "a line that is long enough to count"; // 20 characters or more
	const SHORT = "a short line"; // fewer than 20
	it.each([
		[LONG, FUZZY_THRESHOLD_LONG - 0.01, "none"],
		[LONG, FUZZY_THRESHOLD_LONG, "fuzzy"],
		[SHORT, FUZZY_THRESHOLD_SHORT - 0.01, "none"],
		[SHORT, FUZZY_THRESHOLD_SHORT, "fuzzy"],
		[SHORT, FUZZY_THRESHOLD_LONG, "none"],
	])("fuzzy on %j: similarity %s -> %s", async (line, score, tier) => {
		vi.spyOn(similarityModule, "similarity").mockReturnValue(score);
		const input = changed(tasks(["first", line]), tasks([`${line} edited`]), (a) => [a[1]]);
		expect(input.stored[0].siblingIndex).toBe(1);
		const out = await planEmbedRematch({ ...input, matcherOptions: FIXED_SCORES });
		expect(out.matches[0].tier).toBe(tier);
		expect(out.update !== null).toBe(tier === "fuzzy");
	});

	it("a below-threshold or unmatched fold places nothing and writes nothing (F6, G16)", async () => {
		const out = await planEmbedRematch(changed(tasks(["alpha"]), tasks(["entirely different words here"])));
		expect(out.matches).toEqual([{ tier: "none", reason: "below-threshold" }]);
		expect(out.update).toBeNull();
	});

	it("candidates come from the slice given, not from anywhere else: a block that is not in it is never placed", async () => {
		const stored = anchorsFrom(tasks(["Lesson 8: Collections"]));
		const out = await planEmbedRematch({ ...changed("x", "y"), stored, candidates: buildAnchors(tasks(["Lesson 9: Graphs"])) });
		expect(out.matches[0].tier).toBe("none");
	});
});

describe("E2: ties fold nothing", () => {
	it("forward: one stored anchor, two candidates scoring the same -> neither is taken", async () => {
		vi.spyOn(similarityModule, "similarity").mockReturnValue(0.9);
		const out = await planEmbedRematch({ ...changed(tasks(["a", "b", "review chapter"]), tasks(["review chapter one", "review chapter two"]), (a) => [a[2]]), matcherOptions: FIXED_SCORES });
		expect(out.matches).toEqual([{ tier: "none", reason: "ambiguous" }]);
		expect(out.update).toBeNull();
	});

	it("reverse: two stored anchors tied for one candidate -> neither takes it", async () => {
		vi.spyOn(similarityModule, "similarity").mockReturnValue(0.9);
		const out = await planEmbedRematch({ ...changed(tasks(["a", "b", "review one", "review two"]), tasks(["review"]), (a) => [a[2], a[3]]), matcherOptions: FIXED_SCORES });
		expect(out.matches).toEqual([
			{ tier: "none", reason: "ambiguous" },
			{ tier: "none", reason: "ambiguous" },
		]);
		expect(out.update).toBeNull();
	});

	it("one stored anchor per block: of two anchors wanting one candidate the better score takes it, the other gets nothing", async () => {
		vi.spyOn(similarityModule, "similarity").mockImplementation((a) => (a === "review one" ? 0.9 : 0.7));
		const out = await planEmbedRematch({ ...changed(tasks(["a", "b", "review one", "review two"]), tasks(["review"]), (a) => [a[2], a[3]]), matcherOptions: FIXED_SCORES });
		expect(out.matches[0]).toEqual({ tier: "fuzzy", target: 0 });
		expect(out.matches[1].tier).toBe("none");
		const taken = out.matches.filter((m) => m.tier !== "none");
		expect(taken).toHaveLength(1);
	});
});

describe("G4: the same slice re-applies the stored set without the matcher", () => {
	const text = "- [ ] Lesson 8\n  - [ ] child\n- [ ] Lesson 9\n  - [ ] other child";

	it("same hash and every stored anchor in the slice: placed as they are, matcher not run, nothing to write", async () => {
		const spy = vi.spyOn(similarityModule, "similarity");
		const out = await planEmbedRematch({
			stored: anchorsFrom(text).filter((a) => a.text.startsWith("lesson")),
			storedHash: hashText(text),
			sliceHash: hashText(text),
			candidates: buildAnchors(text),
			yieldToHost: () => undefined,
		});
		expect(out.usedMatcher).toBe(false);
		expect(out.matches).toEqual([
			{ tier: "exact", target: 0 },
			{ tier: "exact", target: 2 },
		]);
		expect(out.update).toBeNull();
		expect(spy).not.toHaveBeenCalled();
	});

	it("same hash but a stored anchor is not in the slice (the record and the slice disagree): the matcher decides", async () => {
		const out = await planEmbedRematch({
			stored: anchorsFrom("- [ ] Lesson 8 old\n  - [ ] child"),
			storedHash: hashText(text),
			sliceHash: hashText(text),
			candidates: buildAnchors(text),
			yieldToHost: () => undefined,
		});
		expect(out.usedMatcher).toBe(true);
	});

	it("a different hash runs the matcher even when every anchor would be found", async () => {
		const out = await planEmbedRematch({ ...changed(text, text + "\n"), stored: anchorsFrom(text).slice(0, 1) });
		expect(out.usedMatcher).toBe(true);
	});

	it("an embed with no stored folds plans nothing and writes nothing", async () => {
		const out = await planEmbedRematch({ ...changed(text, "other"), stored: [] });
		expect(out).toEqual({ matches: [], usedMatcher: false, update: null });
	});
});

describe("G3/G4: the record after a successful re-match", () => {
	it("a placed anchor is replaced by its block's current anchor and the hash is the new slice's", async () => {
		const oldText = tasks(["Lesson 8: Collections and frequency counting"]);
		const newText = tasks(["Lesson 8 (revised): Collections and frequency counting"]);
		const out = await planEmbedRematch(changed(oldText, newText));
		expect(out.matches[0]).toEqual({ tier: "positional", target: 0 });
		expect(out.update).toEqual({ folds: anchorsFrom(newText), contentHash: hashText(newText) });
	});

	it("a second edit then matches against the latest state (the update fed back in)", async () => {
		const v1 = tasks(["Lesson 8: Collections and frequency counting"]);
		const v2 = tasks(["Lesson 8 (revised): Collections and frequency counting"]);
		const v3 = tasks(["Lesson 8 (revised twice): Collections and frequency counting"]);
		const first = await planEmbedRematch(changed(v1, v2));
		const second = await planEmbedRematch({ ...changed(v2, v3), stored: first.update?.folds ?? [], storedHash: first.update?.contentHash });
		expect(second.matches[0].tier).toBe("positional");
		expect(second.update?.folds).toEqual(anchorsFrom(v3));
	});

	it("an anchor with no confident match is kept exactly as stored, beside the ones that matched", async () => {
		const oldText = tasks(["keep this one", "this one will vanish entirely"]);
		const newText = tasks(["keep this one", "zzz"]);
		const stored = anchorsFrom(oldText);
		const out = await planEmbedRematch(changed(oldText, newText));
		expect(out.matches.map((m) => m.tier)).toEqual(["exact", "none"]);
		expect(out.update?.folds).toEqual([anchorsFrom(newText)[0], stored[1]]);
	});

	it("nothing placed: no update", async () => {
		const out = await planEmbedRematch(changed(tasks(["alpha"]), tasks(["completely unrelated text"])));
		expect(out.update).toBeNull();
	});

	it("only blocks that had a stored fold are in the update (G16): a new block in the slice is never added", async () => {
		const out = await planEmbedRematch(changed(tasks(["alpha"]), tasks(["alpha", "brand new block"])));
		expect(out.update?.folds).toHaveLength(1);
		expect(out.update?.folds[0].text).toBe("alpha");
	});
});

describe("every stored fold is looked for, however many there are", () => {
	const headings = (n: number, suffix = ""): string => Array.from({ length: n }, (_, i) => `## Heading ${i + 1}${suffix}\nbody ${i + 1}`).join("\n");
	const onlyHeadings = (anchors: Anchor[]): Anchor[] => anchors.filter((a) => a.kind === "heading");

	it("changed slice: all 600 stored folds are placed and follow the new wording", async () => {
		const newText = headings(600, " renamed");
		const out = await planEmbedRematch(changed(headings(600), newText, onlyHeadings));
		expect(out.usedMatcher).toBe(true);
		expect(out.matches.filter((m) => m.tier === "positional")).toHaveLength(600);
		expect(out.update?.folds).toEqual(onlyHeadings(anchorsFrom(newText)));
	});

	it("same slice: all 600 are placed, with no comparison and nothing to write", async () => {
		const spy = vi.spyOn(similarityModule, "similarity");
		const text = headings(600);
		const out = await planEmbedRematch(changed(text, text, onlyHeadings));
		expect(out.usedMatcher).toBe(false);
		expect(out.matches.filter((m) => m.tier === "exact")).toHaveLength(600);
		expect(out.update).toBeNull();
		expect(spy).not.toHaveBeenCalled();
	});

	it("51 inputs of 200 reworded tasks sharing one queue are all placed", async () => {
		const words = (suffix: string): string => tasks(Array.from({ length: 200 }, (_, i) => `task number ${i} ${suffix}`));
		const queue = new HostMatchQueue();
		const input = changed(words("original"), words("reworded"));
		const outcomes = await Promise.all(Array.from({ length: 51 }, () => planEmbedRematch({ ...input, queue })));
		for (const out of outcomes) {
			expect(out.matches.filter((m) => m.tier === "positional")).toHaveLength(200);
			expect(out.update?.folds).toHaveLength(200);
		}
	}, 60_000);
});

describe("the host's match queue", () => {
	it("runs at most one task at a time, in the order they were asked for", async () => {
		const queue = new HostMatchQueue();
		const events: string[] = [];
		const task = (name: string, turns: number) => async (): Promise<string> => {
			events.push(`start ${name}`);
			for (let i = 0; i < turns; i++) await new Promise((resolve) => setTimeout(resolve, 0));
			events.push(`end ${name}`);
			return name;
		};
		const results = await Promise.all([queue.exclusive(task("a", 3)), queue.exclusive(task("b", 1)), queue.exclusive(task("c", 0))]);
		expect(results).toEqual(["a", "b", "c"]);
		expect(events).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
	});

	it("a task that throws does not stop the embeds queued behind it", async () => {
		const queue = new HostMatchQueue();
		const thrown = queue.exclusive(async () => Promise.reject(new Error("boom")));
		const next = queue.exclusive(async () => "next");
		await expect(thrown).rejects.toThrow("boom");
		await expect(next).resolves.toBe("next");
	});

	it("checkStopped is asked before a queued match starts, and what it throws comes out", async () => {
		const spy = vi.spyOn(similarityModule, "similarity");
		const input = { ...changed(tasks(["alpha"]), tasks(["alpha renamed"])), queue: new HostMatchQueue() };
		const stopped = planEmbedRematch({
			...input,
			checkStopped: () => {
				throw new Error("stopped");
			},
		});
		await expect(stopped).rejects.toThrow("stopped");
		expect(spy).not.toHaveBeenCalled();
	});
});

describe("pacing: the matcher yields to the host by work done", () => {
	const filler = "harbour lantern meadow ".repeat(8);
	const headings = (suffix: string): string => Array.from({ length: 600 }, (_, i) => `## Heading ${i + 1} ${filler}${suffix}`).join("\n");

	it("600 headings of about 200 characters, one comparison each, yield a handful of times", async () => {
		const spy = vi.spyOn(similarityModule, "similarity");
		let yields = 0;
		const out = await planEmbedRematch({ ...changed(headings("original"), headings("reworded")), yieldToHost: () => void yields++ });
		expect(out.matches.filter((m) => m.tier === "positional")).toHaveLength(600);
		expect(spy).toHaveBeenCalledTimes(600);
		expect(yields).toBeGreaterThanOrEqual(5);
		expect(yields).toBeLessThan(60);
	}, 60_000);
});

describe("same-text folds are told apart by their full place", () => {
	const day = (name: string): string[] => [`## ${name}`, "- [ ] stretch", "  - [ ] ten minutes"];

	it.each([
		["under two parents", [...day("Monday"), ...day("Tuesday")]],
		["under repeated parents", [...day("Monday"), ...day("Monday")]],
	])("places two same-text folds %s on their own blocks without the matcher", async (_label, lines) => {
		const slice = lines.join("\n");
		const candidates = buildAnchors(slice);
		const at = candidates.flatMap((c, i) => (c.anchor.text === "stretch" ? [i] : []));
		expect(at).toHaveLength(2);
		const spy = vi.spyOn(similarityModule, "similarity");
		for (const order of [at, [...at].reverse()]) {
			const out = await planEmbedRematch({
				stored: order.map((i) => candidates[i].anchor),
				storedHash: hashText(slice),
				sliceHash: hashText(slice),
				candidates,
				yieldToHost: () => undefined,
			});
			expect(out.usedMatcher).toBe(false);
			expect(out.matches).toEqual(order.map((target) => ({ tier: "exact", target })));
			expect(out.update).toBeNull();
		}
		expect(spy).not.toHaveBeenCalled();
	});
});

describe("an unchanged slice is placed without comparing every fold with every block", () => {
	it("builds one key per block and one per stored fold", async () => {
		const slice = tasks(Array.from({ length: 200 }, (_, i) => `item ${i}`));
		const candidates = buildAnchors(slice);
		// Stored last-first, the worst order for a scan.
		const stored = candidates.map((c) => c.anchor).reverse();
		const keys = vi.spyOn(anchorsModule, "anchorKey");
		const out = await planEmbedRematch({ stored, storedHash: hashText(slice), sliceHash: hashText(slice), candidates, yieldToHost: () => undefined });
		expect(out.usedMatcher).toBe(false);
		expect(out.matches.map((m) => (m.tier === "none" ? -1 : m.target))).toEqual(stored.map((_, i) => stored.length - 1 - i));
		expect(keys).toHaveBeenCalledTimes(candidates.length + stored.length);
	});
});
