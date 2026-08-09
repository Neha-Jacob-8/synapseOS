import { describe, expect, it } from 'vitest';
import { rankFusion, type RankedHit } from './rank-fusion';

const hit = (entityId: string, score = 0, entityType: 'TASK' | 'DOCUMENT' = 'DOCUMENT'): RankedHit => ({
  entityType,
  entityId,
  title: entityId,
  snippet: `snippet for ${entityId}`,
  score,
});

describe('reciprocal rank fusion', () => {
  it('ranks a document both branches agree on above either branch\'s favourite', () => {
    const fused = rankFusion(
      [
        { source: 'keyword', hits: [hit('a'), hit('b')] },
        { source: 'semantic', hits: [hit('c'), hit('b')] },
      ],
      10,
    );

    // b is #2 in both lists; a and c are each #1 in one. Agreement wins, which
    // is the entire point of fusing rather than concatenating.
    expect(fused[0]?.entityId).toBe('b');
    expect(fused[0]?.matchedBy).toEqual(['keyword', 'semantic']);
  });

  it('ignores the branches\' own score magnitudes', () => {
    // Keyword scores are unbounded; cosine similarity is not. If magnitudes
    // leaked into the fusion, the huge score here would dominate.
    const fused = rankFusion(
      [
        { source: 'keyword', hits: [hit('a', 9999)] },
        { source: 'semantic', hits: [hit('b', 0.9), hit('a', 0.1)] },
      ],
      10,
    );

    // a: 1/61 + 1/62. b: 1/61. a wins on rank alone, not on its 9999.
    expect(fused[0]?.entityId).toBe('a');
    expect(fused[0]?.fusedScore).toBeCloseTo(1 / 61 + 1 / 62, 10);
    expect(fused[1]?.fusedScore).toBeCloseTo(1 / 61, 10);
  });

  it('works with a single branch, so search still functions without embeddings', () => {
    const fused = rankFusion([{ source: 'keyword', hits: [hit('a'), hit('b')] }], 10);

    expect(fused.map((entry) => entry.entityId)).toEqual(['a', 'b']);
    expect(fused[0]?.matchedBy).toEqual(['keyword']);
  });

  it('does not merge a task and a document that share an id', () => {
    const shared = '11111111-1111-4111-8111-111111111111';
    const fused = rankFusion(
      [
        { source: 'keyword', hits: [hit(shared, 1, 'TASK')] },
        { source: 'semantic', hits: [hit(shared, 1, 'DOCUMENT')] },
      ],
      10,
    );

    // Different entities that happen to share a uuid must stay separate.
    expect(fused).toHaveLength(2);
    expect(fused.every((entry) => entry.matchedBy.length === 1)).toBe(true);
  });

  it('prefers the keyword snippet, which contains the matched terms', () => {
    const keywordHit = { ...hit('a'), snippet: 'the <mark>migration</mark> runbook' };
    const fused = rankFusion(
      [
        { source: 'semantic', hits: [hit('a')] },
        { source: 'keyword', hits: [keywordHit] },
      ],
      10,
    );

    expect(fused[0]?.snippet).toBe('the <mark>migration</mark> runbook');
  });

  it('breaks ties deterministically', () => {
    const first = rankFusion([{ source: 'keyword', hits: [] }, { source: 'semantic', hits: [] }], 10);
    expect(first).toEqual([]);

    // Two hits at the same rank in different lists score identically; without a
    // tie-break they would shuffle between otherwise identical queries.
    const fused = rankFusion(
      [
        { source: 'keyword', hits: [hit('bbb')] },
        { source: 'semantic', hits: [hit('aaa')] },
      ],
      10,
    );
    expect(fused.map((entry) => entry.entityId)).toEqual(['aaa', 'bbb']);
  });

  it('respects the limit', () => {
    const hits = Array.from({ length: 50 }, (_, index) => hit(`doc-${index}`));
    expect(rankFusion([{ source: 'keyword', hits }], 5)).toHaveLength(5);
  });
});
