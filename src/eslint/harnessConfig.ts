import type { ESLint, Linter } from "eslint";
import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";
import type { Config } from "../core/config.js";

// The harness's own flat config (PLAN §10). Plugins and parser are imported from the harness's
// node_modules, never the target repo's. Rule names/options checked against eslint 10.15,
// typescript-eslint 8.74 and eslint-plugin-sonarjs 4.2.
export function harnessConfig(config: Config): Linter.Config[] {
  const t = config.thresholds;
  return [
    {
      files: config.sourceExtensions.map((ext) => `**/*${ext}`),
      languageOptions: {
        parser: tseslint.parser, // no type information: fast, file-local
        parserOptions: { ecmaFeatures: { jsx: true } }, // .ts/.tsx use the extension; this covers .js/.jsx
      },
      plugins: { sonarjs, "@typescript-eslint": tseslint.plugin } as Record<string, ESLint.Plugin>,
      rules: {
        "max-lines": ["error", { max: t.maxLinesPerFile, skipBlankLines: false, skipComments: false }],
        complexity: ["error", { max: t.maxCyclomatic }],
        "sonarjs/cognitive-complexity": ["error", t.maxCognitive],
        "@typescript-eslint/no-explicit-any": "error",
        "@typescript-eslint/ban-ts-comment": ["error", { "ts-expect-error": "allow-with-description", minimumDescriptionLength: 10 }],
      },
    },
  ];
}
