/** src/note-track.ts with several panes: telling typed, copied and outside changes apart. */
import { describe, expect, it } from "vitest";
import { EditorState, Transaction } from "@codemirror/state";
import { buildAnchors } from "../../src/anchors";
import { NoteTrack, type NoteRecord } from "../../src/note-track";
import type { FileFoldRecord, StoredAnchor } from "../../src/types";

const PATH = "Note.md";
const TEXT = "## Monday\n- stretch\n  - ten";

function harness() {
	const records = new Map<string, FileFoldRecord>();
	let writes = 0;
	const track = new NoteTrack({
		get: (path) => records.get(path),
		set: (path, record) => {
			writes++;
			records.set(path, record);
		},
	});
	return { track, records, writes: () => writes };
}

/** A pane: its own text, standing as its own identity in the record. */
function pane(track: NoteTrack, text = TEXT) {
	let state = EditorState.create({ doc: text });
	const self = {};
	const note = track.open(PATH, self, state.doc);
	const change = (next: string, userEvent: string): Transaction => {
		const old = state.doc.toString();
		let head = 0;
		while (head < old.length && old[head] === next[head]) head++;
		let tail = 0;
		while (tail < Math.min(old.length, next.length) - head && old[old.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
		const tr = state.update({ changes: { from: head, to: old.length - tail, insert: next.slice(head, next.length - tail) }, userEvent });
		state = tr.state;
		return tr;
	};
	return {
		note,
		type: (next: string) => track.typed(note, self, change(next, "input.type")),
		/** True when the delivered change was taken for a copy. */
		set: (next: string) => track.nonUserChange(note, self, change(next, "set")),
		close: () => track.close(note, self),
	};
}

describe("NoteTrack with two panes", () => {
	it("shares one record per note", () => {
		const { track } = harness();
		expect(pane(track).note).toBe(pane(track).note);
	});

	it("takes a set that brings the pane to the typed text for a copy, and writes nothing", () => {
		const { track, writes } = harness();
		const a = pane(track);
		const b = pane(track);
		a.type(`${TEXT}!`);
		expect(b.set(`${TEXT}!`)).toBe(true);
		expect(writes()).toBe(0);
	});

	it("takes an outside change delivered to each pane in turn as outside in both", () => {
		const { track } = harness();
		const a = pane(track);
		const b = pane(track);
		expect(a.set(`${TEXT} out`)).toBe(false);
		expect(b.set(`${TEXT} out`)).toBe(false);
		a.type(`${TEXT} out!`);
		expect(b.set(`${TEXT} out!`)).toBe(true);
	});

	it("counts a pane opened after an outside change as up to date", () => {
		const { track } = harness();
		const a = pane(track);
		a.set(`${TEXT} out`);
		const late = pane(track, `${TEXT} out`);
		a.type(`${TEXT} out!`);
		expect(late.set(`${TEXT} out!`)).toBe(true);
	});

	it("runs the pane's own pass when a copy also delivers an outside change it has not handled", () => {
		const { track } = harness();
		const a = pane(track);
		const b = pane(track);
		a.set(`${TEXT} out`);
		a.type(`${TEXT} out!`);
		expect(b.set(`${TEXT} out!`)).toBe(false);
	});

	it("takes no set for a copy with only one pane open", () => {
		const { track } = harness();
		expect(pane(track).set(TEXT)).toBe(false);
	});

	it("keeps the record when one pane closes, refreshing the keys, and drops it with the last", () => {
		const { track, records } = harness();
		const folds = [buildAnchors(TEXT)[1].anchor as unknown as StoredAnchor];
		records.set(PATH, { contentHash: "h", folds, dormant: [] });
		const a = pane(track);
		const b = pane(track);
		const renamed = TEXT.replace("Monday", "Friday");
		a.type(renamed);
		a.close();
		expect(records.get(PATH)!.folds).toEqual([buildAnchors(renamed)[1].anchor]);
		const record: NoteRecord = b.note;
		b.close();
		expect(pane(track).note).not.toBe(record);
	});
});
