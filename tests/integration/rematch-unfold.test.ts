/**
 * F7: a block the plugin re-matched after an outside edit can still be unfolded for good. The pass
 * stores the block's current name, so the unfold finds it and the next outside edit leaves it open.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { largeNote, render } from "../fixtures/large-note";
import { foldedTexts, makePluginRig, record, unfold, BIG } from "../interrupted-rig";

const NOTE = largeNote(47, 6, 2);
const BEFORE = render(NOTE);
const TASK = NOTE.tasks[1];
const OTHER_TASK = NOTE.tasks[4];
const RENAMED = `${TASK} renamed`;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	document.body.replaceChildren();
	vi.useRealTimers();
});

describe("F7: an unfold after an outside edit stays", () => {
	it.each([
		["a folded task renamed from outside", BEFORE.replace(TASK, RENAMED), RENAMED],
		["a heading inserted above from outside", BEFORE.replace("intro paragraph", "intro paragraph\n## inserted heading"), TASK],
	])("%s, unfolded, then rewritten again", async (_name, first, name) => {
		const rig = await makePluginRig({ files: { [BIG]: record(BEFORE, [TASK, OTHER_TASK]) }, held: false });
		const view = rig.makePane(BIG, BEFORE);
		await rig.outsideWrite(view, first);
		expect(foldedTexts(view)).toEqual([name, OTHER_TASK].sort());

		unfold(view, name);
		await rig.outsideWrite(view, `${first}rewritten again\n`);

		expect(foldedTexts(view)).toEqual([OTHER_TASK]);
		expect(rig.stored()).toEqual([OTHER_TASK]);
		expect(rig.dormant()).toEqual([]);
	});
});
