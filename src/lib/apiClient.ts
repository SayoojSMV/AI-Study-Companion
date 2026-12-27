import {
  computeDeterministicEmbedding,
  cosineSimilarity,
} from '../model/vectorMath';
import type {
  CitationRef,
  DocumentChunk,
  LlmProvider,
  QuizQuestion,
  RevisionSummary,
  TutorMode,
} from '../types';

export interface HealthResponse {
  ok: boolean;
  provider: LlmProvider;
  chatModel: string;
  embedModel: string;
  ollamaBaseUrl?: string;
  geminiConfigured: boolean;
}

export interface EmbedResponse {
  embeddings: number[][];
  model: string;
  dimensions: number;
  provider?: LlmProvider;
}

export async function fetchProviderHealth(): Promise<HealthResponse | null> {
  try {
    const res = await fetch('/api/health');
    if (!res.ok) return null;
    return (await res.json()) as HealthResponse;
  } catch {
    return null;
  }
}

export async function generateGeminiEmbeddings(
  texts: string[],
  provider?: LlmProvider
): Promise<EmbedResponse> {
  const response = await fetch('/api/embed', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ texts, ...(provider ? { provider } : {}) }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Embedding request failed (${response.status})`);
  }
  return data as EmbedResponse;
}

export interface RetrievalResult {
  topChunks: Array<DocumentChunk & { similarity: number }>;
  citations: CitationRef[];
  hydratedChunks?: DocumentChunk[];
  vectorEngine: string;
  maxSimilarity: number;
  hasRelevantContext: boolean;
}

/**
 * Performs semantic cosine-similarity retrieval across candidate chunks.
 * Gates low-similarity matches so off-topic questions do not attach bogus citations.
 */
export async function retrieveSemanticChunks(
  query: string,
  candidateChunks: DocumentChunk[],
  topK = 4,
  provider?: LlmProvider,
  fallbackEngineLabel = 'local-cosine-256d'
): Promise<RetrievalResult> {
  if (candidateChunks.length === 0) {
    return {
      topChunks: [],
      citations: [],
      vectorEngine: fallbackEngineLabel,
      maxSimilarity: 0,
      hasRelevantContext: false,
    };
  }

  let updatedChunks: DocumentChunk[] | undefined;
  let workingChunks = candidateChunks;
  let queryDenseVec: number[] | null = null;
  let vectorEngine = fallbackEngineLabel;

  try {
    const missingChunks = candidateChunks.filter(
      (c) => !c.geminiEmbedding || c.geminiEmbedding.length === 0
    );

    if (missingChunks.length > 0) {
      const batchTexts = [query, ...missingChunks.map((c) => c.text)];
      const embedRes = await generateGeminiEmbeddings(batchTexts, provider);
      if (embedRes.embeddings.length === batchTexts.length) {
        queryDenseVec = embedRes.embeddings[0];
        if (embedRes.model) vectorEngine = embedRes.model;
        const vecByChunkId = new Map<string, number[]>();
        missingChunks.forEach((c, idx) => {
          vecByChunkId.set(c.id, embedRes.embeddings[idx + 1]);
        });
        updatedChunks = candidateChunks.map((c) =>
          vecByChunkId.has(c.id)
            ? { ...c, geminiEmbedding: vecByChunkId.get(c.id) }
            : c
        );
        workingChunks = updatedChunks;
      }
    } else {
      const embedRes = await generateGeminiEmbeddings([query], provider);
      if (embedRes.embeddings[0]?.length) {
        queryDenseVec = embedRes.embeddings[0];
        if (embedRes.model) vectorEngine = embedRes.model;
      }
    }
  } catch {
    queryDenseVec = null;
    vectorEngine = 'local-cosine-256d';
  }

  const localQueryVec = computeDeterministicEmbedding(query);

  const scored = workingChunks.map((chunk) => {
    const useDense =
      queryDenseVec !== null &&
      chunk.geminiEmbedding &&
      chunk.geminiEmbedding.length === queryDenseVec.length;

    const sim = useDense
      ? cosineSimilarity(queryDenseVec!, chunk.geminiEmbedding!)
      : cosineSimilarity(localQueryVec, chunk.localEmbedding);

    return { ...chunk, similarity: sim };
  });

  scored.sort((a, b) => b.similarity - a.similarity);
  const top = scored.slice(0, topK);
  const maxSimilarity = top[0]?.similarity ?? 0;

  const isDense = vectorEngine !== 'local-cosine-256d';
  const minThreshold = isDense ? 0.55 : 0.25;
  const relevantChunks = top.filter((c) => c.similarity >= minThreshold);
  const hasRelevantContext = relevantChunks.length > 0;

  const citations: CitationRef[] = relevantChunks.map((c) => ({
    chunkId: c.id,
    docTitle: c.docTitle,
    pageNumber: c.pageNumber,
    chunkIndex: c.chunkIndex,
    sectionHeading: c.sectionHeading,
    snippet: c.text,
    similarity: c.similarity,
  }));

  return {
    topChunks: relevantChunks,
    citations,
    hydratedChunks: updatedChunks,
    vectorEngine,
    maxSimilarity,
    hasRelevantContext,
  };
}

export interface ChatApiResult {
  answer: string;
  groundedInNotes: boolean;
  primarySource: 'uploaded_notes' | 'general_knowledge' | 'not_in_notes';
  provenanceSummary?: string;
  citedPassageIndices: number[];
  provider?: LlmProvider;
  model?: string;
}

export async function requestTutorChat(params: {
  question: string;
  mode: TutorMode | 'ungrounded';
  chunks?: Array<DocumentChunk & { similarity: number }>;
  history?: Array<{ role: 'user' | 'model'; text: string }>;
  provider?: LlmProvider;
}): Promise<ChatApiResult> {
  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      question: params.question,
      mode: params.mode,
      ...(params.provider ? { provider: params.provider } : {}),
      chunks: (params.chunks ?? []).map((c) => ({
        chunkIndex: c.chunkIndex,
        pageNumber: c.pageNumber,
        docTitle: c.docTitle,
        sectionHeading: c.sectionHeading,
        text: c.text,
        similarity: c.similarity,
      })),
      history: params.history ?? [],
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Chat request failed (${response.status})`);
  }
  return {
    answer: data.answer ?? '',
    groundedInNotes: Boolean(data.groundedInNotes),
    primarySource: data.primarySource ?? 'uploaded_notes',
    provenanceSummary: data.provenanceSummary,
    citedPassageIndices: Array.isArray(data.citedPassageIndices)
      ? data.citedPassageIndices
      : [],
    provider: data.provider,
    model: data.model,
  };
}

export async function requestRevisionSummary(
  docTitle: string,
  chunks: DocumentChunk[],
  provider?: LlmProvider
): Promise<Omit<RevisionSummary, 'id' | 'docId' | 'docTitle' | 'createdAt'>> {
  const response = await fetch('/api/summary', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      docTitle,
      ...(provider ? { provider } : {}),
      chunks: chunks.map((c) => ({
        chunkIndex: c.chunkIndex,
        pageNumber: c.pageNumber,
        sectionHeading: c.sectionHeading,
        text: c.text,
      })),
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Summary generation failed (${response.status})`);
  }
  return data.summary;
}

export async function requestPracticeQuiz(
  docTitle: string,
  chunks: DocumentChunk[],
  seedNonce = Date.now(),
  provider?: LlmProvider
): Promise<QuizQuestion[]> {
  const response = await fetch('/api/quiz', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      docTitle,
      seedNonce,
      ...(provider ? { provider } : {}),
      chunks: chunks.map((c) => ({
        chunkIndex: c.chunkIndex,
        pageNumber: c.pageNumber,
        sectionHeading: c.sectionHeading,
        text: c.text,
      })),
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Quiz generation failed (${response.status})`);
  }
  return data.questions ?? [];
}