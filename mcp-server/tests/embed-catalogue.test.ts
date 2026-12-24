import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { embedCatalogue, readHost } from '../scripts/embed-catalogue.js';
import { CATALOGUE_MODEL } from '../src/embedding/specs.js';
import type { EmbeddingsFile } from '../src/embedding/types.js';

const spec = { ...CATALOGUE_MODEL, dimensions: 3, queryPrefix: 'Query:' };
const probeTexts = ['first', 'second', 'third', 'fourth'];
const probeVector = (i: number) => [1, i, 0];
const documents = Array.from({ length: 20 }, (_, i) => `doc ${i}`);
const documentVector = (i: number) => [i + 1, 1, 0];

const reference: EmbeddingsFile = {
  modelId: spec.modelId,
  modelRevision: spec.revision,
  dtype: spec.dtype,
  dimensions: spec.dimensions,
  queryPrefix: spec.queryPrefix,
  corpusSize: 0,
  entries: [],
  probes: probeTexts.map((text, i) => ({ text, vector: probeVector(i) })),
};

const embed = (from: EmbeddingsFile = reference) =>
  embedCatalogue({
    model: 'm',
    spec,
    documents,
    probeTexts,
    reference: from,
  });

const unit = (v: number[]) => {
  const norm = Math.hypot(...v);
  return Array.from(Float32Array.from(v, (x) => x / norm));
};

/** The inputs of each request made. */
let requests: string[][] = [];
/** Lets a test replace the vector the host returns for a text. */
let override: (text: string, request: number) => number[] | null;

const fetchStub = vi.fn((_url: string, init: RequestInit) => {
  const { input } = JSON.parse(init.body as string) as { input: string[] };
  requests.push(input);
  const data = input.map((text, index) => {
    const own = text.startsWith(spec.queryPrefix)
      ? probeVector(probeTexts.indexOf(text.slice(spec.queryPrefix.length)))
      : documentVector(documents.indexOf(text));
    return { index, embedding: override(text, requests.length) ?? own };
  });
  return Promise.resolve(
    Response.json({ data: data.reverse(), usage: { cost: 0.5 } })
  );
});

beforeEach(() => {
  requests = [];
  override = () => null;
  fetchStub.mockClear();
  vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
  vi.stubGlobal('fetch', fetchStub);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('embedCatalogue', () => {
  it('puts one prefixed probe in every request and no prefix on documents', async () => {
    await embed();

    const prefixed = requests.map((input) =>
      input.filter((text) => text.startsWith(spec.queryPrefix))
    );
    expect(prefixed).toEqual(probeTexts.map((t) => [`Query:${t}`]));
    expect(
      requests.flat().filter((text) => !text.startsWith(spec.queryPrefix))
    ).toEqual(documents);
  });

  it('returns unit vectors for documents in order', async () => {
    const result = await embed();

    expect(result.documents.map((v) => Array.from(v))).toEqual(
      documents.map((_, i) => unit(documentVector(i)))
    );
    expect(result.cost).toBe(2);
    expect(result.lowestCosine).toBeCloseTo(1, 6);
  });

  it("returns the reference's probe vectors, not the host's", async () => {
    override = (text) => {
      const i = probeTexts.indexOf(text.slice(spec.queryPrefix.length));
      return text.startsWith(spec.queryPrefix) ? [1, i, 0.01] : null;
    };

    const result = await embed();

    expect(result.lowestCosine).toBeLessThan(1);
    expect(
      probeTexts.map((t) => Array.from(result.probes.get(t) ?? []))
    ).toEqual(probeTexts.map((_, i) => probeVector(i)));
  });

  it('rejects when a probe in the second request is below the threshold', async () => {
    override = (text, request) =>
      request === 2 && text.startsWith(spec.queryPrefix) ? [0, 0, 1] : null;

    await expect(embed()).rejects.toThrow('below 0.999');
    expect(requests).toHaveLength(2);
  });

  it('rejects a vector of the wrong length', async () => {
    override = (text) => (text === 'doc 3' ? [1, 1] : null);

    await expect(embed()).rejects.toThrow('3 numbers');
  });

  it.each([
    ['a missing probe', { probes: reference.probes?.slice(0, 3) }, 'probe 4'],
    ['another model', { modelId: 'other' }, 'reference file must be for'],
    ['another revision', { modelRevision: 'other' }, 'must be for'],
    ['another precision', { dtype: 'fp16' }, 'must be for'],
    ['another query prefix', { queryPrefix: 'Other:' }, 'must be for'],
  ])(
    'rejects a reference with %s before any request',
    async (_, change, message) => {
      await expect(embed({ ...reference, ...change })).rejects.toThrow(message);
      expect(fetchStub).not.toHaveBeenCalled();
    }
  );
});

describe('readHost', () => {
  it('accepts only openrouter, with the qwen3 model', () => {
    expect(readHost([], 'minilm')).toBeUndefined();
    expect(readHost(['--host=openrouter'], 'qwen3')).toBe('openrouter');
    for (const [arg, model] of [
      ['--host=openrouter', 'minilm'],
      ['--host=ollama', 'qwen3'],
      ['--host=', 'qwen3'],
      ['--host', 'qwen3'],
    ]) {
      expect(() => readHost([arg], model)).toThrow('--host');
    }
  });
});
