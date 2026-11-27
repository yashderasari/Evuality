import { describe, expect, it } from "vitest";
import { parseConfig } from "../../src/core/config.js";
import { addedLines, changedFiles, parseAddedLines, parseNameStatus } from "../../src/core/git.js";
import { makeRepo } from "../fixtures/repo.js";

const config = parseConfig({});

describe("changedFiles (plan §7 acceptance)", () => {
  it("includes committed-on-branch, unstaged, untracked-in-new-folder, spaces, renamed; excludes deleted", async () => {
    const r = makeRepo({ "src/edit.ts": "export const e = 1;\n", "src/old.ts": "export const o = 1;\n", "src/gone.ts": "export const g = 1;\n", "src/same.ts": "1;\n" });
    r.git("checkout", "-q", "-b", "feature");
    r.write("src/committed.ts", "export const c = 1;\n").commit("on branch");
    r.git("mv", "src/old.ts", "src/renamed.ts");
    r.git("rm", "-q", "src/gone.ts");
    r.commit("rename + delete");
    r.write("src/edit.ts", "export const e = 2;\n"); // unstaged
    r.write("src/new/deep/x.ts", "export const x = 1;\n"); // untracked, new folder
    r.write("src/my file.ts", "export const s = 1;\n"); // spaces

    const c = await changedFiles(r.root, config);
    expect(c?.sourceFiles).toEqual(["src/committed.ts", "src/edit.ts", "src/my file.ts", "src/new/deep/x.ts", "src/renamed.ts"]);
    expect(c?.deleted).toEqual(["src/gone.ts"]);
    expect(c?.base.via).toBe("merge-base HEAD main");
    expect([...(c?.untracked ?? [])].sort()).toEqual(["src/my file.ts", "src/new/deep/x.ts"]);
  });

  it("splits tests, drops ignored and non-source paths from code lists but keeps them in `changed`", async () => {
    const r = makeRepo({ "src/a.ts": "1;\n" });
    r.write("src/a.test.ts", "1;\n").write("src/__tests__/b.ts", "1;\n").write("dist/out.js", "1;\n").write("README.md", "x\n").write("tsconfig.json", "{}");
    const c = await changedFiles(r.root, config);
    expect(c?.sourceFiles).toEqual([]);
    expect(c?.testFiles).toEqual(["src/__tests__/b.ts", "src/a.test.ts"]);
    expect(c?.changed).toEqual(expect.arrayContaining(["README.md", "tsconfig.json", "dist/out.js"]));
  });

  it("not a git repo -> null", async () => {
    expect(await changedFiles(makeRepo({}, { init: false }).root, config)).toBeNull();
  });

  it("repo with no commits: everything counts, base is the empty tree", async () => {
    const r = makeRepo({ "src/a.ts": "1;\n" }, { commit: false });
    r.git("add", "src/a.ts");
    const c = await changedFiles(r.root, config);
    expect(c?.base.via).toMatch(/empty tree/);
    expect(c?.sourceFiles).toEqual(["src/a.ts"]);
  });

  it("base falls back: origin/main, then main, then master, then HEAD", async () => {
    const r = makeRepo({ "a.ts": "1;\n" });
    r.git("branch", "-m", "main", "trunk");
    const c = await changedFiles(r.root, config);
    expect(c?.base.via).toBe("HEAD");
    r.git("branch", "master");
    expect((await changedFiles(r.root, config))?.base.via).toBe("merge-base HEAD master");
    r.git("update-ref", "refs/remotes/origin/main", "HEAD");
    expect((await changedFiles(r.root, config))?.base.via).toBe("merge-base HEAD origin/main");
  });

  it("paths are relative to the project root even when it's a subfolder of the repo", async () => {
    const r = makeRepo({ "pkg/src/a.ts": "1;\n", "other/b.ts": "1;\n" });
    r.write("pkg/src/a.ts", "2;\n").write("other/b.ts", "2;\n").write("pkg/src/new.ts", "1;\n");
    const c = await changedFiles(`${r.root}/pkg`, config);
    expect(c?.sourceFiles).toEqual(["src/a.ts", "src/new.ts"]);
  });
});

describe("addedLines", () => {
  it("only lines added since base; untracked files count in full; renames keep old lines old", async () => {
    const r = makeRepo({ "src/a.ts": "// @ts-ignore\nconst x = 1;\n", "src/old.ts": "// @ts-ignore\nexport const o = 1;\n" });
    r.write("src/a.ts", "// @ts-ignore\nconst x = 2;\n// new\n");
    r.git("mv", "src/old.ts", "src/moved.ts");
    r.write("src/u.ts", "a\nb\n");
    const c = await changedFiles(r.root, config);
    const added = await addedLines(r.root, c?.base.sha ?? "", c?.sourceFiles ?? [], c?.untracked ?? new Set());
    expect(added.get("src/a.ts")).toEqual([
      { line: 2, text: "const x = 2;" },
      { line: 3, text: "// new" },
    ]);
    expect(added.get("src/moved.ts") ?? []).toEqual([]);
    expect(added.get("src/u.ts")?.map((l) => l.text)).toEqual(["a", "b", ""]);
  });

  it("parseAddedLines: paths with spaces, `+++` content lines, deleted files", () => {
    const diff = [
      "diff --git my file.ts my file.ts",
      "--- my file.ts\t",
      "+++ my file.ts\t",
      "@@ -0,0 +1,2 @@",
      "+++ looks like a header",
      "+second",
      "diff --git gone.ts gone.ts",
      "--- gone.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-x",
    ].join("\n");
    expect([...parseAddedLines(diff)]).toEqual([
      ["my file.ts", [{ line: 1, text: "++ looks like a header" }, { line: 2, text: "second" }]],
    ]);
  });

  it("parseNameStatus handles renames, copies and deletes", () => {
    expect(parseNameStatus("M\0a b.ts\0R100\0old.ts\0new.ts\0D\0gone.ts\0A\0n.ts\0")).toEqual({
      changed: ["a b.ts", "new.ts", "n.ts"],
      deleted: ["gone.ts"],
    });
  });
});
