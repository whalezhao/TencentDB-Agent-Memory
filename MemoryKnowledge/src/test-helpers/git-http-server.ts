/**
 * 测试辅助：本地 bare git 仓库 + 基于 `git http-backend` 的 HTTP Smart 服务，
 * 支持 Basic 认证校验。用于验证 HTTPS 私仓 per-command 凭据与增量 fetch。
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function makeTempDir(prefix: string, track?: string[]): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  track?.push(d);
  return d;
}

export function runGit(args: string[], cwd?: string, env?: NodeJS.ProcessEnv): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout ?? "").trim();
}

export interface GitHttpFixture {
  baseDir: string;
  bareDir: string;
  workDir: string;
  url: string;
  auth: { username: string; password: string };
  authHeaders: string[];
  server: Server;
  headCommit: () => string;
  pushCommit: (files: Record<string, string>, message: string) => string;
  close: () => Promise<void>;
}

export async function startGitHttpFixture(
  auth: { username: string; password: string } = {
    username: "alice",
    password: "s3cr3t-pat-token",
  },
): Promise<GitHttpFixture> {
  const baseDir = mkdtempSync(join(tmpdir(), "git-http-server-"));
  const bareDir = join(baseDir, "repo.git");
  const workDir = join(baseDir, "work");

  runGit(["init", "--bare", "-b", "main", bareDir]);
  runGit(["init", "-b", "main", workDir]);
  runGit(["config", "user.email", "test@example.com"], workDir);
  runGit(["config", "user.name", "Test"], workDir);
  writeFileSync(join(workDir, "hello.ts"), "export function hello() { return 1; }\n");
  runGit(["add", "."], workDir);
  runGit(["commit", "-m", "initial"], workDir);
  runGit(["remote", "add", "origin", bareDir], workDir);
  runGit(["push", "-u", "origin", "main"], workDir);

  const authHeaders: string[] = [];
  const expected = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`;

  const server = createServer((req, res) => {
    const header = req.headers.authorization ?? "";
    authHeaders.push(header);
    if (header !== expected) {
      res.statusCode = 401;
      res.setHeader("WWW-Authenticate", 'Basic realm="test"');
      res.end("Unauthorized");
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: baseDir,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.replace(/^\?/, ""),
      REQUEST_METHOD: req.method ?? "GET",
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      CONTENT_LENGTH: req.headers["content-length"] ?? "",
      CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
      HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
      REMOTE_ADDR: "127.0.0.1",
      REMOTE_USER: auth.username,
      GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
      HTTP_GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
    };
    const child = spawn("git", ["http-backend"], { env });
    req.pipe(child.stdin);
    const chunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => chunks.push(d));
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("close", () => {
      const buf = Buffer.concat(chunks);
      const sep = buf.indexOf(Buffer.from("\r\n\r\n"));
      const headerText = sep >= 0 ? buf.subarray(0, sep).toString("utf8") : "";
      const body = sep >= 0 ? buf.subarray(sep + 4) : buf;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of headerText.split("\r\n")) {
        if (!line) continue;
        const idx = line.indexOf(":");
        if (idx < 0) continue;
        const key = line.slice(0, idx).trim();
        const value = line.slice(idx + 1).trim();
        if (key.toLowerCase() === "status") {
          status = parseInt(value, 10) || 200;
        } else {
          headers[key] = value;
        }
      }
      if (stderr && sep < 0) {
        res.statusCode = 500;
        res.end(stderr);
        return;
      }
      res.writeHead(status, headers);
      res.end(body);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no server address");
  const url = `http://127.0.0.1:${address.port}/repo.git`;

  const headCommit = (): string => runGit(["rev-parse", "HEAD"], workDir).slice(0, 12);

  const pushCommit = (files: Record<string, string>, message: string): string => {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(workDir, name), content);
    }
    runGit(["add", "-A"], workDir);
    runGit(["commit", "-m", message], workDir);
    runGit(["push", "origin", "main"], workDir);
    return headCommit();
  };

  return {
    baseDir,
    bareDir,
    workDir,
    url,
    auth,
    authHeaders,
    server,
    headCommit,
    pushCommit,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}