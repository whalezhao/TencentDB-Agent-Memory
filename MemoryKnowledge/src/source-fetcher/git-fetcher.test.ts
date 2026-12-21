import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { GitSourceFetcher, buildHttpAuthConfigEnv } from "./git-fetcher.js";
import { makeTempDir, runGit, startGitHttpFixture } from "../test-helpers/git-http-server.js";

const tmpDirs: string[] = [];
function tempDir(): string {
  return makeTempDir("git-fetcher-test-", tmpDirs);
}

let previousAllowHttp: string | undefined;
let previousTerminalPrompt: string | undefined;
let previousSsrf: string | undefined;

beforeAll(() => {
  previousAllowHttp = process.env.KNOWLEDGE_GIT_ALLOW_HTTP;
  previousTerminalPrompt = process.env.GIT_TERMINAL_PROMPT;
  previousSsrf = process.env.KNOWLEDGE_SSRF_CHECK;
  process.env.KNOWLEDGE_GIT_ALLOW_HTTP = "1";
  process.env.GIT_TERMINAL_PROMPT = "0";
  process.env.KNOWLEDGE_SSRF_CHECK = "off";
});

afterAll(() => {
  if (previousAllowHttp === undefined) delete process.env.KNOWLEDGE_GIT_ALLOW_HTTP;
  else process.env.KNOWLEDGE_GIT_ALLOW_HTTP = previousAllowHttp;
  if (previousTerminalPrompt === undefined) delete process.env.GIT_TERMINAL_PROMPT;
  else process.env.GIT_TERMINAL_PROMPT = previousTerminalPrompt;
  if (previousSsrf === undefined) delete process.env.KNOWLEDGE_SSRF_CHECK;
  else process.env.KNOWLEDGE_SSRF_CHECK = previousSsrf;
});

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("GitSourceFetcher HTTPS per-command auth", () => {
  it("builds Authorization env config without URL or file side effects", () => {
    const env = buildHttpAuthConfigEnv({ username: "alice", password: "tok" });
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(env.GIT_CONFIG_KEY_0).toBe("http.extraHeader");
    expect(env.GIT_CONFIG_VALUE_0).toBe(
      `Authorization: Basic ${Buffer.from("alice:tok").toString("base64")}`,
    );
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  it("fetch + sync + remoteHead authenticate per-command and keep .git/config clean", async () => {
    const fx = await startGitHttpFixture();
    const fetcher = new GitSourceFetcher({ ssrfCheck: false });
    try {
      const cloneDir = tempDir();
      const fetchRes = await fetcher.fetch(fx.url, "main", cloneDir, { httpAuth: fx.auth });
      expect(fetchRes.version).toBe(fx.headCommit());
      expect(existsSync(join(cloneDir, "hello.ts"))).toBe(true);

      const configAfterFetch = readFileSync(join(cloneDir, ".git", "config"), "utf8");
      expect(configAfterFetch).toContain(`url = ${fx.url}`);
      expect(configAfterFetch).not.toContain(fx.auth.password);
      expect(configAfterFetch).not.toContain("Authorization");
      expect(configAfterFetch).not.toContain(`${fx.auth.username}:`);

      // remoteHead works with per-command auth and returns 12-char HEAD
      const head = await fetcher.remoteHead(fx.url, "main", { httpAuth: fx.auth });
      expect(head).toBe(fx.headCommit());

      // push a new commit, then incremental sync on existing directory
      const newVersion = fx.pushCommit({ "added.ts": "export function added() { return 2; }\n" }, "add file");
      expect(newVersion).not.toBe(fetchRes.version);
      const authCountBefore = fx.authHeaders.filter((h) => h.startsWith("Basic ")).length;
      const syncRes = await fetcher.sync(fx.url, "main", cloneDir, { httpAuth: fx.auth });
      expect(syncRes.version).toBe(newVersion);
      expect(existsSync(join(cloneDir, "added.ts"))).toBe(true);
      expect(fx.authHeaders.filter((h) => h.startsWith("Basic ")).length).toBeGreaterThan(authCountBefore);

      const configAfterSync = readFileSync(join(cloneDir, ".git", "config"), "utf8");
      expect(configAfterSync).toContain(`url = ${fx.url}`);
      expect(configAfterSync).not.toContain(fx.auth.password);
      expect(configAfterSync).not.toContain("Authorization");
      expect(configAfterSync).not.toContain(`${fx.auth.username}:`);

      // wrong credentials fail without leaking the secret in the error
      const wrong = { username: "alice", password: "wrong-secret-value" };
      await expect(fetcher.remoteHead(fx.url, "main", { httpAuth: wrong })).rejects.toThrow();
      await expect(
        fetcher.sync(fx.url, "main", cloneDir, { httpAuth: wrong }),
      ).rejects.toThrow();
      const configStillClean = readFileSync(join(cloneDir, ".git", "config"), "utf8");
      expect(configStillClean).not.toContain("wrong-secret-value");
      expect(configStillClean).not.toContain(fx.auth.password);
    } finally {
      await fx.close();
    }
  }, 60_000);

  it("rejects unauthenticated remoteHead/fetch against private repo", async () => {
    const fx = await startGitHttpFixture();
    const fetcher = new GitSourceFetcher({ ssrfCheck: false });
    try {
      await expect(fetcher.remoteHead(fx.url, "main")).rejects.toThrow();
      await expect(fetcher.fetch(fx.url, "main", join(tempDir(), "noauth"))).rejects.toThrow();
    } finally {
      await fx.close();
    }
  }, 60_000);
});