// Sources for tests-and-coverage fixtures, calibrated against vitest 4.1 (v8) and jest 30 (babel/istanbul).

/** `grade(n)`: ten branches, each `return` on its own line, so line coverage depends on which inputs a test passes. */
export function gradeSource(esm: boolean): string {
  const body = Array.from({ length: 10 }, (_, i) => `  if (n === ${i}) {\n    return "g${i}";\n  }`).join("\n");
  const fn = `function grade(n) {\n${body}\n  return "none";\n}\n`;
  return esm ? `export ${fn.replace("grade(n)", "grade(n: number): string")}` : `${fn}module.exports = { grade };\n`;
}

/** A test calling grade() with the given inputs. */
export function gradeTest(esm: boolean, inputs: number[], extra = ""): string {
  const calls = inputs.map((i) => `  expect(grade(${i})).toBe(${i < 10 ? `"g${i}"` : '"none"'});`).join("\n");
  const head = esm ? 'import { expect, it } from "vitest";\nimport { grade } from "./grade";\n' : 'const { grade } = require("./grade");\n';
  return `${head}it("grades", () => {\n${calls}\n});\n${extra}`;
}
