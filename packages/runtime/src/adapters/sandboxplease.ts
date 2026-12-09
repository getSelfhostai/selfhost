import type {
  CreateSandboxParams,
  SandboxInfo,
  Sandbox as SandboxPleaseBox,
  SandboxPleaseOptions,
} from "sandboxplease";
import { RUNTIMES, sizeFor } from "../catalog.js";
import type { RuntimeAdapter, Sandbox, SandboxState } from "../types.js";
import {
  cloneCommand,
  emit,
  LogBuffer,
  loadSdk,
  ranOutOfTime,
  secretValues,
  timedOutResult,
} from "./common.js";
import type { AdapterOptions } from "./options.js";

type BoxInfo = Pick<SandboxInfo, "status" | "cost" | "started_at" | "ended_at">;
type Box = Pick<SandboxPleaseBox, "id" | "exec" | "kill"> & {
  info: BoxInfo;
  files: Pick<SandboxPleaseBox["files"], "write" | "readBytes">;
};

export interface SandboxPleaseSdk {
  SandboxPlease: new (
    options: SandboxPleaseOptions,
  ) => {
    sandboxes: {
      create(params: CreateSandboxParams): Promise<Box>;
      get(id: string): Promise<Box>;
      list(): Promise<Box[]>;
    };
  };
}

function stateOf(info: BoxInfo): SandboxState {
  return info.status === "killed" ? "stopped" : info.status;
}

function isGone(error: unknown): boolean {
  const { status, code } = error as { status?: number; code?: string };
  return status === 404 || code === "sandbox_ended";
}

export function sandboxPleaseRuntime(options: AdapterOptions<SandboxPleaseSdk>): RuntimeAdapter {
  const runtime = RUNTIMES.sandboxplease;
  const now = options.now ?? (() => new Date());
  const load =
    options.load ?? (() => loadSdk<SandboxPleaseSdk>("sandboxplease", runtime.sdk?.version ?? ""));
  const fetch = options.fetch;
  const client = async () => {
    const { SandboxPlease } = await load();
    return new SandboxPlease({
      apiKey: options.credentials.key,
      ...(options.settings.url ? { baseURL: options.settings.url } : {}),
      ...(fetch ? { fetch: (url, init) => fetch(String(url), init) } : {}),
      timeout: (options.settings.create_timeout_seconds ?? 600) * 1000,
    });
  };
  const managed = new Map<string, LogBuffer>();

  function wrap(
    box: Box,
    sandboxes: Awaited<ReturnType<typeof client>>["sandboxes"],
    log: LogBuffer,
  ): Sandbox {
    let stopped = box.info.status === "killed";
    let stoppedAt: string | undefined;
    const refresh = async () => {
      if (!stopped) {
        try {
          box.info = (await sandboxes.get(box.id)).info;
          stopped = box.info.status === "killed";
        } catch (error) {
          if (!isGone(error)) throw error;
          stopped = true;
        }
      }
      if (stopped) {
        stoppedAt ??= now().toISOString();
        log.close();
        managed.delete(box.id);
      }
    };
    return {
      id: box.id,
      runtime: "sandboxplease",
      async exec(command, execOptions = {}) {
        if (stopped) throw new Error(`Sandbox ${box.id} is stopped`);
        const { cwd, env, timeoutMs } = execOptions;
        const begun = Date.now();
        let stdout = "";
        let stderr = "";
        try {
          const result = await box.exec(command, {
            ...(cwd ? { cwd } : {}),
            ...(env ? { env: { ...env } } : {}),
            ...(timeoutMs ? { timeout: Math.ceil(timeoutMs / 1000) } : {}),
            onStdout: (text) => {
              stdout += text;
              emit(execOptions, log, "stdout", text);
            },
            onStderr: (text) => {
              stderr += text;
              emit(execOptions, log, "stderr", text);
            },
          });
          if (timeoutMs && result.exitCode !== 0 && ranOutOfTime(begun, timeoutMs)) {
            return timedOutResult(result.stdout, result.stderr);
          }
          return { ...result, timedOut: false };
        } catch (error) {
          if (timeoutMs && (error as { code?: string }).code === "deadline_exceeded") {
            return timedOutResult(stdout, stderr);
          }
          throw error;
        }
      },
      writeFile: (path, content) => box.files.write(path, content),
      readFile: (path) => box.files.readBytes(path),
      logs: (signal) => log.read(signal),
      async snapshot() {
        throw new Error("The SandboxPlease runtime does not support snapshots.");
      },
      async status() {
        await refresh();
        return stopped ? "stopped" : stateOf(box.info);
      },
      async cost() {
        await refresh();
        const ended = box.info.ended_at ?? stoppedAt ?? now().toISOString();
        return {
          seconds: Math.max(
            0,
            Math.round((Date.parse(ended) - Date.parse(box.info.started_at)) / 1000),
          ),
          usd: box.info.cost,
          source: "provider",
        };
      },
      async stop() {
        if (!stopped) {
          try {
            await box.kill();
          } catch (error) {
            if (!isGone(error)) throw error;
          }
          stopped = true;
          stoppedAt = now().toISOString();
        }
        log.close();
        managed.delete(box.id);
      },
    };
  }

  return {
    kind: "sandboxplease",
    capabilities: {
      egress: true,
      secrets: true,
      snapshot: false,
      regions: ["us", "eu", "asia"],
      labels: false,
    },
    async create(spec) {
      const { sandboxes } = await client();
      const env = { ...spec.env, ...(await secretValues(spec, options.secrets)) };
      const size = sizeFor("sandboxplease", spec.size);
      const template = spec.image ?? options.settings.template;
      const region = (["us", "eu", "asia"] as const).find((region) => region === spec.region);
      if (spec.region && !region)
        throw new Error(`Unsupported SandboxPlease region: ${spec.region}`);
      const box = await sandboxes.create({
        ...(template ? { template } : {}),
        ...(spec.size ? { size: { cpu: size.cpu, memory_gb: size.memoryGiB } } : {}),
        timeout: Math.ceil(spec.timeoutMinutes * 60),
        env,
        ...(spec.egress
          ? { network: spec.egress.allow.length ? { allow: [...spec.egress.allow] } : "deny-all" }
          : {}),
        ...spec.native?.create,
        ...(region ? { provider: { ...(spec.native?.create?.provider as object), region } } : {}),
      });
      const log = new LogBuffer();
      managed.set(box.id, log);
      const sandbox = wrap(box, sandboxes, log);
      try {
        await spec.onCreated?.(box.id);
        if (spec.repo) {
          const result = await sandbox.exec(cloneCommand(spec.repo));
          if (result.exitCode !== 0) {
            throw new Error(`Could not clone ${spec.repo.url}: ${result.stderr.trim()}`);
          }
        }
        return sandbox;
      } catch (error) {
        await sandbox.stop();
        throw error;
      }
    },
    async get(id) {
      const { sandboxes } = await client();
      try {
        const box = await sandboxes.get(id);
        if (box.info.status === "killed") return undefined;
        return wrap(box, sandboxes, managed.get(id) ?? new LogBuffer());
      } catch (error) {
        if (isGone(error)) return undefined;
        throw error;
      }
    },
    async list() {
      if (!managed.size) return [];
      const { sandboxes } = await client();
      return (await sandboxes.list())
        .filter((box) => managed.has(box.id))
        .map((box) => ({ id: box.id, state: stateOf(box.info) }));
    },
  };
}
