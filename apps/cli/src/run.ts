import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { SandboxKind } from "@halinka/protocol";
import {
  type ApiClient,
  type ApiError,
  type ApiOutputs,
  createApiClient,
  isUnauthorized,
} from "@halinka/server/client";
import { errorMessage } from "@halinka/utils/errors";
import { FileLocks } from "@halinka/utils/fileLocks";
import { readTextFile } from "@halinka/utils/fs";
import { halinkaHome } from "@halinka/utils/halinkaHome";
import { poll } from "@halinka/utils/poll";
import { parseRepoConfig, repoConfigPath } from "@halinka/workflow";

import { formatApiFailure, isConnectionRefused, problemLine } from "./apiFailure";
import {
  fail,
  failWithError,
  failWithUsage,
  parseCommandWithPositionals,
  parseRunsIn,
  runsInFlag,
} from "./args";
import { findRepoRoot } from "./findRepoRoot";
import type { LocalInstance } from "./localInstance";
import { localServerPort, readLocalServer } from "./localServerUrl";
import { logInHint, readToken } from "./logins";
import { registerRepo } from "./registerRepo";
import { RunFollower } from "./runFollower";
import { warnOfWorktree } from "./runnerStart";
import { RunPrinter } from "./runPrinter";
import { safeText } from "./safeText";
import { chooseServer } from "./serverChoice";
import { stopOnSignals } from "./signals";

const usage = `Usage: halinka run <workflow> [options]

Asks the server for a run of this repo, and follows it. Ctrl+C stops the follow; the run continues.
When the server of this machine does not answer, this process starts it and a runner until the run ends.
In this case, Ctrl+C cancels the run.

Options:
  --input <name=value>               An input of the workflow (repeat it)
  --repo <path>                      The repo, if it is not the repo of the current folder
  --server <local|url>               The server (default: HALINKA_SERVER_URL, then halinka use, then the server of this machine)
${runsInFlag.usage}. Only when this process starts the runner`;

const readTimeoutMs = 10_000;
const probeTimeoutMs = 2000;
const sandboxWaitMs = 60_000;
const pollMs = 500;
const serverStartWaitMs = 30_000;

// 128 + SIGINT: not a result of the run.
const followStoppedExitCode = 130;

type RunApi = Pick<ApiClient, "runs">;

type FoundServer =
  | { local: Awaited<ReturnType<typeof readLocalServer>> }
  | { instance: LocalInstance };

type RunRequest = { root: string; workflow: string; inputs: Record<string, string> };

type ExecuteOptions = {
  // Aborts the create and the follow.
  signal: AbortSignal;
  onCreate?: (api: RunApi, id: number) => Promise<void>;
};

class RunFailure extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

const parseInputs = (values: string[]) =>
  Object.fromEntries(
    values.map((value) => {
      const separator = value.indexOf("=");
      return separator > 0
        ? [value.slice(0, separator), value.slice(separator + 1)]
        : failWithUsage(`--input must be name=value. Got "${value}".`, usage);
    }),
  );

// A missing file can be fine: the server knows the repo, or it names the problem.
const refuseInvalidConfig = async (root: string) => {
  const source = await readTextFile(join(root, repoConfigPath)).catch(failWithError);
  const config = source === undefined ? undefined : parseRepoConfig(source);
  if (config && !config.ok) {
    fail(`${repoConfigPath} is not valid: ${config.problems.map(problemLine).join(", ")}.`);
  }
};

const isAnswering = async (server: string) => {
  try {
    await createApiClient(server).health(undefined, {
      signal: AbortSignal.timeout(probeTimeoutMs),
    });
    return true;
  } catch (error) {
    return !isConnectionRefused(error);
  }
};

// The server of this machine that answers, or an embedded one; another process can hold server.lock for a time.
const findLocalServer = async (sandboxKind: SandboxKind) => {
  const deadline = Date.now() + serverStartWaitMs;
  let isWaiting = false;
  const found = await poll<FoundServer | null>(async () => {
    const local = await readLocalServer().catch(failWithError);
    if (await isAnswering(local.url))
      return { local: await readLocalServer().catch(failWithError) };
    const instance = await startInstance(local.url, sandboxKind);
    if (instance) return { instance };
    if (!isWaiting) {
      isWaiting = true;
      console.log(
        "Another Halinka process holds the server of this machine. halinka run waits up to 30 s for the server.",
      );
    }
    return Date.now() < deadline ? undefined : null;
  }, pollMs);
  return (
    found ??
    fail(
      "The server of this machine did not answer in 30 s. Another Halinka process holds its server.lock. Stop that process first.",
    )
  );
};

// A crash leaves `isEmbedded` in server.json; only a live holder of the lock proves an embedded run.
const isServerLockHeld = () => new FileLocks(halinkaHome(), randomUUID()).isHeld("server");

const exitCodeOf = ({ status }: ApiOutputs["runs"]["get"]) => (status === "succeeded" ? 0 : 1);

const register = async (server: string, root: string) => {
  const registration = await registerRepo(server, root, { isListedFirst: true });
  if (!registration.ok) {
    throw new RunFailure(registration.problems.map(({ reason }) => reason).join("\n"));
  }
  return registration.value;
};

// `ended` is undefined when the signal stopped the follow.
const executeRun = async (
  server: string,
  repoId: number,
  { workflow, inputs }: RunRequest,
  { signal, onCreate }: ExecuteOptions,
) => {
  const api = createApiClient(server, { token: await readToken(server) });
  const { id } = await api.runs
    .create({ repoId, workflow, inputs }, { signal })
    .catch((error: ApiError) => {
      throw signal.aborted
        ? new RunFailure(
            `The server can have created the run. Look in the portal: ${server}/runs`,
            followStoppedExitCode,
          )
        : new RunFailure(formatApiFailure(error, server));
    });
  await onCreate?.(api, id);

  const runUrl = `${server}/runs/${id}`;
  const printer = new RunPrinter(process.stdout, process.stderr);
  printer.line(`Run ${id}: ${runUrl}`);
  const follower = new RunFollower({ api, workflowRunId: id, runUrl, printer, readTimeoutMs });
  const ended = await follower.follow(signal).catch((error: unknown) => {
    throw new RunFailure(isUnauthorized(error) ? logInHint(server) : errorMessage(error));
  });
  if (ended) printer.line(`Run ${id}: ${ended.status}${ended.error ? `: ${ended.error}` : ""}`);
  return { api, id, runUrl, printer, ended };
};

const runOnServer = async (server: string, request: RunRequest) => {
  try {
    const repoId = await register(server, request.root);
    const stopping = new AbortController();
    stopOnSignals(async () => stopping.abort());
    const { runUrl, printer, ended } = await executeRun(server, repoId, request, {
      signal: stopping.signal,
    });
    if (!ended) printer.line(`The run continues: ${runUrl}`);
    process.exitCode = ended ? exitCodeOf(ended) : followStoppedExitCode;
  } catch (error) {
    if (!(error instanceof RunFailure)) throw error;
    fail(safeText(error.message), error.exitCode);
  }
};

const startInstance = async (server: string, sandboxKind: SandboxKind) => {
  const { LocalInstance } = await import("./localInstance");
  const instance = await LocalInstance.start(localServerPort(server), {
    sandboxKind,
    capacity: 1,
    isSingleRun: true,
  });
  if (!instance) return undefined;
  instance.announce();
  console.log(
    "This process runs the server and the runner of the run. Keep it open until the run ends.",
  );
  warnOfWorktree(sandboxKind);
  return instance;
};

const waitUntilSandboxStops = async (api: RunApi, id: number) => {
  const deadline = Date.now() + sandboxWaitMs;
  const isStopped = await poll(async () => {
    const { sandbox } = await api.runs.get({ id });
    if (!sandbox?.isPending) return true;
    return Date.now() < deadline ? undefined : false;
  }, pollMs);
  if (!isStopped) console.warn(`The sandbox of run ${id} did not stop. halinka start stops it.`);
};

const executeEmbedded = async (
  instance: LocalInstance,
  request: RunRequest,
  setOnSignal: (onSignal: () => Promise<void>) => void,
) => {
  if (!(await instance.connect())) return followStoppedExitCode;
  const runnerClosed = new AbortController();
  void instance.runner.closed.then(() => runnerClosed.abort());
  let isCancelled = false;
  const server = instance.server.url;
  const repoId = await register(server, request.root);
  const { api, id, ended } = await executeRun(server, repoId, request, {
    signal: runnerClosed.signal,
    onCreate: async (api, id) => {
      setOnSignal(async () => {
        isCancelled = true;
        await api.runs.cancel({ id }).catch((error: unknown) => {
          console.error(safeText(`halinka could not cancel run ${id}: ${errorMessage(error)}`));
        });
      });
      await instance.runner.claimOnly(id).catch(() => {
        throw new RunFailure(`The runner stopped. halinka start continues run ${id}.`);
      });
      const { status, waitReason } = await api.runs.get({ id });
      if (status === "queued" && waitReason) {
        await api.runs.cancel({ id });
        throw new RunFailure(`Run ${id} cannot start: ${waitReason}. halinka run cancelled it.`);
      }
    },
  });
  if (!ended) throw new RunFailure(`The runner stopped. halinka start continues run ${id}.`);
  await waitUntilSandboxStops(api, id);
  return isCancelled && ended.status === "cancelled" ? followStoppedExitCode : exitCodeOf(ended);
};

const runEmbedded = async (instance: LocalInstance, request: RunRequest) => {
  const stopped = Promise.withResolvers<void>();
  let isInterrupted = false;
  let onSignal = async () => {
    isInterrupted = true;
    await instance.stop();
  };
  // The promise stays open until the instance stops, so a later Ctrl+C does not kill the process.
  stopOnSignals(async () => {
    await onSignal();
    await stopped.promise;
  });
  try {
    process.exitCode = await executeEmbedded(instance, request, (next) => (onSignal = next));
  } catch (error) {
    if (isInterrupted) {
      console.error(
        "halinka stopped before the run started. The server can have created it: halinka start runs it.",
      );
      process.exitCode = followStoppedExitCode;
    } else {
      const isFailure = error instanceof RunFailure;
      console.error(safeText(isFailure ? error.message : errorMessage(error)));
      process.exitCode = isFailure ? error.exitCode : 1;
    }
  } finally {
    await instance.stop();
    stopped.resolve();
  }
};

export const run = async (args: string[]) => {
  const { values: flags, positionals } = parseCommandWithPositionals(
    args,
    {
      input: { type: "string", multiple: true, default: [] as string[] },
      repo: { type: "string" },
      server: { type: "string" },
      ...runsInFlag.option,
    },
    usage,
  );
  const [workflow] = positionals;
  if (workflow === undefined || positionals.length > 1) {
    return failWithUsage("Give one workflow.", usage);
  }
  const inputs = parseInputs(flags.input);
  const request = { root: await findRepoRoot(flags.repo), workflow, inputs };
  const sandboxKind = parseRunsIn(flags["runs-in"], usage);
  const chosen = await chooseServer(flags.server, { usage, sends: "a run" });
  await refuseInvalidConfig(request.root);
  if (!chosen.isLocal) return runOnServer(chosen.url, request);
  const found = await findLocalServer(sandboxKind);
  if ("instance" in found) return runEmbedded(found.instance, request);
  const { local } = found;
  if (local.isEmbedded && (await isServerLockHeld())) {
    return fail(
      "Another halinka run uses the server of this machine. Wait until that run ends. To run more workflows at the same time, use halinka start.",
    );
  }
  return runOnServer(local.url, request);
};
