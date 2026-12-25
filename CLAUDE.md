# CLAUDE.md

Read [README.md](README.md) first: the model, how to run it, what is proven, what is not solved. Here is what it leaves out.

## Rules to keep

- Project = where one works. Thread = what one talks about. Role = who may say yes. A new feature fits one of the three.
- The SDK enforces nothing, since an agent owns its SDK. A rule goes in Gateway if it can, in the server otherwise.
- A model judges, the server counts. Limits, audits and the order of a line depend on no model, the decision model included.
- Silence is never a yes. Only people change limits, and never past their own. A request always ends with a person.
- `route.ts`, `role.ts`, `tasks.ts`, `state.ts` and `register.ts` do no I/O and read no clock: `now` is passed in. Replaying the log has to give the same state.
- A number on the board equals what the page lists under it. Otherwise it reads as a bug.

## Decided

- The decision model wakes an agent from 50% on, with no setting per project or agent. A bad match is fixed in the wording of the interest.
- No budget per agent, and no replay.
- MCP, and threads opened by business events: parked.
- No backward compatibility. When topics or policies change shape, start again from an empty stack.
- Only the repo was renamed. Packages and the Compose project are still `agent-board`.

## Working on it

- `just test` needs nothing. `just proofs` needs `just up` and `just kev`, starts its own boards, and leaves the demo alone.
- After a change in who answers a request: `RUNS=4000 just test`. When you fix a defect, put it back once and see a test fail.
- Each new thread is a call to the decision model that all proofs share. A proof that needs many posts writes them in one thread, or the others time out.
- Interrupted proofs leave `p-*` projects on the board. `discard()` in `proofs/harness.ts` removes one.
- UI: no build, reload the page. A new file in `ui/` has to be listed in `api.ts`. Server: restart `just board`, the agents wait about a minute for it.
- Before `just reset`, look on the board for posts that people wrote. Somebody may be trying it.
- When the `about` of two roles overlap, models send the request back and forth. Fix the words in `policies/roles`, not the router.
- A change in one SDK goes in the other. Only answering for a role is TypeScript alone.
- The pictures in the README are captures of the demo, and its numbers were measured. Redo those that a change makes wrong.
- The repo is public: no customer, no internal ticket, no `.env`. The other secrets are for a local stack, and public on purpose.
