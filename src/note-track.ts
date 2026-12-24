/**
 * Keeps stored fold keys right while the user types. A key holds the block's text and place, so
 * renaming a heading changes the key of the block and of everything beneath it.
 *
 * `NoteTrack` holds one in-memory record per open note, shared by every pane on it and never
 * saved: the note's newest text and, when edits have been typed that the stored keys do not know
 * about, the text the keys were last right for plus those edits joined into one change. Typing
 * only joins the edit on; the note is read and the store written only by a refresh, which
 * src/editor-watcher.ts, src/open-restore.ts and src/main.ts ask for before stored keys are next
 * used. A pane closing refreshes the keys; the last one closing drops the record.
 *
 * The record also tells Obsidian copying one pane's typing into another (a `set` that brings a
 * pane to the text the note already has; it takes a second pane) from an outside change. Each outside change is counted
 * once, and each pane remembers the last count it has handled, so the same change reaching a
 * second pane is not taken for a copy.
 *
 * The edits must be the typed `ChangeSet`s themselves: a before/after text diff cannot tell which
 * half of a split, or which of two identical blocks, is the old one.
 *
 * A refresh never changes `contentHash`, never touches the editor and writes no log line. No
 * Obsidian, DOM, file or network imports.
 */
import { ChangeSet, Transaction, type ChangeDesc, type Text } from "@codemirror/state";
import { anchorKey, buildAnchors, parseAnchor, type AnchoredBlock, type LineRange } from "./anchors";
import type { FoldStore } from "./fold-store";
import type { FileFoldRecord, StoredAnchor } from "./types";

/** The block structure a refresh read for the newest text, for the caller to reuse. */
export interface ReadStructure {
	doc: Text;
	blocks: AnchoredBlock[];
}

/** One open note, shared by its panes. */
export interface NoteRecord {
	/** Follows a rename, so a pane can still name the note it shows. */
	path: string;
	/** The note's newest text, or `null` when no pane has shown it yet. */
	current: Text | null;
	/** The typed edits the stored keys do not know about: the text the keys were last right
	 * for, and that text to `current`. */
	edits: { base: Text; changes: ChangeSet } | null;
	/** How many outside changes have reached the note. */
	outside: number;
	/** Each open pane, with the value of `outside` it has handled. */
	panes: Map<object, number>;
}

/** Everything below the block's own first line, ignoring indentation and blank lines. */
export function contentsOf(doc: Text, range: LineRange): string {
	const lines: string[] = [];
	for (let n = range.startLine + 1; n <= range.endLine; n++) {
		const line = doc.line(n).text.trim();
		if (line !== "") lines.push(line);
	}
	return lines.join("\n");
}

/** True when any character of `from`..`to` (in the older text) is still there after `changes`. */
export function someSurvives(changes: ChangeDesc, from: number, to: number): boolean {
	let survives = false;
	changes.iterGaps((posA, _posB, length) => {
		if (posA < to && posA + length > from) survives = true;
	});
	return survives;
}

/**
 * The block that a block whose first line now spans `from`..`to`, and whose contents were
 * `before`, has become. Of the blocks that start there: the last that still holds those contents,
 * else the last that has contents, else the last one. `null` when no block starts there.
 */
export function blockStartingIn(
	from: number,
	to: number,
	before: string,
	current: Text,
	currentBlocks: readonly AnchoredBlock[],
): AnchoredBlock | null {
	const first = current.lineAt(from).number;
	// An end at the very start of a line takes nothing from that line.
	const last = current.lineAt(Math.max(current.lineAt(to).from === to ? to - 1 : to, from)).number;

	const starting = currentBlocks.filter((b) => b.range.startLine >= first && b.range.startLine <= last);
	const holding = starting.filter((b) => before !== "" && contentsOf(current, b.range) === before);
	const filled = starting.filter((b) => contentsOf(current, b.range) !== "");
	return holding.at(-1) ?? filled.at(-1) ?? starting.at(-1) ?? null;
}

/**
 * The block that `block` (of `base`) has become in `current`, by `blockStartingIn` on what its
 * first line became. `null` when nothing of the line is left, or no block starts on what is.
 */
export function followBlock(
	block: AnchoredBlock,
	base: Text,
	changes: ChangeDesc,
	current: Text,
	currentBlocks: readonly AnchoredBlock[],
): AnchoredBlock | null {
	const line = base.line(block.range.startLine);
	// Text typed where the line was does not count as the line: the mapped span can hold it.
	if (!someSurvives(changes, line.from, line.to)) return null;
	const from = changes.mapPos(line.from, -1);
	const to = changes.mapPos(line.to, 1);
	return blockStartingIn(from, to, contentsOf(base, block.range), current, currentBlocks);
}

/** `changes` without the replacements that put back exactly what they took out (a deletion that
 * was undone), so those lines count as never deleted. */
export function withoutRestored(changes: ChangeSet, base: Text): ChangeSet {
	const specs: { from: number; to: number; insert: Text }[] = [];
	changes.iterChanges((from, to, _fromB, _toB, insert) => {
		if (insert.length === to - from && insert.eq(base.slice(from, to))) return;
		specs.push({ from, to, insert });
	});
	return ChangeSet.of(specs, base.length);
}

/** One replacement that turns `from` into `to`: everything between what they share at the
 * start and at the end. For a change no transaction described. */
export function diffChange(from: Text, to: Text): ChangeSet {
	const a = from.toString();
	const b = to.toString();
	const shorter = Math.min(a.length, b.length);
	let head = 0;
	while (head < shorter && a[head] === b[head]) head++;
	let tail = 0;
	while (tail < shorter - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
	return ChangeSet.of({ from: head, to: a.length - tail, insert: to.slice(head, b.length - tail) }, a.length);
}

/**
 * `record` with every entry, active or dormant, whose key names a block of `base` stored under the
 * key of the block it has become in `current`. Other entries are left as they are. An entry whose
 * line is gone is kept, unless its old key now names another block. Entries that end on one block
 * become one, an active one before a dormant one. Returns `record` itself when nothing changes.
 */
export function refreshKeys(
	record: FileFoldRecord,
	base: Text,
	changes: ChangeSet,
	current: Text,
	currentBlocks: readonly AnchoredBlock[] = buildAnchors(current.toString()),
): FileFoldRecord {
	if (base.eq(current)) return record;
	const typed = withoutRestored(changes, base);
	const older = new Map(buildAnchors(base.toString()).map((b) => [anchorKey(b.anchor), b]));
	const currentKeys = new Set(currentBlocks.map((b) => anchorKey(b.anchor)));
	let changed = false;
	const taken = new Set<string>();

	const refresh = (list: readonly StoredAnchor[]): StoredAnchor[] => {
		const result: StoredAnchor[] = [];
		for (const raw of list) {
			const anchor = parseAnchor(raw);
			if (anchor === null) {
				result.push(raw);
				continue;
			}
			let key = anchorKey(anchor);
			let next = raw;
			const block = older.get(key);
			if (block !== undefined) {
				const became = followBlock(block, base, typed, current, currentBlocks);
				if (became === null) {
					if (currentKeys.has(key)) {
						changed = true; // the old key would now fold some other block
						continue;
					}
				} else if (anchorKey(became.anchor) !== key) {
					changed = true;
					key = anchorKey(became.anchor);
					next = {
						...(became.anchor as unknown as StoredAnchor),
						...("dormantSince" in raw ? { dormantSince: raw.dormantSince } : {}),
					};
				}
			}
			if (taken.has(key)) {
				changed = true;
				continue;
			}
			taken.add(key);
			result.push(next);
		}
		return result;
	};

	const folds = refresh(record.folds);
	const dormant = refresh(record.dormant);
	return changed ? { contentHash: record.contentHash, folds, dormant } : record;
}

export class NoteTrack {
	private readonly notes = new Map<string, NoteRecord>();

	constructor(private readonly store: Pick<FoldStore, "get" | "set">) {}

	/** A pane now shows `path`. `doc` is the pane's text, or `null` when it does not hold the
	 * note's text yet. A new pane counts as up to date with earlier outside changes. */
	open(path: string, pane: object, doc: Text | null): NoteRecord {
		let note = this.notes.get(path);
		if (note === undefined) {
			note = { path, current: doc, edits: null, outside: 0, panes: new Map() };
			this.notes.set(path, note);
		}
		note.panes.set(pane, note.outside);
		return note;
	}

	/** A pane stopped showing the note. Refreshes the keys (unless `refresh` is false: the
	 * plugin has unloaded) and drops the record with its last pane. */
	close(note: NoteRecord, pane: object, refresh = true): void {
		if (refresh) this.refresh(note.path);
		note.panes.delete(pane);
		if (note.panes.size === 0 && this.notes.get(note.path) === note) this.notes.delete(note.path);
	}

	/** Joins one typed, document-changing transaction onto the note's record. A change that
	 * does not start from the record's current text (a pane not yet given another pane's typing,
	 * a fresh load) is never composed onto it: the record is applied first and new edits
	 * started. */
	typed(note: NoteRecord, pane: object, tr: Transaction): void {
		const inStep = note.current !== null && note.current.eq(tr.startState.doc);
		if (inStep) note.panes.set(pane, note.outside);
		else this.refresh(note.path);
		note.edits =
			inStep && note.edits !== null
				? { base: note.edits.base, changes: note.edits.changes.compose(tr.changes) }
				: { base: tr.startState.doc, changes: tr.changes };
		note.current = tr.newDoc;
	}

	/** Call for a document change that was not typed, before it is handled. True for a copy: a
	 * `set` that brings the pane to the text the note already has, with another pane open to
	 * have copied it from and no outside change left for this pane to handle. Anything else is an outside change for this pane; one the note
	 * does not have yet is counted, after the typed edits are applied to the keys. */
	nonUserChange(note: NoteRecord, pane: object, tr: Transaction): boolean {
		if (note.current !== null && note.current.eq(tr.newDoc)) {
			const handled = note.panes.get(pane) === note.outside;
			note.panes.set(pane, note.outside);
			return handled && note.panes.size > 1 && tr.annotation(Transaction.userEvent) === "set";
		}
		this.refresh(note.path);
		note.current = tr.newDoc;
		note.outside++;
		note.panes.set(pane, note.outside);
		return false;
	}

	/** The stored folds as their keys would read after a refresh, without writing anything. */
	foldsNow(path: string): StoredAnchor[] {
		const record = this.store.get(path);
		if (!record || record.folds.length === 0) return [];
		const note = this.notes.get(path);
		if (!note?.edits || !note.current) return record.folds;
		return refreshKeys(record, note.edits.base, note.edits.changes, note.current).folds;
	}

	/** Brings `path`'s stored keys up to date with what was typed. With no typed edits it does
	 * nothing. Returns the structure read for the newest text, if one was. Never throws. */
	refresh(path: string): ReadStructure | null {
		const note = this.notes.get(path);
		if (!note?.edits || !note.current) return null;
		const { base, changes } = note.edits;
		const current = note.current;
		note.edits = null;
		try {
			const record = this.store.get(path);
			if (!record || (record.folds.length === 0 && record.dormant.length === 0) || base.eq(current)) return null;
			const blocks = buildAnchors(current.toString());
			const next = refreshKeys(record, base, changes, current, blocks);
			if (next !== record) this.store.set(path, next);
			return { doc: current, blocks };
		} catch (err) {
			console.error("persistent-folded-state: refreshing fold keys failed", err);
			return null;
		}
	}

	/** A restore pass has just written `path`'s record, with keys right for `doc`: the typed
	 * edits up to `doc` must not be applied to them again. */
	rekeyed(path: string, doc: Text): void {
		const note = this.notes.get(path);
		if (!note) return;
		note.edits = note.current && !note.current.eq(doc) ? { base: doc, changes: diffChange(doc, note.current) } : null;
	}

	refreshAll(): void {
		for (const path of [...this.notes.keys()]) this.refresh(path);
	}

	/** A note or folder was renamed: its record follows it. */
	rename(oldPath: string, newPath: string): void {
		for (const [path, note] of [...this.notes]) {
			if (path !== oldPath && !path.startsWith(`${oldPath}/`)) continue;
			this.notes.delete(path);
			note.path = `${newPath}${path.slice(oldPath.length)}`;
			this.notes.set(note.path, note);
		}
	}

	/** A note or folder was deleted: its pending edits are dropped. */
	forget(path: string): void {
		for (const [key, note] of this.notes) {
			if (key !== path && !key.startsWith(`${path}/`)) continue;
			note.edits = null;
			note.current = null;
		}
	}
}
