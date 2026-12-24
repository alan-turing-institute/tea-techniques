/**
 * Embeds texts through a model host, the way a caller of the HTTP service does:
 * an Ollama server, or OpenRouter with a key taken from the OPENROUTER_API_KEY
 * setting and used only as a bearer token. Used by the host check and the
 * evaluation scripts.
 */
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/embeddings';
/** A key with a space or line break would be quoted in the error that refuses the header. */
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;
/** Texts sent in one request. */
export const BATCH = 16;

export async function embedWithOllama(
  baseUrl: string,
  model: string,
  texts: string[]
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    // biome-ignore lint/nursery/noAwaitInLoop: batches run one after another against one local server
    const response = await fetch(new URL('/api/embed', baseUrl), {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        input: texts.slice(i, i + BATCH),
        keep_alive: '1m',
      }),
      signal: AbortSignal.timeout(900_000),
    });
    if (!response.ok) {
      throw new Error(`Ollama HTTP ${response.status}`);
    }
    vectors.push(
      ...((await response.json()) as { embeddings: number[][] }).embeddings
    );
  }
  // Unload the model so only one is resident at a time.
  await fetch(new URL('/api/embed', baseUrl), {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input: '', keep_alive: 0 }),
  });
  return vectors;
}

export async function embedWithOpenRouter(
  model: string,
  texts: string[]
): Promise<{ vectors: number[][]; cost: number }> {
  const key = (process.env.OPENROUTER_API_KEY ?? '').trim();
  if (!VISIBLE_ASCII.test(key)) {
    throw new Error(
      'OPENROUTER_API_KEY must be set to a key of visible ASCII characters, with no spaces or line breaks, to embed through OpenRouter'
    );
  }
  const vectors: number[][] = [];
  let cost = 0;
  for (let i = 0; i < texts.length; i += BATCH) {
    const input = texts.slice(i, i + BATCH);
    // biome-ignore lint/nursery/noAwaitInLoop: batches run one after another to keep the spend visible
    const response = await fetch(OPENROUTER_URL, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        input,
        encoding_format: 'float',
      }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      throw new Error(`OpenRouter HTTP ${response.status}`);
    }
    const body = (await response.json()) as {
      data: Array<{ index: number; embedding: number[] }>;
      usage?: { cost?: number };
    };
    const data = Array.isArray(body.data)
      ? [...body.data].sort((a, b) => a?.index - b?.index)
      : [];
    const wellFormed =
      data.length === input.length &&
      data.every(
        (d, j) =>
          d?.index === j &&
          Array.isArray(d.embedding) &&
          d.embedding.every((v) => Number.isFinite(v))
      );
    if (!wellFormed) {
      throw new Error('OpenRouter returned a malformed set of embeddings');
    }
    vectors.push(...data.map((d) => d.embedding));
    cost += body.usage?.cost ?? 0;
  }
  return { vectors, cost };
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / Math.sqrt(normA * normB);
}
