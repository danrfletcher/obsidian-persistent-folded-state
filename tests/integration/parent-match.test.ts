/**
 * The matcher's parent rule through every caller of `matchAnchors`: the settled pass, the open
 * pass, a dormant retry and an embed's re-match. The passes run the real plugin
 * (tests/interrupted-rig.ts).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorView } from "@codemirror/view";
import { practiceText, storedFolds } from "../../scripts/seed-parent-match-vault.mjs";
import { anchorKey, buildAnchors, parseAnchor, type Anchor } from "../../src/anchors";
import { planEmbedRematch } from "../../src/embed-rematch";
import { hashText } from "../../src/fold-store";
import { liveFoldedLineRanges } from "../../src/live-folds";
import type { FileFoldRecord, StoredAnchor } from "../../src/types";
import { makePluginRig, type PluginRig } from "../interrupted-rig";

const NOTE_PATH = "Note.md";
const fixture = (name: string): string => readFileSync(resolve(__dirname, "../fixtures", name), "utf8");
const BEFORE = fixture("parent-match-before.md");
const AFTER = fixture("parent-match-after.md");

const path = (anchor: Anchor): string => [...anchor.parentChain.map((p) => p.text), anchor.text].join(" / ");
const anchorAt = (text: string, at: string): Anchor => buildAnchors(text).find((b) => path(b.anchor) === at)!.anchor;

const FOLDED = [
	"plan / week 1 / call the plumber",
	"plan / week 1 / sort the bolts by size",
	"plan / week 1 / measure the long copper pipe twice",
	"days / tuesday checklist / check the post",
	"drills / scales / practice set 2 on scales",
];
/** Where those folds belong after the rewrite; Tuesday's is deleted, and set 3 takes set 2's
 * (the accepted limit). */
const PLACED = [
	"drills / scales / practice set 3 on scales",
	"plan / week 1 (done) / call the plumber",
	"plan / week 1 (done) / measure the long copper pipe twice again",
	"plan / week 1 (done) / sort the bolts by size",
];

const record = (text: string, folds: Anchor[], dormant: StoredAnchor[] = []): FileFoldRecord => ({
	contentHash: hashText(text),
	folds: folds as unknown as StoredAnchor[],
	dormant,
});
const weeksRecord = (): FileFoldRecord => record(BEFORE, FOLDED.map((at) => anchorAt(BEFORE, at)));

/** The paths of the blocks folded on screen. */
function onScreen(view: EditorView): string[] {
	const blocks = buildAnchors(view.state.doc.toString());
	return liveFoldedLineRanges(view.state)
		.map((range) => path(blocks.find((b) => b.range.startLine === range.startLine)!.anchor))
		.sort();
}

const storedPaths = (rig: PluginRig, key: "folds" | "dormant", note = NOTE_PATH): string[] =>
	(rig.plugin.store.get(note)?.[key] ?? []).map((raw) => path(parseAnchor(raw)!)).sort();

async function open(rig: PluginRig, text: string, note = NOTE_PATH): Promise<EditorView> {
	const view = rig.makePane(note, text);
	await rig.fileOpen(view);
	await vi.advanceTimersByTimeAsync(2_000);
	return view;
}

async function write(rig: PluginRig, view: EditorView, text: string): Promise<void> {
	await rig.outsideWrite(view, text);
	await vi.advanceTimersByTimeAsync(2_000);
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	document.body.replaceChildren();
	vi.useRealTimers();
});

describe("the Weeks note through every caller", () => {
	it.each(["settled", "open"])("the %s pass places the same folds", async (pass) => {
		const rig = await makePluginRig({ files: { [NOTE_PATH]: weeksRecord() }, held: false });
		let view: EditorView;
		if (pass === "settled") {
			view = await open(rig, BEFORE);
			await write(rig, view, AFTER);
		} else {
			view = await open(rig, AFTER);
		}
		expect(onScreen(view)).toEqual(PLACED);
		expect(storedPaths(rig, "folds")).toEqual(PLACED);
		expect(storedPaths(rig, "dormant")).toEqual(["days / tuesday checklist / check the post"]);
	});

	it("a whole-note embed's re-match places the folds on the same blocks", async () => {
		const candidates = buildAnchors(AFTER);
		const { matches } = await planEmbedRematch({
			stored: FOLDED.map((at) => anchorAt(BEFORE, at)),
			storedHash: hashText(BEFORE),
			sliceHash: hashText(AFTER),
			candidates,
			yieldToHost: () => undefined,
		});
		const placed = matches.flatMap((m) => (m.tier === "none" ? [] : [path(candidates[m.target].anchor)]));
		expect(placed.sort()).toEqual(PLACED);
		expect(matches[3].tier).toBe("none");
	});

	it("a dormant fold under Week 1 is found under Week 1 (done) on retry and becomes active", async () => {
		const asleep = { ...anchorAt(BEFORE, FOLDED[0]), dormantSince: Date.now() } as unknown as StoredAnchor;
		const rig = await makePluginRig({ files: { [NOTE_PATH]: record(BEFORE, [], [asleep]) }, held: false });
		const view = await open(rig, AFTER);
		expect(onScreen(view)).toEqual(["plan / week 1 (done) / call the plumber"]);
		expect(storedPaths(rig, "folds")).toEqual(["plan / week 1 (done) / call the plumber"]);
		expect(storedPaths(rig, "dormant")).toEqual([]);
	});
});

describe("GP8: the practice look-alike through the settled pass", () => {
	const PRACTICE = practiceText(false);
	const REWRITTEN = practiceText(true);

	async function rewritten(): Promise<{ rig: PluginRig; view: EditorView; writes: number }> {
		const rig = await makePluginRig({ files: { [NOTE_PATH]: record(PRACTICE, storedFolds() as Anchor[]) }, held: false });
		rig.plugin.matcherOptions!.workUnitsPerYield = 1_000_000;
		const view = await open(rig, PRACTICE);
		rig.sets.mockClear();
		await write(rig, view, REWRITTEN);
		return { rig, view, writes: rig.sets.mock.calls.length };
	}

	it("shows the found folds, keeps the misses dormant and writes the record once", async () => {
		const { rig, view, writes } = await rewritten();
		const { folds, dormant } = rig.plugin.store.get(NOTE_PATH)!;
		expect(folds.length).toBeGreaterThanOrEqual(868);
		expect(folds.length + dormant.length).toBe(992);
		const blocks = new Map(buildAnchors(REWRITTEN).map((block) => [anchorKey(block.anchor), block.range.startLine]));
		// By line: the editor's own mapping of the fold at the end of the change leaves a second
		// range on that line beside the re-applied one.
		const shown = new Set(liveFoldedLineRanges(view.state).map((range) => range.startLine));
		expect([...shown].sort((x, y) => x - y)).toEqual(folds.map((raw) => blocks.get(anchorKey(parseAnchor(raw)!))!).sort((x, y) => x - y));
		expect(writes).toBe(1);
	}, 60_000);

	it("keeps the misses just under 10 minutes and forgets them at the first pass after that", async () => {
		const { rig, view } = await rewritten();
		const dormant = () => rig.plugin.store.get(NOTE_PATH)!.dormant;
		const misses = dormant().length;
		expect(misses).toBeGreaterThan(0);
		const since = (dormant()[0] as unknown as { dormantSince: number }).dormantSince;

		// Each pass needs a change to the note; the clock is set so that the pass reads it.
		vi.setSystemTime(since + 600_000 - 10_000);
		await write(rig, view, `${REWRITTEN}one\n`);
		expect(dormant()).toHaveLength(misses);

		vi.setSystemTime(since + 600_000);
		await write(rig, view, `${REWRITTEN}two\n`);
		expect(dormant()).toHaveLength(0);
		expect(rig.plugin.store.get(NOTE_PATH)!.folds).toHaveLength(992 - misses);
	}, 60_000);
});
