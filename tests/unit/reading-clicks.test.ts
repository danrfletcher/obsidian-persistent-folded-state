/**
 * The pure parts of src/reading-clicks.ts: line mapping, the difference of two fold lists, which
 * elements are a Reading view fold arrow, and reading a page whose private members are missing.
 */
import { describe, expect, it, vi } from "vitest";
import { foldDifference, mapLine, pageFoldLines, readingArrow } from "../../src/reading-clicks";
import { buildViewContainer } from "../mocks/obsidian";

const EDITOR = ["# one", "a", "- [ ] task", "- plain", "b"].join("\n");

describe("line mapping", () => {
	const lines = EDITOR.split("\n");
	const edit = (change: (copy: string[]) => void): string => {
		const copy = [...lines];
		change(copy);
		return copy.join("\n");
	};

	it.each<[string, string, string, number, number | null]>([
		["same text", EDITOR, EDITOR, 2, 2],
		["above the change", edit((l) => (l[3] = "- reworded")), EDITOR, 1, 1],
		["below, lines added to the page", edit((l) => l.splice(1, 0, "new", "new too")), EDITOR, 5, 3],
		["below, lines removed from the page", edit((l) => l.splice(1, 1)), EDITOR, 2, 3],
		["inside, only the checkbox mark changed", edit((l) => (l[2] = "- [x] task")), EDITOR, 2, 2],
		["inside, a quoted checkbox mark", "> 1. [x] q\nz", "> 1. [ ] q\nz", 0, 0],
		["inside, reworded", edit((l) => (l[2] = "- [ ] other")), EDITOR, 2, null],
		["inside, a different line count", edit((l) => l.splice(2, 1, "x", "y")), EDITOR, 2, null],
		["two blocks swapped, the first", edit((l) => ([l[2], l[3]] = [l[3], l[2]])), EDITOR, 2, null],
		["two blocks swapped, the second", edit((l) => ([l[2], l[3]] = [l[3], l[2]])), EDITOR, 3, null],
		["empty page", "", EDITOR, 0, null],
		["empty editor", EDITOR, "", 0, null],
		["both empty", "", "", 0, 0],
		["a line the page does not have", EDITOR, EDITOR, 9, null],
		["a negative line", EDITOR, EDITOR, -1, null],
		["CRLF page", EDITOR.replace(/\n/g, "\r\n"), EDITOR, 3, 3],
	])("%s", (_name, page, editor, line, expected) => {
		expect(mapLine(page, editor, line)).toBe(expected);
	});

	it("never names a line that reads differently, checkbox marks aside", () => {
		const bare = (line: string): string => line.replace(/\[.\]/, "[ ]");
		const texts = [EDITOR, edit((l) => l.splice(1, 0, "new")), edit((l) => l.splice(2, 1)), edit((l) => (l[2] = "- [x] task")), edit((l) => ([l[2], l[3]] = [l[3], l[2]])), "a\na\na", "a\na", ""];
		for (const page of texts) {
			for (const editor of texts) {
				page.split("\n").forEach((text, line) => {
					const mapped = mapLine(page, editor, line);
					if (mapped !== null) expect(bare(editor.split("\n")[mapped])).toBe(bare(text));
				});
			}
		}
	});
});

describe("fold list difference", () => {
	it("lists what was folded and unfolded, in document order", () => {
		expect(foldDifference(new Set([8, 2, 5]), new Set([5, 1, 9]))).toEqual([
			{ line: 1, fold: true },
			{ line: 2, fold: false },
			{ line: 8, fold: false },
			{ line: 9, fold: true },
		]);
	});

	it("is empty for the same list", () => {
		expect(foldDifference(new Set([1, 2]), new Set([2, 1]))).toEqual([]);
	});
});

describe("arrow filter", () => {
	function arrowIn(parent: HTMLElement, cls: string): HTMLElement {
		const arrow = parent.createDiv({ cls });
		arrow.createDiv({ cls: "icon" });
		return arrow;
	}
	const container = buildViewContainer();
	const reading = container.querySelector<HTMLElement>(".markdown-reading-view")!;
	const source = container.querySelector<HTMLElement>(".markdown-source-view")!;

	it.each(["heading-collapse-indicator", "list-collapse-indicator"])("takes a .%s of the page, and what is inside it", (cls) => {
		const arrow = arrowIn(reading, cls);
		expect(readingArrow(arrow)).toBe(arrow);
		expect(readingArrow(arrow.firstElementChild)).toBe(arrow);
		const text = arrow.firstElementChild!.appendChild(document.createTextNode("x"));
		expect(readingArrow(text)).toBe(arrow);
	});

	it("refuses an embed's arrow, an editor arrow, the rest of the page and no target", () => {
		expect(readingArrow(arrowIn(reading.createDiv({ cls: "internal-embed" }), "list-collapse-indicator"))).toBeNull();
		expect(readingArrow(arrowIn(source, "list-collapse-indicator"))).toBeNull();
		expect(readingArrow(reading.createDiv({ cls: "other" }))).toBeNull();
		expect(readingArrow(null)).toBeNull();
		expect(readingArrow(window)).toBeNull();
	});

	it("works on another window's elements", () => {
		const frame = document.body.appendChild(document.createElement("iframe"));
		const doc = frame.contentDocument!;
		const page = doc.body.appendChild(doc.createElement("div"));
		page.className = "markdown-reading-view";
		const arrow = page.appendChild(doc.createElement("span"));
		arrow.className = "list-collapse-indicator";
		expect(readingArrow(arrow)).toBe(arrow);
		frame.remove();
	});
});

describe("missing private API", () => {
	it("answers null without a renderer, getFoldInfo or a fold list", () => {
		expect(pageFoldLines(undefined)).toBeNull();
		expect(pageFoldLines({})).toBeNull();
		expect(pageFoldLines({ getFoldInfo: () => null })).toBeNull();
		expect(pageFoldLines({ getFoldInfo: () => ({}) })).toBeNull();
	});

	it("answers null and reports it when getFoldInfo throws", () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const page = {
			getFoldInfo: (): never => {
				throw new Error("gone");
			},
		};
		expect(pageFoldLines(page)).toBeNull();
		expect(error).toHaveBeenCalledOnce();
		error.mockRestore();
	});

	it("reads the first lines of the folds", () => {
		expect(pageFoldLines({ getFoldInfo: () => ({ folds: [{ from: 3 }, { from: 7 }] }) })).toEqual(new Set([3, 7]));
	});
});
