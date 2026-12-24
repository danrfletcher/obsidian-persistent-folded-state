/**
 * The CM6-level restore wiring (PR-5): turns a settled non-user change (src/editor-watcher.ts)
 * into tagged fold effects dispatched to the one `EditorView` that saw it, and tracks whatever
 * G13 defers so a later update can finish the job once the cursor leaves. The actual decision
 * of what to fold is `src/restore-plan.ts`'s job (pure); this file only gathers the live CM6/
 * `FoldStore` inputs that function needs and dispatches its output.
 *
 * G11 (multi-pane): the match itself does nothing pane-aware. `createEditorWatcher` builds one
 * `ViewPlugin` instance per open `EditorView` (CM6's own lifecycle — see the file comment in
 * editor-watcher.ts), so two panes on the same path each run their own independent
 * `restoreSettledChange` call, after an outside change, against the one shared `FoldStore`.
 * Typing copied from one pane into another is not an outside change: that pane runs no match and
 * only shows the stored folds again (`showStoredFolds`).
 *
 * E6 (yielding): the matcher's own `yieldForWork` is a no-op by default (src/matcher.ts is kept
 * pure and timer-free) — the note passes inject a real one, a plain
 * `window.setTimeout(resolve, 0)`, so a large note's matching run yields back to the browser as
 * its work adds up instead of running in one uninterrupted synchronous burst.
 *
 * Two stages, shared with the open pass (src/open-restore.ts). A pass matches the text it
 * started with (`matchStored`), which can take seconds, and then ends through `finishPass`: each
 * matched block is moved through the edits typed since the pass began, the user's own folds and
 * unfolds made meanwhile are applied in order, and folds, dormant list and hash are written in one
 * `store.set`, all describing the pane's text at that moment. What happens meanwhile is kept per
 * pane in a `PassLog`, fed by src/editor-watcher.ts. The user's actions are held by position,
 * not by key, because a stored key may still be the old one. Every dispatched effect carries
 * `OWN_FOLD_ANNOTATION` (src/fold-recorder.ts), so it is never mistaken for a user fold.
 *
 * A block opened to show a find match, a search result or a link's target is listed for its pane
 * (src/highlight-unfold.ts). The open pass neither folds it nor leaves it waiting, and showing the
 * stored folds again after a pane copy leaves it open. A settled pass, after an outside change,
 * takes no account of the list.
 *
 * A pass is out of date when its pane is gone or shows another note (even if that note comes
 * back), a newer outside change has landed, the record was forgotten, deleted or moved, or the
 * plugin unloaded (`stopReason`). It then stops at its next yield, folds nothing and writes
 * nothing. After an outside change the user's actions carry over to the pass that replaces it;
 * an unfold is lost if that change rewrites the same line.
 *
 * PR-6 adds two more branches to this same pass, both driven off the one `store.get(path)` read
 * at the top:
 *  - No entry at all (E5/G15): there is nothing to match against, so this run adopts a baseline
 *    instead (src/baseline.ts) — read the folds already live in `view.state`, store them with
 *    the content hash, dispatch nothing. The active-fold/dormant machinery below never runs for
 *    this call.
 *  - An entry exists: the stored anchors are matched exactly as before, *and* the file's
 *    `dormant` list (still-fresh survivors only — src/dormant.ts's `freshDormantAnchors`) is
 *    folded into the *same* `matchAnchors` call as the active anchors (R1) — not a second,
 *    independent call, which is what let a dormant retry claim a candidate the active pass had
 *    already matched this round, folding one block twice and storing two anchors for it.
 *    Sharing one call's `consumed` tracking means a dormant anchor can only ever win a
 *    candidate the active pass didn't already take (never-break rule 4, enforced the same way
 *    it already is between two active anchors). A dormant anchor that matches folds through the
 *    same `planRestore`/`dispatchFolds` path as an active one (`finishPass`) and, when its block
 *    can fold, is promoted back into `folds`. A previously-active anchor the matcher now reports "no match" for is demoted
 *    into `dormant` via `addDormant` instead of just being dropped. A dormant anchor that
 *    matched a block too short to fold stays dormant with its original `dormantSince`.
 */
import { foldEffect, unfoldEffect } from "@codemirror/language";
import { ChangeSet, Text, type ChangeDesc, type Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { anchorKey, buildAnchors, parseAnchor, type Anchor, type AnchoredBlock, type LineRange } from "./anchors";
import { liveFoldedLineRanges } from "./live-folds";
import { blockStartingIn, contentsOf, diffChange, followBlock, refreshKeys, someSurvives, withoutRestored, type NoteTrack } from "./note-track";
import { reconcileNativeRestore } from "./vault-lifecycle";
import { foldDescriber } from "./describe-fold";
import { matchAnchors, type MatcherOptions, type MatchResult } from "./matcher";
import { planRestore } from "./restore-plan";
import { hasUserFolds, OWN_FOLD_ANNOTATION, userFoldEffects } from "./fold-recorder";
import { highlightedLines } from "./highlight-unfold";
import { hashText, type FoldStore } from "./fold-store";
import {
	addDormant,
	type DormantMatch,
	dropDormantClaimedByActive,
	freshDormantAnchors,
	splitDormantResults,
	survivorsStillDormant,
} from "./dormant";
import { buildBaseline } from "./baseline";
import {
	diagnosticEntry,
	recordChanged,
	recordCounts,
	reportDiagnostic,
	type DiagnosticOutcome,
	type DiagnosticSink,
} from "./diagnostic-log";
import { checkPass, type LoadWaitIo, type PassGate } from "./load-wait";
import type { FileFoldRecord, StoredAnchor } from "./types";

/** G13's waiting folds, kept across updates by src/editor-watcher.ts. A waiting fold is held by
 * its place in that pane's editor, never by a key: the span of the block's first line
 * (`from`..`lineTo`) and the end of its contents (`to`), moved through every change in the pane
 * (`mapDeferredTargets`). `contents` is what the block held, to tell it apart from a neighbour
 * if its line is split or another is typed above it. */
export interface DeferredFoldTarget {
	from: number;
	lineTo: number;
	to: number;
	contents: string;
}

export interface RestoreRunDeps {
	store: FoldStore;
	/** Passed through to `matchAnchors` verbatim except for `yieldForWork`, which this file
	 * always supplies for real (see the file comment) — a caller-supplied `yieldForWork` here
	 * still wins, so a test can override it (e.g. to count yields, or avoid needing fake-timer
	 * ticks for a small fixture that never does enough work to yield). */
	matcherOptions?: MatcherOptions;
	/** The window whose `setTimeout` backs the default `yieldForWork` — defaults to the real
	 * `window`, overridable the same way `FoldStore`/`SettleDebouncer` already are (popout
	 * windows, tests). */
	window?: Window;
	/** Resolves the markdown path `view` is showing right now, or `null` if it no longer shows
	 * one at all — used to detect "pane switched to another file" between the settle firing and
	 * the match finishing. */
	getActivePath: (view: EditorView) => string | null;
	/** The open notes' typed edits; told when the pass rewrites the keys. */
	noteTrack?: NoteTrack;
	/** Set once the plugin has unloaded: the pass then stops. */
	disposed?: { current: boolean };
	/** R1: true once a *newer* non-user change has already started a fresher run for this same
	 * view (E9 — "the last settled text wins"), at which point this run must drop everything
	 * rather than map its now-doubly-stale candidates forward. Defaults to `() => false` when
	 * omitted (a direct unit-test caller that only ever calls this once per view has no newer
	 * run to be superseded by). */
	isSuperseded?: () => boolean;
	/** Changes already made between `text` and the pane's document when the pass starts. Only
	 * used when the two differ and the pane has no `PassLog` of its own. */
	getChangesSinceSnapshot?: () => ChangeSet;
	/** PR-6 (G6): clock used for `dormantSince`/age checks. Defaults to `Date.now`; overridable
	 * so a test can drive dormancy and expiry with a fake clock instead of real wall time. */
	now?: () => number;
	/** Warkworth-46 PR-1 (GP6): where a pass that changes stored data logs its one `settled`
	 * line. Optional; fire and forget (the pass never waits on it, a failure in it never reaches
	 * the pass). A superseded run, a path mismatch and a pass that changes nothing log nothing. */
	diagnosticLog?: DiagnosticSink;
	/** Warkworth-46 PR-3 (E1-E5, E8, E18): the shared wait/guard (src/load-wait.ts). When given,
	 * the pass first checks that the pane shows `path` with the text `text` is, as it is on disk;
	 * if not it leaves a wait with the gate and returns `[]` having touched nothing. Omitted by a
	 * caller with no vault to read (a unit test): the pass then runs on `text` as it always did. */
	loadGuard?: SettledLoadGuard;
	/** True for a pass the guard itself released (the wait ended with real text, or with the
	 * user's own edit): it is not asked again, or a pane the user has edited would wait for ever. */
	guardCleared?: boolean;
}

/** What `restoreSettledChange` needs to use the shared wait/guard for one pane. */
export interface SettledLoadGuard {
	gate: PassGate<EditorView>;
	/** The wait's view of the outside world for this pane and `path`. */
	makeIo: (path: string) => LoadWaitIo;
	/** Runs the settled pass again, with the pane's text, once the wait has ended (the caller
	 * passes `guardCleared`). Called once however many triggers queued while it waited.
	 * `userEdited` is true when the wait ended through the user's own edit rather than because
	 * the text landed: no settle timer is then pending for `text`, so there is nothing for the
	 * caller to stand down for. */
	rerun: (path: string, text: string, userEdited: boolean) => void;
}

/** T1: delegates to `src/live-folds.ts` so this agrees with `src/baseline.ts` on the same
 * EOF-boundary convention `buildAnchors` uses — see that module's file comment. */
function currentFoldedLineRanges(view: EditorView): LineRange[] {
	return liveFoldedLineRanges(view.state);
}

export function cursorLineOf(view: EditorView): number | null {
	const pos = view.state.selection.main.head;
	if (pos < 0 || pos > view.state.doc.length) return null;
	return view.state.doc.lineAt(pos).number;
}

/** Anchor keys (`anchorKey`) for every entry *currently* stored for `path` — read fresh, not
 * from whatever snapshot drove the match, so a since-removed anchor is correctly absent (E3). A
 * PR-2-era raw-text record (no `siblingIndex`/`parentChain`) fails `parseAnchor` and is simply
 * excluded, same as everywhere else this PR reads stored folds. Exported for R2:
 * src/editor-watcher.ts's deferred-fold recheck needs the same fresh-live-anchor check this
 * module already does for its own (immediate) restore pass. */
export function liveAnchorKeySet(store: FoldStore, path: string): ReadonlySet<string> {
	const record = store.get(path);
	const keys = new Set<string>();
	for (const raw of record?.folds ?? []) {
		const anchor = parseAnchor(raw);
		if (anchor) keys.add(anchorKey(anchor));
	}
	return keys;
}

/** Warkworth-46 PR-3 (T1): the stored folds as they should read after a re-match, with every
 * active anchor the match moved onto a block now carrying that block's own, current anchor.
 *
 * Why: `anchorKey` is the block's full place (sibling index, text, parent chain, order number),
 * so an external edit that shifts a sibling (an agent drops or adds a line above a folded task)
 * leaves every later stored anchor matching its block only through a later tier. The re-match
 * folds the block, and the pass then stores the new `contentHash` — but if the old anchors were
 * kept, the next open would find that their keys name no block and have to run the matcher
 * again, against text that may have moved further still. Storing the matched block's current
 * anchor lets that open apply them by exact key.
 *
 * `existing` is the fresh store read (E3: an entry the user removed meanwhile is not brought back);
 * order is kept. An old anchor whose refreshed key is already held by another entry that is not
 * itself being re-keyed (the user folded that block meanwhile) is dropped rather than duplicated.
 * An anchor the match left unmoved, or that matched itself exactly, is returned untouched. Never
 * touches `dormant` and never decides what folds: it only rewrites what is stored. */
export function refreshMatchedFolds(
	existing: readonly StoredAnchor[],
	stored: readonly Anchor[],
	matches: readonly MatchResult[],
	candidates: readonly AnchoredBlock[],
): Map<string, StoredAnchor> {
	const current = new Map<string, StoredAnchor>();
	for (const raw of existing) {
		const anchor = parseAnchor(raw);
		if (anchor) current.set(anchorKey(anchor), raw);
	}

	const renames = new Map<string, { key: string; anchor: Anchor }>();
	for (let i = 0; i < stored.length; i++) {
		const match = matches[i];
		if (!match || match.tier === "none") continue;
		const fresh = candidates[match.target]?.anchor;
		if (!fresh) continue;
		const oldKey = anchorKey(stored[i]);
		const newKey = anchorKey(fresh);
		if (newKey === oldKey || !current.has(oldKey)) continue; // unchanged, or removed meanwhile (E3)
		renames.set(oldKey, { key: newKey, anchor: fresh });
	}
	if (renames.size === 0) return current;

	const refreshed = new Map<string, StoredAnchor>();
	for (const [key, raw] of current) {
		const rename = renames.get(key);
		if (rename === undefined) {
			refreshed.set(key, raw);
			continue;
		}
		const heldElsewhere = current.has(rename.key) && !renames.has(rename.key);
		if (!heldElsewhere && !refreshed.has(rename.key)) refreshed.set(rename.key, rename.anchor as unknown as StoredAnchor);
	}
	return refreshed;
}

/** Converts a line-range target into a CM6 character-offset fold effect: from the end of the
 * block's own first line to the end of its last line, leaving the first line itself visible
 * (the usual heading/task/list fold shape). Returns `null` rather than throwing when the doc no
 * longer has that many lines (it shrank between planning and dispatch), or when there's nothing
 * left to hide. */
function foldEffectFor(view: EditorView, range: LineRange): ReturnType<typeof foldEffect.of> | null {
	if (range.endLine <= range.startLine) return null; // nothing to collapse
	if (range.endLine > view.state.doc.lines) return null;
	const from = view.state.doc.line(range.startLine).to;
	const to = view.state.doc.line(range.endLine).to;
	if (from >= to) return null; // nothing left to hide
	return foldEffect.of({ from, to });
}

/** The one place this plugin's fold and unfold effects are dispatched: in one transaction tagged
 * as its own, in document order (by start, then end), because CM6 adds the folds of one
 * transaction as given and throws otherwise. */
export function dispatchFolds(view: EditorView, toFold: readonly LineRange[], toUnfold: readonly LineRange[] = []): void {
	const ordered = (ranges: readonly LineRange[]) =>
		[...ranges]
			.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)
			.map((range) => foldEffectFor(view, range))
			.filter((effect): effect is NonNullable<typeof effect> => effect !== null);
	const effects = [...ordered(toFold), ...ordered(toUnfold).map((effect) => unfoldEffect.of(effect.value))];
	if (effects.length === 0) return;
	view.dispatch({ effects, annotations: OWN_FOLD_ANNOTATION.of(true) });
}

function defaultYieldToHost(win: Window): () => Promise<void> {
	return () => new Promise((resolve) => win.setTimeout(resolve, 0));
}

/** The whole-block character span (start of its own first line to the end of its last) for
 * `range` within `doc` — the stable anchor points R1/R2 both map forward through subsequent
 * changes, as opposed to `foldEffectFor`'s own (separately recomputed, always-fresh) fold
 * boundaries. Clamped to `doc`'s current line count so a range computed against a
 * since-shrunk/grown document never throws. */
function blockSpan(doc: Text, range: LineRange): { from: number; to: number } {
	const startLine = Math.min(Math.max(range.startLine, 1), doc.lines);
	const endLine = Math.min(Math.max(range.endLine, 1), doc.lines);
	return { from: doc.line(startLine).from, to: doc.line(endLine).to };
}

/** The waiting fold for the block at `range`, in live-doc line numbers. */
function toDeferredFoldTarget(view: EditorView, range: LineRange): DeferredFoldTarget {
	const doc = view.state.doc;
	const { from, to } = blockSpan(doc, range);
	const lines = { startLine: doc.lineAt(from).number, endLine: doc.lineAt(to).number };
	return { from, lineTo: doc.lineAt(from).to, to, contents: contentsOf(doc, lines) };
}

/** A fold or unfold of the user's, as the block it was made on. */
export interface PassAction {
	folded: boolean;
	block: AnchoredBlock;
}

/** What happened in a pane, in order: typing, or the user's folds and unfolds on `doc`. */
export type PassStep = { changes: ChangeSet } | { doc: Text; ops: readonly PassAction[] };

/** What one pane has seen since the text a restore pass matches against. */
export interface PassLog {
	path: string;
	/** `store.removals(path)` when the log began. */
	epoch: number;
	/** The text the steps start from, and the text they end at. */
	base: Text;
	end: Text;
	/** The pane's document as last looked at, to notice a change nobody reported. */
	seen: Text;
	steps: PassStep[];
	run: PassRun | null;
}

export interface PassRun {
	log: PassLog;
	store: FoldStore;
	/** A newer outside change, or another note, has taken the pane. */
	dead: boolean;
}

/** One per pane, from an outside change (or a pass's start) until a pass finishes, or ends with
 * no other pass coming for the pane. A log kept longer would replay old actions over newer ones. */
const passLogs = new WeakMap<EditorView, PassLog>();

/** The passes now matching, so that what the user folds in one pane reaches the pass of another
 * pane on the same note. A pass takes itself out when it ends (`releasePass`). */
const runningPasses = new Set<PassRun>();

function textOf(text: string): Text {
	return Text.of(text.split(/\r\n?|\n/));
}

function newLog(path: string, epoch: number, doc: Text, seen: Text = doc): PassLog {
	return { path, epoch, base: doc, end: doc, seen, steps: [], run: null };
}

function addChange(log: PassLog, changes: ChangeSet, doc: Text): void {
	const last = log.steps[log.steps.length - 1];
	if (last && "changes" in last) log.steps[log.steps.length - 1] = { changes: last.changes.compose(changes) };
	else log.steps.push({ changes });
	log.end = doc;
}

/** Makes the log's steps end at `doc`, the text a transaction starts or ends on. */
function catchUp(log: PassLog, doc: Text): void {
	if (!log.end.eq(doc)) addChange(log, diffChange(log.end, doc), doc);
}

/** Restarts the log at `doc` (reached from its end by `changes`), keeping the user's actions on
 * the blocks that are still there. */
function rebase(log: PassLog, changes: ChangeSet, doc: Text): void {
	let later = changes;
	let blocks: AnchoredBlock[] | null = null;
	const kept: PassAction[] = [];
	for (let i = log.steps.length - 1; i >= 0; i--) {
		const step = log.steps[i];
		if ("changes" in step) {
			later = step.changes.compose(later);
			continue;
		}
		blocks ??= buildAnchors(doc.toString());
		const moved: PassAction[] = [];
		for (const op of step.ops) {
			const block = followBlock(op.block, step.doc, later, doc, blocks);
			if (block) moved.push({ folded: op.folded, block });
		}
		kept.unshift(...moved);
	}
	log.base = log.end = log.seen = doc;
	log.steps = kept.length > 0 ? [{ doc, ops: kept }] : [];
}

/** The pane gets no pass for what its log of `path` holds: the log is dropped. A running pass
 * keeps its own. */
export function dropPassLog(view: EditorView, path: string): void {
	const log = passLogs.get(view);
	if (log && log.path === path && !log.run) passLogs.delete(view);
}

/** The pane shows `path` (or no note): a log of another note is dropped and its pass is dead. */
export function keepPassLog(view: EditorView, path: string | null): void {
	const log = passLogs.get(view);
	if (!log || log.path === path) return;
	if (log.run) log.run.dead = true;
	passLogs.delete(view);
}

/** A change the user typed, or a copy of what he typed in another pane. */
export function logTyped(view: EditorView, tr: Transaction): void {
	const log = passLogs.get(view);
	if (!log || !tr.docChanged) return;
	catchUp(log, tr.startState.doc);
	addChange(log, tr.changes, tr.newDoc);
	log.seen = tr.newDoc;
}

/** The user's folds and unfolds in `tr`, a transaction of the pane `view` on `path`. */
export function logActions(view: EditorView, tr: Transaction, path: string, store: FoldStore): void {
	const logs = new Set<PassLog>();
	const own = passLogs.get(view);
	if (own) logs.add(own);
	for (const run of runningPasses) if (run.store === store && run.log.path === path) logs.add(run.log);
	if (logs.size === 0 || !hasUserFolds(tr)) return;
	const doc = tr.state.doc;
	const blocks = buildAnchors(doc.toString());
	const byLine = new Map(blocks.map((block) => [block.range.startLine, block]));
	const describe = foldDescriber(tr.state, blocks);
	const ops: PassAction[] = [];
	for (const effect of userFoldEffects(tr)) {
		const value = effect.value as { from: number; to: number };
		const line = doc.lineAt(value.from).number;
		const block = byLine.get(line) ?? { anchor: describe(value), range: { startLine: line, endLine: line } };
		ops.push({ folded: effect.is(foldEffect), block });
	}
	for (const log of logs) {
		catchUp(log, doc);
		log.seen = doc;
		log.steps.push({ doc, ops });
	}
}

/** An outside change: the running pass is dead, and the log restarts at the new text. A pane with
 * no log gets one, so actions made before the next pass starts are kept too. */
export function logOutsideChange(view: EditorView, path: string, store: FoldStore, changes: ChangeSet, before: Text, after: Text): void {
	const epoch = store.removals(path);
	const log = passLogs.get(view);
	if (log?.run) {
		log.run.dead = true;
		log.run = null;
	}
	if (!log || log.path !== path || log.epoch !== epoch) {
		passLogs.set(view, newLog(path, epoch, after));
		return;
	}
	catchUp(log, before);
	rebase(log, changes, after);
}

/** A new watcher instance on a pane (`EditorView.setState`). True when that replaced the text
 * under a running pass, which is then dead, as after any outside change. */
export function logStateReplaced(view: EditorView, path: string | null, store: FoldStore): boolean {
	keepPassLog(view, path);
	const log = passLogs.get(view);
	if (!log || path === null || log.end.eq(view.state.doc)) return false;
	const running = log.run !== null;
	logOutsideChange(view, path, store, diffChange(log.end, view.state.doc), log.end, view.state.doc);
	return running;
}

/** Starts a pass over `text`, taking over what the pane's log already holds. `since` is what has
 * changed from `text` to the pane's document, for a pane with no log. */
export function startPass(view: EditorView, path: string, text: string, store: FoldStore, since?: ChangeSet): PassRun {
	const snapshot = textOf(text);
	const doc = view.state.doc;
	const epoch = store.removals(path);
	let log = passLogs.get(view);
	const usable = log !== undefined && log.path === path && log.epoch === epoch && log.end.eq(doc);
	if (log && usable && !log.base.eq(snapshot) && snapshot.eq(log.end)) rebase(log, ChangeSet.empty(log.end.length), log.end);
	if (!log || !usable || !log.base.eq(snapshot)) {
		log = newLog(path, epoch, snapshot, doc);
		if (since && !since.empty && !doc.eq(snapshot) && since.length === snapshot.length) addChange(log, since, since.apply(snapshot));
		passLogs.set(view, log);
	}
	const run: PassRun = { log, store, dead: false };
	log.run = run;
	runningPasses.add(run);
	return run;
}

/** A pass that stopped. Its pane's log stays only when a newer outside change has a pass coming
 * to replace it. */
export function stopPass(view: EditorView, run: PassRun, reason: StopReason): void {
	if (reason !== "superseded") return endPass(view, run);
	runningPasses.delete(run);
	if (run.log.run === run) run.log.run = null;
}

function endPass(view: EditorView, run: PassRun): void {
	runningPasses.delete(run);
	if (run.log.run === run && passLogs.get(view) === run.log) passLogs.delete(view);
}

export interface StopChecks {
	store: FoldStore;
	disposed?: { current: boolean };
	getActivePath?: (view: EditorView) => string | null;
	isSuperseded?: () => boolean;
}

export type StopReason = "gone" | "forgotten" | "superseded";

/** Why `run` is out of date, or `null` when it is not. */
export function stopReason(view: EditorView, run: PassRun, checks: StopChecks): StopReason | null {
	const { path, epoch } = run.log;
	if (checks.disposed?.current || !view.dom.isConnected) return "gone";
	if (checks.getActivePath && checks.getActivePath(view) !== path) return "gone";
	if (checks.store.removals(path) !== epoch) return "forgotten";
	return run.dead || checks.isSuperseded?.() ? "superseded" : null;
}

export class PassStopped extends Error {
	constructor(readonly reason: StopReason) {
		super("persistent-folded-state: restore pass out of date");
	}
}

export function checkPassCurrent(view: EditorView, run: PassRun, checks: StopChecks): void {
	const reason = stopReason(view, run, checks);
	if (reason !== null) throw new PassStopped(reason);
}

/** `options` with a real yield by default, and every yield followed by `checkStopped`, which
 * throws to end the match. */
function stoppable(options: MatcherOptions | undefined, win: Window, checkStopped: () => void): MatcherOptions {
	const pause = options?.yieldForWork ?? defaultYieldToHost(win);
	const counted = options?.yieldToHost;
	return {
		...options,
		yieldForWork: async (units) => {
			await pause(units);
			checkStopped();
		},
		yieldToHost:
			counted &&
			(async () => {
				await counted();
				checkStopped();
			}),
	};
}

/** The first stage's result, for `finishPass`. Every block index is into `candidates`, the
 * blocks of the text the pass started with. */
export interface MatchedPass {
	/** The record as the pass started. */
	snapshot: FileFoldRecord;
	stored: Anchor[];
	matches: MatchResult[];
	candidates: AnchoredBlock[];
	dormantMatched: DormantMatch[];
	stillDormant: StoredAnchor[];
	now: number;
}

/**
 * The first stage of both passes: matches `snapshot`'s active and still-fresh dormant anchors
 * against the blocks of `text`. Throws `PassStopped` from a yield once `checkStopped` does.
 */
export async function matchStored(
	snapshot: FileFoldRecord,
	text: string,
	options: MatcherOptions | undefined,
	win: Window,
	now: number,
	checkStopped: () => void,
): Promise<MatchedPass> {
	const stored: Anchor[] = [];
	for (const raw of snapshot.folds) {
		const anchor = parseAnchor(raw);
		if (anchor) stored.push(anchor);
	}

	const candidates = buildAnchors(text);
	const candidateAnchors = candidates.map((c) => c.anchor);
	const matcherOptions = stoppable(options, win, checkStopped);

	// G6/R1: the same reload that re-matches the active folds also retries whatever's dormant
	// for this file — against the very same candidates, and in the very same `matchAnchors`
	// call as the active anchors, so a dormant retry can never be handed a candidate the active
	// pass already claimed this round (never-break rule 4).
	const dormantSurvivors = freshDormantAnchors(snapshot.dormant, now);
	const combinedStored = [...stored, ...dormantSurvivors.map((s) => s.anchor)];
	const combined: MatchResult[] = combinedStored.length > 0 ? await matchAnchors(combinedStored, candidateAnchors, matcherOptions) : [];
	const matches = combined.slice(0, stored.length);
	const dormantResults = combined.slice(stored.length);

	// T3/R6 (G6): a dormant anchor the shared match reported "no match" for may have lost its
	// only confident candidate to an active anchor (the user has meanwhile folded that block: the
	// dormant entry is dropped). Each loser is matched again alone to tell.
	const activeTargets = new Set<number>();
	for (const m of matches) if (m.tier !== "none") activeTargets.add(m.target);
	const losers = survivorsStillDormant(dormantSurvivors, dormantResults);
	let stillDormant = losers.map((s) => s.raw);
	if (losers.length > 0 && activeTargets.size > 0) {
		const solo = await matchAnchors(losers.map((s) => s.anchor), candidateAnchors, matcherOptions);
		stillDormant = dropDormantClaimedByActive(losers, solo, activeTargets).kept;
	}
	checkStopped();

	const dormantMatched = splitDormantResults(dormantSurvivors, dormantResults).matched;
	return { snapshot, stored, matches, candidates, dormantMatched, stillDormant, now };
}

/** The record the pass would write had nothing happened while it matched. */
function matchedRecord(pass: MatchedPass): FileFoldRecord {
	const { snapshot, stored, matches, candidates } = pass;
	// T1: matched folds are stored under their block's current anchor (see refreshMatchedFolds).
	const folds = refreshMatchedFolds(snapshot.folds, stored, matches, candidates);
	const missed: Anchor[] = [];
	for (let i = 0; i < stored.length; i++) {
		if (matches[i]?.tier !== "none") continue;
		const key = anchorKey(stored[i]);
		if (folds.delete(key)) missed.push(stored[i]);
	}
	let dormant = addDormant(pass.stillDormant, missed, pass.now);
	// A dormant match on a block that can fold is active again.
	for (const match of pass.dormantMatched) {
		const block = candidates[match.candidateIndex];
		if (block && block.range.endLine > block.range.startLine) folds.set(anchorKey(block.anchor), block.anchor as unknown as StoredAnchor);
		else dormant = [...dormant, match.anchor as unknown as StoredAnchor];
	}
	return { contentHash: snapshot.contentHash, folds: Array.from(folds.values()), dormant };
}

/** `record` after the user's folds and unfolds: each fold stores its block's anchor and takes it
 * out of `dormant`; each unfold takes it out of `folds`. */
function applyActions(record: FileFoldRecord, ops: readonly PassAction[]): FileFoldRecord {
	const keyOf = (raw: StoredAnchor): string | null => {
		const anchor = parseAnchor(raw);
		return anchor ? anchorKey(anchor) : null;
	};
	const folds = new Map<string, StoredAnchor>();
	for (const raw of record.folds) folds.set(keyOf(raw) ?? "", raw);
	let dormant = record.dormant;
	for (const op of ops) {
		const key = anchorKey(op.block.anchor);
		if (op.folded) {
			folds.set(key, op.block.anchor as unknown as StoredAnchor);
			dormant = dormant.filter((raw) => keyOf(raw) !== key);
		} else folds.delete(key);
	}
	return { contentHash: record.contentHash, folds: Array.from(folds.values()), dormant };
}

/**
 * The record to store at the end of a pass. `record` describes `base`, the text the pass matched;
 * `steps` is what happened since, ending at `current`. The result is what ending the pass first and
 * then doing those steps would have stored: typing moves the keys (`refreshKeys`), folds and
 * unfolds apply in order, so the user's last action wins.
 */
export function finishEntries(
	record: FileFoldRecord,
	base: Text,
	steps: readonly PassStep[],
	current: Text,
	currentBlocks: readonly AnchoredBlock[] = buildAnchors(current.toString()),
): FileFoldRecord {
	let result = record;
	let doc = base;
	let pending = ChangeSet.empty(base.length);
	for (const step of steps) {
		if ("changes" in step) {
			pending = pending.compose(step.changes);
			continue;
		}
		result = applyActions(refreshKeys(result, doc, pending, step.doc), step.ops);
		doc = step.doc;
		pending = ChangeSet.empty(doc.length);
	}
	result = refreshKeys(result, doc, pending, current, currentBlocks);
	return { contentHash: hashText(current.toString()), folds: result.folds, dormant: result.dormant };
}

export interface FinishedPass {
	/** The pane's text now, and its blocks. */
	doc: Text;
	blocks: readonly AnchoredBlock[];
	/** What the pass folded, and what it left for the cursor to leave (G13). */
	toFold: LineRange[];
	deferred: LineRange[];
	/** Every range a matched or stored fold has a claim on. */
	protectedRanges: LineRange[];
}

function isEmptyRecord(record: FileFoldRecord | undefined): boolean {
	return !record || (record.folds.length === 0 && record.dormant.length === 0);
}

/**
 * The second stage of both passes (see the file comment). Dispatches the folds and writes the
 * record once. `openPass` (E4) also unfolds every fold on screen that neither a match nor a
 * stored fold claims, and leaves the pane's highlighted blocks open. The caller has checked the pass is still current.
 */
export function finishPass(
	view: EditorView,
	run: PassRun,
	pass: MatchedPass,
	store: FoldStore,
	noteTrack: NoteTrack | undefined,
	openPass: boolean,
): FinishedPass {
	const { log } = run;
	const doc = view.state.doc;
	if (!doc.eq(log.seen) && log.seen.eq(log.end)) catchUp(log, doc); // a change nobody reported
	const { base, end } = log;
	const unchanged = base.eq(end);
	const blocks = unchanged ? pass.candidates : buildAnchors(end.toString());
	const record = finishEntries(matchedRecord(pass), base, log.steps, end, blocks);

	// A record emptied while the pass matched, with nothing the user did to explain it, was
	// cleared from outside this pass: it is not filled again.
	const cleared = isEmptyRecord(store.get(log.path)) && !isEmptyRecord(pass.snapshot);
	if (cleared && !log.steps.some((step) => "ops" in step)) throw new PassStopped("forgotten");

	let typed = ChangeSet.empty(base.length);
	for (const step of log.steps) if ("changes" in step) typed = typed.compose(step.changes);
	typed = withoutRestored(typed, base);
	const indexOf = new Map(blocks.map((block, i) => [block, i]));
	const moved = new Set<number>();
	const targets = [
		...pass.matches.map((match) => (match.tier === "none" ? undefined : match.target)),
		...pass.dormantMatched.map((match) => match.candidateIndex),
	];
	for (const target of targets) {
		const block = target === undefined ? undefined : pass.candidates[target];
		if (!block) continue;
		const now = unchanged ? block : followBlock(block, base, typed, end, blocks);
		if (now) moved.add(indexOf.get(now)!);
	}

	const keys = new Set<string>();
	for (const raw of record.folds) {
		const anchor = parseAnchor(raw);
		if (anchor) keys.add(anchorKey(anchor));
	}
	const found = Array.from(moved);
	const live = currentFoldedLineRanges(view);
	const plan = planRestore({
		stored: found.map((i) => blocks[i].anchor),
		matches: found.map((i): MatchResult => ({ tier: "exact", target: i })),
		candidates: [...blocks],
		alreadyFolded: live,
		cursorLine: cursorLineOf(view),
		liveAnchorKeys: keys,
	});
	const opened = openPass ? highlightedLines(view, blocks) : new Set<number>();
	const notOpened = (range: LineRange): boolean => !opened.has(range.startLine);
	const toFold = plan.toFold.map((t) => t.range).filter(notOpened);

	const stored = blocks.filter((block) => keys.has(anchorKey(block.anchor)));
	const storedStarts = new Set(stored.map((block) => block.range.startLine));
	const protectedRanges = [...found.map((i) => blocks[i].range), ...stored.map((block) => block.range)].filter((r) => r.endLine > r.startLine);
	const toUnfold = openPass
		? reconcileNativeRestore(live, protectedRanges).toUnfold.filter((r) => !storedStarts.has(r.startLine))
		: [];
	dispatchFolds(view, toFold, toUnfold);

	noteTrack?.rekeyed(log.path, end);
	store.set(log.path, record);
	endPass(view, run);
	return { doc: end, blocks, toFold, deferred: plan.deferred.map((t) => t.range).filter(notOpened), protectedRanges };
}

/** A settled pass is ending without a match. Unless a newer outside change has its own pass
 * coming, nothing will read the pane's log. */
function dropUnlessSuperseded(view: EditorView, path: string, deps: RestoreRunDeps): void {
	if (!deps.isSuperseded?.()) dropPassLog(view, path);
}

/**
 * Warkworth-46 PR-3: asks the shared guard (src/load-wait.ts) whether the pane shows `path` with
 * the text `text` is. A number (the disk text's length, for the log) means go ahead; `null` means
 * the pass must stop. Otherwise nothing has been written and this has done
 * what the verdict says, logging one `settled` line with store counts that are the same before
 * and after:
 *  - `wait` / `refuse` (text empty, half there, or another note's): a wait is left with the gate,
 *    unless this pane already has one, in which case that one keeps its clock and this pass kind's
 *    handlers replace the earlier ones. Only the call that starts a wait logs `waiting` (or
 *    `refused-empty` for an empty pane);
 *  - `read-failed`: one line, nothing waits.
 * When the wait ends with real text, or with the user's own edit (E8), `rerun` runs the pass once
 * with the pane's text. A user edit that left the pane empty is refused, never matched against
 * `""`. A wait that gives up, or whose note cannot be read, writes its line and nothing else.
 */
async function loadedForSettledPass(view: EditorView, path: string, text: string, deps: RestoreRunDeps, guard: SettledLoadGuard): Promise<number | null> {
	const io = guard.makeIo(path);
	const check = await checkPass("settled", path, text, io);
	if (check.verdict.decision === "proceed") return check.diskLen;
	const noPass = (): void => dropUnlessSuperseded(view, path, deps);

	const log = (outcome: DiagnosticOutcome, editorLen: number, diskLen: number): void => {
		const counts = recordCounts(deps.store.get(path));
		reportDiagnostic(deps.diagnosticLog, diagnosticEntry({ path, pass: "settled", outcome, editorLen, diskLen, before: counts, after: counts }));
	};
	if (check.verdict.decision === "read-failed") {
		log("read-failed", check.editorLen, -1);
		noPass();
		return null;
	}
	const started = guard.gate.hold("settled", view, path, io, {
		ready: ({ diskLen, userEdited }) => {
			// The pane as it is now, not as the wait saw it: the user may have kept typing since.
			const liveText = view.state.doc.toString();
			if (liveText === "" && diskLen !== 0) {
				log("refused-empty", 0, diskLen); // the user emptied a pane that never loaded: never match against ""
				noPass();
				return;
			}
			// A wait that ended through the user's edit says so: the pane's length differs from the disk's.
			if (userEdited) log("applied", liveText.length, diskLen);
			guard.rerun(path, liveText, userEdited === true);
		},
		ended: ({ state, editorLen, diskLen }) => {
			log(state, editorLen, diskLen);
			noPass();
		},
	});
	if (started) log(check.verdict.outcome ?? "waiting", check.editorLen, check.diskLen);
	return null;
}

/**
 * Runs one settled-non-user-change restore pass for `view` (the scope goal: "on a settled
 * non-user change it snapshots the stored anchors, asks the matcher for matches, and applies
 * them as tagged CM6 fold effects"). Returns whatever G13 deferred because the cursor sat
 * inside it — the caller (editor-watcher.ts) re-checks these on every later update via
 * `applyReadyDeferredFolds`. Never throws.
 */
export async function restoreSettledChange(
	view: EditorView,
	path: string,
	text: string,
	deps: RestoreRunDeps,
): Promise<DeferredFoldTarget[]> {
	// R2 (PR-7) and PR-3 R2: a settle timer captures `path` when it is first triggered
	// (src/editor-watcher.ts), but by the time it fires the pane may have moved to another file,
	// or a rename may have landed (real Obsidian mutates a renamed file's own TFile.path in place,
	// and src/fold-store.ts's `handleRename` has already re-keyed the store entry away from
	// `path`). Checked before the guard so a stale `path` neither leaves a wait nor writes a
	// `waiting` / `gave-up` / `read-failed` line that would read as a load failure, and before the
	// E5/G15 "no entry" branch below so it can never have `buildBaseline` create a brand-new store
	// entry under a key nothing on disk answers to any more. The later, narrower check further
	// down (after the possibly-slow match) still applies for the case where the rename arrives
	// *during* that match.
	if (deps.getActivePath(view) !== path) {
		dropUnlessSuperseded(view, path, deps);
		return [];
	}

	// Warkworth-46 PR-3 (E1-E5, E18): before anything is read from the store, the pane must show
	// this note with the text `text` really is. A pane that does not yet (empty, half-loaded, or
	// still showing another note) leaves a wait with the gate and nothing is matched, set aside
	// or rewritten; the pass runs again, once, when the wait ends. This covers the no-entry
	// baseline branch below too, so a never-seen note is never given an empty baseline.
	let diskLen = -1; // the log's "no disk read" value, for a pass that made none
	if (deps.loadGuard !== undefined && deps.guardCleared !== true) {
		const checked = await loadedForSettledPass(view, path, text, deps, deps.loadGuard);
		if (checked === null) return [];
		diskLen = checked;
	}

	const snapshot = deps.store.get(path);
	if (!snapshot) {
		// E5/G15: a never-before-seen file — there is nothing to match against, so adopt
		// Obsidian's current folds as the baseline instead. Dispatches nothing at all (no fold
		// or unfold effect, no transaction): the editor looks exactly as it was opened.
		const baseline = buildBaseline(view.state, text);
		deps.store.set(path, {
			contentHash: baseline.contentHash,
			folds: baseline.anchors as unknown as StoredAnchor[],
			dormant: [],
		});
		// PR-1 R1: this write is stored data too (an empty-editor baseline is the E18 failure
		// mode), so it is logged like every other pass that writes. Counts only.
		reportDiagnostic(
			deps.diagnosticLog,
			diagnosticEntry({
				path,
				pass: "baseline",
				outcome: "applied",
				editorLen: text.length,
				diskLen,
				before: recordCounts(undefined),
				after: recordCounts(deps.store.get(path)),
			}),
		);
		dropUnlessSuperseded(view, path, deps);
		return [];
	}
	if (isEmptyRecord(snapshot)) {
		dropUnlessSuperseded(view, path, deps);
		return [];
	}

	// A newer outside change already has its own pass coming: leave the pane's log to it.
	if (deps.disposed?.current || (deps.isSuperseded?.() ?? false) || deps.getActivePath(view) !== path) return [];
	const run = startPass(view, path, text, deps.store, deps.getChangesSinceSnapshot?.());
	const checkStopped = (): void => checkPassCurrent(view, run, deps);
	try {
		const pass = await matchStored(snapshot, text, deps.matcherOptions, deps.window ?? window, deps.now?.() ?? Date.now(), checkStopped);
		const finished = finishPass(view, run, pass, deps.store, deps.noteTrack, false);
		// Warkworth-46 PR-1: one log line, only when this pass changed what is stored. Counts
		// only: `snapshot` is the record as the pass started, `store.get` is what it is now.
		const next = deps.store.get(path);
		if (next && recordChanged(snapshot, next)) {
			reportDiagnostic(
				deps.diagnosticLog,
				diagnosticEntry({
					path,
					pass: "settled",
					outcome: "rematched",
					editorLen: text.length,
					diskLen,
					before: recordCounts(snapshot),
					after: recordCounts(next),
				}),
			);
		}
		return finished.deferred.map((range) => toDeferredFoldTarget(view, range));
	} catch (err) {
		if (!(err instanceof PassStopped)) throw err;
		stopPass(view, run, err.reason);
		return [];
	}
}

/**
 * Shows the stored folds again in a pane that was just given another pane's typing: folds every
 * block of `blocks` (the structure of the pane's text) that one of `folds` names and that is not
 * folded already, and returns the ones the cursor is inside as waiting folds. A highlighted block
 * of the pane is left open and does not wait. No matching, no store write; the fold transaction is tagged as the plugin's own.
 */
export function showStoredFolds(view: EditorView, folds: readonly StoredAnchor[], blocks: readonly AnchoredBlock[]): DeferredFoldTarget[] {
	const byKey = new Map(blocks.map((block, index) => [anchorKey(block.anchor), index]));
	const stored: Anchor[] = [];
	const matches: MatchResult[] = [];
	const opened = highlightedLines(view, blocks);
	for (const raw of folds) {
		const anchor = parseAnchor(raw);
		const target = anchor ? byKey.get(anchorKey(anchor)) : undefined;
		if (!anchor || target === undefined || opened.has(blocks[target].range.startLine)) continue;
		stored.push(anchor);
		matches.push({ tier: "exact", target });
	}
	const plan = planRestore({
		stored,
		matches,
		candidates: [...blocks],
		alreadyFolded: currentFoldedLineRanges(view),
		cursorLine: cursorLineOf(view),
		liveAnchorKeys: null,
	});
	dispatchFolds(view, plan.toFold.map((t) => t.range));
	return plan.deferred.map((target) => toDeferredFoldTarget(view, target.range));
}

/** R2: moves every waiting fold through one update's own `ChangeDesc` — called by
 * src/editor-watcher.ts on every update that carries a document change. One whose first line has
 * nothing left is dropped. */
export function mapDeferredTargets(targets: readonly DeferredFoldTarget[], changes: ChangeDesc): DeferredFoldTarget[] {
	const mapped: DeferredFoldTarget[] = [];
	for (const target of targets) {
		if (!someSurvives(changes, target.from, target.lineTo)) continue;
		const lineTo = changes.mapPos(target.lineTo, 1);
		mapped.push({
			from: changes.mapPos(target.from, -1),
			lineTo,
			to: Math.max(changes.mapPos(target.to, 1), lineTo),
			contents: target.contents,
		});
	}
	return mapped;
}

/** G13's other half: applies each waiting fold the cursor has left. `read` is called only when
 * there is one: it brings the stored keys up to date and gives the pane's block structure and the
 * stored keys. The block is found from the waiting fold's place (`blockStartingIn`) and folded
 * only if its key is still stored, so one the user unfolded or forgot meanwhile stays open
 * (R2). Returns the folds still waiting. */
export function applyReadyDeferredFolds(
	view: EditorView,
	pending: readonly DeferredFoldTarget[],
	read: () => { blocks: readonly AnchoredBlock[]; liveAnchorKeys: ReadonlySet<string> },
): DeferredFoldTarget[] {
	const cursorPos = view.state.selection.main.head;
	const inside = (target: DeferredFoldTarget): boolean => cursorPos >= target.from && cursorPos <= target.to;
	const stillPending = pending.filter(inside);
	if (stillPending.length === pending.length) return stillPending;

	const { blocks, liveAnchorKeys } = read();
	const ready = new Map<number, LineRange>();
	for (const target of pending) {
		if (inside(target)) continue;
		const block = blockStartingIn(target.from, target.lineTo, target.contents, view.state.doc, blocks);
		if (block && liveAnchorKeys.has(anchorKey(block.anchor))) ready.set(block.range.startLine, block.range);
	}
	dispatchFolds(view, [...ready.values()]);
	return stillPending;
}
