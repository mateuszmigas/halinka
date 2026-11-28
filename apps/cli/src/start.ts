import { join } from "node:path";

import { hostGit } from "@halinka/sandbox/host";
import { readTextFile } from "@halinka/utils/fs";
import { normalizeUrl } from "@halinka/utils/serverUrl";
import { parseRepoConfig, repoConfigPath } from "@halinka/workflow";

import { fail, parseCommandArgs, portFlag, parsePort, parseRunnerFlags, runnerFlags } from "./args";
import { problemLines } from "./definitionFiles";
import { firstRunSteps } from "./firstRunSteps";
import { LocalInstance } from "./localInstance";
import { serverHeldReason } from "./localServerUrl";
import { registerRepo } from "./registerRepo";
import { warnOfWorktree } from "./runnerStart";
import { safeText } from "./safeText";
import { readSelection } from "./serverChoice";
import { stopOnSignals } from "./signals";

const usage = `Usage: halinka start [options]

Options:
${portFlag.usage}
${runnerFlags.usage}`;

const parseFlags = (args: string[]) => {
  const flags = parseCommandArgs(
    args,
    {
      ...portFlag.option,
      ...runnerFlags.option,
    },
    usage,
  );
  return { port: parsePort(flags.port, usage), runnerOptions: parseRunnerFlags(flags, usage) };
};

const noRepo = (reason: string, nextStep = "") => {
  console.log(safeText(`${reason} start registers no repo.${nextStep}`));
  return undefined;
};

const findLocalRepo = async () => {
  const root = await hostGit(process.cwd()).findRoot();
  if (!root) return noRepo("This folder is not in a git repository.");
  const source = await readTextFile(join(root, repoConfigPath));
  if (source === undefined)
    return noRepo(`${root} has no ${repoConfigPath}.`, " To add it: halinka init");
  const config = parseRepoConfig(source);
  if (!config.ok) {
    const problems = problemLines(repoConfigPath, config.problems).join("\n  ");
    console.error(
      safeText(`${repoConfigPath} is not valid. start registers no repo.\n  ${problems}`),
    );
    return undefined;
  }
  return { root, config: config.value };
};

const warnOfOtherServer = async (url: string) => {
  const selection = await readSelection(undefined).catch(() => undefined);
  if (!selection || selection.value === "local" || normalizeUrl(selection.value) === url) return;
  const remedy =
    selection.source === "halinka use" ? "halinka use local" : "unset HALINKA_SERVER_URL";
  console.warn(
    safeText(
      `${selection.source} selects ${selection.value} for the next commands. To use the server of this machine: ${remedy}`,
    ),
  );
};

export const start = async (args: string[]) => {
  const { port, runnerOptions } = parseFlags(args);
  // Before the server starts: a Ctrl+C also stops the git child.
  const repo = await findLocalRepo();
  const instance = (await LocalInstance.start(port, runnerOptions)) ?? fail(serverHeldReason());
  const { server, runner } = instance;
  stopOnSignals(() => instance.stop());
  instance.announce();
  if (!(await instance.connect())) return;
  console.log(
    `runner connected, runs in ${runnerOptions.sandboxKind}, server id ${runner.serverId}`,
  );
  warnOfWorktree(runnerOptions.sandboxKind);
  await warnOfOtherServer(server.url);
  void runner.closed.then((refusal) => {
    if (refusal) console.error(`The server ended the connection of the runner: ${refusal.message}`);
  });

  if (repo) {
    const registration = await registerRepo(server.url, repo.root);
    if (!registration.ok) {
      const reasons = registration.problems.map(({ reason }) => reason).join("\n");
      console.log(`did not register the repo ${repo.root}: ${reasons}`);
      return;
    }
    console.log(`registered the repo ${repo.root}`);
    const { sandboxKind } = runnerOptions;
    if (!repo.config.devcontainer && sandboxKind === "devcontainer") {
      console.warn(
        `${repoConfigPath} names no devcontainer, and the runner runs workflows in a devcontainer, so the runs of this repo stay in the queue. To run them in a worktree, add --runs-in worktree to halinka start`,
      );
      return;
    }
    const steps = await firstRunSteps({
      server: server.url,
      repoId: registration.value,
      root: repo.root,
      sandboxKind,
    }).catch(() => []);
    if (steps.length > 0) console.log(safeText(`Next steps:\n  ${steps.join("\n  ")}`));
  }
};
