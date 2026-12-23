/**
 * The seam PR-2 left for this (src/fold-recorder.ts's one call site). PR-5 replaces its old
 * line-local guess (raw text + a rough kind + indent, no sibling index, no parent chain) with
 * PR-3's real anchor builder (src/anchors.ts): every fold recorded from now on stores a real
 * `Anchor` — kind, indent, normalized text, sibling index and parent chain — not raw line text.
 *
 * `foldDescriber` runs `buildAnchors` over the transaction's current document once, and the
 * function it returns picks out the one block whose range starts on a folded line — `range.from`'s
 * line is always a block's own first line for any real fold/unfold effect, so that line number is
 * a unique key into `buildAnchors`' output. One transaction can carry an effect for every block
 * of a note ("fold all"), so the note is parsed per transaction, not per effect.
 *
 * A record built the old way (no `siblingIndex`/`parentChain`) fails `parseAnchor` and is
 * discarded on load (`src/fold-store.ts`'s sanitiser) rather than ever being matched against —
 * the data is per-device and at most a few minutes old, so losing it is an accepted, one-time
 * cost of this PR landing, not something this file needs to migrate.
 */
import type { EditorState } from "@codemirror/state";
import { buildAnchors, type Anchor, type AnchoredBlock } from "./anchors";

/** Parses `state`'s document and returns a function that describes the fold/unfold effect at a
 * range of it as a real `Anchor` (PR-3). `range.to` is CM6's own bookkeeping for where the fold
 * closes and isn't needed here — only `range.from`'s line matters. Never throws: a `range.from`
 * that doesn't land on any `buildAnchors` segment start (shouldn't happen for a real fold/unfold
 * effect, since every foldable position is itself a segment start) falls back to describing that
 * line alone as a bare, unparented "other" anchor rather than losing the record entirely.
 * `blocks`, when given, is `buildAnchors` of this same document, already read by the caller. */
export function foldDescriber(
	state: EditorState,
	blocks: readonly AnchoredBlock[] = buildAnchors(state.doc.toString()),
): (range: { from: number; to: number }) => Anchor {
	const byStartLine = new Map<number, Anchor>();
	for (const block of blocks) byStartLine.set(block.range.startLine, block.anchor);

	return (range) => {
		const line = state.doc.lineAt(range.from);
		return (
			byStartLine.get(line.number) ?? { kind: "other", indent: 0, text: line.text.trim().toLowerCase(), siblingIndex: 0, parentChain: [] }
		);
	};
}
