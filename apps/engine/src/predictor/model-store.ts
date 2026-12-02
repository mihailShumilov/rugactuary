/**
 * Active model loading (ADR 002): MODEL_HASH from env, model.json from R2 PUBLIC `public/models/<hash>.json`,
 * verified by recomputing model_hash. A mismatch refuses prediction (never falls back to another model).
 */
import { loadModel, type Model } from "@rug-actuary/core";

export const modelKey = (hash: string) => `public/models/${hash}.json`;

export class ModelUnavailable extends Error {
  override name = "ModelUnavailable";
}

// Per-isolate cache: a verified model is immutable for its hash.
const cache = new Map<string, Model>();

export async function loadActiveModel(bucket: R2Bucket, modelHash: string): Promise<Model> {
  if (!/^[0-9a-f]{64}$/.test(modelHash)) throw new ModelUnavailable("MODEL_HASH must be 64 lowercase hex chars");
  const hit = cache.get(modelHash);
  if (hit) return hit;
  const obj = await bucket.get(modelKey(modelHash));
  if (!obj) throw new ModelUnavailable(`model ${modelHash.slice(0, 12)} not found in R2`);
  let json: unknown;
  try {
    json = JSON.parse(await obj.text());
  } catch {
    throw new ModelUnavailable("model.json is not JSON");
  }
  const model = await loadModel(json, modelHash); // throws ModelError on any hash mismatch
  cache.set(modelHash, model);
  return model;
}

/** Test hook. */
export function clearModelCache(): void {
  cache.clear();
}
