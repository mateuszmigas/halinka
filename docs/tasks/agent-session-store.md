# Agent sessions outside the container

A devcontainer agent keeps its session files in its home in the container (`/home/halinka-agent`, `agentEnvironment`
in `packages/sandbox/src/devcontainer.ts`). The removal of the sandbox at the workspace TTL
([runners.md](../architecture/runners.md#desired-state)) removes them. A reopen or a recovery after that cannot
`session/load`, so it starts a new session with only the replayed messages and answers
([agents.md](../architecture/agents.md#session-and-turn-loop)), and the agent loses its tool calls and their results.
Keep a copy of the session outside the container, and put it back before a load. A worktree run is not affected: the
agent uses the home of the host user.

## Nice to have

- Find the session files of each preset (Claude Code: `~/.claude/projects/<folder>/<session id>.jsonl`; Codex:
  `$CODEX_HOME/sessions/`) and add the path to `AgentPreset`, so a new agent needs no code.
- Copy the files at each give-back, because the session closes there. Stream them out on `Sandbox.spawn` stdout, as
  the checkpoint bundle does: the host never opens a path that the container controls
  ([sandbox.md](../architecture/sandbox.md#decisions)).
- Decide the storage: next to the clone on the runner (a `github` run that another runner claims cannot load it), or
  on the server (size, and the same choice as [step-artifacts](step-artifacts.md) and
  [cloudflare-server](cloudflare-server.md)).
- The files hold the tool output as the agent got it, without masks. Decide whether the copy is masked or refused when
  it holds a lent value ([sandbox.md](../architecture/sandbox.md#masks)).
- Set a size limit. A copy above it is not kept, and the next load falls back to a new session.
- Check that a restored session keeps the cost baseline ([agents.md](../architecture/agents.md#recovery-of-an-interrupted-step)).
