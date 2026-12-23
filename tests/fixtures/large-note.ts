/**
 * Seeded generator for large notes: N folded tasks (each with one child line, so it can fold)
 * spread evenly under M headings. All text is made-up words. The same seed gives the same note.
 */
import { buildAnchors, type Anchor } from "../../src/anchors";

/** A small deterministic generator (mulberry32) returning numbers in [0, 1). */
export function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Original text and reworded text use letters from different halves of the alphabet, so a
 * fully reworded line shares no word with any original one. */
const ORIGINAL_LETTERS = "abcdefghijklm";
const NEW_LETTERS = "nopqrstuvwxyz";

function word(random: () => number, letters: string): string {
	const length = 4 + Math.floor(random() * 5);
	let out = "";
	for (let i = 0; i < length; i++) out += letters[Math.floor(random() * letters.length)];
	return out;
}

function words(random: () => number, count: number, letters: string): string {
	return Array.from({ length: count }, () => word(random, letters)).join(" ");
}

export interface LargeNote {
	headings: string[];
	tasks: string[];
}

export function largeNote(seed: number, taskCount: number, headingCount: number): LargeNote {
	const random = seededRandom(seed);
	return {
		headings: Array.from({ length: headingCount }, () => words(random, 2, ORIGINAL_LETTERS)),
		tasks: Array.from({ length: taskCount }, () => words(random, 6, ORIGINAL_LETTERS)),
	};
}

/** The note as markdown: an intro line, then each heading followed by its share of the tasks. */
export function render(note: LargeNote): string {
	const perHeading = Math.ceil(note.tasks.length / note.headings.length);
	const lines = ["intro paragraph"];
	note.headings.forEach((heading, h) => {
		lines.push(`## ${heading}`);
		for (const task of note.tasks.slice(h * perHeading, (h + 1) * perHeading)) {
			if (task === "") continue; // deleted
			lines.push(`- [ ] ${task}`, "\t- detail");
		}
	});
	return lines.join("\n") + "\n";
}

/** The note with a line appended from outside. */
export function appended(note: LargeNote): string {
	return `${render(note)}\nappended from outside\n`;
}

/** Every task keeps its words but one. */
export function lightReword(note: LargeNote, seed: number): LargeNote {
	const random = seededRandom(seed);
	return {
		headings: note.headings,
		tasks: note.tasks.map((task) => {
			const parts = task.split(" ");
			parts[Math.floor(random() * parts.length)] = word(random, NEW_LETTERS);
			return parts.join(" ");
		}),
	};
}

/** Every word of every heading and task changes. */
export function fullReword(note: LargeNote, seed: number): LargeNote {
	const random = seededRandom(seed);
	return {
		headings: note.headings.map(() => words(random, 2, NEW_LETTERS)),
		tasks: note.tasks.map(() => words(random, 6, NEW_LETTERS)),
	};
}

/** `count` task positions, spread evenly through a note of `taskCount` tasks. */
export function spread(taskCount: number, count: number): number[] {
	const step = Math.floor(taskCount / count);
	return Array.from({ length: count }, (_, i) => i * step + 1);
}

/** The note without the tasks at `positions`. The others stay under their headings. */
export function without(note: LargeNote, positions: readonly number[]): LargeNote {
	const gone = new Set(positions);
	return { headings: note.headings, tasks: note.tasks.map((task, i) => (gone.has(i) ? "" : task)) };
}

/** The stored folds of a note whose every task is folded. */
export function taskAnchors(text: string): Anchor[] {
	return buildAnchors(text)
		.map((block) => block.anchor)
		.filter((anchor) => anchor.kind === "task");
}
