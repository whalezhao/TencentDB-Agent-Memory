/**
 * structured.ts — 从阶段1「分析」输出中解析结构化实体/关系（阶段2）。
 *
 * 新的分析提示词要求 LLM 在 markdown 末尾附一个 ```json 代码块：
 *   { "entities": [{ "name": "...", "type": "...", "aliases": ["..."] }],
 *     "relations": [{ "source": "...", "target": "...", "label": "...", "kind": "..." }] }
 *
 * 解析必须**永不 throw**：LLM 输出不稳定，失败时回退到解析 markdown 的
 * Entities / Suggested Cross-References 段；再失败就返回空（不影响 ingest）。
 */

import JSON5 from "json5";

export interface ExtractedEntity {
  name: string;
  type?: string;
  aliases: string[];
}

export interface ExtractedRelation {
  source: string;
  target: string;
  /** Human-readable edge label, e.g. "uses", "depends_on", "part_of". */
  label: string;
  /** Coarse category: entity | concept | relation | related (default "related"). */
  kind: string;
}

export interface StructuredExtraction {
  entities: ExtractedEntity[];
  relations: ExtractedRelation[];
}

const EMPTY: StructuredExtraction = { entities: [], relations: [] };

function cleanName(v: unknown): string {
  return typeof v === "string" ? v.trim().replace(/^\[\[|\]\]$/g, "").trim() : "";
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map(cleanName).filter((s) => s.length > 0);
}

function normalizeEntity(v: unknown): ExtractedEntity | null {
  if (typeof v === "string") {
    const name = cleanName(v);
    return name ? { name, aliases: [] } : null;
  }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const name = cleanName(o.name ?? o.entity ?? o.title);
  if (!name) return null;
  return {
    name,
    type: typeof o.type === "string" ? o.type.trim() : undefined,
    aliases: asStringArray(o.aliases ?? o.alias ?? o.synonyms),
  };
}

function normalizeRelation(v: unknown): ExtractedRelation | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const source = cleanName(o.source ?? o.from ?? o.subject);
  const target = cleanName(o.target ?? o.to ?? o.object);
  if (!source || !target || source === target) return null;
  const label = cleanName(o.label ?? o.relation ?? o.predicate) || "related";
  const kind = cleanName(o.kind ?? o.type) || "related";
  return { source, target, label, kind };
}

function tryParseJsonBlock(text: string): StructuredExtraction | null {
  // Prefer ```json fences; fall back to any fence containing "relations"/"entities".
  const fenceRe = /```(?:json|JSON5?|javascript)?\s*\n([\s\S]*?)```/g;
  const candidates: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(text)) !== null) {
    if (/\b(entities|relations)\b/.test(m[1])) candidates.push(m[1]);
  }
  // Last object in the text (some models forget fences).
  const braceStart = text.lastIndexOf("{");
  const braceEnd = text.lastIndexOf("}");
  if (braceStart >= 0 && braceEnd > braceStart) candidates.push(text.slice(braceStart, braceEnd + 1));

  for (const candidate of candidates) {
    try {
      const parsed = JSON5.parse(candidate) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object") continue;
      const entities = Array.isArray(parsed.entities)
        ? parsed.entities.map(normalizeEntity).filter((e): e is ExtractedEntity => !!e)
        : [];
      const relations = Array.isArray(parsed.relations)
        ? parsed.relations.map(normalizeRelation).filter((r): r is ExtractedRelation => !!r)
        : [];
      if (entities.length > 0 || relations.length > 0) return { entities, relations };
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

/** Fallback: parse the human-readable "Entities" and "Suggested Cross-References" sections. */
function tryParseMarkdown(text: string): StructuredExtraction {
  const lines = text.split("\n");
  const entities: ExtractedEntity[] = [];
  const relations: ExtractedRelation[] = [];
  const seenRel = new Set<string>();
  let section: "none" | "entities" | "relations" = "none";

  const pushRel = (a: string, b: string, label = "related") => {
    const source = cleanName(a);
    const target = cleanName(b);
    if (!source || !target || source === target) return;
    const key = `${source}\u0000${target}\u0000${label}`;
    if (seenRel.has(key)) return;
    seenRel.add(key);
    relations.push({ source, target, label, kind: "related" });
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#{1,6}\s|^\d+\.\s+\*\*/.test(line)) {
      if (/entit/i.test(line)) section = "entities";
      else if (/cross.?reference|relationship/i.test(line)) section = "relations";
      else if (/^#{1,6}\s|^\d+\.\s+/.test(line)) section = "none";
      continue;
    }
    if (section === "entities") {
      const m = line.match(/^[-*]\s+(?:\*\*)?([^*:：—–-]+?)(?:\*\*)?\s*(?:[:：—–-]\s*|\s*$)/);
      if (m) {
        const name = cleanName(m[1]);
        if (name) entities.push({ name, aliases: [] });
      }
    } else if (section === "relations") {
      const arrows = line.split(/\s*(?:→|->|=>|⇒)\s*/);
      if (arrows.length >= 2) {
        pushRel(arrows[0].replace(/^[-*\d.\s]+/, ""), arrows[1]);
        continue;
      }
      const links = [...line.matchAll(/\[\[([^\]]+)\]\]/g)].map((x) => x[1]);
      if (links.length >= 2) pushRel(links[0], links[1]);
    }
  }
  return { entities, relations };
}

/** Parse entities/relations from one analysis output. Never throws. */
export function parseStructuredExtraction(text: string): StructuredExtraction {
  if (!text || !text.trim()) return { ...EMPTY };
  const json = tryParseJsonBlock(text);
  if (json) {
    // Merge in markdown entities/relations that the JSON block may have missed.
    const md = tryParseMarkdown(text);
    const names = new Set(json.entities.map((e) => e.name.toLowerCase()));
    for (const e of md.entities) if (!names.has(e.name.toLowerCase())) json.entities.push(e);
    return json;
  }
  return tryParseMarkdown(text);
}

/** Merge per-chunk extractions, de-duplicating by name/alias and edge identity. */
export function mergeStructuredExtractions(items: StructuredExtraction[]): StructuredExtraction {
  const entities: ExtractedEntity[] = [];
  const byName = new Map<string, ExtractedEntity>();
  const relations: ExtractedRelation[] = [];
  const seenRel = new Set<string>();

  for (const item of items) {
    for (const e of item.entities) {
      const key = e.name.toLowerCase();
      const existing = byName.get(key);
      if (existing) {
        for (const alias of e.aliases) {
          if (!existing.aliases.includes(alias)) existing.aliases.push(alias);
        }
        if (!existing.type && e.type) existing.type = e.type;
      } else {
        const copy = { ...e, aliases: [...e.aliases] };
        byName.set(key, copy);
        entities.push(copy);
      }
    }
    for (const r of item.relations) {
      const key = `${r.source.toLowerCase()}\u0000${r.target.toLowerCase()}\u0000${r.label}`;
      if (seenRel.has(key)) continue;
      seenRel.add(key);
      relations.push({ ...r });
    }
  }
  return { entities, relations };
}