import { expect, it } from "vitest";
import { openRuntime } from "../src/open.js";

it.skipIf(!process.env.SANDBOXPLEASE_API_KEY)(
  "runs commands and transfers files on E2B through SandboxPlease",
  { timeout: 120_000 },
  async () => {
    const runtime = openRuntime("sandboxplease", {}, { env: process.env });
    const sandbox = await runtime.create({
      size: { cpu: 1, memoryGiB: 2 },
      timeoutMinutes: 5,
      native: { create: { provider: { only: ["e2b"], allow_fallbacks: false } } },
    });
    try {
      console.log(`Created ${sandbox.id} (E2B only, fallbacks disabled)`);
      const result = await sandbox.exec("printf 'sandboxplease-ok\\n'", { timeoutMs: 15_000 });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("sandboxplease-ok\n");
      console.log(`Exec: ${result.stdout.trim()}`);
      const path = "/tmp/selfhost-sandboxplease.txt";
      await sandbox.writeFile(path, result.stdout);
      const contents = new TextDecoder().decode(await sandbox.readFile(path));
      expect(contents).toBe(result.stdout);
      console.log(`File round trip: ${contents.trim()}`);
    } finally {
      await sandbox.stop();
      expect(await sandbox.status()).toBe("stopped");
      const cost = await sandbox.cost();
      console.log(`Stopped ${sandbox.id}; reported cost: USD ${cost.usd}`);
    }
  },
);
