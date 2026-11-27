import { git, NotARepo } from "../core/git.js";
import type { HookInput, HookOutcome, HookSpec } from "../core/hookIO.js";
import { readState, stateDir, writeState } from "../core/state.js";

// SessionStart (PLAN §9.4): remember HEAD when the session first starts, so Stop can diff against it and a
// commit made during the session on the base branch itself still gets checked. Fires on startup, resume,
// clear and compact: only the first one per session records; resume and compact never overwrite it.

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
  if (readState(dir, session).sessionHead !== null) return { kind: "pass" };
  const head = await git(root, ["rev-parse", "--verify", "-q", "HEAD"]).then((s) => s.trim(), () => "");
  if (head) writeState(dir, session, { sessionHead: head }); // no commits yet: the empty-tree base already covers everything
  return { kind: "pass" };
}
