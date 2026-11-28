import { git, NotARepo } from "../core/git.js";
import { harnessFiles, snapshot, toolFiles } from "../core/integrity.js";
import type { HookInput, HookOutcome, HookSpec } from "../core/hookIO.js";
import { readState, stateDir, writeState } from "../core/state.js";

// SessionStart (PLAN §9.4): when the session first starts, remember HEAD (so Stop can diff against it and a
// commit made during the session on the base branch is still checked) and hash the harness and tool files
// (so Stop can warn if they're tampered with). Fires on startup, resume, clear and compact: only the first
// one per session records each; resume and compact never overwrite them.

export const sessionStartSpec: HookSpec = { name: "session-start", requires: ["session_id"], handler: sessionStart };

export async function sessionStart(input: HookInput, root: string): Promise<HookOutcome> {
  let dir: string;
  try {
    dir = await stateDir(root);
  } catch (e) {
    if (e instanceof NotARepo) return { kind: "pass" };
    throw e;
  }
  const session = input.session_id ?? "";
  const state = readState(dir, session);
  if (state.integrity === null) writeState(dir, session, { integrity: snapshot([...harnessFiles(), ...toolFiles(root)]) });
  if (state.sessionHead !== null) return { kind: "pass" };
  const head = await git(root, ["rev-parse", "--verify", "-q", "HEAD"]).then((s) => s.trim(), () => "");
  if (head) writeState(dir, session, { sessionHead: head }); // no commits yet: the empty-tree base already covers everything
  return { kind: "pass" };
}
