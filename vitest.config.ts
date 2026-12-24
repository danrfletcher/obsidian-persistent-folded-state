import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
	resolve: {
		alias: { obsidian: fileURLToPath(new URL("./tests/mocks/obsidian.ts", import.meta.url)) },
	},
	test: {
		environment: "jsdom",
		include: ["tests/**/*.test.ts"],
		// Only a guard against hangs: no test asserts elapsed time through it. The default 5 s is
		// too short for the full suite on a busy machine, where a test that takes under half a
		// second alone ("GP2 x10" in open-restore) has run for over 5 s and failed.
		testTimeout: 20_000,
	},
});
