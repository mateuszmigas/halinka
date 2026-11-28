import { InMemoryTransport } from "@halinka/protocol/inMemoryTransport";
import { Runner } from "@halinka/runner";
import { loadOrCreateRunnerKey, runnerKeyPath } from "@halinka/runner/runnerKey";
import { halinkaHome } from "@halinka/utils/halinkaHome";

import { LocalServer } from "./localServer";
import { startRunner } from "./runnerStart";

type RunnerOptions = Omit<ConstructorParameters<typeof Runner>[1], "home" | "build">;

// The server and a runner of this machine in one process, over the in-memory transport.
export class LocalInstance {
  private stopping: Promise<void> | undefined;

  private constructor(
    private readonly local: LocalServer,
    readonly runner: Runner,
  ) {}

  // `undefined` when another process holds server.lock.
  static async start(port: number, runnerOptions: RunnerOptions) {
    const key = await loadOrCreateRunnerKey(halinkaHome());
    const local = await LocalServer.start(port, { isEmbedded: runnerOptions.isSingleRun === true });
    if (!local) return undefined;
    const runner = new Runner(new InMemoryTransport(local.server, key.publicKey), {
      home: halinkaHome(),
      build: local.build,
      ...runnerOptions,
    });
    const registered = await local.server.registerLocalRunner(key);
    if (!registered || registered.refusal) {
      const path = runnerKeyPath(halinkaHome());
      console.error(
        registered
          ? `The server refuses the runner "${registered.name}" of this machine: ${registered.refusal}.`
          : `Another runner is named "${key.name}". Set another "name" in ${path}, or restore the runner.json of that runner.`,
      );
      await local.stop();
      process.exit(1);
    }
    return new LocalInstance(local, runner);
  }

  get server() {
    return this.local.server;
  }

  announce() {
    this.local.announce();
  }

  connect() {
    return startRunner(this.runner, { stopBeforeFail: () => this.local.stop() });
  }

  stop() {
    this.stopping ??= (async () => {
      try {
        await this.runner.stop();
      } finally {
        await this.local.stop();
      }
    })();
    return this.stopping;
  }
}
