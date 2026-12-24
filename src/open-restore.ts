/**
 * The CM6-level wiring for G8/E4 (PR-7): the second real-world trigger `src/vault-lifecycle.ts`
 * names for a stored entry going stale — the file changed on disk while it wasn't open (a git
 * pull, a sync client, an external editor) rather than a live edit inside Obsidian (PR-5's own
 * `src/fold-restorer.ts`). Called once, synchronously-fired-but-async-resolving, from
 * `src/main.ts`'s `workspace.on("file-open", ...)` listener — deliberately *not*
 * `src/editor-watcher.ts`'s own `ViewPlugin` constructor, which fires on every CM6 pane
 * construction regardless of why (including, concretely, every test harness in this repo that
 * builds a view directly against an already-seeded store). "A file actually became the active
 * one" is the narrower, Obsidian-level signal this feature needs; `file-open` is that signal.
 * Warkworth-46 PR-2: `file-open` does not call this directly any more. A fresh pane's document is
 * still empty when it fires, so `restoreOnOpenWhenLoaded` (src/open-wait.ts) waits until the pane
 * shows this note's real text (src/load-wait.ts) and only then calls this with that text. The
 * decision made here is unchanged, and `scheduleNativeRestoreGuard` below starts from inside it, so the guard
 * now starts only after the wait ends.
 * The pane this runs against may be brand new, or may be the same pane CM6 happens to reuse for
 * a different file — either way, the entry the store already has for `path` (as opposed to no
 * entry at all, which stays `src/editor-watcher.ts`'s E5/G15 job) is what's being reconciled.
 *
 * G8 (content-hash comparison on open): `needsRematchOnOpen` (src/vault-lifecycle.ts) says whether
 * the text changed. Hash unchanged — the text as opened is byte-identical (modulo line-ending
 * normalisation — see `hashText`) to what was last stored — and every stored key names a block
 * (`everyKeyNamesABlock`; a record stored under an older identity may not), and
 * `applyStoredFoldsVerbatim` runs:
 * no matcher call at all, just the stored anchors looked up by exact `anchorKey` against fresh
 * candidates built from this same (unchanged) text, folding (idempotently) whichever aren't
 * already live. Obsidian's own native per-session fold restore is never touched in this branch —
 * nothing is ever unfolded here, only (idempotently) folded, matching E4's "the plugin adds
 * nothing that was not stored" for the common, nothing-changed-while-closed case, and giving a
 * note opened in a second pane right after the first (G11) the same folds the first pane has,
 * even if the first pane's own `restoreOnOpen` call (same path, same content, both unchanged)
 * already finished first.
 *
 * Hash changed, or a stored key names no block — re-match and re-apply in the two stages this
 * pass shares with PR-5's `restoreSettledChange` (src/fold-restorer.ts): `matchStored` on the text
 * the pass started with, then `finishPass`, which moves the matches through what was typed
 * meanwhile, applies the user's own folds and unfolds made meanwhile and writes the record once.
 * A pass that goes out of date while it matches writes and folds nothing.
 *
 * E4 (replacing, not just adding to, native restore): the one thing this file's re-match
 * branch does that `restoreSettledChange` never needs to is explicitly *unfold* something
 * (T13 — real Obsidian can reapply a line range as a side effect of reloading an externally-changed
 * file, before this plugin runs). When the match is done, every fold on screen that neither a
 * matched block (deferred-for-G13 ones included) nor a stored fold claims is a stale offset
 * (`reconcileNativeRestore`, src/vault-lifecycle.ts) and is unfolded, tagged `OWN_FOLD_ANNOTATION`.
 * T1: native restore can still land later — see `scheduleNativeRestoreGuard`, further down. R8:
 * the guard is given what must never be unfolded apart from what it may (re)fold, which is only
 * what this pass folded. A fold the user made during the pass is stored, so it is protected.
 *
 * G13 on open: `cursorLineOf` is still read and passed through to `planRestore`, so a block the
 * cursor already sits inside (Obsidian restores cursor position too) is deferred rather than
 * force-folded right under it, same as the live-edit path. What this file does *not* do is track
 * that deferral any further — there is no `pendingDeferred` entry added for it the way
 * `src/editor-watcher.ts`'s own settle path does. A deferred-on-open target simply stays however
 * it already was (folded, if native restore happened to leave it that way — `reconcileNativeRestore`
 * never unfolds a matched range regardless of deferral — or unfolded otherwise) until some later
 * live edit retriggers a restore pass through the ordinary PR-5 path. Judgement call: the PR's
 * listed deliverables are the hash comparison, the re-match/re-apply and the native-restore
 * replacement, not wiring a second pane into the live deferred-recheck queue.
 */
import { diffChange, type NoteTrack } from "./note-track";
import { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { anchorKey, buildAnchors, parseAnchor, type AnchoredBlock, type LineRange } from "./anchors";
import { liveFoldedLineRanges } from "./live-folds";
import type { MatcherOptions } from "./matcher";
import { hashText, type FoldStore } from "./fold-store";
import { checkPassCurrent, cursorLineOf, dispatchFolds, finishPass, matchStored, PassStopped, startPass, stopPass } from "./fold-restorer";
import { needsRematchOnOpen } from "./vault-lifecycle";
import { diagnosticEntry, recordCounts, reportDiagnostic, type DiagnosticSink, type RecordCounts } from "./diagnostic-log";
import { normaliseLineEndings } from "./load-wait";
import type { StoredAnchor } from "./types";

export interface OpenRestoreDeps {
	/** Set once the plugin has unloaded: the pass and its guard checks then do nothing. */
	disposed?: { current: boolean };
	/** The note `view` shows now, so a pass stops when the pane has moved on. */
	getActivePath?: (view: EditorView) => string | null;
	/** Typed edits still to be applied to the stored keys; applied before the pass reads them. */
	noteTrack?: NoteTrack;
	store: FoldStore;
	/** Same as `src/fold-restorer.ts`'s own `RestoreRunDeps.matcherOptions` — passed through to
	 * `matchAnchors` verbatim except for `yieldForWork`, which this file always supplies for real
	 * unless a caller overrides it. */
	matcherOptions?: MatcherOptions;
	/** The window whose `setTimeout` backs the default `yieldForWork`. Defaults to the real
	 * `window`. */
	window?: Window;
	/** Clock used for `dormantSince`/age checks. Defaults to `Date.now`. */
	now?: () => number;
	/** T8: re-resolves the live CM6 `EditorView` for `path`, fresh, each time
	 * `scheduleNativeRestoreGuard` checks — not just once, up front, the way the `view` this
	 * function was originally called with is. Real Obsidian relaunch testing found the guard
	 * never correcting a late native restore at all, no matter how long afterwards it was
	 * checked; a `view` captured once at file-open time and never re-resolved is the one part
	 * of the guard that has no way to recover from Obsidian quietly replacing the pane's
	 * editor sometime during a slow startup (deferred-leaf resolution, see T20's own precedent
	 * in src/editor-watcher.ts) — every later check against the stale reference would silently
	 * bail at its very first liveness check (`view.dom.isConnected`) forever after. Called with
	 * `path`; returning `null` falls back to the originally-captured `view` (every existing
	 * caller and test that doesn't pass this). `src/main.ts` supplies a real one, re-reading
	 * `app.workspace.activeEditor` the same way it resolves `cm` at file-open time. */
	resolveView?: (path: string) => EditorView | null;
	/** T8: Obsidian's own "the initial layout, including every deferred leaf's view, has
	 * finished resolving" signal — the same one `main.ts`'s own orphan-prune (R1) already
	 * waits on. `scheduleNativeRestoreGuard`'s own fixed delays are a guess at "long enough";
	 * a real relaunch's native restore has been observed arriving well past them. This adds
	 * one more guard check tied to an actual Obsidian-reported event instead of another guess,
	 * firing immediately if layout is already ready (the common, already-fast case) or once it
	 * becomes ready otherwise. Optional — omitted by every test that has no workspace to ask. */
	onLayoutReady?: (cb: () => void) => void;
	/** T19/T20/T22: overridable only for tests (to keep a "late arrival" scenario fast to run
	 * for real) — the real schedule `scheduleNativeRestoreGuard` checks on, replacing
	 * `NATIVE_RESTORE_GUARD_DELAYS_MS`'s own default when supplied. */
	guardDelaysMs?: readonly number[];
	/** Warkworth-46 PR-1 (GP6): where this pass logs its one diagnostic line. Optional; omitted
	 * by every caller that does not collect the log. Fire and forget: the pass never waits on it
	 * and a failure in it never reaches the pass. */
	diagnosticLog?: DiagnosticSink;
	/** Warkworth-46 PR-2: the length of the note's text on disk when the wait compared it with the
	 * editor (src/load-wait.ts), for the log line only. Omitted by a caller that made no disk read;
	 * the line then says -1. */
	diskLen?: number;
}

function isFoldable(range: LineRange): boolean {
	return range.endLine > range.startLine;
}

function sameRange(a: LineRange, b: LineRange): boolean {
	return a.startLine === b.startLine && a.endLine === b.endLine;
}

/** T1: real Obsidian has been observed applying its own native per-session fold restore for a
 * freshly (re)opened leaf *after* this file's own `restoreOnOpen` already ran and dispatched its
 * E4 correction below — specifically for the equal-line-count/reordered-heading shape (a stale
 * offset that used to be valid now lands on a different, still-foldable block, rather than on
 * non-foldable text the way GP4's own fixture happens to). `restoreOnOpen`'s one synchronous
 * `liveFoldedLineRanges` capture, and the one `reconcileNativeRestore`/dispatch pair that follows
 * it, both assumed native restore had already finished by then; sometimes it hasn't, and the
 * late arrival (whether it shows up as its own extra transaction or as Obsidian swapping the
 * view's whole state) wins, clobbering the correction. This re-runs the same reconciliation at a
 * couple of short delays afterwards so a late arrival still gets corrected instead of silently
 * standing. Each check is independent and a no-op (dispatches nothing, touches the store not at
 * all) once the live state already agrees with the matched set — the ordinary, already-
 * synchronous case this guards against never fires a second dispatch. Bails out (without
 * touching the view or the store) once the pane has gone away or moved on to different text, so
 * a guard scheduled for one open can never act against a later one in the same pane.
 *
 * T8: against a real Obsidian relaunch (not just a same-session reopen), these two fixed delays
 * were observed never correcting anything at all — not because the reconciliation itself is
 * wrong, but because both checks can run, find nothing stale yet (native restore hasn't landed),
 * and nothing ever checks again afterwards. There is no single delay that is long enough for
 * every machine and every startup — a deferred leaf's real editor can resolve an unpredictable
 * amount of time into a slow relaunch. Rather than guess a third, longer number, the
 * `onLayoutReady` check added below `scheduleNativeRestoreGuard` ties the backstop check to an
 * actual Obsidian-reported event (the same one `main.ts`'s own orphan-prune already waits on)
 * instead of a guess, and `resolveView` re-resolves the live `EditorView` fresh at every check
 * rather than trusting the one reference captured at file-open time, in case that's what was
 * silently going stale and bailing out the old checks for good.
 *
 * R8: the first shape of this guard re-ran `reconcileNativeRestore(nativeFolded, matchedRanges)`
 * on every check and dispatched its `toFold` — but `matchedRanges` is everything the match
 * decided on, deliberately including G13-deferred blocks and dormant matches `planRestore` chose
 * not to act on. Folding those around the cursor (breaking G13/F5) the moment `onLayoutReady`
 * fires synchronously (the normal case for any open after startup) was a straight regression, not
 * a timing edge case. The guard now takes two separate inputs instead of one: `foldTargets` is
 * exactly what the initial pass already decided to fold (`plan.toFold`/`dormantPlan.toFold`,
 * never a deferred or merely-matched range) — the only thing any check ever (re)folds, and only
 * once it re-checks the live cursor line still isn't inside it. `protectedRanges` is the original
 * `matchedRanges` — used only to decide what must never be unfolded, never to decide what to
 * fold.
 *
 * T19/T20/T22 (R9's own issue, now a blocking test finding rather than a deferred one): R8's own
 * guard decided the unfold side at most once per open — the first check that found the pane live
 * — because CM6 gives no way to tell a late, untagged native-restore transaction apart from the
 * user folding some unrelated block the plugin never matched. Against a real relaunch, that one
 * chance is spent far too early: the `onLayoutReady` check fires synchronously, immediately,
 * whenever layout is already ready by the time `restoreOnOpen` runs (the ordinary case for any
 * open well after startup), and the fixed 50/300ms delays are both well inside the multi-second
 * range a real native restore has been observed arriving in. Once that one early check finds
 * nothing stale yet, the guard never looked again — so a native restore racing in seconds later
 * stood uncorrected, and worse, it had also been seen *replacing* the plugin's own already-live
 * target fold outright (unfolding it) while folding some unrelated line instead, which the old
 * per-check "was live, now isn't -> the user undid it" bookkeeping then locked in as a deliberate
 * user unfold, so the target was never refolded either.
 *
 * The fix keeps the simple one-shot decision exactly as before (still the only thing that acts
 * on the *first* check, so an isolated, genuine user fold of something the plugin never matched
 * — nothing else about the live state changing at the same time — is still left alone forever
 * after, same as R8 established) but adds a second, independent correction that can fire on any
 * later check, gated on a narrower, two-part signal a lone user action can't produce: one of
 * `foldTargets` that was live goes missing *in the very same check a brand-new, unprotected fold
 * appears*. A user unfolding their own already-applied target never coincides with some other,
 * previously-dormant line spontaneously folding itself — that combination only happens when
 * something (native restore) replaced the pane's whole fold state out from under this guard.
 * When that correlation fires, the missing target is refolded (never marked "the user undid it")
 * and the newly-appeared unprotected fold is unfolded, however many checks after the first one
 * this takes. `NATIVE_RESTORE_GUARD_DELAYS_MS` is widened well past the two fixed delays so a
 * real, slow relaunch gets enough chances to be caught; `OpenRestoreDeps.guardDelaysMs` lets
 * tests shrink that schedule to run fast without waiting out the real one.
 *
 * Residual, accepted gap (unchanged from R9, still deferred): a native restore that purely
 * *adds* a stale fold without ever disturbing one of this guard's own targets (R9's case (c)) is
 * still only caught by the simple one-shot's first check, same as before T19's fix — there is no
 * available signal to tell that apart from a user folding some new, previously-untouched block in
 * isolation, and guessing wrong there would reintroduce R8's own regression. */
const NATIVE_RESTORE_GUARD_DELAYS_MS: readonly number[] = [50, 300, 1000, 2500, 5000, 8000, 12000, 16000];

/** T1: the one concrete side effect a late, untagged native-restore transaction has been
 * observed causing live — `src/fold-recorder.ts`'s own `recordFoldEffects` runs on every
 * transaction carrying a fold effect, tagged or not, so native restore reapplying a stale offset
 * gets recorded as if the user had just folded that block, planting a brand-new (and wrong)
 * active anchor. Once this guard's own reconciliation has decided a live range is stale (not in
 * the matched set at all — see `reconcileNativeRestore`), this removes whatever anchor the
 * candidate at that same range maps to from the stored `folds` list, if it's there, rather than
 * leaving it to linger as a dangling entry nothing ever folds again correctly. Never touches
 * `dormant`, and never removes an anchor the matched set still wants — only ones a
 * `reconcileNativeRestore` call already decided have no claim on it at all. */
function cleanupSpuriousNativeFolds(
	store: FoldStore,
	path: string,
	candidates: readonly AnchoredBlock[],
	staleRanges: readonly LineRange[],
): void {
	if (staleRanges.length === 0) return;
	const latest = store.get(path);
	if (!latest) return;

	const folds = new Map<string, StoredAnchor>();
	for (const raw of latest.folds) {
		const anchor = parseAnchor(raw);
		if (anchor) folds.set(anchorKey(anchor), raw);
	}

	let changed = false;
	for (const range of staleRanges) {
		const candidate = candidates.find((c) => sameRange(c.range, range));
		if (!candidate) continue;
		if (folds.delete(anchorKey(candidate.anchor))) changed = true;
	}
	if (changed) {
		store.set(path, { contentHash: latest.contentHash, folds: Array.from(folds.values()), dormant: latest.dormant });
	}
}

/** Warkworth-46 PR-3 (T1): puts back the stored anchor of a block this guard has just refolded
 * because native restore had unfolded it. `src/fold-recorder.ts` records every untagged unfold as
 * the user's own, so when native restore unfolds a block whose stored anchor is the block's
 * current one (which a re-match now guarantees), the anchor is removed from `folds`. The guard
 * is the one that knows that unfold was not the user's (a target it refolds is, by its own
 * rules, one the user did not undo), so it restores the entry. A target whose anchor is still
 * stored is left alone and nothing is written for it. */
function restoreRefoldedAnchors(
	store: FoldStore,
	path: string,
	candidates: readonly AnchoredBlock[],
	refolded: readonly LineRange[],
): void {
	if (refolded.length === 0) return;
	const latest = store.get(path);
	if (!latest) return;

	const folds = new Map<string, StoredAnchor>();
	for (const raw of latest.folds) {
		const anchor = parseAnchor(raw);
		if (anchor) folds.set(anchorKey(anchor), raw);
	}
	let changed = false;
	for (const range of refolded) {
		const candidate = candidates.find((c) => sameRange(c.range, range));
		if (!candidate) continue;
		const key = anchorKey(candidate.anchor);
		if (folds.has(key)) continue;
		folds.set(key, candidate.anchor as unknown as StoredAnchor);
		changed = true;
	}
	if (changed) {
		store.set(path, { contentHash: latest.contentHash, folds: Array.from(folds.values()), dormant: latest.dormant });
	}
}

function rangeKey(r: LineRange): string {
	return `${r.startLine}:${r.endLine}`;
}

/** T1: schedules `NATIVE_RESTORE_GUARD_DELAYS_MS`'s own re-checks — see that constant's comment
 * for why this exists, and R8/T19 for why the fold and unfold decisions each take their own
 * input and run on their own schedule.
 *
 * `foldTargets` is exactly what the initial pass decided to fold (never a G13-deferred or
 * merely-matched range) — the only thing any check ever (re)folds, skipping any target whose
 * range currently contains the cursor and never re-folding a target that's gone missing in
 * isolation (treated as the user undoing it — see `nativeChurn` below for the one exception).
 *
 * `protectedRanges` is every range the match actually decided on (active or dormant, deferred
 * included) — used only to decide what must never be unfolded.
 *
 * `knownLiveAtOpen` is every range that was already live right after the initial dispatch this
 * guard follows (native folds that dispatch didn't unfold, plus `foldTargets` itself).
 *
 * The unfold side runs in two parts. The simple part acts once, on the first check that finds
 * the pane live and showing the expected text, correcting exactly the ranges that are live now
 * but were neither protected nor already known live at open — the ordinary, fast-arriving late
 * native restore T1/T8 exist for. T19/T20/T22: that one chance alone isn't enough against a real
 * relaunch, where native restore can race in seconds later, well past every check this guard's
 * fixed schedule used to have — so a second, narrower correction (`nativeChurn`, computed fresh
 * every check regardless of whether the simple part already ran) also fires whenever one of
 * `foldTargets` that was live goes missing *in the same check a brand-new unprotected fold shows
 * up* — the one combination CM6 gives this guard any way to tell apart from an isolated user
 * fold/unfold of something it never matched (see this function's own file comment for why that
 * correlation, and not a wider "keep checking forever" rule, is the signal used).
 *
 * Warkworth-46 PR-3: this is only ever started by `restoreOnOpen`, which the open pass runs after
 * the shared wait (src/load-wait.ts) has ended with the pane holding the note's real text, so
 * `delaysMs` is timed from the end of that wait, not from `file-open`. Every check then skips if the
 * pane it resolves to shows other text (`onTextMismatch` tells the caller, which logs it once).
 * `onStoreChange` hears of every check that puts stored folds back (`applied`) or deletes them
 * (`cleaned`). */
export function scheduleNativeRestoreGuard(
	view: EditorView,
	expectedText: string,
	candidates: readonly AnchoredBlock[],
	foldTargets: readonly LineRange[],
	protectedRanges: readonly LineRange[],
	knownLiveAtOpen: readonly LineRange[],
	store: FoldStore,
	path: string,
	win: Window,
	resolveView?: (path: string) => EditorView | null,
	onLayoutReady?: (cb: () => void) => void,
	delaysMs: readonly number[] = NATIVE_RESTORE_GUARD_DELAYS_MS,
	onTextMismatch?: (editorLen: number) => void,
	onStoreChange?: (outcome: "applied" | "cleaned", editorLen: number, before: RecordCounts, after: RecordCounts) => void,
	disposed?: { current: boolean },
): void {
	// Fold side: seeded with every target the preceding dispatch already left live on `view`
	// itself (the usual case) — a target that later drops out of "live" after having been seen
	// live is, in isolation, the user unfolding it, never refolded again once that's noticed
	// (unless `nativeChurn` below says otherwise for that specific check).
	const everLive = new Set<string>(foldTargets.map(rangeKey));
	const reverted = new Set<string>();
	// Simple unfold side: see this function's own doc comment for why this only ever decides once.
	let unfoldDecided = false;
	// T8: the view a later check resolves to can be a wholly different EditorView instance
	// than `view` (Obsidian replaced the pane). That replacement never received this guard's
	// own initial dispatch, so nothing about it is "known live" or "already decided" yet —
	// reset all of the above the first time a check sees a different view than the last one,
	// so it's treated as a fresh pane to correct rather than one whose folds might have been
	// user-undone.
	let lastView: EditorView = view;

	const check = (): void => {
		// T8: re-resolve fresh every time rather than trusting the closed-over `view` — see
		// this function's own file comment (T8) for why.
		const live = resolveView?.(path) ?? view;
		if (disposed?.current || !live.dom.isConnected) return; // unloaded, or the pane destroyed
		// Warkworth-46 PR-3: compared after line-ending normalisation, the one rule every guarded
		// pass uses (src/load-wait.ts). A pane showing other text (an edit, a different file, a
		// half-loaded document) is skipped whole: nothing is folded or unfolded and `store.set`
		// is never reached.
		const liveText = live.state.doc.toString();
		if (normaliseLineEndings(liveText) !== normaliseLineEndings(expectedText)) {
			onTextMismatch?.(liveText.length);
			return;
		}
		if (live !== lastView) {
			lastView = live;
			everLive.clear();
			reverted.clear();
			unfoldDecided = false;
		}
		const nativeFolded = liveFoldedLineRanges(live.state);
		const cursorLine = cursorLineOf(live);

		// T19: every range live now that isn't protected and wasn't already live right after the
		// initial dispatch — the same "stale offset" `reconcileNativeRestore` would have flagged
		// at open time, just discovered on a later check instead.
		const staleNow = nativeFolded.filter(
			(n) => !protectedRanges.some((p) => sameRange(p, n)) && !knownLiveAtOpen.some((k) => sameRange(k, n))
		);

		// T19: a target that was live and has gone missing *at the same moment* a brand-new
		// unprotected fold appears is native restore replacing the whole fold set wholesale, not
		// a deliberate, isolated user unfold — a lone user action never coincides with some other,
		// previously-untouched line spontaneously folding itself in the same check.
		const nativeChurn =
			staleNow.length > 0 &&
			foldTargets.some((target) => {
				const key = rangeKey(target);
				if (reverted.has(key) || !everLive.has(key)) return false;
				const stillLive = nativeFolded.some((n) => sameRange(n, target));
				const cursorInside = cursorLine !== null && target.startLine <= cursorLine && cursorLine <= target.endLine;
				return !stillLive && !cursorInside;
			});

		for (const target of foldTargets) {
			const key = rangeKey(target);
			if (reverted.has(key)) continue;
			const isLive = nativeFolded.some((n) => sameRange(n, target));
			if (isLive) everLive.add(key);
			// R9: never mark a target reverted when the same check also shows a brand-new
			// unprotected fold — that's nativeChurn's own job to refold, not a user undo.
			else if (everLive.has(key) && !nativeChurn) reverted.add(key); // was live, now isn't — the user undid it
		}

		const toFold = foldTargets.filter((target) => {
			const key = rangeKey(target);
			if (reverted.has(key)) return false; // never refold what the user just unfolded
			if (nativeFolded.some((n) => sameRange(n, target))) return false; // already live
			// G13 holds at check time too, not just at open time — re-read the live cursor.
			if (cursorLine !== null && target.startLine <= cursorLine && cursorLine <= target.endLine) return false;
			return true;
		});

		let toUnfold: LineRange[] = [];
		if (!unfoldDecided) {
			// The simple, one-shot decision — still exactly what T1/T8 need (a fast-arriving
			// late native restore shows up at this, the very first live check) without
			// re-litigating every later check's live state against an isolated user action.
			unfoldDecided = true;
			toUnfold = staleNow;
		} else if (nativeChurn) {
			// T19/T20/T22: even once the simple decision above already ran and found nothing
			// (the common case when a real relaunch's native restore hasn't landed by the
			// first check), a later check that catches the correlated "target missing + new
			// stale fold" signal still corrects it, however many checks that takes.
			toUnfold = staleNow;
		}

		dispatchFolds(live, toFold, toUnfold);
		// T1: only on the churn correction, where a target that was live has just been unfolded
		// by native restore and recorded as a user unfold; an ordinary first-time fold of a
		// target already has its anchor stored, so nothing is written for it.
		if (nativeChurn) reportCountChange("applied", liveText.length, () => restoreRefoldedAnchors(store, path, candidates, toFold));
		if (toUnfold.length > 0) reportCountChange("cleaned", liveText.length, () => cleanupSpuriousNativeFolds(store, path, candidates, toUnfold));
	};
	// Runs one store correction and reports it only if it moved the stored fold count the way its
	// outcome says: up for `applied`, down for `cleaned`.
	const reportCountChange = (outcome: "applied" | "cleaned", editorLen: number, correct: () => void): void => {
		const before = recordCounts(store.get(path));
		correct();
		const after = recordCounts(store.get(path));
		if (outcome === "applied" ? after.folds > before.folds : after.folds < before.folds) onStoreChange?.(outcome, editorLen, before, after);
	};
	for (const delay of delaysMs) {
		win.setTimeout(check, delay);
	}
	// T8: one more check tied to Obsidian's own "layout (including every deferred leaf) is
	// actually ready" event, rather than a third guessed delay — see this function's own file
	// comment. Fires immediately if layout is already ready (redundant with, but no more
	// costly than, the 300ms check above in that case).
	onLayoutReady?.(check);
}

/** True when the `anchorKey` of every well-formed stored fold is the key of one of `candidates`.
 * An entry that is not a well-formed anchor names nothing either way and is not counted. */
function everyKeyNamesABlock(folds: readonly StoredAnchor[], candidates: readonly AnchoredBlock[]): boolean {
	const keys = new Set(candidates.map((c) => anchorKey(c.anchor)));
	return folds.every((raw) => {
		const anchor = parseAnchor(raw);
		return anchor === null || keys.has(anchorKey(anchor));
	});
}

/** G8 (hash unchanged, every stored key names a block): applies `folds` as stored, with no
 * matching at all, by looking each up among `candidates`, the blocks of the pane's text. Only ever folds (idempotently); never
 * unfolds anything Obsidian's own native restore already applied (E4's "native restore is left
 * alone" for the unchanged case). */
function applyStoredFoldsVerbatim(view: EditorView, folds: readonly StoredAnchor[], candidates: readonly AnchoredBlock[]): void {
	const rangeByKey = new Map<string, LineRange>();
	for (const candidate of candidates) {
		if (isFoldable(candidate.range)) rangeByKey.set(anchorKey(candidate.anchor), candidate.range);
	}

	const nativeFolded = liveFoldedLineRanges(view.state);
	const toFold: LineRange[] = [];
	for (const raw of folds) {
		const anchor = parseAnchor(raw);
		if (!anchor) continue;
		const range = rangeByKey.get(anchorKey(anchor));
		if (!range) continue;
		if (nativeFolded.some((native) => sameRange(native, range))) continue; // already live
		toFold.push(range);
	}
	dispatchFolds(view, toFold, []);
}

/**
 * G8/E4: runs once when a Markdown pane for `path` is constructed and the store already has an
 * entry for it (the no-entry case is E5/G15, handled entirely separately by the caller — see
 * src/editor-watcher.ts). Never throws; every failure is caught and logged by the caller, same
 * discipline as every other async restore path in this plugin.
 */
export async function restoreOnOpen(view: EditorView, path: string, text: string, deps: OpenRestoreDeps): Promise<void> {
	if (deps.disposed?.current || (deps.getActivePath && deps.getActivePath(view) !== path)) return;
	deps.noteTrack?.refresh(path);
	const record = deps.store.get(path);
	if (!record) return; // defensive: callers only invoke this when an entry already exists

	const currentHash = hashText(text);
	// Warkworth-46 PR-1: the counts the log reports are read from the store before and after the
	// pass (never the arrays themselves), and the line is written once the pass has finished.
	const before = recordCounts(record);
	const logPass = (outcome: "applied" | "rematched"): void =>
		reportDiagnostic(
			deps.diagnosticLog,
			diagnosticEntry({ path, pass: "open", outcome, editorLen: text.length, diskLen: deps.diskLen, before, after: recordCounts(deps.store.get(path)) }),
		);
	// PR-3: one `native-guard` `waiting` line per open, the first time a check finds the pane
	// showing other text. Counts are read at that moment; nothing is changed by the line.
	let nativeGuardSkipLogged = false;
	const logNativeGuardSkip = (editorLen: number): void => {
		if (nativeGuardSkipLogged) return;
		nativeGuardSkipLogged = true;
		const counts = recordCounts(deps.store.get(path));
		reportDiagnostic(
			deps.diagnosticLog,
			diagnosticEntry({ path, pass: "native-guard", outcome: "waiting", editorLen, diskLen: deps.diskLen, before: counts, after: counts }),
		);
	};
	const logNativeGuardChange = (outcome: "applied" | "cleaned", editorLen: number, was: RecordCounts, now: RecordCounts): void =>
		reportDiagnostic(
			deps.diagnosticLog,
			diagnosticEntry({ path, pass: "native-guard", outcome, editorLen, diskLen: deps.diskLen, before: was, after: now }),
		);
	if (!needsRematchOnOpen(record.contentHash, currentHash)) {
		const unchanged = buildAnchors(view.state.doc.toString());
		if (everyKeyNamesABlock(record.folds, unchanged)) {
			applyStoredFoldsVerbatim(view, record.folds, unchanged);
			logPass("applied");
			return;
		}
	}

	// G8 (the hash differs, or a stored key names no block): the stored folds have to be matched
	// again.
	if (record.folds.every((raw) => parseAnchor(raw) === null) && record.dormant.length === 0) {
		// Nothing stored at all to re-match — still reconcile against native restore: an empty
		// matched set unfolds every native fold outright (E4).
		dispatchFolds(view, [], liveFoldedLineRanges(view.state));
		deps.store.set(path, { contentHash: currentHash, folds: [], dormant: [] });
		// T1: native restore for this pane can still land after this handler already
		// returned — see scheduleNativeRestoreGuard's own comment. Nothing is matched or
		// folded here, and nothing was left live by the dispatch above (R8: foldTargets,
		// protectedRanges and knownLiveAtOpen are all empty), so the guard's one-shot unfold
		// check corrects anything native that shows up late.
		scheduleNativeRestoreGuard(
			view,
			text,
			buildAnchors(text),
			[],
			[],
			[],
			deps.store,
			path,
			deps.window ?? window,
			deps.resolveView,
			deps.onLayoutReady,
			deps.guardDelaysMs,
			logNativeGuardSkip,
			logNativeGuardChange,
			deps.disposed,
		);
		logPass("rematched");
		return;
	}

	const win = deps.window ?? window;
	const snapshotDoc = Text.of(text.split(/\r\n?|\n/));
	const since = view.state.doc.eq(snapshotDoc) ? undefined : diffChange(snapshotDoc, view.state.doc);
	const run = startPass(view, path, text, deps.store, since);
	const checkStopped = (): void => checkPassCurrent(view, run, deps);
	let finished;
	try {
		const pass = await matchStored(record, text, deps.matcherOptions, win, deps.now?.() ?? Date.now(), checkStopped);
		// E4: the second stage also unfolds whatever Obsidian's native restore folded on a stale
		// offset (T1: scheduleNativeRestoreGuard re-checks this later).
		finished = finishPass(view, run, pass, deps.store, deps.noteTrack, true);
	} catch (err) {
		if (!(err instanceof PassStopped)) throw err;
		stopPass(view, run, err.reason);
		// PR-1 R2: the record was forgotten while the match ran (for example by "Forget stored
		// folds for this note"). Nothing was written or folded; the pass is still logged.
		if (err.reason === "forgotten") logPass("applied");
		return;
	}

	// R8/T1: the guard (re)folds only what this pass folded, never unfolds what a match or a
	// stored fold claims, and treats everything live right now as known.
	scheduleNativeRestoreGuard(
		view,
		finished.doc.toString(),
		finished.blocks,
		finished.toFold,
		finished.protectedRanges,
		liveFoldedLineRanges(view.state),
		deps.store,
		path,
		win,
		deps.resolveView,
		deps.onLayoutReady,
		deps.guardDelaysMs,
		logNativeGuardSkip,
		logNativeGuardChange,
		deps.disposed,
	);
	logPass("rematched");
}
