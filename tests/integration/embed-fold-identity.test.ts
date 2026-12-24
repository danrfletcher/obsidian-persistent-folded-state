/**
 * Same-text blocks under different parents inside one embed: each keeps its own entry in the
 * embed record. The real recorder, restorer and `FoldStore` over jsdom hosts shaped as the
 * real-Obsidian probe recorded them (docs/embed-probe.md); folds are trusted clicks, and a source
 * edit is the new text in the vault plus the embed re-rendering from it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anchorKey, parseAnchor } from "../../src/anchors";
import { World, ownArrows } from "../fixtures/embed-recording-world";
import type { Mode } from "../fixtures/embed-recording-world";
import { attachRestorer, isFolded, settleRestore } from "../fixtures/embed-restore-world";

const NOTE = "Days.md";
const HOST = "Host.md";
const HOST_TEXT = "![[Days]]\n";
const MODES: Mode[] = ["live-preview", "reading-view"];
const day = (name: string): string[] => [`## ${name}`, "- stretch", "  - ten minutes"];
const SOURCES = {
	"under different parents": [...day("Monday"), ...day("Tuesday")].join("\n"),
	"under parents that read the same": [...day("Monday"), ...day("Monday")].join("\n"),
};

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	document.body.replaceChildren();
	vi.useRealTimers();
});

/** The arrows of the two "stretch" items, in document order (not the headings' arrows). */
function stretchArrows(embed: Element): HTMLElement[] {
	const arrows = ownArrows(embed).filter((a) => a.classList.contains("list-collapse-indicator"));
	expect(arrows).toHaveLength(2);
	return arrows;
}

describe.each(MODES)("%s host: two same-text items in one embed", (mode) => {
	it.each(Object.entries(SOURCES))("%s: two entries, and unfolding one keeps the other after a source edit and a re-render", async (_label, source) => {
		for (const [unfolded, kept] of [
			[0, 1],
			[1, 0],
		]) {
			document.body.replaceChildren();
			const w = new World();
			w.addNote(NOTE, source);
			const restorer = attachRestorer(w);
			const host = w.addHost(HOST, mode, HOST_TEXT);
			const [embed] = host.embeds;
			await settleRestore(w, restorer);
			const folds = () => w.store.embedRecords()[0].folds.map((raw) => parseAnchor(raw)!);
			const click = async (index: number): Promise<void> => {
				w.realClick(stretchArrows(embed)[index]);
				await w.settle();
				await vi.advanceTimersByTimeAsync(150);
			};

			await click(0);
			await click(1);
			expect(new Set(folds().map(anchorKey)).size).toBe(2);
			const keptKey = anchorKey(folds()[kept]);

			await click(unfolded);
			expect(folds().map(anchorKey)).toEqual([keptKey]);

			w.addNote(NOTE, `${source}\nA line added by another program.\n`);
			w.rerender(embed, host.path);
			expect(stretchArrows(embed).map(isFolded)).toEqual([false, false]);
			await settleRestore(w, restorer);

			expect(stretchArrows(embed).map(isFolded)).toEqual([kept === 0, kept === 1]);
			expect(folds().map(anchorKey)).toEqual([keptKey]);
			expect(w.store.embedRecords()[0].dormant).toEqual([]);
			restorer.dispose();
			w.recorder.dispose();
		}
	});
});
