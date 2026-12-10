import type { Embedder } from "./embeddings";
import type { Block } from "./extraction";
import { IngestionError } from "./errors";

export type TableContext = { title: string; headers: string[]; notes: string[] };
const target = 380;
const maxTokens = 512;
const overlap = 50;

function split(text: string, count: Embedder["count"], limit: number, prefix = "", suffix = "", overlapTokens = 0) {
  const result: string[] = [];
  const input = Array.from(text.trim());
  let start = 0;
  const compose = (part: string) => [prefix, part, suffix].filter(Boolean).join("\n");
  while (start < input.length) {
    let low = start + 1;
    let high = input.length;
    let end = start;
    if (count(compose(input[start])) > limit) throw new IngestionError("TABLE_CONTEXT_TOO_LARGE");
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (count(compose(input.slice(start, mid).join(""))) <= limit) {
        end = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (end < input.length) {
      let wordEnd = end;
      while (wordEnd > start && !/\s/u.test(input[wordEnd])) wordEnd--;
      if (wordEnd > start + Math.floor((end - start) / 2)) end = wordEnd;
    }
    const part = input.slice(start, end).join("").trim();
    if (part) result.push(compose(part));
    if (end === input.length) break;
    let next = end;
    if (overlapTokens) {
      while (next > start + 1 && end - next < 400 && count(input.slice(next - 1, end).join("")) <= overlapTokens) next--;
    }
    start = next;
    while (start < input.length && /\s/u.test(input[start])) start++;
  }
  return result;
}

export function chunkPage(blocks: Block[], count: Embedder["count"], previous: TableContext | null) {
  const chunks: string[] = [];
  let continuation = previous;
  for (const block of blocks) {
    if (block.kind === "prose") {
      const text = block.text.trim();
      if (text) chunks.push(...split(text, count, target, "", "", overlap));
      continuation = null;
      continue;
    }

    const width = block.rows[0]?.length ?? 0;
    const continued = continuation && continuation.headers.length === width &&
      (!block.title || /\bcontinued\b/iu.test(block.title)) ? continuation : null;
    const context: TableContext = {
      title: block.title || continued?.title || "",
      headers: block.headers.length ? block.headers : continued?.headers ?? [],
      notes: block.notes.length ? block.notes : continued?.notes ?? [],
    };
    const prefix = [context.title.trim(), context.headers.join(" | ")].filter(Boolean).join("\n");
    const notes = context.notes.filter(Boolean).join("\n");
    continuation = context;
    let pending: string[] = [];
    const compose = (rows: string[]) => [prefix, ...rows, notes].filter(Boolean).join("\n");
    for (const row of block.rows) {
      const rendered = row.join(" | ");
      if (pending.length && count(compose([...pending, rendered])) > target) {
        chunks.push(compose(pending));
        pending = [];
      }
      if (count(compose([rendered])) <= maxTokens) {
        pending.push(rendered);
        continue;
      }
      const identity = row.slice(0, row.length > 1 ? 1 : 0).join("").trim();
      const repeated = [prefix, identity.slice(0, 120)].filter(Boolean).join("\n");
      for (const [column, cell] of row.entries()) {
        const label = context.headers[column]?.trim() || `Column ${column + 1}`;
        if (cell.trim()) {
          chunks.push(...split(cell, count, maxTokens, [repeated, label].filter(Boolean).join("\n"), notes));
        }
      }
    }
    if (pending.length) chunks.push(compose(pending));
  }
  const indexed = chunks.map((content) => ({ content, tokenCount: count(content) }));
  if (indexed.some(({ tokenCount }) => tokenCount > maxTokens)) throw new IngestionError("EMBEDDING_TOKEN_LIMIT");
  return { chunks: indexed, continuation: blocks.length ? continuation : null };
}
