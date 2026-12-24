import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState, type Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeFolding, foldedRanges, foldEffect, unfoldEffect } from "@codemirror/language";
import { installModeSwitch, seeModeSwitch } from "../../src/mode-switch";
import { OWN_FOLD_ANNOTATION } from "../../src/fold-recorder";

const DOC = "a\nb\nc\nd\ne\nf\n";
const ONE = { from: 1, to: 3 };
const TWO = { from: 5, to: 7 };
const THREE = { from: 9, to: 11 };

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((view) => view.destroy()));

/** An editor that reports its transactions to `seeModeSwitch`, as the watcher does. */
function editor(folded: { from: number; to: number }[] = []) {
	const seen: { marked: boolean; tr: Transaction }[] = [];
	const view = new EditorView({
		state: EditorState.create({
			doc: DOC,
			extensions: [
				codeFolding(),
				EditorView.updateListener.of((update) => {
					const marked = seeModeSwitch(update.view, update.transactions);
					for (const tr of update.transactions) seen.push({ marked, tr });
				}),
			],
		}),
	});
	views.push(view);
	if (folded.length) view.dispatch({ effects: folded.map((range) => foldEffect.of(range)) });
	seen.length = 0;
	const folds = (): { from: number; to: number }[] => {
		const out: { from: number; to: number }[] = [];
		foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => void out.push({ from, to }));
		return out;
	};
	return { view, seen, folds };
}

/** What Obsidian does on the way back: unfolds everything, then folds `after`. */
function obsidianRefold(view: EditorView, folds: () => { from: number; to: number }[], after: { from: number; to: number }[] = []): void {
	view.dispatch({ effects: folds().map((range) => unfoldEffect.of(range)) });
	if (after.length) view.dispatch({ effects: after.map((range) => foldEffect.of(range)) });
}

const SOURCE = { type: "source" };

/** A view prototype whose `setMode` runs `body`, and one instance of it in Reading view. */
function fake(body: (this: any, ...args: any[]) => unknown, members: Record<string, unknown> = {}) {
	const proto = { setMode: vi.fn(body) };
	const original = proto.setMode;
	const view = Object.assign(Object.create(proto), { getMode: () => "preview", ...members });
	return { proto, original, view };
}

/** A Properties block Obsidian resets to expanded on the way back. */
function properties(collapsed: boolean) {
	const block = {
		collapsed,
		setCollapse: vi.fn((value: boolean) => void (block.collapsed = value)),
	};
	return block;
}

describe("when the wrapper acts", () => {
	it("passes this, the arguments and the returned promise through unchanged", () => {
		const { view: cm } = editor();
		const result = Promise.resolve(true);
		const { proto, original, view } = fake(() => result, { editor: { cm } });
		installModeSwitch(proto);

		expect(view.setMode(SOURCE, "extra")).toBe(result);
		expect(original).toHaveBeenCalledWith(SOURCE, "extra");
		expect(original.mock.contexts[0]).toBe(view);
	});

	it.each([
		["from the editor", { getMode: () => "source" }, SOURCE],
		["to Reading view", {}, { type: "preview" }],
		["with no target mode", {}, undefined],
	])("marks nothing %s", (_name, members, mode) => {
		const e = editor([ONE]);
		const { proto, view } = fake(() => obsidianRefold(e.view, e.folds), { editor: { cm: e.view }, ...members });
		installModeSwitch(proto);

		view.setMode(mode);

		expect(e.seen.map((s) => s.marked)).toEqual([false]);
		expect(e.folds()).toEqual([]);
	});

	it("clears the mark before returning, without waiting for the promise", () => {
		const e = editor([ONE]);
		const { proto, view } = fake(
			() => {
				obsidianRefold(e.view, e.folds);
				return new Promise(() => {});
			},
			{ editor: { cm: e.view } },
		);
		installModeSwitch(proto);

		view.setMode(SOURCE);

		expect(seeModeSwitch(e.view, [])).toBe(false);
		expect(e.folds()).toEqual([ONE]);
	});

	it("marks only the editor of the view that switches", () => {
		const a = editor([ONE]);
		const b = editor([ONE]);
		const { proto, view } = fake(() => b.view.dispatch({ effects: unfoldEffect.of(ONE) }), { editor: { cm: a.view } });
		installModeSwitch(proto);

		view.setMode(SOURCE);

		expect(b.seen.map((s) => s.marked)).toEqual([false]);
		expect(b.folds()).toEqual([]);
	});
});

describe("putting the folds back", () => {
	it("sends one tagged transaction: unfold what is live, then refold what was removed, in document order", () => {
		const e = editor([ONE, THREE]);
		const { proto, view } = fake(() => obsidianRefold(e.view, () => [THREE, ONE], [TWO]), { editor: { cm: e.view } });
		installModeSwitch(proto);

		view.setMode(SOURCE);

		expect(e.seen.map((s) => s.marked)).toEqual([true, true, false]);
		const last = e.seen[2].tr;
		expect(last.annotation(OWN_FOLD_ANNOTATION)).toBe(true);
		expect(last.effects.map((effect) => [effect.is(foldEffect) ? "fold" : "unfold", effect.value.from])).toEqual([
			["unfold", TWO.from],
			["fold", ONE.from],
			["fold", THREE.from],
		]);
		expect(e.folds()).toEqual([ONE, THREE]);
	});

	it("sends nothing when nothing was removed", () => {
		const e = editor();
		const { proto, view } = fake(() => e.view.dispatch({ effects: foldEffect.of(TWO) }), { editor: { cm: e.view } });
		installModeSwitch(proto);

		view.setMode(SOURCE);

		expect(e.seen).toHaveLength(1);
		expect(e.folds()).toEqual([TWO]);
	});

	it("puts them back and clears the mark when the original throws, and throws the same error", () => {
		const e = editor([ONE]);
		const error = new Error("boom");
		const { proto, view } = fake(
			() => {
				obsidianRefold(e.view, e.folds);
				throw error;
			},
			{ editor: { cm: e.view } },
		);
		installModeSwitch(proto);

		expect(() => view.setMode(SOURCE)).toThrow(error);
		expect(e.folds()).toEqual([ONE]);
		expect(seeModeSwitch(e.view, [])).toBe(false);
	});
});

describe("the Properties block", () => {
	it.each([
		["collapsed", true],
		["expanded", false],
	])("that was %s and was changed is set back without saving, then onMarkdownFold runs, after the folds", (_name, before) => {
		const e = editor([ONE]);
		const block = properties(before);
		const onMarkdownFold = vi.fn(() => {
			expect(e.folds()).toEqual([ONE]);
			expect(block.collapsed).toBe(before);
		});
		const { proto, view } = fake(
			() => {
				obsidianRefold(e.view, e.folds);
				block.collapsed = !before;
			},
			{ editor: { cm: e.view }, metadataEditor: block, onMarkdownFold },
		);
		installModeSwitch(proto);

		view.setMode(SOURCE);

		expect(block.setCollapse.mock.calls).toEqual([[before, false]]);
		expect(onMarkdownFold).toHaveBeenCalledTimes(1);
	});

	it("that did not change gets neither call", () => {
		const e = editor();
		const block = properties(true);
		const onMarkdownFold = vi.fn();
		const { proto, view } = fake(() => {}, { editor: { cm: e.view }, metadataEditor: block, onMarkdownFold });
		installModeSwitch(proto);

		view.setMode(SOURCE);

		expect(block.setCollapse).not.toHaveBeenCalled();
		expect(onMarkdownFold).not.toHaveBeenCalled();
	});
});

describe("missing members", () => {
	it.each(["editor", "metadataEditor", "setCollapse", "onMarkdownFold", "getMode"])("switches without an error when %s is missing", (missing) => {
		const e = editor([ONE]);
		const block: any = properties(true);
		const onMarkdownFold = vi.fn();
		const members: any = { editor: { cm: e.view }, metadataEditor: block, onMarkdownFold };
		const { proto, original, view } = fake(() => void (block.collapsed = false), members);
		if (missing === "setCollapse") delete block.setCollapse;
		else if (missing === "getMode") view.getMode = undefined;
		else delete view[missing];
		installModeSwitch(proto);

		expect(() => view.setMode(SOURCE)).not.toThrow();

		expect(original).toHaveBeenCalledTimes(1);
		expect(onMarkdownFold).not.toHaveBeenCalled();
	});
});

describe("install and undo", () => {
	it("restores the original function", () => {
		const { proto, original } = fake(() => {});
		const undo = installModeSwitch(proto);
		expect(proto.setMode).not.toBe(original);

		undo();

		expect(proto.setMode).toBe(original);
	});

	it("leaves a later wrapper in place and becomes a pass-through under it", () => {
		const e = editor([ONE]);
		const { proto, view } = fake(() => obsidianRefold(e.view, e.folds), { editor: { cm: e.view } });
		const undo = installModeSwitch(proto);
		const ours = proto.setMode;
		const theirs = vi.fn(function (this: unknown, ...args: unknown[]) {
			return ours.apply(this, args);
		});
		proto.setMode = theirs;

		undo();
		view.setMode(SOURCE);

		expect(proto.setMode).toBe(theirs);
		expect(e.seen.map((s) => s.marked)).toEqual([false]);
		expect(e.folds()).toEqual([]);
	});

	it("with no setMode adds none and logs one mode-switch / gave-up entry", () => {
		const proto = {};
		const log = vi.fn();

		installModeSwitch(proto, log)();

		expect("setMode" in proto).toBe(false);
		expect(log.mock.calls).toEqual([
			[{ path: "", pass: "mode-switch", outcome: "gave-up", editorLen: -1, diskLen: -1, foldsBefore: 0, dormantBefore: 0, foldsAfter: 0, dormantAfter: 0 }],
		]);
	});

	it("with setMode present logs nothing", () => {
		const log = vi.fn();
		installModeSwitch(fake(() => {}).proto, log);
		expect(log).not.toHaveBeenCalled();
	});
});
