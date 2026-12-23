/**
 * E29 end to end through the embed restorer: every stored fold of every embed is looked for, a
 * pass a newer render has replaced stops at its next yield, and one host's embeds match one at a
 * time. A real `EmbedFoldRestorer` over the PR-4 `World` (mock Obsidian app, real `FoldStore`,
 * real recorder, jsdom hosts shaped like the probe's recorded DOM), real timers.
 *
 * Every stored fold is re-worded in the source unless a test says otherwise, so each is placed by
 * the positional tier (one comparison each) and none by the free exact tier. Where a test needs
 * the match to yield, the headings are about 200 characters long, so the matcher's own pacing
 * yields about every 100 comparisons.
 *
 * Every note a test writes is read back after it: restoring never changes a note.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { buildAnchors } from "../../src/anchors";
import type { EmbedFoldRestorer } from "../../src/embed-fold-restorer";
import { sliceEmbed } from "../../src/embed-slice";
import * as similarityModule from "../../src/similarity";
import type { EmbedFoldRecord, StoredAnchor } from "../../src/types";
import { arrowFor, ownArrows, World } from "../fixtures/embed-recording-world";
import type { RenderedHost } from "../fixtures/embed-recording-world";
import { attachRestorer, foldedRows, isFolded } from "../fixtures/embed-restore-world";

const HOST = "Large Host.md";
const FILLER = " harbour lantern meadow".repeat(8);

/** `count` headings, each with a body line, worded with `suffix`; `long` pads each heading to
 * about 200 characters. */
function headingNote(count: number, suffix: string, long = false): string {
	const lines: string[] = [];
	for (let i = 1; i <= count; i++) lines.push(`## Heading ${i}${long ? FILLER : ""} ${suffix}`, `body for ${i}`);
	return lines.join("\n");
}

/** What Dan's earlier folds left in the store for a whole-note embed of `target` (host `HOST`). */
function storedRecord(target: string, beforeText: string, host = HOST): EmbedFoldRecord {
	return {
		host,
		target,
		subpath: "",
		occurrence: 0,
		contentHash: sliceEmbed(beforeText, "")?.hash ?? "",
		folds: buildAnchors(beforeText)
			.filter((block) => block.anchor.kind === "heading") // the headings Dan folded, not their body lines
			.map((block) => block.anchor as unknown as StoredAnchor),
		dormant: [],
	};
}

const hashOf = (text: string): string | undefined => sliceEmbed(text, "")?.hash;
const headingNumber = (row: string): number => Number(/^Heading (\d+) /.exec(row)?.[1] ?? Number.NaN);
const upTo = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);

interface Rig {
	w: World;
	restorer: EmbedFoldRestorer;
	/** Every note written, with its latest text. */
	notes: Map<string, string>;
}
const rigs: Rig[] = [];
const views: EditorView[] = [];

function rig(overrides: Parameters<typeof attachRestorer>[1] = {}): Rig {
	const w = new World();
	const notes = new Map<string, string>();
	const addNote = w.addNote.bind(w);
	w.addNote = (path, text) => {
		notes.set(path, text);
		addNote(path, text);
	};
	const restorer = attachRestorer(w, { verifyDelayMs: 60_000, ...overrides }); // no re-check inside a test
	const made = { w, restorer, notes };
	rigs.push(made);
	return made;
}

afterEach(async () => {
	for (const { w, restorer, notes } of rigs.splice(0)) {
		restorer.dispose();
		w.recorder.dispose();
		for (const [path, text] of notes) {
			const file = w.app.vault.getFileByPath(path);
			expect(file === null ? null : await w.app.vault.cachedRead(file), path).toBe(text);
		}
	}
	for (const view of views.splice(0)) view.destroy();
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Real time until every render window has fired and no pass is running. */
async function untilQuiet(r: Rig): Promise<void> {
	await sleep(200); // past the 150 ms render window
	const deadline = Date.now() + 40_000;
	while (Date.now() < deadline) {
		await r.restorer.whenIdle();
		if (r.restorer.pendingRenders === 0) break;
		await sleep(25);
	}
	await r.restorer.whenIdle();
	await r.w.settle();
}

/** A yield hook that runs `onYield` with the number of the yield, then turns the event loop. */
function yieldHook(onYield: (n: number) => unknown): { matcherOptions: { yieldForWork: () => Promise<void> }; count: () => number } {
	let n = 0;
	return {
		matcherOptions: {
			yieldForWork: async () => {
				await onYield(++n);
				await sleep(0);
			},
		},
		count: () => n,
	};
}

/** One whole-note embed of `Large.md`, which reads `after`; the record was made for `before`. */
function openLarge(r: Rig, before: string, after: string, record = storedRecord("Large.md", before)): RenderedHost {
	r.w.addNote("Large.md", after);
	r.w.store.setEmbed(record);
	return r.w.addHost(HOST, "live-preview", "![[Large]]\n");
}

/** `count` whole-note embeds in one host, `Big <i>.md`, each with its own wording. */
function openMany(r: Rig, count: number, folds: number, long = false): RenderedHost {
	const lines: string[] = [];
	for (let i = 0; i < count; i++) {
		r.w.addNote(`Big ${i}.md`, headingNote(folds, `renamed big${i}`, long));
		r.w.store.setEmbed(storedRecord(`Big ${i}.md`, headingNote(folds, `original big${i}`, long)));
		lines.push(`![[Big ${i}]]`, "");
	}
	return r.w.addHost(HOST, "live-preview", lines.join("\n"));
}

const recordOf = (r: Rig, target: string): EmbedFoldRecord => {
	const record = r.w.store.embedRecords().find((rec) => rec.target === target && rec.host === HOST);
	if (record === undefined) throw new Error(`no record for ${target}`);
	return record;
};

/** The note indexes named by the candidate side of the `similarity()` calls made. */
const comparedNotes = (calls: readonly unknown[][]): Set<string> => new Set(calls.map((call) => /big\d+/.exec(String(call[1]))?.[0] ?? ""));

describe("E29: every stored fold of every embed is placed", () => {
	it("51 embeds with 100 reworded headings each: 5,100 comparisons, every embed folded, every record refreshed", async () => {
		const r = rig();
		const similarity = vi.spyOn(similarityModule, "similarity");
		const host = openMany(r, 51, 100);
		await untilQuiet(r);

		expect(similarity).toHaveBeenCalledTimes(5100);
		expect(host.embeds).toHaveLength(51);
		for (const embed of host.embeds) expect(foldedRows(embed)).toHaveLength(100);
		for (let i = 0; i < 51; i++) expect(recordOf(r, `Big ${i}.md`).contentHash).toBe(hashOf(headingNote(100, `renamed big${i}`)));
	}, 60_000);

	it("600 reworded headings in one embed: 600 folded rows and a record with the new wording", async () => {
		const r = rig();
		const before = headingNote(600, "original");
		const host = openLarge(r, before, headingNote(600, "renamed"));
		await untilQuiet(r);

		expect(foldedRows(host.embeds[0]).map(headingNumber)).toEqual(upTo(600));
		const record = recordOf(r, "Large.md");
		expect(record.folds.map((f) => f.text)).toEqual(upTo(600).map((i) => `heading ${i} renamed`));
		expect(record.dormant).toEqual([]);
		expect(record.contentHash).toBe(hashOf(headingNote(600, "renamed")));
		expect(Object.keys(record).sort()).toEqual(Object.keys(storedRecord("Large.md", before)).sort());
	}, 60_000);

	it("the same slice with 600 stored folds: all applied, no comparison and no store write", async () => {
		const r = rig();
		const text = headingNote(600, "original");
		const similarity = vi.spyOn(similarityModule, "similarity");
		r.w.addNote("Large.md", text);
		r.w.store.setEmbed(storedRecord("Large.md", text));
		const write = vi.spyOn(r.w.store, "setEmbed");
		const host = r.w.addHost(HOST, "live-preview", "![[Large]]\n");
		await untilQuiet(r);

		expect(foldedRows(host.embeds[0])).toHaveLength(600);
		expect(similarity).not.toHaveBeenCalled();
		expect(write).not.toHaveBeenCalled();
	}, 60_000);

	it("one of 600 headings deleted from the source: 599 are placed, exactly that one goes dormant", async () => {
		const r = rig();
		const before = headingNote(600, "original");
		const after = before.replace("## Heading 300 original\nbody for 300\n", "");
		const host = openLarge(r, before, after);
		await untilQuiet(r);

		expect(foldedRows(host.embeds[0]).map(headingNumber)).toEqual(upTo(600).filter((i) => i !== 300));
		const record = recordOf(r, "Large.md");
		expect(record.folds).toHaveLength(599);
		expect(record.dormant.map((d) => (d as unknown as { text: string }).text)).toEqual(["heading 300 original"]);
		expect(record.contentHash).toBe(hashOf(after));
	}, 60_000);

	it("a fold on screen that is not stored is unfolded in the pass that applies the stored ones", async () => {
		const r = rig();
		const before = headingNote(600, "original");
		const record = storedRecord("Large.md", before);
		const host = openLarge(r, before, headingNote(600, "renamed"), { ...record, folds: record.folds.slice(0, 599) });
		const stray = arrowFor(host.embeds[0], "Heading 600 ");
		r.w.renderToggle(stray, true);
		await untilQuiet(r);

		expect(isFolded(stray)).toBe(false);
		expect(foldedRows(host.embeds[0]).map(headingNumber)).toEqual(upTo(599));
	}, 60_000);
});

describe("E29: a newer render replaces the pass that is matching", () => {
	const before = headingNote(600, "original", true);
	const first = headingNote(600, "renamed", true);
	const second = headingNote(600, "revised", true);

	/** Opens the large embed and, at the first yield, rewrites its source and re-renders it. */
	async function rewriteMidMatch(): Promise<{ r: Rig; host: RenderedHost; callsAfter: () => unknown[][]; writes: EmbedFoldRecord[]; hashAtClick: Set<string | undefined> }> {
		const similarity = vi.spyOn(similarityModule, "similarity");
		let madeBefore = -1;
		const writes: EmbedFoldRecord[] = [];
		const hashAtClick = new Set<string | undefined>();
		const hook = yieldHook(async (n) => {
			if (n !== 1) return;
			r.w.addNote("Large.md", second);
			r.w.rerender(host.embeds[0], host.path);
			await sleep(400); // the new render's window fires: the running pass is now stale
			madeBefore = similarity.mock.calls.length;
		});
		const r = rig({ matcherOptions: hook.matcherOptions });
		const host = openLarge(r, before, first);
		const setEmbed = r.w.store.setEmbed.bind(r.w.store);
		vi.spyOn(r.w.store, "setEmbed").mockImplementation((record) => {
			writes.push(record);
			return setEmbed(record);
		});
		host.embeds[0].addEventListener("click", () => hashAtClick.add(recordOf(r, "Large.md").contentHash), true);
		await untilQuiet(r);
		expect(madeBefore).toBeGreaterThan(0);
		return { r, host, callsAfter: () => similarity.mock.calls.slice(madeBefore), writes, hashAtClick };
	}

	it("after the yield at which it became stale, the old pass compares, writes and clicks nothing", async () => {
		const { callsAfter, writes, hashAtClick } = await rewriteMidMatch();

		expect(callsAfter()).toHaveLength(600); // the new pass's own, all against the new text
		expect(callsAfter().filter((call) => !String(call[1]).endsWith("revised"))).toEqual([]);
		expect(writes).toHaveLength(1);
		expect([...hashAtClick]).toEqual([hashOf(second)]);
	}, 60_000);

	it("rewritten twice, the second time mid-match: the folds and hash describe the second text", async () => {
		const { r, host, writes } = await rewriteMidMatch();

		expect(writes).toHaveLength(1);
		const record = recordOf(r, "Large.md");
		expect(record.contentHash).toBe(hashOf(second));
		expect(record.folds.every((f) => String(f.text).endsWith("revised"))).toBe(true);
		expect(record.folds).toHaveLength(600);
		expect(foldedRows(host.embeds[0])).toHaveLength(600);
	}, 60_000);
});

describe("E29: one host's embeds match one at a time, and a stopped pass lets the next one go", () => {
	it("an embed removed while queued behind another never starts matching; those behind it are placed", async () => {
		const similarity = vi.spyOn(similarityModule, "similarity");
		const hook = yieldHook(async (n) => {
			if (n !== 1) return;
			await sleep(50); // the other two passes reach the queue
			host.embeds[1].remove();
		});
		const r = rig({ matcherOptions: hook.matcherOptions });
		const host = openMany(r, 3, 150, true);
		const stored = JSON.stringify(recordOf(r, "Big 1.md"));
		await untilQuiet(r);

		expect(comparedNotes(similarity.mock.calls)).toEqual(new Set(["big0", "big2"]));
		expect(JSON.stringify(recordOf(r, "Big 1.md"))).toBe(stored);
		expect(foldedRows(host.embeds[0])).toHaveLength(150);
		expect(foldedRows(host.embeds[1])).toHaveLength(0);
		expect(foldedRows(host.embeds[2])).toHaveLength(150);
	}, 60_000);

	it("a stopped pass and a pass that throws both release the queue; only the one that throws is reported", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const boom = new Error("boom");
		const hook = yieldHook(async (n) => {
			if (n === 1) {
				await sleep(50);
				host.embeds[0].remove(); // the first pass stops
			}
			if (n === 2) throw boom; // the second throws
		});
		const r = rig({ matcherOptions: hook.matcherOptions });
		const host = openMany(r, 3, 150, true);
		await untilQuiet(r);

		expect(foldedRows(host.embeds[0])).toHaveLength(0);
		expect(foldedRows(host.embeds[1])).toHaveLength(0);
		expect(foldedRows(host.embeds[2])).toHaveLength(150);
		expect(errors.mock.calls).toEqual([["persistent-folded-state: embed restore failed", boom]]);
	}, 60_000);

	it("dispose() mid-match: nothing is written or clicked, and whenIdle() resolves", async () => {
		const errors = vi.spyOn(console, "error");
		let clicks = 0;
		let atDispose = -1;
		const similarity = vi.spyOn(similarityModule, "similarity");
		const hook = yieldHook((n) => {
			if (n !== 1) return;
			atDispose = similarity.mock.calls.length;
			r.restorer.dispose();
		});
		const r = rig({ matcherOptions: hook.matcherOptions });
		const host = openMany(r, 3, 150, true);
		for (const embed of host.embeds) embed.addEventListener("click", () => clicks++, true);
		const write = vi.spyOn(r.w.store, "setEmbed");
		await untilQuiet(r);

		expect(atDispose).toBeGreaterThan(0);
		expect(similarity).toHaveBeenCalledTimes(atDispose);
		expect(write).not.toHaveBeenCalled();
		expect(clicks).toBe(0);
		expect(errors).not.toHaveBeenCalled();
	}, 60_000);

	it("with one host's match held at a yield, an embed in a second host is matched to the end", async () => {
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => (release = resolve));
		const hook = yieldHook((n) => (n === 1 ? held : undefined));
		const r = rig({ matcherOptions: hook.matcherOptions });
		const host = openLarge(r, headingNote(150, "original", true), headingNote(150, "renamed", true));
		await sleep(400);
		expect(hook.count()).toBe(1);

		r.w.addNote("Small.md", headingNote(10, "renamed"));
		r.w.store.setEmbed(storedRecord("Small.md", headingNote(10, "original"), "Second Host.md"));
		const second = r.w.addHost("Second Host.md", "live-preview", "![[Small]]\n");
		await sleep(400);
		expect(foldedRows(second.embeds[0])).toHaveLength(10);
		expect(foldedRows(host.embeds[0])).toHaveLength(0);

		release();
		await untilQuiet(r);
		expect(foldedRows(host.embeds[0])).toHaveLength(150);
	}, 60_000);
});

describe("E3: a click mid-match wins", () => {
	const before = headingNote(600, "original", true);
	const after = headingNote(600, "renamed", true);

	/** Opens the large embed with `stored` folds and heading 550 showing `shown`, and clicks that
	 * arrow at the first yield. */
	async function clickMidMatch(stored: number[], shown: boolean): Promise<{ r: Rig; host: RenderedHost; arrow: Element }> {
		const hook = yieldHook(async (n) => {
			if (n !== 1) return;
			r.w.realClick(arrow);
			await r.w.recorder.whenIdle();
		});
		const r = rig({ matcherOptions: hook.matcherOptions });
		const record = storedRecord("Large.md", before);
		const host = openLarge(r, before, after, { ...record, folds: record.folds.filter((_f, i) => stored.includes(i + 1)) });
		const arrow = ownArrows(host.embeds[0])[549];
		if (shown) r.w.renderToggle(arrow, true);
		await untilQuiet(r);
		return { r, host, arrow };
	}

	const wording = (r: Rig): number[] => recordOf(r, "Large.md").folds.map((f) => Number(/^heading (\d+) .* renamed$/.exec(String(f.text))?.[1])).sort((a, b) => a - b);

	it("unfolding a row of a 600-fold embed: it stays open and the record loses only that fold", async () => {
		const { r, host, arrow } = await clickMidMatch(upTo(600), true);
		const others = upTo(600).filter((i) => i !== 550);

		expect(isFolded(arrow)).toBe(false);
		expect(foldedRows(host.embeds[0]).map(headingNumber)).toEqual(others);
		expect(wording(r)).toEqual(others);
		expect(recordOf(r, "Large.md").dormant).toEqual([]);
	}, 60_000);

	it("folding a row: it stays folded and the record gains only that fold", async () => {
		const { r, host, arrow } = await clickMidMatch(
			upTo(600).filter((i) => i !== 550),
			false,
		);

		expect(isFolded(arrow)).toBe(true);
		expect(foldedRows(host.embeds[0])).toHaveLength(600);
		expect(wording(r)).toEqual(upTo(600));
	}, 60_000);

	it("unfolding a row of one embed: that pass starts over, and its siblings are all placed", async () => {
		const hook = yieldHook(async (n) => {
			if (n !== 1) return;
			await sleep(50);
			r.w.realClick(arrow);
			await r.w.recorder.whenIdle();
		});
		const r = rig({ matcherOptions: hook.matcherOptions });
		const host = openMany(r, 3, 150, true);
		const arrow = ownArrows(host.embeds[0])[0];
		r.w.renderToggle(arrow, true);
		await untilQuiet(r);

		expect(isFolded(arrow)).toBe(false);
		expect(foldedRows(host.embeds[0])).toHaveLength(149);
		expect(recordOf(r, "Big 0.md").folds).toHaveLength(149);
		for (const i of [1, 2]) {
			expect(foldedRows(host.embeds[i])).toHaveLength(150);
			expect(recordOf(r, `Big ${i}.md`).folds).toHaveLength(150);
		}
	}, 60_000);
});

describe("pacing: the match leaves the host its turns", () => {
	const before = headingNote(600, "original", true);
	const after = headingNote(600, "renamed", true);

	it("a keystroke dispatched mid-match is applied immediately, and the event loop turns between chunks", async () => {
		const view = new EditorView({ state: EditorState.create({ doc: "typed text" }), parent: document.body });
		views.push(view);

		let keystroke: { appliedAtOnce: boolean; foldedWhenTyped: number } | null = null;
		let timerRan = false;
		let timerRanByNextYield = false;
		const hook = yieldHook((n) => {
			if (n === 1) {
				// Dan types while the match is still working: a real dispatch to a real CM6 view, and a
				// macrotask queued behind it.
				view.dispatch({ changes: { from: 0, to: 0, insert: "X" } });
				keystroke = { appliedAtOnce: view.state.doc.toString().startsWith("X"), foldedWhenTyped: foldedRows(host.embeds[0]).length };
				window.setTimeout(() => (timerRan = true), 0);
			} else if (n === 2) {
				timerRanByNextYield = timerRan;
			}
		});
		const r = rig({ matcherOptions: hook.matcherOptions });
		const host = openLarge(r, before, after);
		await untilQuiet(r);

		expect(keystroke).toEqual({ appliedAtOnce: true, foldedWhenTyped: 0 }); // typed before any fold was applied
		expect(timerRanByNextYield).toBe(true);
		expect(view.state.doc.toString()).toBe("Xtyped text");
		expect(foldedRows(host.embeds[0])).toHaveLength(600);
	}, 60_000);

	it("uses the restorer's own zero-delay timer between chunks when no hook is injected", async () => {
		const r = rig();
		const timers = vi.spyOn(window, "setTimeout");
		const host = openLarge(r, before, after);
		await untilQuiet(r);

		// About 24 million work units, a yield every 4 million.
		expect(timers.mock.calls.filter(([, delay]) => delay === 0).length).toBeGreaterThanOrEqual(5);
		expect(foldedRows(host.embeds[0])).toHaveLength(600);
	}, 60_000);
});
