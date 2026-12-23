/**
 * Keeps stored fold keys right while the user types. A key holds the block's text and place, so
 * renaming a heading changes the key of the block and of everything beneath it.
 *
 * `NoteTrack` holds one in-memory record per note with typed edits not yet applied to its keys:
 * the text the stored keys were last right for, plus the edits typed since, joined into one
 * change. It is shared by every pane on the note and is never saved. Typing only joins the edit
 * on; the note is read and the store written only by a refresh, which src/editor-watcher.ts,
 * src/open-restore.ts and src/main.ts ask for before stored keys are next used.
 *
 * The edits must be the typed `ChangeSet`s themselves: a before/after text diff cannot tell which
 * half of a split, or which of two identical blocks, is the old one.
 *
 * A refresh never changes `contentHash`, never touches the editor and writes no log line. No
 * Obsidian, DOM, file or network imports.
 */
import { ChangeSet, type ChangeDesc, type Text, type Transaction } from "@codemirror/state";
import { anchorKey, buildAnchors, parseAnchor, type AnchoredBlock, type LineRange } from "./anchors";
import type { FoldStore } from "./fold-store";
import type { FileFoldRecord, StoredAnchor } from "./types";

/** The block structure a refresh read for the newest text, for the caller to reuse. */
export interface ReadStructure {
	doc: Text;
	blocks: AnchoredBlock[];
}

/** One note's typed edits that its stored keys do not know about yet. */
export interface PendingEdits {
	/** Follows a rename, so a pane can still name the note it typed in. */
	path: string;
	/** The text the stored keys were last right for. */
	base: Text;
	/** `base` to `current`. */
	changes: ChangeSet;
	current: Text;
}

/** Everything below the block's own first line, ignoring indentation and blank lines. */
function contentsOf(doc: Text, range: LineRange): string {
	const lines: string[] = [];
	for (let n = range.startLine + 1; n <= range.endLine; n++) {
		const line = doc.line(n).text.trim();
		if (line !== "") lines.push(line);
	}
	return lines.join("\n");
}

/** True when any character of `from`..`to` (in the older text) is still there after `changes`. */
function someSurvives(changes: ChangeDesc, from: number, to: number): boolean {
	let survives = false;
	changes.iterGaps((posA, _posB, length) => {
		if (posA < to && posA + length > from) survives = true;
	});
	return survives;
}

/**
 * The block that `block` (of `base`) has become in `current`. Of the blocks that start on what its
 * first line became: the last that still holds the old contents, else the last that has contents,
 * else the last one. `null` when nothing of the line is left, or no block starts on what is.
 */
export function followBlock(
	block: AnchoredBlock,
	base: Text,
	changes: ChangeDesc,
	current: Text,
	currentBlocks: readonly AnchoredBlock[],
): AnchoredBlock | null {
	const line = base.line(block.range.startLine);
	const from = changes.mapPos(line.from, -1);
	let to = changes.mapPos(line.to, 1);
	// Text typed where the line was does not count as the line: `from`..`to` can hold it.
	if (!someSurvives(changes, line.from, line.to)) return null;
	// An end at the very start of a line takes nothing from that line.
	if (current.lineAt(to).from === to) to--;
	const first = current.lineAt(from).number;
	const last = current.lineAt(to).number;

	const starting = currentBlocks.filter((b) => b.range.startLine >= first && b.range.startLine <= last);
	const before = contentsOf(base, block.range);
	const holding = starting.filter((b) => before !== "" && contentsOf(current, b.range) === before);
	const filled = starting.filter((b) => contentsOf(current, b.range) !== "");
	return holding.at(-1) ?? filled.at(-1) ?? starting.at(-1) ?? null;
}

/** `changes` without the replacements that put back exactly what they took out (a deletion that
 * was undone), so those lines count as never deleted. */
function withoutRestored(changes: ChangeSet, base: Text): ChangeSet {
	const specs: { from: number; to: number; insert: Text }[] = [];
	changes.iterChanges((from, to, _fromB, _toB, insert) => {
		if (insert.length === to - from && insert.eq(base.slice(from, to))) return;
		specs.push({ from, to, insert });
	});
	return ChangeSet.of(specs, base.length);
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
	private readonly pending = new Map<string, PendingEdits>();

	constructor(private readonly store: Pick<FoldStore, "get" | "set">) {}

	/** Joins one typed, document-changing transaction onto `path`'s record. A change that does
	 * not start from the record's current text (another pane, a fresh load) is never composed
	 * onto it: the record is applied first and a new one started. */
	typed(path: string, tr: Transaction): PendingEdits {
		let entry = this.pending.get(path);
		if (entry !== undefined && !entry.current.eq(tr.startState.doc)) {
			this.refresh(path);
			entry = undefined;
		}
		if (entry === undefined) {
			entry = { path, base: tr.startState.doc, changes: tr.changes, current: tr.newDoc };
			this.pending.set(path, entry);
		} else {
			entry.changes = entry.changes.compose(tr.changes);
			entry.current = tr.newDoc;
		}
		return entry;
	}

	/** Call for a change that was not typed, before it is handled. One that only brings a pane to
	 * the text already typed (Obsidian copying typing into another pane) leaves the record be. */
	outsideChange(path: string, doc: Text): void {
		const entry = this.pending.get(path);
		if (entry !== undefined && !entry.current.eq(doc)) this.refresh(path);
	}

	/** Brings `path`'s stored keys up to date and drops its record. With no typed edits it does
	 * nothing. Returns the structure read for the newest text, if one was. Never throws. */
	refresh(path: string): ReadStructure | null {
		const entry = this.pending.get(path);
		if (entry === undefined) return null;
		this.pending.delete(path);
		try {
			const record = this.store.get(path);
			if (!record || (record.folds.length === 0 && record.dormant.length === 0) || entry.base.eq(entry.current)) return null;
			const blocks = buildAnchors(entry.current.toString());
			const next = refreshKeys(record, entry.base, entry.changes, entry.current, blocks);
			if (next !== record) this.store.set(path, next);
			return { doc: entry.current, blocks };
		} catch (err) {
			console.error("persistent-folded-state: refreshing fold keys failed", err);
			return null;
		}
	}

	refreshAll(): void {
		for (const path of [...this.pending.keys()]) this.refresh(path);
	}

	/** A note or folder was renamed: pending edits follow it. */
	rename(oldPath: string, newPath: string): void {
		for (const [path, entry] of [...this.pending]) {
			if (path !== oldPath && !path.startsWith(`${oldPath}/`)) continue;
			this.pending.delete(path);
			entry.path = `${newPath}${path.slice(oldPath.length)}`;
			this.pending.set(entry.path, entry);
		}
	}

	/** A note or folder was deleted: its pending edits are dropped. */
	forget(path: string): void {
		for (const key of [...this.pending.keys()]) {
			if (key === path || key.startsWith(`${path}/`)) this.pending.delete(key);
		}
	}
}
