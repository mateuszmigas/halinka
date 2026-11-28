# `halinka run` without a separate server: later work

`halinka run` starts the server and a runner in its own process when the local server does not answer
([cli.md](../architecture/cli.md#halinka-run)). This file holds the work that a person can start when it is needed.

## Nice to have

- A follow error after `runs.create` stops the instance, which gives the run back as queued: the message names only
  the error. Add that `halinka start` continues the run.
- A Ctrl+C during `LocalInstance.start` (the migrations, the PGlite start) kills the process, as in `start`.
- A sandbox drain in the runner (`Sandboxes.idle` after the `stopped` spec of the named run) in place of the poll of
  `runs.get` at the end of `run`.
- `halinka agent key` needs a running server, so a first embedded run in a devcontainer takes the agent key only from
  the environment.
- `run` takes only `--runs-in` of the runner flags; the others (`--reach`, `--trust-features`, the limits) are for
  `start`.
- The start of the runner prints "could not remove what an agent test left" with a stack trace when Docker does not
  run, also in `start`.
- A failed embedded start deletes `server.json`, so a port that an earlier `start --port N` wrote there is lost. Put
  back the earlier content.
