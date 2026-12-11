/**
 * Backfill dense embeddings for MongoDB L1 memories.
 *
 * The Mongo backend only writes `embedding` on new/updated records, so rows
 * created before dense recall was enabled have no vector and are invisible to
 * `$vectorSearch`. This script is idempotent: it scans only rows whose
 * `embedding` is missing/empty (or has the wrong length when EMBED_DIMENSIONS
 * is set), embeds `content`, and writes the vector back.
 *
 * Usage (run inside the memory-core container):
 *   MONGODB_ENDPOINT=... MONGODB_DATABASE=... \
 *   EMBED_URL=http://host:18083/v1/embeddings \
 *   EMBED_MODEL=qwen3-embedding-0.6b-q8_0.gguf EMBED_DIMENSIONS=1024 \
 *   BATCH=8 SLEEP_MS=200 MAX_DOCS=2000 \
 *   node scripts/backfill-l1-vectors.mjs
 *
 * Notes:
 * - MAX_DOCS=0 means "no cap"; a nightly cron usually sets a cap to keep the
 *   run inside an idle window. Re-running continues from the remaining rows.
 * - The write filter includes `updated_time_ms`: a row updated between read
 *   and write is skipped instead of receiving a vector for stale content.
 */
import { MongoClient } from "mongodb";

const DB = process.env.MONGODB_DATABASE || "tdai_memory";
const URL = process.env.MONGODB_ENDPOINT || "mongodb://127.0.0.1:27017/?directConnection=true";
const EMBED_URL = process.env.EMBED_URL || "http://127.0.0.1:18083/v1/embeddings";
const MODEL = process.env.EMBED_MODEL || "qwen3-embedding-0.6b-q8_0.gguf";
const DIMENSIONS = Number(process.env.EMBED_DIMENSIONS || 0);
const BATCH = Math.max(1, Number(process.env.BATCH || 8));
const MAX_DOCS = Math.max(0, Number(process.env.MAX_DOCS || 0));
const SLEEP_MS = Math.max(0, Number(process.env.SLEEP_MS || 500));
const MAX_INPUT_CHARS = Math.max(1, Number(process.env.MAX_INPUT_CHARS || 2800));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const client = await MongoClient.connect(URL);
const coll = client.db(DB).collection("l1_memories");

const missing = DIMENSIONS > 0
  ? {
      $or: [
        { embedding: { $exists: false } },
        { embedding: { $size: 0 } },
        { embedding: { $not: { $size: DIMENSIONS } } },
      ],
    }
  : { $or: [{ embedding: { $exists: false } }, { embedding: { $size: 0 } }] };

const total = await coll.countDocuments(missing);
console.log(new Date().toISOString(), `missing=${total} dims=${DIMENSIONS || "any"}`);
if (total === 0) {
  await client.close();
  process.exit(0);
}

let done = 0;
let failed = 0;
let skipped = 0;

async function flush(buf) {
  const input = buf.map((d) => (d.content || " ").slice(0, MAX_INPUT_CHARS) || " ");
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(EMBED_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: MODEL, input }),
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
      const json = await res.json();
      if (!Array.isArray(json.data) || json.data.length !== buf.length) {
        throw new Error(`count mismatch: got ${json.data?.length}, want ${buf.length}`);
      }
      if (DIMENSIONS > 0) {
        const bad = json.data.findIndex((e) => !Array.isArray(e.embedding) || e.embedding.length !== DIMENSIONS);
        if (bad >= 0) throw new Error(`dimension mismatch on item ${bad}: expected ${DIMENSIONS}`);
      }
      const result = await coll.bulkWrite(
        buf.map((d, i) => ({
          updateOne: {
            // updated_time_ms guard: skip rows whose content changed mid-run.
            filter: { _id: d._id, updated_time_ms: d.updated_time_ms },
            update: { $set: { embedding: json.data[i].embedding } },
          },
        })),
        { ordered: false },
      );
      done += buf.length;
      skipped += buf.length - (result.matchedCount ?? buf.length);
      return;
    } catch (e) {
      if (attempt === 2) {
        failed += buf.length;
        console.log(new Date().toISOString(), `batch_failed=${buf.length} ${e.message}`);
      } else {
        await sleep(2000);
      }
    }
  }
}

const cursor = coll.find(missing, {
  projection: { content: 1, updated_time_ms: 1 },
  batchSize: 256,
});
let buf = [];
for await (const d of cursor) {
  buf.push(d);
  if (buf.length >= BATCH) {
    await flush(buf);
    buf = [];
    if (done > 0 && done % 400 === 0) {
      console.log(new Date().toISOString(), `done=${done}/${total} failed=${failed} skipped=${skipped}`);
    }
    if (MAX_DOCS > 0 && done + failed >= MAX_DOCS) break;
    await sleep(SLEEP_MS);
  }
}
if (buf.length && (MAX_DOCS === 0 || done + failed < MAX_DOCS)) await flush(buf);

console.log(new Date().toISOString(), `complete=${done} failed=${failed} skipped=${skipped} total=${total}`);
await client.close();