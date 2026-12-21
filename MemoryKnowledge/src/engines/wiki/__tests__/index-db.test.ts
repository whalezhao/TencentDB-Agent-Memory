import { mkdtempSync, rmSync } from "node:fs";
import Database from "better-sqlite3";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifySources,
  initIndexDb,
  readAllChunkVectors,
  readEntityEdges,
  readMeta,
  readPageChunks,
  withWriteDb,
  writeChunkVectors,
  writeEntityEdges,
  writeMeta,
  writePageChunks,
  pruneIndexArtifacts,
} from "../index-db.js";

const dirs: string[] = [];
function tempWiki(): string {
  const dir = mkdtempSync(join(tmpdir(), "wiki-index-"));
  dirs.push(dir);
  initIndexDb(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("classifySources", () => {
  it("skips unchanged ingested sources and marks new/changed/deleted", () => {
    const old = new Map([
      ["same.md", { sha256: "aaa", status: "ingested" as const }],
      ["changed.md", { sha256: "old", status: "ingested" as const }],
      ["removed.md", { sha256: "rrr", status: "ingested" as const }],
      ["failed.md", { sha256: "fff", status: "failed" as const }],
    ]);
    const disk = [
      { filename: "same.md", sha256: "aaa" },
      { filename: "changed.md", sha256: "new" },
      { filename: "failed.md", sha256: "fff" },
      { filename: "new.md", sha256: "nnn" },
    ];
    const out = classifySources(disk, old);
    expect(out.skipped).toEqual(["same.md"]);
    expect(out.toIngest.sort()).toEqual(["changed.md", "failed.md", "new.md"]);
    expect(out.deleted).toEqual(["removed.md"]);
  });
});

describe("source_chunk / page_chunk_link / chunk_vec incremental maintenance", () => {
  it("drops only invalidated sources and keeps vectors for unchanged sources", () => {
    const dir = tempWiki();
    withWriteDb(dir, (db) => {
      writePageChunks(db, [
        { page_id: "concepts/a", source_file: "a.md", chunk_index: 0, start_line: 1, end_line: 2, text: "A", sha: "sa" },
        { page_id: "concepts/a", source_file: "b.md", chunk_index: 0, start_line: 1, end_line: 2, text: "B", sha: "sb" },
      ]);
      writeChunkVectors(db, [
        { page_id: "concepts/a", source_file: "a.md", chunk_index: 0, dim: 2, vec: Buffer.from([0, 0, 128, 63, 0, 0, 0, 64]) },
        { page_id: "concepts/a", source_file: "b.md", chunk_index: 0, dim: 2, vec: Buffer.from([0, 0, 0, 64, 0, 0, 128, 63]) },
      ]);
      pruneIndexArtifacts(db, {
        pageIds: new Set(["concepts/a"]),
        sourceFiles: new Set(["a.md", "b.md"]),
        invalidateSources: new Set(["a.md"]),
      });
    });
    withWriteDb(dir, (db) => {
      const chunks = readPageChunks(db);
      expect(chunks.map((c) => c.source_file)).toEqual(["b.md"]);
      expect(readAllChunkVectors(db).map((v) => v.source_file)).toEqual(["b.md"]);
    });
  });

  it("removes all evidence for deleted sources and deleted pages", () => {
    const dir = tempWiki();
    withWriteDb(dir, (db) => {
      writePageChunks(db, [
        { page_id: "concepts/a", source_file: "a.md", chunk_index: 0, start_line: 1, end_line: 1, text: "A", sha: "sa" },
        { page_id: "concepts/gone", source_file: "b.md", chunk_index: 0, start_line: 1, end_line: 1, text: "B", sha: "sb" },
      ]);
      writeChunkVectors(db, [
        { page_id: "concepts/a", source_file: "a.md", chunk_index: 0, dim: 1, vec: Buffer.from([0, 0, 128, 63]) },
        { page_id: "concepts/gone", source_file: "b.md", chunk_index: 0, dim: 1, vec: Buffer.from([0, 0, 128, 63]) },
      ]);
      pruneIndexArtifacts(db, {
        pageIds: new Set(["concepts/a"]),
        sourceFiles: new Set(["a.md"]), // b.md deleted on disk
        invalidateSources: new Set(),
      });
    });
    withWriteDb(dir, (db) => {
      expect(readPageChunks(db).map((c) => c.source_file)).toEqual(["a.md"]);
      expect(readAllChunkVectors(db)).toHaveLength(1);
    });
  });

  it("prunes stale entity edges by source and keeps meta", () => {
    const dir = tempWiki();
    withWriteDb(dir, (db) => {
      writeEntityEdges(db, [
        { source_id: "a", target_id: "b", label: "uses", kind: "uses", source_file: "a.md", source_chunk: "a.md#0", weight: 1 },
        { source_id: "a", target_id: "c", label: "uses", kind: "uses", source_file: "b.md", source_chunk: "b.md#0", weight: 1 },
      ]);
      pruneIndexArtifacts(db, {
        pageIds: new Set(["a", "b", "c"]),
        sourceFiles: new Set(["b.md"]),
        invalidateSources: new Set(),
      });
      writeMeta(db, "build_signature", "sig-1");
    });
    withWriteDb(dir, (db) => {
      expect(readEntityEdges(db).map((e) => e.source_file)).toEqual(["b.md"]);
      expect(readMeta(db, "build_signature")).toBe("sig-1");
    });
  });

  it("replaces mention edges per page-target when the source chunk changes", () => {
    const dir = tempWiki();
    withWriteDb(dir, (db) => {
      writeEntityEdges(db, [
        {
          source_id: "wiki/concepts/a",
          target_id: "entity:shared",
          label: "Shared",
          kind: "mention",
          source_file: "b.md",
          source_chunk: "b.md#0",
          weight: 1,
        },
        {
          source_id: "wiki/concepts/a",
          target_id: "wiki/concepts/b",
          label: "uses",
          kind: "uses",
          source_file: "b.md",
          source_chunk: "b.md#0",
          weight: 1,
        },
      ]);
      writeEntityEdges(db, [
        {
          source_id: "wiki/concepts/a",
          target_id: "entity:shared",
          label: "Shared",
          kind: "mention",
          source_file: "a.md",
          source_chunk: "a.md#1",
          weight: 1,
        },
        {
          source_id: "wiki/concepts/a",
          target_id: "wiki/concepts/b",
          label: "uses",
          kind: "uses",
          source_file: "a.md",
          source_chunk: "a.md#1",
          weight: 1,
        },
      ]);
    });
    withWriteDb(dir, (db) => {
      const edges = readEntityEdges(db);
      const mentions = edges.filter(
        (e) => e.kind === "mention" && e.source_id === "wiki/concepts/a" && e.target_id === "entity:shared",
      );
      expect(mentions).toHaveLength(1);
      expect(mentions[0].source_file).toBe("a.md");
      // Relation edges are not collapsed across different source chunks.
      expect(edges.filter((e) => e.kind === "uses")).toHaveLength(2);
    });
  });
});

describe("v2→v3 chunk dedupe migration", () => {
  it("stores one source chunk, keeps page links, dedupes vectors, and is idempotent", () => {
    const dir = mkdtempSync(join(tmpdir(), "wiki-migrate-"));
    dirs.push(dir);
    const db = new Database(join(dir, "index.db"));
    db.exec(`
      CREATE TABLE page_chunk (
        page_id TEXT NOT NULL, source_file TEXT NOT NULL, chunk_index INTEGER NOT NULL,
        start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, text TEXT NOT NULL, sha TEXT NOT NULL,
        PRIMARY KEY (page_id, source_file, chunk_index)
      );
      CREATE TABLE chunk_vec (
        page_id TEXT NOT NULL, source_file TEXT NOT NULL, chunk_index INTEGER NOT NULL,
        dim INTEGER NOT NULL, vec BLOB NOT NULL,
        PRIMARY KEY (page_id, source_file, chunk_index)
      );
    `);
    const insChunk = db.prepare("INSERT INTO page_chunk VALUES (?,?,?,?,?,?,?)");
    insChunk.run("pages/a", "doc.md", 0, 1, 3, "shared chunk text", "sha-1");
    insChunk.run("pages/b", "doc.md", 0, 1, 3, "shared chunk text", "sha-1");
    const insVec = db.prepare("INSERT INTO chunk_vec VALUES (?,?,?,?,?)");
    const vec = Buffer.from([0, 0, 128, 63]);
    insVec.run("pages/a", "doc.md", 0, 1, vec);
    insVec.run("pages/b", "doc.md", 0, 1, vec);
    db.close();

    initIndexDb(dir);
    initIndexDb(dir); // idempotent

    withWriteDb(dir, (d) => {
      const tables = d.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
      expect(tables.map((t) => t.name)).not.toContain("page_chunk");
      const sourceChunks = d.prepare("SELECT * FROM source_chunk").all() as Array<{ source_file: string; text: string }>;
      expect(sourceChunks).toHaveLength(1);
      expect(sourceChunks[0].text).toBe("shared chunk text");
      const links = d.prepare("SELECT * FROM page_chunk_link ORDER BY page_id").all() as Array<{ page_id: string }>;
      expect(links.map((l) => l.page_id)).toEqual(["pages/a", "pages/b"]);
      const vectors = d.prepare("SELECT * FROM chunk_vec").all();
      expect(vectors).toHaveLength(1);
      expect(readMeta(d, "schema_version")).toBe("3");
      expect(readPageChunks(d)).toHaveLength(2);
    });
  });
});

describe("one source chunk shared by multiple pages", () => {
  it("stores chunk text/vector once and only links pages", () => {
    const dir = tempWiki();
    withWriteDb(dir, (db) => {
      writePageChunks(db, [
        { page_id: "pages/a", source_file: "doc.md", chunk_index: 0, start_line: 1, end_line: 2, text: "shared", sha: "s1" },
        { page_id: "pages/b", source_file: "doc.md", chunk_index: 0, start_line: 1, end_line: 2, text: "shared", sha: "s1" },
      ]);
      writeChunkVectors(db, [
        { source_file: "doc.md", chunk_index: 0, dim: 1, vec: Buffer.from([0, 0, 128, 63]) },
      ]);
    });
    withWriteDb(dir, (db) => {
      expect((db.prepare("SELECT COUNT(*) n FROM source_chunk").get() as { n: number }).n).toBe(1);
      expect((db.prepare("SELECT COUNT(*) n FROM page_chunk_link").get() as { n: number }).n).toBe(2);
      expect(db.prepare("SELECT COUNT(*) n FROM chunk_vec").get()).toEqual({ n: 1 });
      expect(readAllChunkVectors(db)[0].page_ids?.sort()).toEqual(["pages/a", "pages/b"]);
    });
  });
});
