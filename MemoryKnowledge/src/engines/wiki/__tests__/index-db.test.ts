import { mkdtempSync, rmSync } from "node:fs";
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

describe("page_chunk / chunk_vec incremental maintenance", () => {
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
});