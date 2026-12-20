/**
 * chunker.ts — 超长源的分块。
 *
 * 当源字符数超过模型上下文预算时，把文本切成若干块逐块处理，
 * 块间留少量重叠以保留上下文连续性（INTERFACE §6）。
 *
 * 切分单位（OQ-5 优化）：优先按 markdown 标题（`#`~`######`）边界切，
 * 让每个语义小节尽量完整地落在同一块里；超长小节再回退到按空行段落切，
 * 仍超长的段落最后硬切。避免在句子/小节中间生硬截断。
 *
 * `chunkTextWithLines` 与 `chunkText` 使用同一套切分规则，额外返回每块的
 * 1-based 源行号区间（给 page_chunk / evidence 定位用）。
 */

export interface ChunkOptions {
  /** 单块目标字符数上限（默认 12000）。 */
  targetChars?: number;
  /** 块间重叠字符数（默认 400）。 */
  overlapChars?: number;
}

/** 带源行号的块（1-based，闭区间）。 */
export interface LineChunk {
  text: string;
  startLine: number;
  endLine: number;
}

const DEFAULT_TARGET = 12_000;
const DEFAULT_OVERLAP = 400;

function countNewlines(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}


/** 内部切分单位：text + 相对 trimmed 文本的 1-based 行号。 */
interface LineUnit {
  text: string;
  startLine: number;
  endLine: number;
}

/**
 * 与 splitIntoUnits 同规则的带行号版本。行号相对传入的 trimmed 文本。
 * 段落按「非空行连续段」划分（等价于 split(/\n\s*\n/)），并保留原始行号。
 */
function splitIntoLineUnits(text: string, target: number): LineUnit[] {
  const lines = text.split("\n");
  const units: LineUnit[] = [];
  const isHeading = (line: string) => /^#{1,6}\s+\S/.test(line);

  // 按标题行切成小节，记录每个小节在原文本中的起始行（1-based）。
  const sections: Array<{ lines: string[]; startLine: number }> = [];
  let cur: string[] = [];
  let curStart = 1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isHeading(line) && cur.length > 0) {
      sections.push({ lines: cur, startLine: curStart });
      cur = [line];
      curStart = i + 1;
    } else {
      if (cur.length === 0) curStart = i + 1;
      cur.push(line);
    }
  }
  if (cur.length > 0) sections.push({ lines: cur, startLine: curStart });

  for (const sec of sections) {
    const raw = sec.lines.join("\n");
    const trimmedSec = raw.trim();
    if (!trimmedSec) continue;
    const leadingNl = countNewlines(raw.slice(0, raw.length - raw.trimStart().length));
    const trailingNl = countNewlines(raw.slice(raw.trimEnd().length));
    const secStart = sec.startLine + leadingNl;
    const secEnd = sec.startLine + sec.lines.length - 1 - trailingNl;

    if (trimmedSec.length <= target) {
      units.push({ text: trimmedSec, startLine: secStart, endLine: secEnd });
      continue;
    }

    // 超长小节：按空行切段落（记录段落首/末行号）。
    let paraLines: string[] = [];
    let paraStart = sec.startLine;
    let paraEnd = sec.startLine;
    const flush = () => {
      if (paraLines.length === 0) return;
      const rawPara = paraLines.join("\n");
      const p = rawPara.trim();
      if (!p) {
        paraLines = [];
        return;
      }
      if (p.length <= target) {
        units.push({ text: p, startLine: paraStart, endLine: paraEnd });
      } else {
        // 硬切：把字符偏移映射回源行号。
        const firstNonWs = rawPara.search(/\S/);
        const baseOffset = firstNonWs < 0 ? 0 : firstNonWs;
        for (let i = 0; i < p.length; i += target) {
          const startOffset = baseOffset + i;
          const endOffset = baseOffset + Math.min(i + target, p.length) - 1;
          const startLine = paraStart + countNewlines(rawPara.slice(0, startOffset));
          const endLine = paraStart + countNewlines(rawPara.slice(0, endOffset + 1));
          units.push({ text: p.slice(i, i + target), startLine, endLine });
        }
      }
      paraLines = [];
    };

    for (let i = 0; i < sec.lines.length; i++) {
      const line = sec.lines[i];
      const absLine = sec.startLine + i;
      if (line.trim() === "") {
        flush();
      } else {
        if (paraLines.length === 0) paraStart = absLine;
        paraLines.push(line);
        paraEnd = absLine;
      }
    }
    flush();
  }
  return units;
}

/**
 * 把文本聚合成若干块，并返回每块的源行号区间（1-based，闭区间）。
 * 切分/重叠规则与 `chunkText` 完全一致。
 *
 * 行号语义：输入文本若以空行/空白开头，返回的是**原始文本**中的行号
 * （已补偿 trim 掉的前导行）；块含重叠时，startLine 取重叠尾在当前块中的
 * 实际起始行（不早于上一块的 startLine）。
 */
export function chunkTextWithLines(text: string, opts: ChunkOptions = {}): LineChunk[] {
  const target = Math.max(1000, opts.targetChars ?? DEFAULT_TARGET);
  const overlap = Math.max(0, Math.min(opts.overlapChars ?? DEFAULT_OVERLAP, Math.floor(target / 2)));

  const original = text ?? "";
  const trimmed = original.trim();
  if (!trimmed) return [];
  // 前导空白里有多少换行，trim 后的第 1 行就整体后移多少行。
  const lineOffset = countNewlines(original.slice(0, original.length - original.trimStart().length));
  const len = trimmed.length;
  const trimmedLastLine = countNewlines(trimmed) + 1;
  if (len <= target) {
    return [{ text: trimmed, startLine: 1 + lineOffset, endLine: trimmedLastLine + lineOffset }];
  }

  const units = splitIntoLineUnits(trimmed, target);

  const chunks: LineChunk[] = [];
  let buf: LineUnit | null = null;
  for (const unit of units) {
    const candidate: string = buf ? `${buf.text}\n\n${unit.text}` : unit.text;
    if (candidate.length > target && buf) {
      chunks.push(buf);
      // 重叠：用上一块末尾 overlap 字符作为下一块开头。
      const tail: string = overlap > 0 ? buf.text.slice(-overlap) : "";
      if (tail) {
        const tailLines = countNewlines(tail) + 1;
        const startLine = Math.max(buf.startLine, buf.endLine - (tailLines - 1));
        buf = { text: `${tail}\n\n${unit.text}`, startLine, endLine: unit.endLine };
      } else {
        buf = unit;
      }
    } else {
      buf = buf
        ? { text: candidate, startLine: buf.startLine, endLine: unit.endLine }
        : { ...unit };
    }
  }
  if (buf) chunks.push(buf);
  return chunks.map((c) => ({
    text: c.text,
    startLine: c.startLine + lineOffset,
    endLine: c.endLine + lineOffset,
  }));
}

/**
 * 把文本聚合成若干块。每块尽量不超过 targetChars，按 markdown 小节边界聚合。
 *
 * @returns 块数组；输入为空返回 []，不超阈值返回单元素数组。
 */
export function chunkText(text: string, opts: ChunkOptions = {}): string[] {
  return chunkTextWithLines(text, opts).map((c) => c.text);
}

/** 粗略估算字符串的 token 数（保守 len/3）。用于判断是否需要分块。 */
export function estimateTokens(text: string): number {
  return Math.ceil((text ?? "").length / 3);
}
