/**
 * Evidence-grounded answer generation with citations.
 *
 * - No evidence → `insufficient_evidence: true`, no LLM call, no fabricated answer.
 * - LLM unconfigured / failed / timed out → evidence list only, `degraded: true`.
 * - Every citation has source_file + 1-based start_line/end_line + quote and a
 *   1-based `index` matching `[n]` markers in the answer.
 */
import type { LlmConfig } from "../../config.js";
import type { SearchResult } from "./types.js";
import { createLlmClient, type LlmClient, type RawLlmConfig } from "./ingest-v2/llm.js";

export interface AnswerCitation {
  index: number;
  source_file: string;
  start_line: number;
  end_line: number;
  quote: string;
  path?: string;
  title?: string;
}

export interface AnswerResult {
  answer: string;
  citations: AnswerCitation[];
  evidence: AnswerCitation[];
  insufficient_evidence: boolean;
  degraded?: boolean;
  degraded_reason?: string;
  cited_indices?: number[];
  model?: string;
}

export interface AnswerOptions {
  question: string;
  results: SearchResult[];
  llm?: LlmConfig | null;
  maxEvidence?: number;
  /** Test-only injection. */
  client?: Pick<LlmClient, "chat">;
  timeoutMs?: number;
}

const DEFAULT_MAX_EVIDENCE = 8;
const MAX_EVIDENCE_CAP = 20;
const DEFAULT_ANSWER_TIMEOUT_MS = 30_000;
const MAX_QUOTE_CHARS = 2000;

function toRawLlmConfig(llm: LlmConfig): RawLlmConfig {
  return {
    protocol: llm.protocol,
    provider: llm.provider,
    apiKey: llm.apiKey,
    model: llm.model,
    baseUrl: llm.baseUrl,
    maxTokens: llm.maxTokens,
    timeoutMs: llm.timeoutMs,
    stream: llm.stream,
  };
}

/** Flatten and number evidence from search results in result order. */
export function buildEvidenceCitations(
  results: SearchResult[],
  maxEvidence = DEFAULT_MAX_EVIDENCE,
): AnswerCitation[] {
  const cap = Math.max(1, Math.min(MAX_EVIDENCE_CAP, Math.floor(maxEvidence)));
  const out: AnswerCitation[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    for (const ev of r.evidence ?? []) {
      if (!ev.file || !ev.quote?.trim()) continue;
      const key = `${ev.file}\0${ev.start_line}\0${ev.end_line}\0${ev.quote}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        index: out.length + 1,
        source_file: ev.file,
        start_line: ev.start_line,
        end_line: ev.end_line,
        quote: ev.quote,
        path: r.path,
        title: r.title,
      });
      if (out.length >= cap) return out;
    }
  }
  return out;
}

function cleanModelAnswer(raw: string): string {
  let text = raw.replace(/```(?:json|text|markdown)?/gi, "").trim();
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (typeof parsed.answer === "string") {
        let ans = parsed.answer.trim();
        const refs = Array.isArray(parsed.citations)
          ? parsed.citations.map((n) => Number(n)).filter((n) => Number.isInteger(n))
          : [];
        if (!/\[\d+\]/.test(ans) && refs.length > 0) {
          ans += ` ${refs.map((n) => `[${n}]`).join("")}`;
        }
        text = ans;
      }
    } catch {
      /* keep as plain text */
    }
  }
  return text.trim();
}

function sanitizeRefs(answer: string, count: number): { answer: string; cited: number[] } {
  const cited = new Set<number>();
  const cleaned = answer
    .replace(/\[(\d+)\]/g, (_m, d: string) => {
      const n = Number(d);
      if (n >= 1 && n <= count) {
        cited.add(n);
        return `[${n}]`;
      }
      return "";
    })
    .replace(/[ \t]+([。，、；：！？.,;:!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return { answer: cleaned, cited: [...cited].sort((a, b) => a - b) };
}

function promptFor(question: string, citations: AnswerCitation[]): string {
  const blocks = citations.map((c) => {
    const quote =
      c.quote.length > MAX_QUOTE_CHARS ? `${c.quote.slice(0, MAX_QUOTE_CHARS)}…` : c.quote;
    return `[${c.index}] 来源: ${c.source_file} 行 ${c.start_line}-${c.end_line}\n${quote}`;
  });
  return [
    "请仅依据下面带编号的证据用中文回答问题。",
    "要求：",
    "1. 每个事实性陈述后用 [编号] 标注引用，编号必须来自证据列表；不得编造引用。",
    "2. 不得使用证据之外的知识；证据不足或与问题无关时，只输出 INSUFFICIENT_EVIDENCE。",
    "3. 回答简洁准确，不要重复证据全文。",
    "",
    "证据：",
    blocks.join("\n\n"),
    "",
    `问题：${question}`,
  ].join("\n");
}

function degradedResult(
  citations: AnswerCitation[],
  reason: string,
  model?: string,
): AnswerResult {
  return {
    answer: "",
    citations,
    evidence: citations,
    insufficient_evidence: citations.length === 0,
    degraded: true,
    degraded_reason: reason,
    cited_indices: [],
    ...(model ? { model } : {}),
  };
}

/**
 * Generate an answer from already-retrieved search results. Never throws.
 * `question` is unused in degraded paths but kept for symmetry/logging.
 */
export async function generateAnswer(opts: AnswerOptions): Promise<AnswerResult> {
  const citations = buildEvidenceCitations(opts.results, opts.maxEvidence ?? DEFAULT_MAX_EVIDENCE);
  if (citations.length === 0) {
    return {
      answer: "",
      citations: [],
      evidence: [],
      insufficient_evidence: true,
      cited_indices: [],
    };
  }
  const llm = opts.llm;
  if (!opts.client) {
    if (!llm || llm.answerEnabled === false) {
      return degradedResult(citations, llm ? "llm_disabled" : "llm_unconfigured", llm?.model);
    }
    if (!llm.baseUrl?.trim() || !llm.apiKey?.trim()) {
      return degradedResult(citations, "llm_unconfigured", llm.model);
    }
  }

  const model = opts.client ? "injected" : llm?.model;
  const timeoutMs = Math.max(100, opts.timeoutMs ?? llm?.answerTimeoutMs ?? DEFAULT_ANSWER_TIMEOUT_MS);
  try {
    const client = opts.client ?? createLlmClient(toRawLlmConfig(llm as LlmConfig));
    const raw = await client.chat({
      system:
        "你是严谨的知识库问答助手。只能引用给定证据，使用 [n] 标注引用；证据不足时只输出 INSUFFICIENT_EVIDENCE。",
      prompt: promptFor(opts.question, citations),
      maxOutputTokens: 1024,
      temperature: 0,
      abortSignal: AbortSignal.timeout(timeoutMs),
      label: "wiki-answer",
    });
    const text = cleanModelAnswer(raw);
    if (/INSUFFICIENT_EVIDENCE/i.test(text)) {
      return {
        answer: "",
        citations,
        evidence: citations,
        insufficient_evidence: true,
        cited_indices: [],
        ...(model ? { model } : {}),
      };
    }
    const { answer, cited } = sanitizeRefs(text, citations.length);
    // An answer without any valid citation is not grounded in the evidence;
    // treat it as insufficient instead of returning an uncited fabrication.
    if (!answer || cited.length === 0) {
      return {
        answer: "",
        citations,
        evidence: citations,
        insufficient_evidence: true,
        cited_indices: [],
        ...(model ? { model } : {}),
      };
    }
    return {
      answer,
      citations,
      evidence: citations,
      insufficient_evidence: false,
      cited_indices: cited,
      ...(model ? { model } : {}),
    };
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    const reason = name === "TimeoutError" || name === "AbortError" ? "llm_timeout" : "llm_failed";
    return degradedResult(citations, reason, model);
  }
}
