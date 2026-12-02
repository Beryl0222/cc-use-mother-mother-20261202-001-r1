import { compareId, invalid } from "../frames/contracts.js";
import type { OperatorProfile, ReleaseInput, ScreenBudget } from "../frames/contracts.js";
import { prepareTimeline } from "../frames/timeline.js";
import { counters, seedDot } from "./seed-kernel.js";
import type { KernelCounters } from "./seed-kernel.js";
import type { Timeline, TrialBlock } from "../frames/timeline.js";

export interface Reference {
  readonly referenceId: string;
  readonly segment: string;
  readonly timeline: Timeline;
}

export interface Catalog {
  readonly profile: OperatorProfile;
  readonly references: readonly Reference[];
  readonly segments: ReadonlySet<string>;
}

export function prepareCatalog(release: ReleaseInput): Catalog {
  const references = release.references.map(({ referenceId, segment, clip }) => {
    const field = `references[referenceId=${referenceId}].clip`;
    const timeline = prepareTimeline(clip, release.profile, field);
    if (timeline.usable < release.profile.minHits) {
      invalid(field, "参考片有效帧数低于资料版本的最低命中数");
    }
    if (!timeline.blocks.length) {
      invalid(field, "参考片没有可用于粗筛的非零摘要");
    }
    return { referenceId, segment, timeline };
  });
  return {
    profile: release.profile,
    references,
    segments: new Set(references.map((item) => item.segment)),
  };
}

export interface Seed {
  cosine: number;
  queryFrames: [number, number];
  referenceFrames: [number, number];
}

export interface Proposal {
  reference: Reference;
  seed: Seed;
}

interface Seeded {
  status: "seeded";
  seed: Seed;
  comparisons: number;
}

interface ScreenedOut {
  status: "seed-rejected";
  seed: Seed;
  comparisons: number;
}

interface Unscanned {
  status: "seed-budget" | "query-no-blocks";
  comparisons: 0;
}

export type ScanDecision = Seeded | ScreenedOut | Unscanned;

interface Scan {
  proposals: Proposal[];
  decisions: Map<string, ScanDecision>;
  counters: KernelCounters;
}

function asSeed(query: TrialBlock, reference: TrialBlock, cosine: number): Seed {
  return {
    cosine,
    queryFrames: [query.first, query.end],
    referenceFrames: [reference.first, reference.end],
  };
}

export function strongestSeed(query: Timeline, reference: Timeline, count: KernelCounters): Seed {
  let best: Seed | undefined;
  for (const queryBlock of query.blocks) {
    for (const referenceBlock of reference.blocks) {
      const cosine = seedDot(queryBlock, referenceBlock, best?.cosine ?? -Infinity, count);
      if (cosine !== undefined && (!best || cosine > best.cosine)) {
        best = asSeed(queryBlock, referenceBlock, cosine);
      }
    }
  }
  if (!best) {
    throw new Error("粗筛需要可比较的帧块");
  }
  return best;
}

export function scanCatalog(
  query: Timeline,
  catalog: Catalog,
  segments: string[] | null,
  budget: ScreenBudget,
): Scan {
  if (segments) {
    for (const segment of segments) {
      if (!catalog.segments.has(segment)) {
        invalid("segments", `资料版本不包含分区 ${segment}`);
      }
    }
  }
  const selected = segments && new Set(segments);
  const proposals: Proposal[] = [];
  const decisions = new Map<string, ScanDecision>();
  const count = counters();
  for (const reference of catalog.references) {
    if (selected && !selected.has(reference.segment)) continue;
    const id = reference.referenceId;
    if (query.blocks.length === 0) {
      decisions.set(id, { status: "query-no-blocks", comparisons: 0 });
      continue;
    }
    const cost = query.blocks.length * reference.timeline.blocks.length;
    if (cost > budget.seedComparisons - count.comparisons) {
      decisions.set(id, { status: "seed-budget", comparisons: 0 });
      continue;
    }
    const seed = strongestSeed(query, reference.timeline, count);
    if (seed.cosine >= catalog.profile.seedFloor) {
      decisions.set(id, { status: "seeded", seed, comparisons: cost });
      proposals.push({ reference, seed });
    } else {
      decisions.set(id, { status: "seed-rejected", seed, comparisons: cost });
    }
  }
  proposals.sort((a, b) =>
    b.seed.cosine - a.seed.cosine || compareId(a.reference.referenceId, b.reference.referenceId));
  return { proposals, decisions, counters: count };
}
