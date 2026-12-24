/**
 * Embeds the catalogue through a hosted copy of the model. A router may send
 * each request to a different host, and hosts can differ in precision, so every
 * request carries one probe sentence beside its documents and the probe's vector
 * is compared with the one a reference file holds for the same text.
 */
import type { EmbeddingModelSpec } from '../src/embedding/specs.js';
import {
  type EmbeddingsFile,
  readStoredVector,
} from '../src/embedding/types.js';
import { BATCH, cosine, embedWithOpenRouter } from './embed-hosts.js';

export const DEFAULT_OPENROUTER_MODEL = 'qwen/qwen3-embedding-4b';
const THRESHOLD = 0.999;

export function normalise(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const v of vector) {
    sum += v * v;
  }
  const norm = Math.sqrt(sum);
  if (!(norm > 0 && Number.isFinite(norm))) {
    throw new Error('Embedding has no usable length');
  }
  return vector.map((v) => v / norm);
}

/** The host asked for on the command line, or undefined to run the model locally. */
export function readHost(
  args: readonly string[],
  modelName: string
): 'openrouter' | undefined {
  const given = args.filter((a) => a === '--host' || a.startsWith('--host='));
  if (!given.length) {
    return;
  }
  if (modelName !== 'qwen3' || given.some((a) => a !== '--host=openrouter')) {
    throw new Error('--host accepts only openrouter, with --model=qwen3');
  }
  return 'openrouter';
}

/** The reference's vector for each probe text, in the order of `probeTexts`. */
function referenceProbes(
  reference: EmbeddingsFile,
  spec: EmbeddingModelSpec,
  probeTexts: readonly string[]
): Float32Array[] {
  if (
    reference.modelId !== spec.modelId ||
    reference.modelRevision !== spec.revision ||
    reference.dtype !== spec.dtype ||
    reference.dimensions !== spec.dimensions ||
    reference.queryPrefix !== spec.queryPrefix
  ) {
    throw new Error(
      `The reference file must be for ${spec.modelId} at revision ${spec.revision}, ${spec.dtype}, ${spec.dimensions} dimensions and the same query prefix`
    );
  }
  return probeTexts.map((text, i) => {
    const stored = reference.probes?.find((p) => p.text === text);
    const vector = stored && readStoredVector(stored.vector, spec.dimensions);
    if (!vector) {
      throw new Error(`The reference file has no vector for probe ${i + 1}`);
    }
    return vector;
  });
}

export async function embedCatalogue(options: {
  model: string;
  spec: EmbeddingModelSpec;
  documents: readonly string[];
  probeTexts: readonly string[];
  reference: EmbeddingsFile;
}): Promise<{
  documents: Float32Array[];
  /**
   * The reference's probe vectors, by probe text. The output carries these, not
   * the hosted ones, so that a file made from an earlier hosted output is still
   * checked against the original vectors.
   */
  probes: Map<string, Float32Array>;
  cost: number;
  lowestCosine: number;
}> {
  const { model, spec, documents, probeTexts, reference } = options;
  const expected = referenceProbes(reference, spec, probeTexts);
  // One place in each request is kept for the probe.
  const perRequest = BATCH - 1;
  // Enough requests for every probe to be sent, however few the documents.
  const requests = Math.max(
    Math.ceil(documents.length / perRequest),
    probeTexts.length
  );
  const vectors: Float32Array[] = [];
  let cost = 0;
  let lowestCosine = 1;
  for (let i = 0; i < requests; i++) {
    const probe = i % probeTexts.length;
    const input = [
      ...documents.slice(i * perRequest, (i + 1) * perRequest),
      `${spec.queryPrefix}${probeTexts[probe]}`,
    ];
    // biome-ignore lint/nursery/noAwaitInLoop: each request is checked before the next is paid for
    const result = await embedWithOpenRouter(model, input);
    if (
      result.vectors.length !== input.length ||
      !result.vectors.every((v) => v.length === spec.dimensions)
    ) {
      throw new Error(
        `The host did not return ${input.length} vectors of ${spec.dimensions} numbers`
      );
    }
    const made = result.vectors.map((v) => normalise(Float32Array.from(v)));
    const probeVector = made.at(-1) as Float32Array;
    const score = cosine(expected[probe], probeVector);
    if (!(score >= THRESHOLD)) {
      throw new Error(
        `Probe ${probe + 1} reached cosine ${score.toFixed(7)}, below ${THRESHOLD}; nothing written`
      );
    }
    vectors.push(...made.slice(0, -1));
    cost += result.cost;
    lowestCosine = Math.min(lowestCosine, score);
  }
  const probes = new Map(probeTexts.map((text, i) => [text, expected[i]]));
  return { documents: vectors, probes, cost, lowestCosine };
}
