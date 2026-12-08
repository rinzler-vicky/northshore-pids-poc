/**
 * Lint rules for the whole repository: strict type-checked TypeScript, JSDoc on every function
 * and class, and the house rule that each awaited step gets its own named line.
 */
import { defineConfig } from "eslint/config";
import prettier from "eslint-config-prettier";
import jsdoc from "eslint-plugin-jsdoc";
import tseslint from "typescript-eslint";

export default defineConfig(
	{ ignores: ["dist/", "node_modules/", "data/captures/"] },
	...tseslint.configs.strictTypeChecked,
	...tseslint.configs.stylisticTypeChecked,
	jsdoc.configs["flat/recommended-typescript-error"],
	{
		languageOptions: {
			parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
		},
		rules: {
			"jsdoc/require-jsdoc": [
				"error",
				{
					publicOnly: false,
					checkConstructors: false,
					require: {
						ClassDeclaration: true,
						FunctionDeclaration: true,
						MethodDefinition: true,
					},
					contexts: [
						"TSInterfaceDeclaration",
						"TSEnumDeclaration",
						"VariableDeclarator > ArrowFunctionExpression",
					],
				},
			],
			"jsdoc/require-returns": "off",
			"jsdoc/require-param": ["error", { checkDestructuredRoots: false }],
			"jsdoc/tag-lines": ["error", "never", { startLines: 0 }],
			"no-restricted-syntax": [
				"error",
				{
					selector: "MemberExpression[object.type='AwaitExpression']",
					message: "One step per line: put the awaited value in a named const first.",
				},
				{
					selector: "CallExpression[callee.type='AwaitExpression']",
					message: "One step per line: put the awaited value in a named const first.",
				},
				{
					selector: "TaggedTemplateExpression[tag.type='CallExpression']",
					message: "Do not compute a template tag inline: name it first.",
				},
			],
			"padding-line-between-statements": [
				"error",
				{ blankLine: "always", prev: "*", next: "return" },
				{ blankLine: "always", prev: "*", next: ["if", "for", "while", "try", "switch"] },
				{ blankLine: "always", prev: ["if", "for", "while", "try", "switch"], next: "*" },
			],
			"lines-between-class-members": ["error", "always"],
			"@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
			"@typescript-eslint/consistent-type-imports": "error",
			"@typescript-eslint/explicit-member-accessibility": "error",
		},
	},
	prettier,
);
