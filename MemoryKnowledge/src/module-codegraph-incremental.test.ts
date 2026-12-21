import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createDb } from "./db/client.js";
import { createKnowledgeModule } from "./module.js";
import { closeIndex } from "./engines/code/index.js";
import { basicAuthMethod } from "./code-source/auth-methods/basic.js";
import { startGitHttpFixture } from "./test-helpers/git-http-server.js";
import { makeTempDir } from "./test-helpers/git-http-server.js";

const tmpDirs: string[] = [];
const envBackup: Record<string, string | undefined> = {};
function setEnv(key: string, value: string | undefined): void {
  if (!(key in envBackup)) envBackup[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const [k, v] of Object.entries(envBackup)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete envBackup[k];
  }
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("module realCodeWorker HTTPS private incremental", () => {
  it("reuses existing clone dir with per-command auth, updates index, and keeps .git/config token-free", async () => {
    setEnv("KNOWLEDGE_AUTO_SYNC_ENABLED", "0");
    setEnv("KNOWLEDGE_GIT_ALLOW_HTTP", "1");
    setEnv("KNOWLEDGE_SSRF_CHECK", "off");
    setEnv("GIT_TERMINAL_PROMPT", "0");

    const fx = await startGitHttpFixture();
    const dataDir = makeTempDir("module-cg-test-", tmpDirs);
    const { db, raw } = createDb({ path: ":memory:" });
    const mod = createKnowledgeModule({
      dataDir,
      db,
      llmConfig: {
        mode: "proxy",
        protocol: "openai",
        provider: "test",
        apiKey: "",
        model: "",
        baseUrl: "",
        maxTokens: 1024,
        timeoutMs: 1000,
      },
    });
    mod.codeSourceRegistry.register({
      id: "custom",
      authMethod: basicAuthMethod,
      sitePaths: {},
    });

    try {
      const { row } = mod.cgService.create({
        service_id: "svc",
        team_id: "team",
        repo_url: fx.url,
        branch: "main",
        credential: {
          provider_id: "custom",
          secret: fx.auth.password,
          username: fx.auth.username,
        },
      });
      const id = row.code_graph_id;
      await mod.cgService.onIdle(id);

      const dir = mod.cgService.dirFor("svc", "team", id);
      let current = mod.store.getCodeGraph("svc", "team", id)!;
      expect(current.status).toBe("ready");
      expect(current.commit_hash).toBe(fx.headCommit());
      expect(existsSync(join(dir, "hello.ts"))).toBe(true);
      expect(existsSync(join(dir, ".codegraph", "codegraph.db"))).toBe(true);
      expect(current.stats_json).toContain('"files"');
      expect(current.last_sync_at).toBeTruthy();

      const config1 = readFileSync(join(dir, ".git", "config"), "utf8");
      expect(config1).toContain(`url = ${fx.url}`);
      expect(config1).not.toContain(fx.auth.password);
      expect(config1).not.toContain("Authorization");

      // marker inside .git proves the next sync reused the existing clone dir
      // instead of rmSync + full clone.
      writeFileSync(join(dir, ".git", "incremental-sentinel"), "keep");
      const newVersion = fx.pushCommit(
        { "added.ts": "export function added() { return 2; }\n" },
        "add file",
      );
      expect(newVersion).not.toBe(current.commit_hash);

      const res = mod.cgService.sync("svc", "team", id);
      expect(res.kind).toBe("ok");
      await mod.cgService.onIdle(id);

      current = mod.store.getCodeGraph("svc", "team", id)!;
      expect(current.status).toBe("ready");
      expect(current.commit_hash).toBe(newVersion);
      expect(existsSync(join(dir, "added.ts"))).toBe(true);
      expect(existsSync(join(dir, ".git", "incremental-sentinel"))).toBe(true);
      expect(current.stats_json).toContain('"files"');

      const config2 = readFileSync(join(dir, ".git", "config"), "utf8");
      expect(config2).toContain(`url = ${fx.url}`);
      expect(config2).not.toContain(fx.auth.password);
      expect(config2).not.toContain("Authorization");

      // audit records distinguish manual vs auto trigger (manual here)
      const audits = mod.store.listCodeGraphAudit("svc", id);
      expect(audits.some((a) => a.action === "ingest" && a.detail === "manual sync")).toBe(true);

      // auto-sync change detection wired through module auth: remote HEAD equals
      // commit_hash -> scan must skip (no queue/no version bump, no secret leak).
      mod.autoSyncConfig.enabled = true;
      mod.autoSyncScheduler.triggerScan();
      const deadline = Date.now() + 5000;
      while (mod.autoSyncScheduler.getStatus().scanning && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(mod.autoSyncScheduler.getStatus().queueLength).toBe(0);
      expect(mod.store.getCodeGraph("svc", "team", id)!.version).toBe(current.version);
    } finally {
      mod.autoSyncScheduler.stop();
      for (const ref of mod.store.listSyncedCodeGraphs()) {
        const inst = mod.instancePool.get(ref.code_graph_id);
        if (inst) closeIndex(inst);
      }
      raw.close();
      await fx.close();
    }
  }, 90_000);
});