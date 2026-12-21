import { createServer } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildEntityNeighborMap,
  collectEntityVectorInputs,
  entityVectorSignature,
  entityVectorsPath,
  generateEntityVectors,
  rankEntityVectors,
  readEntityVectors,
  writeEntityVectors,
} from "../entity-vectors.js";
import { entityNodeId, fuseEntityVectorSeeds } from "../entity-graph.js";
import type { EntityEdgeRow } from "../index-db.js";
import type { EmbeddingConfig } from "../embedding.js";
import type { WikiPage } from "../types.js";

const dirs: string[] = [];
const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wiki-entity-vectors-"));
  dirs.push(dir);
  return dir;
}

function page(id: string, title: string): WikiPage {
  return { id, title, type: "concept", path: `wiki/${id}.md`, relPath: `${id}.md`, content: "", sources: [], links: [] };
}

const shared = entityNodeId("SharedWidget");
const owner = entityNodeId("Owner");
const edges: EntityEdgeRow[] = [
  {
    source_id: "concepts/alpha",
    target_id: shared,
    label: "SharedWidget",
    kind: "mention",
    source_file: "a.md",
    source_chunk: "a.md#0",
    weight: 1,
  },
  {
    source_id: "concepts/alpha",
    target_id: shared,
    label: "uses",
    kind: "uses",
    source_file: "a.md",
    source_chunk: "a.md#0",
    weight: 1,
  },
  {
    source_id: shared,
    target_id: owner,
    label: "owned by",
    kind: "relation",
    source_file: "a.md",
    source_chunk: "a.md#0",
    weight: 1,
  },
  {
    source_id: "concepts/alpha",
    target_id: shared,
    label: "uses",
    kind: "uses",
    source_file: "b.md",
    source_chunk: "b.md#1",
    weight: 1,
  },
];

const pages = [page("concepts/alpha", "Alpha"), page("concepts/beta", "Beta")];

describe("entity vector sidecar", () => {
  it("collects sorted, deduped enriched entity and triple inputs", () => {
    const inputs = collectEntityVectorInputs(pages, edges);
    expect(inputs.filter((i) => i.kind === "entity").map((i) => i.text)).toEqual([
      "owner | relations: SharedWidget owned by owner",
      "SharedWidget | pages: Alpha | relations: Alpha uses SharedWidget; SharedWidget owned by owner",
    ]);
    const triples = inputs.filter((i) => i.kind === "triple");
    expect(triples).toHaveLength(2);
    expect(triples.map((t) => t.text)).toEqual([
      "Alpha uses SharedWidget",
      "SharedWidget owned by owner | pages: Alpha",
    ]);
    expect(inputs.every((i) => i.text.length <= 200)).toBe(true);

    const legacy = collectEntityVectorInputs(pages, edges, { enrich: false });
    expect(legacy.filter((i) => i.kind === "entity").map((i) => i.text)).toEqual([
      "owner",
      "SharedWidget",
    ]);
    expect(legacy.filter((i) => i.kind === "triple").map((t) => t.text)).toEqual([
      "Alpha uses SharedWidget",
      "SharedWidget owned by owner",
    ]);
    // Enriched text changes the signature, invalidating old name-only sidecars.
    expect(entityVectorSignature(inputs)).not.toBe(entityVectorSignature(legacy));
  });

  it("caps adjacent page titles at 5 and truncates enriched text to 200 chars", () => {
    const manyPages = Array.from({ length: 7 }, (_, i) =>
      page(`concepts/p${i + 1}`, `PageTitle${i + 1}`),
    );
    const longLabel = "relates_to_" + "x".repeat(260);
    const manyEdges: EntityEdgeRow[] = manyPages.map((p) => ({
      source_id: p.id,
      target_id: shared,
      label: longLabel,
      kind: "uses",
      source_file: "a.md",
      source_chunk: "a.md#0",
      weight: 1,
    }));
    const inputs = collectEntityVectorInputs(manyPages, manyEdges);
    const entity = inputs.find((i) => i.kind === "entity" && i.nodeId === shared)!;
    expect(entity.text).toContain("PageTitle1");
    expect(entity.text).toContain("PageTitle5");
    expect(entity.text).not.toContain("PageTitle6");
    expect(entity.text.length).toBeLessThanOrEqual(200);
  });

  it("round-trips entries with model/dimension metadata and ignores missing/corrupt files", () => {
    const dir = tempDir();
    expect(readEntityVectors(dir)).toBeNull();
    const vec = new Float32Array([1, 0, 0]);
    writeEntityVectors(dir, "embed-v1", 3, [
      { id: "e:a", kind: "entity", nodeId: "entity:a", text: "Alpha", vec },
    ]);
    const read = readEntityVectors(dir);
    expect(read?.model).toBe("embed-v1");
    expect(read?.dimensions).toBe(3);
    expect(read?.entries).toHaveLength(1);
    expect(Array.from(read!.entries[0]!.vec)).toEqual([1, 0, 0]);

    writeEntityVectors(dir, "embed-v1", 3, [
      { id: "e:a", kind: "entity", nodeId: "entity:a", text: "Alpha", vec: new Float32Array([1, 2, 3]) },
      { id: "e:b", kind: "entity", nodeId: "entity:b", text: "Beta", vec: new Float32Array([0, 1]) },
    ]);
    // Entry with a wrong vector length is dropped, not fatal.
    expect(readEntityVectors(dir)?.entries.map((e) => e.id)).toEqual(["e:a"]);

    const path = entityVectorsPath(dir);
    const raw = JSON.parse(readFileSync(path, "utf-8")) as { model: string; dimensions: number };
    expect(raw.model).toBe("embed-v1");
    expect(raw.dimensions).toBe(3);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("generates the sidecar from an embedding endpoint and is idempotent", async () => {
    const requests: string[][] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const json = JSON.parse(body) as { input: string[] };
        requests.push(json.input);
        // Deterministic concept vector: [has shared, has owner, length bucket]
        const data = json.input.map((text, index) => {
          const lower = text.toLowerCase();
          return {
            index,
            embedding: [
              lower.includes("shared") || lower.includes("widget") ? 1 : 0,
              lower.includes("owner") ? 1 : 0,
              0.1,
            ],
          };
        });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data }));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const cfg: EmbeddingConfig = { baseUrl: `http://127.0.0.1:${port}/v1`, model: "mock-embed", dimensions: 3 };
    const dir = tempDir();

    expect((await generateEntityVectors(dir, pages, edges, null)).reason).toBe("no-embedding");
    const first = await generateEntityVectors(dir, pages, edges, cfg);
    expect(first).toMatchObject({ entries: 4, skipped: false, reason: "generated" });
    const firstRaw = readFileSync(entityVectorsPath(dir), "utf-8");
    const firstRequests = requests.length;
    const second = await generateEntityVectors(dir, pages, edges, cfg);
    expect(second).toMatchObject({ entries: 4, skipped: true, reason: "signature-match" });
    expect(requests.length).toBe(firstRequests);
    const secondRaw = readFileSync(entityVectorsPath(dir), "utf-8");
    expect(secondRaw).toBe(firstRaw);
    expect(readEntityVectors(dir)?.model).toBe("mock-embed");
    expect(readEntityVectors(dir)?.dimensions).toBe(3);
    const rawMeta = JSON.parse(firstRaw) as { signature?: string; entriesCount?: number };
    expect(rawMeta.signature).toMatch(/^[0-9a-f]{64}$/);
    expect(rawMeta.entriesCount).toBe(4);

    // Changed edge/input signature rebuilds without skipping.
    const changedPages = [page("concepts/alpha", "Alpha Renamed"), page("concepts/beta", "Beta")];
    const rebuilt = await generateEntityVectors(dir, changedPages, edges, cfg);
    expect(rebuilt).toMatchObject({ entries: 4, skipped: false, reason: "generated" });
    expect(requests.length).toBeGreaterThan(firstRequests);

    // Model change also rebuilds even when inputs are unchanged.
    const beforeModel = requests.length;
    const modelChanged = await generateEntityVectors(dir, changedPages, edges, { ...cfg, model: "mock-embed-v2" });
    expect(modelChanged).toMatchObject({ entries: 4, skipped: false, reason: "generated" });
    expect(requests.length).toBeGreaterThan(beforeModel);

    // Toggling enrichment changes the signature: off rebuilds once and then
    // skips; turning it back on rebuilds again.
    const enrichOffCfg: EmbeddingConfig = { ...cfg, model: "mock-embed-v2", entityVectorEnrich: false };
    expect(await generateEntityVectors(dir, changedPages, edges, enrichOffCfg)).toMatchObject({
      entries: 4,
      skipped: false,
      reason: "generated",
    });
    expect(await generateEntityVectors(dir, changedPages, edges, enrichOffCfg)).toMatchObject({
      skipped: true,
      reason: "signature-match",
    });
    expect(
      await generateEntityVectors(dir, changedPages, edges, {
        ...cfg,
        model: "mock-embed-v2",
        entityVectorEnrich: true,
      }),
    ).toMatchObject({ entries: 4, skipped: false, reason: "generated" });

    // Query ranking hits the matching entity/triple first.
    const ranked = rankEntityVectors(readEntityVectors(dir)!.entries, new Float32Array([1, 0, 0.1]), 2);
    expect(ranked.length).toBeGreaterThan(0);
    expect(ranked[0]!.entry.text.toLowerCase()).toContain("shared");
  });

  it("returns timeout/failure status instead of throwing when embedding hangs", async () => {
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ data: [] }));
          }
        }, 2000);
        timer.unref();
        res.on("close", () => clearTimeout(timer));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const dir = tempDir();
    const status = await generateEntityVectors(dir, pages, edges, {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "slow-embed",
      dimensions: 3,
      timeoutMs: 40,
      batchSize: 4,
    });
    expect(status.skipped).toBe(false);
    expect(status.entries).toBe(0);
    expect(status.reason).toBe("timeout");
    expect(status.error).toBeTruthy();
    expect(readEntityVectors(dir)).toBeNull();
  });

  it("builds undirected triple neighbor links and fuses entity hits as extra seeds", () => {
    const dir = tempDir();
    writeEntityVectors(dir, "m", 2, [
      { id: "t:a", kind: "triple", nodeId: shared, relatedNodeId: owner, text: "S owned by O", vec: new Float32Array([1, 0]) },
      { id: "e:s", kind: "entity", nodeId: shared, text: "SharedWidget", vec: new Float32Array([1, 0]) },
    ]);
    const entries = readEntityVectors(dir)!.entries;
    const links = buildEntityNeighborMap(entries);
    expect(links.get(shared)).toEqual([owner]);
    expect(links.get(owner)).toEqual([shared]);

    const pageSeeds = [{ id: "p1", score: 10 }];
    const fused = fuseEntityVectorSeeds(
      pageSeeds,
      [
        { kind: "triple", nodeId: shared, relatedNodeId: owner, score: 0.9 },
        { kind: "entity", nodeId: shared, score: 0.45 },
      ],
      { topK: 2, weight: 0.8 },
    );
    expect(fused.find((s) => s.id === "p1")?.score).toBe(10);
    expect(fused.find((s) => s.id === shared)?.score).toBeCloseTo(8);
    expect(fused.find((s) => s.id === owner)?.score).toBeCloseTo(8);
    expect(fused.every((s) => s.score <= 10)).toBe(true);
    // Same-id hits keep the stronger seed score.
    expect(fused.filter((s) => s.id === shared)).toHaveLength(1);
  });
});
