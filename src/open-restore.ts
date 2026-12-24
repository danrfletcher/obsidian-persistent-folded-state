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
 * A block opened to show a find match, a search result or a link's target is listed for its pane
 * (src/highlight-unfold.ts). Neither branch nor any guard check folds it, so it stays open until
 * the pane shows another note or the user folds it.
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
import { highlightedLines } from "./highlight-unfold";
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

/** T1: real Obsidian applies its own per-session fold restore to a freshly (re)opened leaf, and it
 * can land *after* `restoreOnOpen` has already dispatched its E4 correction, so a stale offset
 * (most visibly with reordered headings) wins. The native-restore guard re-runs the reconciliation
 * at the delays below to undo that. A check that finds the live folds already right dispatches and
 * writes nothing.
 *
 * T8: fixed delays alone were seen to miss a slow relaunch, so there is also one check tied to
 * Obsidian's `onLayoutReady`, and every check re-resolves the live `EditorView` (`resolveView`).
 *
 * The guard is for Obsidian's folds only, and ends at the user's first fold or unfold in the pane
 * (`endNativeRestoreGuard`). src/editor-watcher.ts tells the two apart by the task they arrive in:
 * untagged fold effects are Obsidian's when they come in the same task as a new editor state, or
 * when a fold follows an unfold-all in one task; anything else is the user's. A new editor state
 * restarts the pane's guard (`restartNativeRestoreGuard`). Known limits: a lone native fold in its
 * own task counts as the user's, and a new state given after the user acted, with no new open pass,
 * restarts the guard. */
const NATIVE_RESTORE_GUARD_DELAYS_MS: readonly number[] = [50, 300, 1000, 2500, 5000, 8000, 12000, 16000];

/** Orders the user's actions against the starts and restarts of guards. */
let sequence = 0;
/** When the user last folded or unfolded in each pane. */
const actedAt = new WeakMap<EditorView, number>();
/** When each pane last got a new editor state. */
const renewedAt = new WeakMap<EditorView, number>();

interface PaneGuard {
	readonly path: string;
	/** True once the user has folded or unfolded in the pane since this guard (re)started, or
	 * had done so before a restart. */
	userEnded(): boolean;
	/** The pane has a new editor state: run the schedule again from now. */
	restart(): void;
	/** Obsidian has restored folds in the pane: the next check unfolds the stale ones. */
	sweep(): void;
	/** A later open pass replaces a guard the user ended: no restart may revive it. */
	retire(): void;
}

/** The newest guard of each pane. */
const paneGuards = new WeakMap<EditorView, PaneGuard>();

/** The user has folded or unfolded in `view`: no later check of a guard that started in it, or
 * that resolves to it, does anything, including the guard of an open pass still matching. A guard
 * started afterwards is not affected. */
export function endNativeRestoreGuard(view: EditorView): void {
	actedAt.set(view, ++sequence);
}

/** `view` has a new editor state showing `path`: restarts that note's guard in the pane. A guard
 * for another note is no longer the pane's. */
export function restartNativeRestoreGuard(view: EditorView, path: string | null): void {
	renewedAt.set(view, ++sequence);
	dropNativeRestoreGuard(view, path);
	paneGuards.get(view)?.restart();
}

/** `view` now shows `path`: a guard for another note is no longer restarted here. */
export function dropNativeRestoreGuard(view: EditorView, path: string | null): void {
	const guard = paneGuards.get(view);
	if (guard && guard.path !== path) paneGuards.delete(view);
}

/** Obsidian has replaced the folds of `view` without a new editor state. */
export function noteNativeRestore(view: EditorView): void {
	paneGuards.get(view)?.sweep();
}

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
 * current one (which a re-match now guarantees), the anchor is removed from `folds`. A guard
 * still running knows that unfold was not the user's (the user's would have ended it), so it
 * restores the entry. A target whose anchor is still stored is left alone and nothing is written
 * for it. */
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

/** T1: starts the native-restore guard for a pane, one check per delay (see
 * `NATIVE_RESTORE_GUARD_DELAYS_MS`).
 *
 * `foldTargets` is what the open pass folded (never a G13-deferred or merely matched range), the
 * only thing a check ever (re)folds, skipping one the cursor is inside and one a highlight has
 * opened (src/highlight-unfold.ts).
 *
 * `protectedRanges` is every range the match decided on (deferred included) and is never unfolded;
 * neither is `knownLiveAtOpen`, what was live right after the open pass's own dispatch.
 *
 * Any other live fold is stale. The first check unfolds those, as does the first after a restart
 * or a restore (`noteNativeRestore`). A later check does so when a target is missing at the same
 * time.
 *
 * `passStart` is the `sequence` value when the open pass began, so that an action of the user's
 * made while it matched ends this guard too.
 *
 * Warkworth-46 PR-3: the open pass runs after the shared wait (src/load-wait.ts) has ended with
 * the pane holding the note's real text, so `delaysMs` is timed from the end of that wait, not
 * from `file-open`. Every check skips if the pane it resolves to shows other text
 * (`onTextMismatch` tells the caller, which logs it once). `onStoreChange` hears of every check
 * that puts stored folds back (`applied`) or deletes them (`cleaned`). */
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
	passStart: number = ++sequence,
): void {
	let since = Math.max(passStart, renewedAt.get(view) ?? 0);
	let targets = foldTargets;
	let protect = protectedRanges;
	const actedSince = (pane: EditorView): boolean => (actedAt.get(pane) ?? 0) > since;
	let actedBeforeRestart = false;
	let retired = false;
	// Seeded with every target the preceding dispatch left live. One that later goes missing on its
	// own, with no fold effect to end the guard (CM6 opens a fold the cursor enters), is left open.
	const everLive = new Set<string>(foldTargets.map(rangeKey));
	const reverted = new Set<string>();
	// The first check unfolds every stale fold; a later one only alongside a missing target.
	let unfoldDecided = false;
	// Set when Obsidian replaces the folds (`sweep`), until the next check.
	let replaced = false;
	/** Forgets what earlier checks saw: the pane's folds are no longer the ones they saw. */
	const reset = (): void => {
		everLive.clear();
		reverted.clear();
		unfoldDecided = false;
	};
	// T8: a later check can resolve to a different EditorView than `view` (Obsidian replaced the
	// pane), which has had none of this guard's corrections yet.
	let lastView: EditorView = view;

	const check = (): void => {
		// T8: re-resolve fresh every time rather than trusting the closed-over `view`.
		const live = resolveView?.(path) ?? view;
		if (retired || disposed?.current || !live.dom.isConnected) return; // unloaded, or the pane destroyed
		if (actedSince(view) || actedSince(live)) return; // the user's folds stand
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
			reset();
		}
		const nativeFolded = liveFoldedLineRanges(live.state);
		const cursorLine = cursorLineOf(live);

		// T19: every range live now that isn't protected and wasn't already live right after the
		// initial dispatch — the same "stale offset" `reconcileNativeRestore` would have flagged
		// at open time, just discovered on a later check instead.
		const staleNow = nativeFolded.filter(
			(n) => !protect.some((p) => sameRange(p, n)) && !knownLiveAtOpen.some((k) => sameRange(k, n))
		);
		// T19: a target that was live and has gone missing *at the same moment* a stale fold
		// appears is native restore replacing the folds (the user's own unfold would have ended
		// the guard).
		const nativeChurn =
			staleNow.length > 0 &&
			targets.some((target) => {
				const key = rangeKey(target);
				if (reverted.has(key) || !everLive.has(key)) return false;
				const stillLive = nativeFolded.some((n) => sameRange(n, target));
				const cursorInside = cursorLine !== null && target.startLine <= cursorLine && cursorLine <= target.endLine;
				return !stillLive && !cursorInside;
			});

		for (const target of targets) {
			const key = rangeKey(target);
			if (reverted.has(key)) continue;
			if (nativeFolded.some((n) => sameRange(n, target))) everLive.add(key);
			else if (everLive.has(key) && !nativeChurn) reverted.add(key); // opened without a fold effect
		}

		// A block a highlight opened stays open. It still counts as missing above, so a stale
		// fold that appears with it is undone.
		const opened = highlightedLines(live, candidates);
		const toFold = targets.filter((target) => {
			if (opened.has(target.startLine) || reverted.has(rangeKey(target))) return false;
			if (nativeFolded.some((n) => sameRange(n, target))) return false; // already live
			// G13 holds at check time too, not just at open time — the cursor is read fresh.
			return !(cursorLine !== null && target.startLine <= cursorLine && cursorLine <= target.endLine);
		});
		const toUnfold = !unfoldDecided || nativeChurn ? staleNow : [];
		unfoldDecided = true;

		dispatchFolds(live, toFold, toUnfold);
		// T1: native restore's unfold of a target was recorded as the user's; put its anchor
		// back. That includes a target Obsidian unfolded and a highlight has opened since,
		// which is not refolded. Nothing is written for a target whose anchor is still stored.
		const unfolded = replaced ? targets.filter((target) => opened.has(target.startLine) && !reverted.has(rangeKey(target))) : [];
		replaced = false;
		const putBack = [...toFold, ...unfolded];
		if (putBack.length > 0) reportCountChange("applied", liveText.length, () => restoreRefoldedAnchors(store, path, candidates, putBack));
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
	let timers: number[] = [];
	const schedule = (): void => {
		timers.forEach((timer) => win.clearTimeout(timer));
		timers = delaysMs.map((delay) => win.setTimeout(check, delay));
	};
	paneGuards.set(view, {
		path,
		userEnded: () => actedBeforeRestart || actedSince(view),
		sweep: () => {
			reset();
			replaced = true;
		},
		retire: () => {
			retired = true;
		},
		restart: () => {
			if (actedSince(view)) {
				// This runs before the new state's folds could be recorded, so the store still says
				// what the user left: fold no target he unfolded, unfold nothing he folded.
				actedBeforeRestart = true;
				const keys = new Set((store.get(path)?.folds ?? []).map((raw) => parseAnchor(raw)).map((a) => a && anchorKey(a)));
				const stored = candidates.filter((c) => keys.has(anchorKey(c.anchor))).map((c) => c.range);
				targets = targets.filter((t) => stored.some((s) => sameRange(s, t)));
				protect = stored;
			}
			since = ++sequence;
			reset();
			schedule();
		},
	});
	schedule();
	// T8: one more check tied to Obsidian's own "layout (including every deferred leaf) is
	// actually ready" event. Fires immediately if layout is already ready.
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
 * matching at all, by looking each up among `candidates`, the blocks of the pane's text. A block a
 * highlight opened is left open. Only ever folds (idempotently); never
 * unfolds anything Obsidian's own native restore already applied (E4's "native restore is left
 * alone" for the unchanged case). */
function applyStoredFoldsVerbatim(view: EditorView, folds: readonly StoredAnchor[], candidates: readonly AnchoredBlock[]): void {
	const rangeByKey = new Map<string, LineRange>();
	for (const candidate of candidates) {
		if (isFoldable(candidate.range)) rangeByKey.set(anchorKey(candidate.anchor), candidate.range);
	}

	const nativeFolded = liveFoldedLineRanges(view.state);
	const opened = highlightedLines(view, candidates);
	const toFold: LineRange[] = [];
	for (const raw of folds) {
		const anchor = parseAnchor(raw);
		if (!anchor) continue;
		const range = rangeByKey.get(anchorKey(anchor));
		if (!range || opened.has(range.startLine)) continue;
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

	const passStart = ++sequence;
	const earlier = paneGuards.get(view);
	if (earlier?.userEnded()) {
		earlier.retire();
		paneGuards.delete(view);
	}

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
		// protectedRanges and knownLiveAtOpen are all empty), so the guard's first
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
			passStart,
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
		passStart,
	);
	logPass("rematched");
}
