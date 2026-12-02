import type { OperatorProfile } from "../frames/contracts.js";
import { similarityAt } from "../frames/timeline.js";
import type { Timeline } from "../frames/timeline.js";

export interface AlignedPair {
  queryFrame: number;
  referenceFrame: number;
  queryMs: number;
  referenceMs: number;
  cosine: number;
  hit: boolean;
}

export interface Interval {
  firstMs: number;
  lastMs: number;
  durationMs: number;
}

export interface Alignment {
  objective: number;
  similarity: number;
  queryCoverage: number;
  hits: number;
  skippedQuery: number;
  skippedReference: number;
  queryInterval: Interval;
  referenceInterval: Interval;
  pairs: AlignedPair[];
}

const MATCH = 1;
const SKIP_QUERY = 2;
const SKIP_REFERENCE = 3;
const MATCH_SOURCE = 3;
const CONTINUE_QUERY = 4;
const CONTINUE_REFERENCE = 8;

interface Scores {
  paired: Float64Array;
  gapQuery: Float64Array;
  gapReference: Float64Array;
}

function scoreRow(width: number): Scores {
  return {
    paired: new Float64Array(width),
    gapQuery: new Float64Array(width),
    gapReference: new Float64Array(width),
  };
}

interface Endpoint {
  query: number;
  reference: number;
  score: number;
}

function optimalEndpoint(
  query: Timeline,
  reference: Timeline,
  profile: OperatorProfile,
  trace: Uint8Array,
): Endpoint {
  const width = reference.length + 1;
  let previous = scoreRow(width);
  let current = scoreRow(width);
  let best: Endpoint = { query: 0, reference: 0, score: 0 };
  for (let i = 1; i <= query.length; i += 1) {
    for (let j = 1; j <= reference.length; j += 1) {
      let direction = 0;
      const openQuery = previous.paired[j] - profile.gapOpen;
      const extendQuery = previous.gapQuery[j] - profile.gapExtend;
      current.gapQuery[j] = Math.max(0, openQuery, extendQuery);
      if (extendQuery > 0 && extendQuery > openQuery) {
        direction |= CONTINUE_QUERY;
      }
      const openReference = current.paired[j - 1] - profile.gapOpen;
      const extendReference = current.gapReference[j - 1] - profile.gapExtend;
      current.gapReference[j] = Math.max(0, openReference, extendReference);
      if (extendReference > 0 && extendReference > openReference) {
        direction |= CONTINUE_REFERENCE;
      }

      current.paired[j] = 0;
      if (query.eligible[i - 1] && reference.eligible[j - 1]) {
        let prefix = 0;
        let source = 0;
        if (previous.paired[j - 1] > prefix) {
          prefix = previous.paired[j - 1];
          source = MATCH;
        }
        if (previous.gapQuery[j - 1] > prefix) {
          prefix = previous.gapQuery[j - 1];
          source = SKIP_QUERY;
        }
        if (previous.gapReference[j - 1] > prefix) {
          prefix = previous.gapReference[j - 1];
          source = SKIP_REFERENCE;
        }
        const cosine = similarityAt(query, reference, i - 1, j - 1);
        const weight = Math.sqrt(query.quality[i - 1]) * Math.sqrt(reference.quality[j - 1]);
        const increment = cosine >= profile.hitFloor
          ? cosine * weight
          : -(profile.hitFloor - cosine + 0.15) * weight;
        const paired = prefix + increment;
        if (paired > 0) {
          current.paired[j] = paired;
          direction |= source;
          if (paired > best.score) {
            best = { query: i, reference: j, score: paired };
          }
        }
      }
      trace[i * width + j] = direction;
    }
    [current, previous] = [previous, current];
  }
  return best;
}

function span(firstMs: number, lastMs: number): Interval {
  return { firstMs, lastMs, durationMs: lastMs - firstMs };
}

function materialize(
  query: Timeline,
  reference: Timeline,
  profile: OperatorProfile,
  trace: Uint8Array,
  best: Endpoint,
): Alignment {
  const width = reference.length + 1;
  const pairs: AlignedPair[] = [];
  let skippedQuery = 0;
  let skippedReference = 0;
  let i = best.query;
  let j = best.reference;
  let state = MATCH;
  while (state !== 0) {
    const pointer = trace[i * width + j];
    if (state === MATCH) {
      i -= 1;
      j -= 1;
      const cosine = similarityAt(query, reference, i, j);
      pairs.push({
        queryFrame: i,
        referenceFrame: j,
        queryMs: query.times[i],
        referenceMs: reference.times[j],
        cosine,
        hit: cosine >= profile.hitFloor,
      });
      state = pointer & MATCH_SOURCE;
    } else if (state === SKIP_QUERY) {
      i -= 1;
      skippedQuery += 1;
      state = (pointer & CONTINUE_QUERY) ? SKIP_QUERY : MATCH;
    } else {
      j -= 1;
      skippedReference += 1;
      state = (pointer & CONTINUE_REFERENCE) ? SKIP_REFERENCE : MATCH;
    }
  }
  pairs.reverse();
  const hits = pairs.filter((pair) => pair.hit);
  let weightedSum = 0;
  let totalWeight = 0;
  for (const pair of hits) {
    const weight = Math.sqrt(query.quality[pair.queryFrame]) * Math.sqrt(reference.quality[pair.referenceFrame]);
    weightedSum += weight * pair.cosine;
    totalWeight += weight;
  }
  const first = hits[0];
  const last = hits[hits.length - 1];
  return {
    objective: best.score,
    similarity: Math.min(1, weightedSum / totalWeight),
    queryCoverage: hits.length / query.usable,
    hits: hits.length,
    skippedQuery,
    skippedReference,
    queryInterval: span(first.queryMs, last.queryMs),
    referenceInterval: span(first.referenceMs, last.referenceMs),
    pairs,
  };
}

export function align(
  query: Timeline,
  reference: Timeline,
  profile: OperatorProfile,
): Alignment | null {
  const trace = new Uint8Array((query.length + 1) * (reference.length + 1));
  const best = optimalEndpoint(query, reference, profile, trace);
  if (best.score === 0) return null;
  return materialize(query, reference, profile, trace, best);
}

export type Rejection = "no-path" | "hit-count" | "query-coverage" | "span" | "similarity";

export function applyEvidencePolicy(
  alignment: Alignment | null,
  profile: OperatorProfile,
  similarity: number,
): Rejection | null {
  if (!alignment) return "no-path";
  if (alignment.hits < profile.minHits) return "hit-count";
  if (alignment.queryCoverage < profile.minCoverage) return "query-coverage";
  if (alignment.queryInterval.durationMs < profile.minSpanMs
    || alignment.referenceInterval.durationMs < profile.minSpanMs) {
    return "span";
  }
  if (alignment.similarity < similarity) return "similarity";
  return null;
}
