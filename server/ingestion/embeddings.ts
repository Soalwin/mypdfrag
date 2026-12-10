import { env, pipeline } from "@huggingface/transformers";
import { IngestionError } from "./errors";

const model = "Xenova/bge-small-en-v1.5";
const revision = "ea104dacec62c0de699686887e3f920caeb4f3e3";
const dtype = "q8";
export const embeddingVersion = `${model}@${revision}:${dtype}:cls:l2`;
export const queryPrefix = "Represent this sentence for searching relevant passages: ";
const dimensions = 384;

function loadExtractor(cacheDir: string) {
  env.allowLocalModels = false;
  return pipeline("feature-extraction", model, { device: "cpu", dtype, revision, cache_dir: cacheDir });
}

export type Embedder = {
  count: (text: string) => number;
  embed: (texts: string[]) => Promise<number[][]>;
};

export function createEmbedder(cacheDir: string) {
  let loading: Promise<Awaited<ReturnType<typeof loadExtractor>>> | undefined;
  return async (): Promise<Embedder> => {
    loading ??= loadExtractor(cacheDir).catch(() => {
      loading = undefined;
      throw new IngestionError("EMBEDDING_MODEL_UNAVAILABLE", true);
    });
    const extractor = await loading;
    const count = (text: string) => extractor.tokenizer.encode(text, { add_special_tokens: true }).length;
    return {
      count,
      async embed(texts) {
        if (texts.some((text) => count(text) > 512)) throw new IngestionError("EMBEDDING_TOKEN_LIMIT");
        const output = await extractor(texts, { pooling: "cls", normalize: true });
        const vectors = output.tolist() as number[][];
        if (vectors.length !== texts.length || vectors.some((vector) =>
          vector.length !== dimensions || vector.some((value) => !Number.isFinite(value)) ||
          Math.abs(Math.hypot(...vector) - 1) > 0.01)) {
          throw new IngestionError("EMBEDDING_INVALID");
        }
        return vectors;
      },
    };
  };
}
