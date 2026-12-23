/** E9: two panes on one note share one record of typed edits, and a copy starts nothing. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matchAnchors } from "../../src/matcher";
import { fold, foldedLines, lineOf, makeRig, NOTE, PATH, rangeOf, retype, type, unfold, type Pane, type Rig } from "../two-pane-rig";

/** The real matcher, wrapped so calls can be counted and held. */
const held = vi.hoisted(() => ({ wait: null as Promise<void> | null }));
vi.mock("../../src/matcher", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/matcher")>();
	return {
		...actual,
		matchAnchors: vi.fn(async (...args: Parameters<typeof actual.matchAnchors>) => {
			await held.wait;
			return actual.matchAnchors(...args);
		}),
	};
});

beforeEach(() => {
	vi.useFakeTimers();
	vi.mocked(matchAnchors).mockClear();
	held.wait = null;
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	document.body.replaceChildren();
});

const settle = () => vi.advanceTimersByTimeAsync(1_000);

/** Two panes with "Clear the weeds" and "Sand the old door" folded in both. */
async function twoPanes(): Promise<{ rig: Rig; a: Pane; b: Pane }> {
	const rig = await makeRig();
	const a = await rig.open();
	const b = await rig.open();
	for (const pane of [a, b]) {
		fold(pane, "Clear the weeds");
		fold(pane, "Sand the old door");
	}
	await settle();
	return { rig, a, b };
}

const BOTH = ["plant the herb bed/clear the weeds", "paint the garden shed/sand the old door"].sort();

describe("two panes", () => {
	it("E9: a parent renamed in A, then its child unfolded in B, removes only that entry", async () => {
		const { rig, a, b } = await twoPanes();
		retype(a, "herb bed", "herb garden");
		await settle();
		unfold(b, "Clear the weeds");
		expect(rig.named()).toEqual(["paint the garden shed/sand the old door"]);
		rig.close(a);
		rig.close(b);
		const again = await rig.reopen();
		expect(foldedLines(again)).toEqual([lineOf(again, "Sand the old door")]);
	});

	it("E9: typing in one pane starts no match, no settled call, no store write and no log line in either", async () => {
		const { rig, a, b } = await twoPanes();
		const before = structuredClone(rig.store.get(PATH));
		const lines = rig.log.length;
		const set = vi.spyOn(rig.store, "set");
		type(a, 0, 0, "- [ ] Water the pots\n");
		await settle();
		expect(b.view.state.doc.toString()).toBe(a.view.state.doc.toString());
		expect(matchAnchors).not.toHaveBeenCalled();
		expect([...a.settled, ...b.settled]).toEqual([]);
		expect(set).not.toHaveBeenCalled();
		expect(rig.store.get(PATH)).toEqual(before);
		expect(rig.log.length).toBe(lines);
		expect(foldedLines(b)).toEqual([3, 8]);
	});

	it("E9: typing in A, B, A and an unfold in B stores what one pane given the same steps stores", async () => {
		const run = async (two: boolean) => {
			const rig = await makeRig();
			const a = await rig.open();
			const b = two ? await rig.open() : a;
			fold(b, "Clear the weeds");
			fold(b, "Sand the old door");
			for (const [pane, old, next] of [
				[a, "herb bed", "herb garden"],
				[b, "Clear the", "Clear all the"],
				[a, "garden shed", "bike shed"],
			] as const) {
				retype(pane, old, next);
				await settle();
			}
			unfold(b, "Clear all");
			await settle();
			rig.closeAll();
			return rig.store.get(PATH)!.folds;
		};
		const one = await run(false);
		expect(one).toHaveLength(1);
		expect(await run(true)).toEqual(one);
	});

	it("E9: 60 seeded runs of 8 steps over two panes store what one pane stores", async () => {
		const wrong: number[] = [];
		for (let seed = 1; seed <= 60; seed++) {
			const run = async (two: boolean) => {
				let state = seed;
				const next = (n: number) => (state = (state * 48271) % 2147483647) % n;
				const rig = await makeRig();
				const a = await rig.open();
				const panes = [a, two ? await rig.open() : a];
				// The blocks with children, so every step names one.
				const blocks = ["herb bed", "Clear the weeds", "Add compost", "garden shed", "Sand the old", "Buy a tin"];
				fold(a, blocks[next(6)]);
				for (let step = 0; step < 8; step++) {
					const pane = panes[next(2)];
					const kind = next(4);
					const name = blocks[next(6)];
					const line = pane.view.state.doc.line(lineOf(pane, name));
					// An inserted line can take a block's children, leaving nothing to fold.
					const foldable = kind > 1 && rangeOf(pane, name).to > line.to;
					if (kind === 0) type(pane, line.to, line.to, ` x${step}`);
					else if (kind === 1) type(pane, line.from, line.from, `- [ ] Extra ${step}\n`);
					else if (kind === 2 && foldable) fold(pane, name);
					else if (kind === 3 && foldable) unfold(pane, name);
					await vi.advanceTimersByTimeAsync(next(2) ? 15 : 500);
				}
				await settle();
				rig.closeAll();
				document.body.replaceChildren();
				return rig.named();
			};
			if (JSON.stringify(await run(true)) !== JSON.stringify(await run(false))) wrong.push(seed);
		}
		expect(wrong).toEqual([]);
	}, 60_000);
});

describe("two panes: edge and failure cases", () => {
	const written = NOTE.replace("herb bed", "herb garden bed");

	it("an outside write runs one pass in each pane and both show the same folds", async () => {
		const { rig, a, b } = await twoPanes();
		rig.write(written);
		await settle();
		expect([a.settled.length, b.settled.length]).toEqual([1, 1]);
		expect(matchAnchors).toHaveBeenCalledTimes(2);
		expect(foldedLines(a)).toEqual([2, 7]);
		expect(foldedLines(b)).toEqual([2, 7]);
	});

	it("a pane opened after an outside write starts no match on its first copy", async () => {
		const rig = await makeRig();
		const a = await rig.open();
		fold(a, "Clear the weeds");
		rig.write(written);
		await settle();
		const b = await rig.open();
		vi.mocked(matchAnchors).mockClear();
		type(a, 0, 0, "intro\n");
		await settle();
		expect(matchAnchors).not.toHaveBeenCalled();
		expect(b.settled).toEqual([]);
		expect(foldedLines(b)).toEqual([3]);
	});

	it("a copy that lands while a pass runs does not cancel it, and the folds land on the right lines", async () => {
		const { rig, a, b } = await twoPanes();
		let release = () => {};
		held.wait = new Promise((resolve) => (release = resolve));
		// A pane with nothing folded yet, so the pass has folds to apply.
		rig.close(b);
		const c = await rig.open();
		rig.write(written);
		await vi.advanceTimersByTimeAsync(200); // both passes are now inside the matcher
		type(a, 0, 0, "intro\n");
		await vi.advanceTimersByTimeAsync(20); // the copy lands in C
		release();
		await settle();
		expect(c.view.state.doc.line(1).text).toBe("intro");
		expect(foldedLines(c)).toEqual([3, 8]);
		expect(c.settled).toHaveLength(1);
	});

	it("pane A closing after typing, with no fold made, leaves B's next unfold removing the right entry", async () => {
		const { rig, a, b } = await twoPanes();
		retype(a, "herb bed", "herb garden");
		await settle();
		rig.close(a);
		unfold(b, "Clear the weeds");
		expect(rig.named()).toEqual(["paint the garden shed/sand the old door"]);
	});

	it("after the last pane closes, reopening starts a fresh record that follows typing", async () => {
		const { rig, a, b } = await twoPanes();
		retype(a, "herb bed", "herb garden");
		await settle();
		rig.close(a);
		rig.close(b);
		const c = await rig.reopen();
		retype(c, "garden shed", "bike shed");
		rig.close(c);
		expect(rig.named()).toEqual(["plant the herb garden/clear the weeds", "paint the bike shed/sand the old door"].sort());
	});

	it("typing in both panes before either copy lands loses no stored fold", async () => {
		const { rig, a, b } = await twoPanes();
		type(a, 0, 0, "from A\n");
		type(b, b.view.state.doc.length, b.view.state.doc.length, "from B\n");
		await settle();
		rig.closeAll();
		expect(rig.named()).toEqual(BOTH);
		expect(rig.store.get(PATH)!.dormant).toEqual([]);
	});

	it("two panes on different notes with identical text share nothing", async () => {
		const rig = await makeRig();
		const a = await rig.open();
		const other = await rig.open({ path: "Other.md" });
		fold(a, "Clear the weeds");
		fold(other, "Clear the weeds");
		retype(a, "herb bed", "herb garden");
		await settle();
		expect(other.view.state.doc.toString()).toBe(NOTE);
		rig.closeAll();
		expect(rig.named()).toEqual(["plant the herb garden/clear the weeds"]);
		expect(rig.named("Other.md")).toEqual(["plant the herb bed/clear the weeds"]);
	});
});
