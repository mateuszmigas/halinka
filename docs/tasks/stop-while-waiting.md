# Stop the container while a run waits for a person

A run that waits for a person keeps its lease and its running container for up to 24 h
([runners.md](../architecture/runners.md#decisions)). The container and its Compose services hold CPU and memory of
the runner host while nothing runs. The session closes at each question ([agents.md](../architecture/agents.md#session-and-turn-loop)),
and the checkpoint commit is the durable state, so a stopped container loses nothing that the run needs. An expired
run already does this: its spec becomes `stopped`, and the next claim starts the container and loads the session.

The Decisions section of runners.md rejected "stop the container during a wait (the answer must reach the same
session)". New reason: a stop keeps the session files in the container, so the answer reaches the same session through
`session/load`. Confirm this with Codex and Fable before the work starts.

## Nice to have

- Decide when to stop: at once at the wait, or after an idle time, because a person often answers in minutes and a
  start runs the lifecycle commands again.
- The engine holds the lease and owns the sandbox during the wait, so the engine stops and starts it. The supervisor
  and the portal do not touch a leased run.
- Find the cost of a start of a kept container: `up` and the lifecycle commands, the setup after `up`, the git config
  restore, the resource limits, the networks, a new proxy and its policy.
- A Compose service loses its memory state at a stop. Its volumes stay.
- A waiting run still uses no capacity.
