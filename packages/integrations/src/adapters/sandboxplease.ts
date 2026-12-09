import { RUNTIME_KEYS } from "../runtime-keys.js";
import type { Adapter } from "../types.js";
import { keyedCheck } from "./keyed.js";

const SANDBOXPLEASE_API_URL = "https://api.sandboxplease.com";

/** GET /v1/sandboxes with the Bearer token: lists running sandboxes, starts none. */
export const sandboxplease: Adapter<"runtime"> = {
  kind: "runtime",
  tool: "sandboxplease",
  describe: () => ({
    kind: "runtime",
    tool: "sandboxplease",
    name: "SandboxPlease",
    check: "GET /v1/sandboxes with the Bearer token.",
    docs: "https://sandboxplease.com/docs/api-reference#list-sandboxes",
  }),
  check: (settings, env, fetch) =>
    keyedCheck(
      {
        name: "SandboxPlease",
        url: settings.url ?? SANDBOXPLEASE_API_URL,
        path: "/v1/sandboxes",
        keyEnv: settings.api_key_env ?? RUNTIME_KEYS.sandboxplease.keyEnv,
        header: (key) => ["Authorization", `Bearer ${key}`],
        what: RUNTIME_KEYS.sandboxplease.what,
      },
      env,
      fetch,
    ),
};
