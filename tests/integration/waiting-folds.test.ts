/** E8: a fold waiting for the cursor to leave is held by its place, not by its old key. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	cursorTo,
	fold,
	foldedLines,
	lineOf,
	makeRig,
	NOTE,
	PATH,
	retype,
	type,
	unfold,
	type Pane,
	type Rig,
} from "../two-pane-rig";

let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	vi.useFakeTimers();
	errors = vi.spyOn(console, "error");
});

afterEach(() => {
	expect(errors).not.toHaveBeenCalled();
	vi.useRealTimers();
	vi.restoreAllMocks();
	document.body.replaceChildren();
});

const settle = () => vi.advanceTimersByTimeAsync(1_000);
const BLOCK = "Clear";
const CHILD_KEY = "plant the herb bed/clear the weeds";
const ELSEWHERE = NOTE.replace("colour chart", "colour chart twice");
const RENAMED = NOTE.replace("Clear the weeds", "Clear the tall weeds");
const PARENT_RENAMED = NOTE.replace("herb bed", "new herb bed");

/** Stores a fold of "Clear the weeds", then opens a pane with the cursor on that line, open. */
async function waitingPane(): Promise<{ rig: Rig; pane: Pane }> {
	const rig = await makeRig();
	const first = await rig.open();
	fold(first, BLOCK);
	rig.close(first);
	const pane = await rig.open({ cursor: NOTE.indexOf("the weeds") });
	return { rig, pane };
}

async function leave(pane: Pane): Promise<void> {
	cursorTo(pane, "garden shed");
	await settle();
}

describe("waiting folds", () => {
	it.each([
		["the block", RENAMED],
		["the block's parent", PARENT_RENAMED],
	])("E8: an outside edit renames %s: open while the cursor is inside, folded once it leaves", async (_name, text) => {
		const { rig, pane } = await waitingPane();
		rig.write(text);
		await settle();
		expect(foldedLines(pane)).toEqual([]);
		await leave(pane);
		expect(foldedLines(pane)).toEqual([2]);
		expect(pane.applied).toEqual([2]);
	});

	it("E8: folded and unfolded while waiting, it stays open after the cursor leaves and after a reopen", async () => {
		const { rig, pane } = await waitingPane();
		rig.write(RENAMED);
		await settle();
		fold(pane, BLOCK);
		unfold(pane, BLOCK);
		await leave(pane);
		expect(foldedLines(pane)).toEqual([]);
		expect(foldedLines(await rig.reopen())).toEqual([]);
	});

	const actions: [string, ((pane: Pane) => void) | null][] = [
		["only leave", null],
		["type in the block", (pane) => retype(pane, "long roots", "long white roots")],
		["rename it", (pane) => retype(pane, "weeds", "nettles")],
		["rename its parent", (pane) => retype(pane, "Plant", "Sow")],
		["split it", (pane) => retype(pane, " the ", " a few\n    - [ ] of the ")],
		["type a line above it", (pane) => type(pane, pane.view.state.doc.line(2).from, pane.view.state.doc.line(2).from, "    - [ ] Fetch a fork\n")],
	];
	const table = actions.flatMap(([name, act]) => [
		[name, "elsewhere", ELSEWHERE, act] as const,
		[name, "renaming the block", RENAMED, act] as const,
	]);

	it.each(table)("E8: %s, after an outside edit %s: the right block folds, once", async (name, _where, text, act) => {
		const { rig, pane } = await waitingPane();
		rig.write(text);
		await settle();
		act?.(pane);
		const another = act !== null && name !== "type in the block";
		if (another) fold(pane, "Sand the old");
		await settle();
		expect(pane.applied).toEqual([]);
		await leave(pane);
		// The block that still holds the child.
		const right = lineOf(pane, "long") - 1;
		expect(pane.applied).toEqual([right]);
		expect(foldedLines(pane)).toEqual(another ? [right, lineOf(pane, "Sand the old")] : [right]);
		await leave(pane);
		expect(pane.applied).toEqual([right]);
		expect(rig.store.get(PATH)!.folds).toHaveLength(another ? 2 : 1);
	});
});

describe("waiting folds: edge and failure cases", () => {
	async function twoPanes() {
		const { rig, pane: a } = await waitingPane();
		const b = await rig.open();
		rig.write(ELSEWHERE);
		await settle();
		return { rig, a, b };
	}

	it("A waits and B unfolds the block: A leaves it open", async () => {
		const { rig, a, b } = await twoPanes();
		unfold(b, BLOCK);
		await leave(a);
		expect(foldedLines(a)).toEqual([]);
		expect(rig.named()).toEqual([]);
	});

	it("A waits and B renames the parent: A folds the block", async () => {
		const { rig, a, b } = await twoPanes();
		retype(b, "herb bed", "herb garden");
		await settle();
		await leave(a);
		expect(foldedLines(a)).toEqual([2]);
		expect(rig.named()).toEqual(["plant the herb garden/clear the weeds"]);
	});

	it("a copy arrives with B's cursor inside a stored block open there: it waits, then folds", async () => {
		const rig = await makeRig();
		const a = await rig.open();
		fold(a, BLOCK);
		const b = await rig.open({ cursor: NOTE.indexOf("the weeds") });
		type(a, a.view.state.doc.length, a.view.state.doc.length, "- [ ] Oil the gate\n");
		await settle();
		expect(foldedLines(b)).toEqual([]);
		await leave(b);
		expect(foldedLines(b)).toEqual([2]);
		expect(b.settled).toEqual([]);
	});

	it("the waiting block is deleted: nothing folds", async () => {
		const { rig, pane } = await waitingPane();
		rig.write(ELSEWHERE);
		await settle();
		const doc = pane.view.state.doc;
		type(pane, doc.line(2).from, doc.line(4).from, "");
		await leave(pane);
		expect(foldedLines(pane)).toEqual([]);
	});

	it("the pane moves to another note: nothing from the old list folds", async () => {
		const { rig, pane } = await waitingPane();
		rig.write(ELSEWHERE);
		await settle();
		pane.info.file = { path: "Other.md", extension: "md" };
		pane.view.dispatch({ changes: { from: 0, to: pane.view.state.doc.length, insert: NOTE.replace("herb", "rose") }, userEvent: "set" });
		await settle();
		await leave(pane);
		expect(foldedLines(pane)).toEqual([]);
	});

	it("a second outside edit while waiting replaces the list, and the block folds once", async () => {
		const { rig, pane } = await waitingPane();
		rig.write(RENAMED);
		await settle();
		rig.write(RENAMED.replace("herb bed", "new herb bed"));
		await settle();
		await leave(pane);
		expect(pane.applied).toEqual([2]);
		expect(foldedLines(pane)).toEqual([2]);
	});
});
