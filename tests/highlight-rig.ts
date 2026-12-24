/**
 * A port of how Obsidian 1.15.1 highlights a find match, a search result or a link's target
 * (`editor.addHighlights` and `editor.removeHighlights`) on a real `EditorView`: one transaction
 * with an `unfoldEffect` for each folded range a match overlaps (a fold the match only touches
 * stays shut), plus one effect whose value is an array of mark decorations. Removing sends a
 * filter function.
 */
import { foldedRanges, unfoldEffect } from "@codemirror/language";
import { StateEffect } from "@codemirror/state";
import { Decoration, type EditorView } from "@codemirror/view";
import type { Range } from "@codemirror/state";

export interface Match {
	from: number;
	to: number;
}

type Filter = (from: number, to: number, value: Decoration) => boolean;

export const highlightEffect = StateEffect.define<readonly Range<Decoration>[] | Filter>();

export function addHighlights(view: EditorView, matches: readonly Match[], className = "is-flashing"): void {
	const opened = new Map<string, Match>();
	for (const match of matches) {
		foldedRanges(view.state).between(match.from, match.to, (from, to) => {
			if (match.from < to && match.to > from) opened.set(`${from}:${to}`, { from, to });
		});
	}
	const marks = matches.map((match) => Decoration.mark({ class: className }).range(match.from, match.to));
	view.dispatch({ effects: [...[...opened.values()].map((range) => unfoldEffect.of(range)), highlightEffect.of(marks)] });
}

export function removeHighlights(view: EditorView): void {
	view.dispatch({ effects: highlightEffect.of(() => false) });
}

/** A find or search match: the first place `word` appears. */
export function matchOf(view: EditorView, word: string): Match {
	const from = view.state.doc.toString().indexOf(word);
	if (from < 0) throw new Error(`no text ${word}`);
	return { from, to: from + word.length };
}

/** A link to a block: the whole line that holds `id`. */
export function blockLink(view: EditorView, id: string): Match {
	const line = view.state.doc.lineAt(matchOf(view, id).from);
	return { from: line.from, to: line.to };
}

/** A link to a heading: its section, up to the next heading of the same or a higher level. */
export function headingLink(view: EditorView, heading: string): Match {
	const doc = view.state.doc;
	const first = doc.lineAt(matchOf(view, `# ${heading}\n`).from);
	const level = /^#+/.exec(first.text)![0].length;
	let last = first.number;
	while (last < doc.lines && !new RegExp(`^#{1,${level}} `).test(doc.line(last + 1).text)) last++;
	return { from: first.from, to: doc.line(last).to };
}
