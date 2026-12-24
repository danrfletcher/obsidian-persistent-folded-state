/**
 * A match can take seconds in a big note. Both passes are held at a yield here while the user (or
 * another program) does something, then let go. The rig (tests/interrupted-rig.ts) runs the real
 * plugin.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { foldedRanges } from "@codemirror/language";
import { TFile } from "../mocks/obsidian";
import { addDormant } from "../../src/dormant";
import { hashText } from "../../src/fold-store";
import { largeNote, lightReword, render, without } from "../fixtures/large-note";
import {
	anchorsOf,
	BIG,
	fold,
	foldedTexts,
	lineOf,
	makePluginRig,
	OTHER,
	record,
	type,
	unfold,
	type PluginRig,
	type PluginRigOptions,
} from "../interrupted-rig";

const NOTE = largeNote(11, 12, 3);
const BEFORE = render(NOTE);
/** Every task reworded by one word and one line added on top, so the match is not the trivial one
 * and no fold is on its old line. */
const REWORDED = lightReword(NOTE, 5);
const AFTER = `added outside\n${render(REWORDED)}`;
const STORED = [1, 4, 7];

const old = (i: number): string => NOTE.tasks[i];
const now = (i: number): string => REWORDED.tasks[i];
const nowAll = (indexes: readonly number[]): string[] => indexes.map(now).sort();
const OTHER_TEXT = render(largeNote(23, 4, 1));

const bigRecord = () => record(BEFORE, STORED.map(old));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	document.body.replaceChildren();
	vi.useRealTimers();
});

type Pass = "open" | "settled";

/** A pass of the given kind over the outside edit, held at its first yield. */
async function held(pass: Pass, options: PluginRigOptions = {}): Promise<{ rig: PluginRig; view: EditorView }> {
	const rig = await makePluginRig({ files: { [BIG]: bigRecord() }, ...options });
	let view: EditorView;
	if (pass === "open") {
		view = rig.makePane(BIG, AFTER);
		await rig.fileOpen(view);
	} else {
		view = rig.makePane(BIG, BEFORE);
		await rig.outsideWrite(view, AFTER);
	}
	expect(rig.gate.waiting).toHaveLength(1); // the pass really is held
	expect(rig.sets).not.toHaveBeenCalled();
	expect(foldedTexts(view)).toEqual([]);
	return { rig, view };
}

const PASSES: Pass[] = ["open", "settled"];

describe("E14: the pass never finishes", () => {
	it.each(["the note is closed", "the app quits"])("%s mid-pass: the old record is saved, and the next open folds everything", async (how) => {
		const { rig, view } = await held("open");
		const before = structuredClone(rig.saved.data!.files[BIG]);
		if (how === "the note is closed") {
			view.destroy();
			view.dom.remove();
			await rig.gate.release();
		} else window.dispatchEvent(new Event("pagehide"));
		await vi.advanceTimersByTimeAsync(2_000);
		expect(rig.sets).not.toHaveBeenCalled();
		expect(rig.saved.data!.files[BIG]).toEqual(before);

		const next = await makePluginRig({ disk: rig.saved, held: false });
		const reopened = next.makePane(BIG, AFTER);
		await next.fileOpen(reopened);
		await next.gate.release();
		expect(foldedTexts(reopened)).toEqual(nowAll(STORED));
		expect(next.stored()).toEqual(nowAll(STORED));
	});
});

const ACTIONS: { name: string; run: (view: EditorView) => void; folded: number[] }[] = [
	{ name: "fold a new block", run: (v) => fold(v, now(2)), folded: [1, 2, 4, 7] },
	{ name: "unfold a stored one", run: (v) => unfold(v, now(4)), folded: [1, 7] },
	{
		name: "fold then unfold a stored one",
		run: (v) => {
			fold(v, now(4));
			unfold(v, now(4));
		},
		folded: [1, 7],
	},
	{
		name: "unfold then fold a stored one",
		run: (v) => {
			unfold(v, now(4));
			fold(v, now(4));
		},
		folded: [1, 4, 7],
	},
];

describe("E15: the user's last action wins", () => {
	const table = PASSES.flatMap((pass) => ACTIONS.flatMap((action) => (["no", "before", "after"] as const).map((typing) => ({ pass, typing, ...action }))));

	it.each(table)("$pass pass: $name, $typing typing", async ({ pass, typing, run, folded }) => {
		const { rig, view } = await held(pass);
		if (typing === "before") type(view, 1, "typed by hand\n");
		run(view);
		if (typing === "after") type(view, 1, "typed by hand\n");
		await rig.gate.release();

		expect(foldedTexts(view)).toEqual(nowAll(folded));
		expect(rig.stored()).toEqual(nowAll(folded));
		expect(rig.plugin.store.get(BIG)!.contentHash).toBe(hashText(view.state.doc.toString()));
		expect(rig.keysFit(view.state.doc.toString())).toBe(true);
	});

	it.each(PASSES)("%s pass: a block the outside edit renamed, unfolded mid-pass, stays open and leaves the record", async (pass) => {
		const { rig, view } = await held(pass);
		expect(now(4)).not.toBe(old(4));
		unfold(view, now(4));
		expect(rig.stored()).toContain(old(4)); // the recorder could not find it under its new name
		await rig.gate.release();

		expect(foldedTexts(view)).toEqual(nowAll([1, 7]));
		expect(rig.stored()).toEqual(nowAll([1, 7]));
		expect(rig.dormant()).toEqual([]);
	});

	it("after an open pass, every guard check leaves a block folded during the pass folded and stored", async () => {
		const delays = [10, 20, 30, 40, 50];
		const { rig, view } = await held("open", { guardDelaysMs: delays });
		fold(view, now(2));
		rig.gate.held = false;
		await rig.gate.step();
		for (const delay of [0, ...delays]) {
			await vi.advanceTimersByTimeAsync(delay);
			expect(foldedTexts(view)).toEqual(nowAll([1, 2, 4, 7]));
			expect(rig.stored()).toEqual(nowAll([1, 2, 4, 7]));
		}
	});
});

describe("E16: the pane moves on during the open pass", () => {
	it("a line typed above the folds leaves every fold on its own block, and the guard moves nothing", async () => {
		const { rig, view } = await held("open");
		type(view, 1, "typed above\n");
		rig.gate.held = false;
		await rig.gate.step();
		expect(foldedTexts(view)).toEqual(nowAll(STORED));
		const dispatch = vi.spyOn(view, "dispatch");
		await vi.advanceTimersByTimeAsync(2_000);
		expect(dispatch).not.toHaveBeenCalled();
		expect(rig.stored()).toEqual(nowAll(STORED));
		expect(rig.plugin.store.get(BIG)!.contentHash).toBe(hashText(view.state.doc.toString()));
	});

	// The guard's `waiting` line says one of its checks skipped a pane whose text had moved on
	// since the pass finished. No pass is left unfinished by it, so no other line follows.
	it.each([
		{ when: "during the pass", log: ["open rematched"] },
		{ when: "after the pass, before the guard's last check", log: ["open rematched", "native-guard waiting"] },
	])("typing $when: the pass completes and the log reads $log", async ({ when, log }) => {
		const { rig, view } = await held("open", { guardDelaysMs: [10, 500] });
		if (when === "during the pass") type(view, 1, "typed above\n");
		rig.gate.held = false;
		await rig.gate.step();
		await vi.advanceTimersByTimeAsync(100);
		if (when !== "during the pass") type(view, 1, "typed above\n");
		await vi.advanceTimersByTimeAsync(20_000);

		expect(await rig.logged()).toEqual(log);
		expect(foldedTexts(view)).toEqual(nowAll(STORED));
		expect(rig.stored()).toEqual(nowAll(STORED));
	});

	it("a switch to another note: no fold reaches it, and the old pass writes neither record", async () => {
		const other = record(OTHER_TEXT, [largeNote(23, 4, 1).tasks[1]]);
		const { rig, view } = await held("open", { files: { [BIG]: bigRecord(), [OTHER]: other } });
		rig.switchTo(view, OTHER, OTHER_TEXT);
		await rig.gate.release();

		expect(foldedTexts(view)).toEqual([]);
		expect(rig.sets).not.toHaveBeenCalled();
		expect(rig.plugin.store.get(BIG)).toEqual(bigRecord());
		expect(rig.plugin.store.get(OTHER)).toEqual(other);
		expect(await rig.logged()).toEqual([]);
	});

	it("a second outside edit: the old pass writes nothing and the next one folds exactly the right blocks", async () => {
		const { rig, view } = await held("open");
		const second = `two\nmore\n${AFTER}`;
		await rig.outsideWrite(view, second);
		await rig.gate.release();

		expect(foldedTexts(view)).toEqual(nowAll(STORED));
		expect(rig.sets).toHaveBeenCalledTimes(1);
		expect(rig.stored()).toEqual(nowAll(STORED));
		expect(rig.plugin.store.get(BIG)!.contentHash).toBe(hashText(second));
		expect(await rig.logged()).toEqual(["settled rematched"]);
	});
});

describe("E17: unload mid-pass", () => {
	it.each(PASSES)("%s pass: afterwards the old instance writes, saves, folds and logs nothing", async (pass) => {
		const { rig, view } = await held(pass);
		rig.plugin.unload();
		await vi.advanceTimersByTimeAsync(1_000);
		const saves = rig.saved.saves;
		const dispatch = vi.spyOn(view, "dispatch");
		const lines = rig.vault.adapter.files.get(".obsidian/plugins/persistent-folded-state/diagnostic-log.jsonl") ?? "";
		await rig.gate.release();

		expect(rig.sets).not.toHaveBeenCalled();
		expect(rig.saved.saves).toBe(saves);
		expect(dispatch).not.toHaveBeenCalled();
		expect(rig.vault.adapter.files.get(".obsidian/plugins/persistent-folded-state/diagnostic-log.jsonl") ?? "").toBe(lines);
	});
});

describe("E27: folds made last to first survive an outside edit", () => {
	it.each(PASSES)("%s pass", async (pass) => {
		const reversed = record(BEFORE, [7, 4, 1].map(old));
		const { rig, view } = await held(pass, { files: { [BIG]: reversed } });
		await rig.gate.release();
		expect(foldedTexts(view)).toEqual(nowAll(STORED));
	});

	it("folds the user made bottom up", async () => {
		const rig = await makePluginRig({ held: false });
		const view = rig.makePane(BIG, BEFORE);
		for (const i of [7, 4, 1]) fold(view, old(i));
		expect(rig.plugin.store.get(BIG)!.folds).toHaveLength(3);
		await rig.outsideWrite(view, AFTER);
		await rig.gate.release();
		expect(foldedTexts(view)).toEqual(nowAll(STORED));
	});
});

describe("a settled pass with nothing to match leaves no actions behind", () => {
	const nothingStored = (rig: PluginRig): void => rig.plugin.store.set(BIG, { contentHash: hashText(BEFORE), folds: [], dormant: [] });
	const noRecord = (rig: PluginRig): void => {
		rig.plugin.store.forgetNote(BIG);
	};

	it.each([
		{ name: "an empty record", arrange: nothingStored },
		{ name: "no record (a baseline)", arrange: noRecord },
	])("$name: a later pass does not replay them over another pane's fold", async ({ arrange }) => {
		const rig = await makePluginRig({ held: false });
		const a = rig.makePane(BIG, BEFORE);
		const b = rig.makePane(BIG, BEFORE);
		arrange(rig);
		const write = async (text: string): Promise<void> => {
			await rig.outsideWrite(a, text);
			rig.deliver(b, text);
			await vi.advanceTimersByTimeAsync(1_000);
		};
		await write(`${BEFORE}first\n`);
		fold(a, old(2));
		unfold(a, old(2));
		fold(b, old(2));
		expect(rig.stored()).toEqual([old(2)]);
		await vi.advanceTimersByTimeAsync(60_000);

		await write(`${BEFORE}first\nsecond\n`);
		expect(rig.stored()).toEqual([old(2)]);
		expect(foldedTexts(b)).toEqual([old(2)]);
	});

	it("a pane given a new state before the pass starts: a later pass does not replay them either", async () => {
		const rig = await makePluginRig({ held: false, files: { [BIG]: record(BEFORE, []) } });
		const a = rig.makePane(BIG, BEFORE);
		const b = rig.makePane(BIG, BEFORE);
		const first = `${BEFORE}first\n`;
		rig.vault.setContent(BIG, first);
		rig.deliver(a, first);
		rig.deliver(b, first);
		fold(a, old(2));
		unfold(a, old(2));
		rig.switchTo(a, BIG, first); // inside the settle window
		rig.switchTo(b, BIG, first);
		await vi.advanceTimersByTimeAsync(1_000);
		fold(b, old(2));

		const second = `${first}second\n`;
		await rig.outsideWrite(a, second);
		expect(rig.stored()).toEqual([old(2)]);
	});
});

describe("edge and failure cases", () => {
	it("A to B and back to A mid-pass: the first pass stays out of date, only the new one writes", async () => {
		const { rig, view } = await held("open");
		rig.switchTo(view, OTHER, OTHER_TEXT);
		rig.switchTo(view, BIG, AFTER);
		await rig.fileOpen(view);
		await rig.gate.release();

		expect(rig.sets).toHaveBeenCalledTimes(1);
		expect(foldedTexts(view)).toEqual(nowAll(STORED));
		expect(await rig.logged()).toEqual(["open rematched"]);
	});

	it("an out-of-date pass yields at most once more", async () => {
		const { rig, view } = await held("open");
		rig.switchTo(view, OTHER, OTHER_TEXT);
		const yields = rig.gate.yields;
		await rig.gate.step();
		expect(rig.gate.yields).toBe(yields);
		expect(rig.gate.waiting).toEqual([]);
	});

	it("the pass queued behind an out-of-date one then runs", async () => {
		const { rig, view } = await held("settled");
		await rig.outsideWrite(view, `${AFTER}appended\n`);
		expect(rig.gate.waiting).toHaveLength(1); // the second pass is queued, not started
		const yields = rig.gate.yields;
		await rig.gate.step(); // the first stops at once
		expect(rig.gate.yields).toBe(yields + 1); // this yield is the second pass's first
		await rig.gate.release();
		expect(rig.sets).toHaveBeenCalledTimes(1);
		expect(foldedTexts(view)).toEqual(nowAll(STORED));
	});

	it.each(PASSES)("%s pass: a fold made before a second outside edit is kept by the next pass", async (pass) => {
		const { rig, view } = await held(pass);
		fold(view, now(2));
		await rig.outsideWrite(view, `${view.state.doc.toString()}appended\n`);
		await rig.gate.release();
		expect(foldedTexts(view)).toEqual(nowAll([1, 2, 4, 7]));
		expect(rig.stored()).toEqual(nowAll([1, 2, 4, 7]));
	});

	it.each(PASSES)("%s pass: an unfold made before a second outside edit elsewhere is kept by the next pass", async (pass) => {
		const { rig, view } = await held(pass);
		unfold(view, now(4));
		await rig.outsideWrite(view, `${view.state.doc.toString()}appended\n`);
		await rig.gate.release();
		expect(foldedTexts(view)).toEqual(nowAll([1, 7]));
		expect(rig.stored()).toEqual(nowAll([1, 7]));
	});

	it("setState with the same text does not stop the pass", async () => {
		const { rig, view } = await held("open");
		rig.switchTo(view, BIG, AFTER);
		await rig.gate.release();
		expect(rig.sets).toHaveBeenCalledTimes(1);
		expect(foldedTexts(view)).toEqual(nowAll(STORED));
		expect(await rig.logged()).toEqual(["open rematched"]);
	});

	it.each(PASSES)("%s pass: setState with different text counts as a newer outside change", async (pass) => {
		const { rig, view } = await held(pass);
		const second = `one more\n${AFTER}`;
		rig.switchTo(view, BIG, second);
		await vi.advanceTimersByTimeAsync(1_000);
		await rig.gate.release();
		expect(rig.sets).toHaveBeenCalledTimes(1);
		expect(rig.plugin.store.get(BIG)!.contentHash).toBe(hashText(second));
		expect(foldedTexts(view)).toEqual(nowAll(STORED));
		expect(await rig.logged()).toEqual(["settled rematched"]);
	});

	it("a second pane copies the typing: the pass finishes and nothing is matched twice", async () => {
		const { rig, view } = await held("open");
		const second = rig.makePane(BIG, AFTER);
		type(view, 1, "typed\n");
		rig.deliver(second, view.state.doc.toString());
		await vi.advanceTimersByTimeAsync(1_000);
		await rig.gate.release();
		expect(rig.sets).toHaveBeenCalledTimes(1);
		expect(foldedTexts(view)).toEqual(nowAll(STORED));
		expect(await rig.logged()).toEqual(["open rematched"]);
	});

	it("a fold made in the second pane mid-pass is kept", async () => {
		const { rig, view } = await held("open");
		const second = rig.makePane(BIG, AFTER);
		fold(second, now(2));
		await rig.gate.release();
		expect(rig.stored()).toEqual(nowAll([1, 2, 4, 7]));
	});

	it.each(PASSES)("%s pass: a matched block's lines deleted mid-pass fold no neighbour", async (pass) => {
		const { rig, view } = await held(pass);
		const line = lineOf(view, now(4));
		view.dispatch({
			changes: { from: view.state.doc.line(line).from, to: view.state.doc.line(line + 2).from },
			annotations: Transaction.userEvent.of("delete.selection"),
		});
		await rig.gate.release();
		expect(foldedTexts(view)).toEqual(nowAll([1, 7]));
		// As after any deletion, the entry stays until a later pass finds its block gone.
		expect(rig.stored()).toEqual(nowAll(STORED));
	});

	it.each(PASSES)("%s pass: Forget mid-pass, then one new fold: only that fold is stored", async (pass) => {
		const { rig, view } = await held(pass);
		rig.plugin.store.forgetNote(BIG);
		fold(view, now(2));
		await rig.gate.release();
		expect(rig.stored()).toEqual([now(2)]);
		expect(foldedTexts(view)).toEqual([now(2)]);
		// The recorder's own line for the fold aside, only the open pass says anything.
		expect((await rig.logged()).filter((line) => !line.startsWith("recorded"))).toEqual(pass === "open" ? ["open applied"] : []);
	});

	it.each(PASSES)("%s pass: a rename mid-pass makes no record under the old path", async (pass) => {
		const { rig } = await held(pass);
		rig.vault.trigger("rename", new TFile("Renamed.md"), BIG);
		await rig.gate.release();
		expect(rig.plugin.store.get(BIG)).toBeUndefined();
		expect(rig.sets).not.toHaveBeenCalled();
	});

	it.each(["unfolded", "folded"])("a dormant entry that matches a block %s mid-pass", async (action) => {
		const dormant = addDormant([], anchorsOf(BEFORE, [old(9)]), Date.now());
		const { rig, view } = await held("open", { files: { [BIG]: record(BEFORE, STORED.map(old), dormant) } });
		if (action === "unfolded") unfold(view, now(9));
		else fold(view, now(9));
		await rig.gate.release();

		const expected = action === "folded" ? [1, 4, 7, 9] : STORED;
		expect(foldedTexts(view)).toEqual(nowAll(expected));
		expect(rig.stored()).toEqual(nowAll(expected));
		expect(rig.dormant()).toEqual([]);
	});

	it.each(PASSES)("%s pass: the cursor moved into a matched block keeps it open", async (pass) => {
		const { rig, view } = await held(pass);
		view.dispatch({ selection: { anchor: view.state.doc.line(lineOf(view, now(4)) + 1).to } });
		await rig.gate.release();
		expect(foldedTexts(view)).toEqual(nowAll([1, 7]));
		expect(rig.stored()).toEqual(nowAll(STORED));
		expect(foldedRanges(view.state).size).toBe(2);
	});

	it.each(PASSES)("%s pass: a finished pass makes one store.set and one rematched line", async (pass) => {
		const { rig } = await held(pass);
		await rig.gate.release();
		expect(rig.sets).toHaveBeenCalledTimes(1);
		expect(await rig.logged()).toEqual([`${pass} rematched`]);
	});

	it("a note whose folded tasks were removed from outside keeps the others", async () => {
		const gone = `added outside\n${render(without(REWORDED, [4]))}`;
		const rig = await makePluginRig({ files: { [BIG]: bigRecord() }, held: false });
		const view = rig.makePane(BIG, gone);
		await rig.fileOpen(view);
		await rig.gate.release();
		expect(foldedTexts(view)).toEqual(nowAll([1, 7]));
		expect(rig.dormant()).toEqual([old(4)]);
	});
});
