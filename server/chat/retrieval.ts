import { and, asc, cosineDistance, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { Database } from "../db";
import { chunks, documents, documentVersions, userState } from "../db/schema";
import { embeddingVersion } from "../ingestion/embeddings";

export const sourceFields = {
  chunkId: chunks.id,
  page: chunks.page,
  extractionMethod: chunks.extractionMethod,
  documentId: documents.id,
  documentName: documents.name,
  versionId: documentVersions.id,
};

export function sourceLink<T extends { documentId: string; versionId: string; page: number }>(source: T) {
  return {
    ...source,
    url: `/api/documents/${encodeURIComponent(source.documentId)}/versions/${encodeURIComponent(source.versionId)}/file#page=${source.page}`,
  };
}

export function readyOwned(userId: string) {
  return and(
    eq(documents.userId, userId), eq(documents.currentVersionId, documentVersions.id),
    eq(documentVersions.status, "ready"),
  );
}

const fields = { ...sourceFields, content: chunks.content, tokenCount: chunks.tokenCount, index: chunks.chunkIndex };
export type Evidence = { [K in keyof typeof fields]: (typeof fields)[K]["_"]["data"] };

const stopWords = new Set("a an and are as at be by can did do does for from had has have how i in is it of on or should than that the their this to was were what when where which who why will with would you".split(" "));
export const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const codePattern = /(?<![\w-])(?=[a-z0-9_/-]*[a-z])(?=[a-z0-9_/-]*\d)[a-z0-9][a-z0-9_/-]{2,39}(?![\w-])/giu;
export const numberPattern = /(?<![\p{L}\d_.,])[-+−]?(?:[$€£₹]\s*)?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:[.,:/-]\d+)*)(?:[ \u00a0]?[%‰])?(?![\p{L}\d_]|[.,]\d)/gu;

export function numericToken(token: string) {
  return token.replace(/[ \u00a0]/gu, "").replace(/−/gu, "-")
    .replace(/^([-+]?[$€£₹]?)(\d{1,3}(?:,\d{3})+)((?:\.\d+)?[%‰]?)$/u,
      (original, prefix: string, integer: string, suffix: string) =>
        suffix.startsWith(".") || prefix.includes("$") || integer.indexOf(",") !== integer.lastIndexOf(",")
          ? prefix + integer.replaceAll(",", "") + suffix : original);
}

function literals(query: string) {
  const codes = [...query.matchAll(codePattern)].map(([code]) => `(?<![[:alnum:]_-])${escapeRegex(code)}(?![[:alnum:]_-])`);
  const values = [...query.matchAll(numberPattern)].map(([raw]) => {
    const plain = numericToken(raw);
    const format = plain.match(/^([-+]?[$€£₹]?)(\d{4,})(\.\d+)?([%‰])?$/u);
    const grouped = format && (format[1].includes("$") || format[2].length >= 7 || !!format[3])
      ? format[1] + format[2].replace(/\B(?=(\d{3})+(?!\d))/gu, ",") +
      (format[3] ?? "") + (format[4] ?? "") : plain;
    const patterns = [...new Set([raw, plain, grouped])].map((value) =>
      escapeRegex(value).replace(/([$€£₹])[ \u00a0]*/gu, "$1[[:space:]]*").replace(/[ \u00a0]?([%‰])/gu, "[[:space:]]*$1"));
    return `(?<![[:alnum:]_.,+−-])(?:${patterns.join("|")})(?![[:alnum:]_]|[.,][0-9])`;
  });
  return [...new Set([...codes, ...values])].slice(0, 12);
}

export async function retrieve(db: Database, userId: string, revision: number,
  queries: Array<{ text: string; vector: number[] | null }>) {
  return db.transaction(async (tx) => {
    const [state] = await tx.select().from(userState).where(eq(userState.userId, userId)).for("share");
    if (state?.corpusRevision !== revision) return null;
    const base = () => tx.select(fields).from(chunks)
      .innerJoin(documentVersions, eq(chunks.versionId, documentVersions.id))
      .innerJoin(documents, eq(documentVersions.documentId, documents.id));
    const scope = readyOwned(userId);
    const scores = new Map<string, { row: Evidence; score: number }>();
    function fuse(rows: Evidence[], weight = 1) {
      for (const [rank, row] of rows.entries()) {
        scores.set(row.chunkId, { row, score: (scores.get(row.chunkId)?.score ?? 0) + weight / (61 + rank) });
      }
    }
    for (const { text, vector } of queries) {
      if (vector) {
        fuse(await base().where(and(scope, eq(documentVersions.embeddingVersion, embeddingVersion)))
          .orderBy(asc(cosineDistance(chunks.embedding, vector)), asc(chunks.id)).limit(20));
      }
      const terms = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])]
        .filter((term) => term.length <= 60 && !stopWords.has(term)).slice(0, 20);
      if (terms.length) {
        const keyword = sql.join(terms.map((term) => sql`plainto_tsquery('simple', ${term})`), sql` || `);
        fuse(await base().where(and(scope, sql`${chunks.searchVector} @@ (${keyword})`))
          .orderBy(desc(sql`ts_rank_cd(${chunks.searchVector}, (${keyword}))`), asc(chunks.id)).limit(20));
      }
      const matches = literals(text).map((pattern) => sql`${chunks.content} ~* ${pattern}`);
      if (matches.length) {
        const strength = sql.join(matches.map((match) => sql`(${match})::int`), sql` + `);
        fuse(await base().where(and(scope, or(...matches)))
          .orderBy(desc(sql`(${strength})`), asc(chunks.id)).limit(20), 1.25);
      }
    }

    const ranked = [...scores.values()].sort((a, b) => b.score - a.score).map(({ row }) => row);
    const table = ranked.slice(0, 5).filter((row) => row.content.includes(" | "));
    const neighbors = table.length ? await base().where(and(scope, inArray(chunks.versionId, table.map((row) => row.versionId)),
      or(...table.map((row) => and(eq(chunks.versionId, row.versionId), eq(chunks.page, row.page),
        inArray(chunks.chunkIndex, [row.index - 1, row.index + 1]))))))
      .orderBy(asc(chunks.page), asc(chunks.chunkIndex)).limit(10) : [];
    const result = new Map<string, Evidence>();
    let tokens = 0;
    let characters = 0;
    for (const row of [...ranked.slice(0, 8), ...neighbors, ...ranked.slice(8)]) {
      if (result.size === 12) break;
      if (result.has(row.chunkId) || tokens + row.tokenCount > 4_600 || characters + row.content.length > 20_000) continue;
      result.set(row.chunkId, row);
      tokens += row.tokenCount;
      characters += row.content.length;
    }
    return [...result.values()];
  });
}
