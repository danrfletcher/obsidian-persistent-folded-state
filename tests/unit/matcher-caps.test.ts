/**
 * src/matcher.ts: no fold or comparison limit, yielding (C23, C28), plus the added edge cases
 * that don't have a more specific home — empty stored/candidates, a normalized-empty line, and
 * 200-run shuffle determinism with no candidate reused (C24, C25 second half).
 */
import { describe, expect, it, vi } from "vitest";
import * as similarityModule from "../../src/similarity";
import { matchAnchors } from "../../src/matcher";
import { anchorsFrom } from "../fixtures/matcher/build-anchors";

function tasksMarkdown(labels: string[]): string {
	return labels.map((label) => `- [ ] ${label}`).join("\n");
}

describe("no fold or comparison limit", () => {
	it("every stored fold is looked for", async () => {
		const labels = Array.from({ length: 620 }, (_, i) => `default limit task ${i}`);
		const results = await matchAnchors(anchorsFrom(tasksMarkdown(labels)), anchorsFrom(tasksMarkdown(labels)));
		expect(results.filter((r) => r.tier === "exact")).toHaveLength(620);
	});

	it("comparing goes on past 5,000 calls", async () => {
		// 80 reworded tasks of one length in one run of siblings: after one positional comparison
		// each, plus 79 fuzzy ones for each that missed, the count passes 5,000.
		const stored = anchorsFrom(tasksMarkdown(Array.from({ length: 80 }, (_, i) => `default limit ${100 + i}`)));
		const candidates = anchorsFrom(tasksMarkdown(Array.from({ length: 80 }, (_, i) => `qqqqqqq qqqqq ${100 + i}`)));
		const spy = vi.spyOn(similarityModule, "similarity");

		const results = await matchAnchors(stored, candidates, { skipUnreachable: false });

		expect(spy.mock.calls.length).toBeGreaterThan(5000);
		expect(results).toHaveLength(80);
		vi.restoreAllMocks();
	});

});

describe("E6 C23: matchAnchors is async and yields through an injected yieldToHost", () => {
	it("returns a Promise", () => {
		const result = matchAnchors([], []);
		expect(result).toBeInstanceOf(Promise);
	});

	it("awaits yieldToHost at least every chunkSize comparisons, more than once over enough comparisons", async () => {
		const storedLabels = Array.from({ length: 10 }, (_, i) => `yield task ${i} changed`);
		const candidateLabels = Array.from({ length: 10 }, (_, i) => `yield task ${i}`);
		const stored = anchorsFrom(tasksMarkdown(storedLabels));
		const candidates = anchorsFrom(tasksMarkdown(candidateLabels));

		let yieldCalls = 0;
		const fakeYield = () => {
			yieldCalls++;
		};

		await matchAnchors(stored, candidates, { chunkSize: 2, yieldToHost: fakeYield });

		// 10 comparisons at chunkSize 2 -> a yield after every 2nd, i.e. 5 times.
		expect(yieldCalls).toBe(5);
		expect(yieldCalls).toBeGreaterThan(1);
	});

	it("CHUNK_SIZE defaults to 250", async () => {
		const { CHUNK_SIZE } = await import("../../src/matcher");
		expect(CHUNK_SIZE).toBe(250);
	});

	it("uses its own built-in default yieldToHost when none is injected, without throwing", async () => {
		const storedLabels = Array.from({ length: 5 }, (_, i) => `default yield task ${i} changed`);
		const candidateLabels = Array.from({ length: 5 }, (_, i) => `default yield task ${i}`);
		const stored = anchorsFrom(tasksMarkdown(storedLabels));
		const candidates = anchorsFrom(tasksMarkdown(candidateLabels));

		// No yieldToHost option at all — forces the module's own default, with a small
		// chunkSize so it's actually invoked at least once.
		await expect(matchAnchors(stored, candidates, { chunkSize: 1 })).resolves.toHaveLength(5);
	});
});

describe("Added edge cases (C24): empty stored, empty candidates, both empty", () => {
	it("empty stored returns [] and never throws", async () => {
		await expect(matchAnchors([], anchorsFrom("- [ ] something"))).resolves.toEqual([]);
	});

	it("empty candidates returns one none/no-candidate result per stored anchor and never throws", async () => {
		const stored = anchorsFrom("- [ ] a\n- [ ] b");
		await expect(matchAnchors(stored, [])).resolves.toEqual([
			{ tier: "none", reason: "no-candidate" },
			{ tier: "none", reason: "no-candidate" },
		]);
	});

	it("both empty returns [] and never throws", async () => {
		await expect(matchAnchors([], [])).resolves.toEqual([]);
	});

	it("a normalized-empty line matches only an identical empty candidate", async () => {
		const stored = anchorsFrom("- [ ]"); // normalizes to text ""
		const candidates = anchorsFrom("- [ ]\n- [ ] something");
		const results = await matchAnchors(stored, candidates);
		expect(results[0]).toEqual({ tier: "exact", target: 0 });
	});

	it("a normalized-empty line is never fuzzy-matched to a non-empty candidate", async () => {
		// similarity("", nonEmpty) is defined to be exactly 0 — below every bar — so an empty
		// stored line can never clear tier 2 or tier 3 against any non-empty candidate.
		const stored = anchorsFrom("- [ ]");
		const candidates = anchorsFrom("- [ ] a\n- [ ] b");
		const results = await matchAnchors(stored, candidates);
		expect(results[0].tier).toBe("none");
	});
});

describe("Added edge cases (C25): 200-run seeded shuffle gives a stable result, one candidate each", () => {
	it("the same content mapping holds under 200 reorderings of the candidate list, with no candidate reused", async () => {
		const storedLabels = Array.from({ length: 10 }, (_, i) => `shuffle fixture task ${i}`);
		const decoyLabels = Array.from({ length: 5 }, (_, i) => `shuffle fixture decoy ${i}`);
		const stored = anchorsFrom(tasksMarkdown(storedLabels));
		const baseCandidates = anchorsFrom(tasksMarkdown([...storedLabels, ...decoyLabels]));

		// A small seeded LCG — deterministic across runs/machines, no external dependency.
		let seed = 42;
		function nextRandom(): number {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed / 0x7fffffff;
		}
		function shuffled<T>(items: T[]): T[] {
			const copy = [...items];
			for (let i = copy.length - 1; i > 0; i--) {
				const j = Math.floor(nextRandom() * (i + 1));
				[copy[i], copy[j]] = [copy[j], copy[i]];
			}
			return copy;
		}

		for (let run = 0; run < 200; run++) {
			const candidates = shuffled(baseCandidates);
			const results = await matchAnchors(stored, candidates);

			const usedTargets = new Set<number>();
			for (let i = 0; i < stored.length; i++) {
				const result = results[i];
				expect(result.tier).toBe("exact"); // exact text match is content-identity, not index
				if (result.tier !== "none") {
					expect(candidates[result.target].text).toBe(stored[i].text); // content-stable
					expect(usedTargets.has(result.target)).toBe(false); // never reused this run
					usedTargets.add(result.target);
				}
			}
		}
	});
});
