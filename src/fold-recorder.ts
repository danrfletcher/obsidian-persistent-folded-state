/**
 * Turns a user's own fold/unfold effects into FoldStore updates (G1). The ticket plan calls out
 * "do not split fold recording from the user-event tagging" (E11): recording an effect and
 * deciding whether it's even the user's to record are one decision, made together, right here.
 *
 * The one seam: `foldDescriber` (src/describe-fold.ts) turns a folded range into the opaque
 * descriptor that's actually stored. PR-5 swaps that file's contents for the PR-3 anchor
 * builder; nothing in this file needs to change when that happens.
 *
 * Runs on every transaction a fold-effect-carrying editor view sees, regardless of whether that
 * same transaction also changed the document (E3: a fold/unfold made during an external
 * rewrite's settle window is recorded immediately, not deferred until anything "settles") and
 * regardless of the transaction's classification under src/transaction-classifier.ts (which only
 * concerns the settle-debounce timer, not fold recording).
 *
 * An unfold that arrives with highlight marks is Obsidian opening a block to show a find match, a
 * search result or a link's target (src/highlight-unfold.ts). It is not the user's: nothing is
 * stored or logged for it (`userFoldEffects`).
 *
 * R4: only the fold/unfold effects actually present *in this transaction* change stored state —
 * never-break rule 2, "only the user's own fold or unfold changes stored state". Earlier this
 * rewrote the entire stored `folds` list from CM6's own live fold set on every fold/unfold,
 * which is wrong whenever the live set is momentarily incomplete relative to what's stored: a
 * restore still mid-match (its fold effects not dispatched yet), a G13 fold still deferred
 * (cursor inside the block), or a reload that has cleared the live folds before the restore
 * runs. A user fold/unfold landing during any of those windows would silently drop every other
 * stored anchor. Instead, each effect is applied individually against the *existing* stored
 * list, keyed by `anchorKey` (one map entry per structural identity): a `foldEffect` upserts its
 * anchor, an `unfoldEffect` removes it, and every anchor the transaction's own effects don't
 * mention is carried over untouched. Effects are applied in `tr.effects`' own order so a
 * transaction that happens to both fold and unfold the same block (CM6 itself processes its
 * `foldState` effects in order — see @codemirror/language) lands on the same final answer CM6's
 * own live fold set would.
 *
 * R5: every effect's `{from, to}` is already in `tr.state`'s post-change coordinates (CM6's own
 * `foldState.update()` maps existing ranges through `tr.changes` *before* reading this
 * transaction's own effects, and a freshly dispatched effect is specified against the resulting
 * document already — see @codemirror/language's `foldState`), so describing each one against
 * `tr.state` (not `tr.startState`) is both correct and necessary: for a transaction that folds a
 * range and changes the document in the same dispatch, `tr.startState.doc.lineAt(...)` would
 * either name the wrong block or throw past the old document's end.
 */
import { Annotation } from "@codemirror/state";
import type { StateEffect, Transaction } from "@codemirror/state";
import { foldEffect, unfoldEffect } from "@codemirror/language";
import type { StoredAnchor } from "./types";
import type { FoldStore } from "./fold-store";
import { hashText } from "./fold-store";
import { anchorKey, parseAnchor } from "./anchors";
import { foldDescriber } from "./describe-fold";
import { highlightRanges } from "./highlight-unfold";
import type { ReadStructure } from "./note-track";
import { diagnosticEntry, recordCounts, reportDiagnostic, type DiagnosticSink } from "./diagnostic-log";

/** PR-5 (restoring folds) tags every transaction it dispatches to re-apply a fold with this
 * annotation (see src/fold-restorer.ts), so this recorder never mistakes that re-apply for a
 * fresh user fold (E11: "The plugin tags its own fold effects ... so the recorder never stores them as user
 * folds"). Tagging the whole transaction rather than each individual effect is enough in
 * practice: every fold/unfold effect a restore dispatches arrives in the same transaction it
 * tags, and nothing in this PR ever mixes a restore effect with a genuine user fold in one
 * dispatch. Exported so that future PR can dispatch with `annotations: OWN_FOLD_ANNOTATION.of(true)`. */
export const OWN_FOLD_ANNOTATION = Annotation.define<true>();

/** The user's own folds and unfolds in `tr`, in the transaction's order: none of the plugin's
 * own, and no unfold that came with highlight marks. */
export function userFoldEffects(tr: Transaction): StateEffect<unknown>[] {
	if (tr.annotation(OWN_FOLD_ANNOTATION)) return [];
	const highlight = highlightRanges(tr).length > 0;
	return tr.effects.filter((effect) => effect.is(foldEffect) || (!highlight && effect.is(unfoldEffect)));
}

/** True for a transaction carrying the user's own fold or unfold: the only kind recorded. */
export function hasUserFolds(tr: Transaction): boolean {
	return userFoldEffects(tr).length > 0;
}

/** Processes one transaction's fold/unfold effects for `path`, updating `store` in place. A
 * no-op — reads nothing, writes nothing — for a transaction carrying no fold/unfold effect of the
 * user's (`userFoldEffects`): none at all, one tagged with `OWN_FOLD_ANNOTATION` (E11), or only the
 * unfolds of a highlight. When a fold/unfold effect of the user's is present, each one is applied individually against the existing stored
 * list, keyed by `anchorKey` — see the file comment (R4) for why that, rather than rewriting the
 * whole list from CM6's live fold set, is what keeps this to only the user's own change. A
 * stored entry that isn't a well-formed `Anchor` (a PR-2-era raw-text record) has no key to
 * carry over and is dropped here, the same as the store's own load-time sanitiser already does.
 *
 * Warkworth-46 PR-4 (E15): a recorded fold also removes its anchor's key from `dormant` (so one
 * anchor is never in both lists), and the stored `contentHash` carries over unchanged.
 *
 * When the transaction's unfolds leave fewer anchors stored than before it (the net of all its
 * effects), one `recorded` / `unfolded` line goes to `diagnosticLog`, after the store write.
 *
 * The caller brings the stored keys up to date with what was typed first (src/note-track.ts).
 * `read` is the structure that refresh read, reused here when it is for this same document. */
export function recordFoldEffects(store: FoldStore, path: string, tr: Transaction, diagnosticLog?: DiagnosticSink, read?: ReadStructure | null): void {
	if (!hasUserFolds(tr)) return;

	const existing = store.get(path);
	const folds = new Map<string, StoredAnchor>();
	for (const raw of existing?.folds ?? []) {
		const anchor = parseAnchor(raw);
		if (anchor) folds.set(anchorKey(anchor), raw);
	}

	// Counted after keying, so old entries that share a key and collapse into one are not taken
	// for an unfold.
	const keyedBefore = folds.size;

	// E15: a fold makes its anchor active, so any set-aside copy of it goes. Collected over every
	// fold effect in the transaction, including one that a later unfold in the same transaction
	// undoes: the anchor is then in neither list, which is what CM6's own fold set shows too.
	const revived = new Set<string>();
	// One parse for every effect in the transaction.
	const describe = foldDescriber(tr.state, read?.doc.eq(tr.state.doc) ? read.blocks : undefined);
	for (const effect of userFoldEffects(tr)) {
		if (effect.is(foldEffect)) {
			const anchor = describe(effect.value);
			const key = anchorKey(anchor);
			folds.set(key, anchor as unknown as StoredAnchor);
			revived.add(key);
		} else if (effect.is(unfoldEffect)) {
			const anchor = describe(effect.value);
			folds.delete(anchorKey(anchor));
		}
	}

	// An unfold leaves `dormant` alone. An entry that is not a readable anchor has no key to
	// compare, so it is carried over as it is.
	const dormant = (existing?.dormant ?? []).filter((raw) => {
		const parsed = parseAnchor(raw);
		return parsed === null || !revived.has(anchorKey(parsed));
	});

	// E15: the recorder never rewrites an existing `contentHash`. That hash says which text the
	// stored anchors were last matched against, and only the restore path (which has waited for
	// the editor to hold the file's real text) may change it. A recorded fold made while the
	// editor is still loading, or an untagged native restore, would otherwise stamp the hash of
	// whatever the editor holds right now. Only a note with no record yet gets one, at creation.
	store.set(path, {
		contentHash: existing?.contentHash ?? hashText(tr.state.doc.toString()),
		folds: Array.from(folds.values()),
		dormant,
	});

	if (folds.size < keyedBefore) {
		reportDiagnostic(
			diagnosticLog,
			diagnosticEntry({
				path,
				pass: "recorded",
				outcome: "unfolded",
				editorLen: tr.state.doc.length,
				before: recordCounts(existing),
				after: recordCounts(store.get(path)),
			}),
		);
	}
}
