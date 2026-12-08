/** Test runner configuration: resolves the same `@/…` aliases as tsconfig. */
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: { tsconfigPaths: true },
	test: {
		include: ["test/**/*.test.ts", "src/**/*.test.ts", "tools/**/*.test.ts"],
	},
});
