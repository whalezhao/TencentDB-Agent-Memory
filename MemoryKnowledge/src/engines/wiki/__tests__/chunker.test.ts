import { describe, expect, it } from "vitest";
import { chunkText, chunkTextWithLines, estimateTokens } from "../ingest-v2/chunker.js";

const section = (i: number) => `## Section ${i}\n\n${"内容".repeat(200)}`;

describe("chunkText", () => {
  it("returns [] for empty text and one chunk below the target", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("short text", { targetChars: 1000 })).toEqual(["short text"]);
  });

  it("splits long markdown by section boundaries and loses no section", () => {
    const text = Array.from({ length: 10 }, (_, i) => section(i)).join("\n\n");

    const chunks = chunkText(text, { targetChars: 1000, overlapChars: 0 });

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(1000);
    const joined = chunks.join("\n\n");
    for (let i = 0; i < 10; i++) expect(joined).toContain(`## Section ${i}`);
  });

  it("carries an overlap tail into the next chunk", () => {
    const text = Array.from({ length: 10 }, (_, i) => section(i)).join("\n\n");

    const chunks = chunkText(text, { targetChars: 1000, overlapChars: 100 });

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[1].startsWith(chunks[0].slice(-100))).toBe(true);
  });

  it("hard-splits a single oversized paragraph", () => {
    const chunks = chunkText("a".repeat(2500), { targetChars: 1000, overlapChars: 0 });

    expect(chunks.map((c) => c.length)).toEqual([1000, 1000, 500]);
    expect(chunks.join("")).toBe("a".repeat(2500));
  });
});

describe("chunkTextWithLines", () => {
  it("returns the same text as chunkText and 1-based source lines", () => {
    const text = ["", "", "## Alpha", "", "one", "", "## Beta", "", "two"].join("\n");
    const chunks = chunkTextWithLines(text, { targetChars: 1000, overlapChars: 0 });

    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toBe(chunkText(text, { targetChars: 1000, overlapChars: 0 })[0]);
    // Leading blank lines are compensated: "## Alpha" is line 3, "two" is line 9.
    expect(chunks[0].startLine).toBe(3);
    expect(chunks[0].endLine).toBe(9);
  });

  it("tracks per-chunk line ranges across section splits", () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line${i + 1}`);
    const text = lines.join("\n") + "\n\n" + "## Second\n\n" + "tail";
    const chunks = chunkTextWithLines(text, { targetChars: 1000, overlapChars: 0 });

    // Below target → one chunk spanning the whole document.
    expect(chunks).toHaveLength(1);
    expect(chunks[0].startLine).toBe(1);
    expect(chunks[0].endLine).toBe(16);

    const many = Array.from({ length: 20 }, (_, i) => `## S${i}\n\n${"z".repeat(300)}`).join("\n\n");
    const split = chunkTextWithLines(many, { targetChars: 1000, overlapChars: 0 });
    expect(split.length).toBeGreaterThan(1);
    let prevStart = 0;
    for (const chunk of split) {
      expect(chunk.startLine).toBeGreaterThanOrEqual(1);
      expect(chunk.endLine).toBeGreaterThanOrEqual(chunk.startLine);
      expect(chunk.startLine).toBeGreaterThan(prevStart);
      prevStart = chunk.startLine;
    }
  });

  it("maps hard-split pieces of one long paragraph to the same line", () => {
    const chunks = chunkTextWithLines("a".repeat(2500), { targetChars: 1000, overlapChars: 0 });
    expect(chunks.map((c) => c.text)).toEqual(["a".repeat(1000), "a".repeat(1000), "a".repeat(500)]);
    for (const chunk of chunks) {
      expect(chunk.startLine).toBe(1);
      expect(chunk.endLine).toBe(1);
    }
  });
});

describe("estimateTokens", () => {
  it("estimates conservatively at len/3", () => {
    expect(estimateTokens("abcdef")).toBe(2);
    expect(estimateTokens("")).toBe(0);
  });
});