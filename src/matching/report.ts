import { compareId } from "../frames/contracts.js";
import type { ScreenBudget, ScreenInput } from "../frames/contracts.js";
import type { Timeline } from "../frames/timeline.js";
import { align, applyEvidencePolicy } from "./alignment.js";
import type { Alignment, Interval, Rejection } from "./alignment.js";
import { scanCatalog } from "./shortlist.js";
import type { KernelCounters } from "./seed-kernel.js";
import type { Catalog, Reference, Seed } from "./shortlist.js";

export const operator = "cpu-affine-v1";

export type ItemOutcome =
  | "query-no-blocks"
  | "seed-budget"
  | "seed-rejected"
  | "alignment-budget"
  | "refinement-limit"
  | "refined-rejected"
  | "qualified";

export interface EvidenceSummary {
  hits: number;
  objective: number;
  similarity: number;
  queryCoverage: number;
  queryInterval: Interval;
  referenceInterval: Interval;
}

export interface Decision {
  referenceId: string;
  segment: string;
  outcome: ItemOutcome;
  seed: Seed | null;
  seedComparisons: number;
  alignmentCells: number;
  rejection: Rejection | null;
  evidence: EvidenceSummary | null;
}

export interface Candidate {
  referenceId: string;
  segment: string;
  seed: Seed;
  alignment: Alignment;
}

export interface Report {
  requestId: string;
  revision: number;
  operator: string;
  status: "candidates" | "no-candidate" | "inconclusive";
  complete: boolean;
  query: { frames: number; usableFrames: number; blocks: number; model: string };
  segments: string[] | null;
  similarityFloor: number;
  budget: ScreenBudget;
  used: ScreenBudget;
  seedKernel: KernelCounters;
  totals: {
    scoped: number;
    seedRejected: number;
    refinedRejected: number;
    qualified: number;
    unexamined: number;
    omittedByTop: number;
  };
  decisions: Decision[];
  candidates: Candidate[];
}

function summarize(alignment: Alignment | null): EvidenceSummary | null {
  if (!alignment) return null;
  return {
    hits: alignment.hits,
    objective: alignment.objective,
    similarity: alignment.similarity,
    queryCoverage: alignment.queryCoverage,
    queryInterval: alignment.queryInterval,
    referenceInterval: alignment.referenceInterval,
  };
}

function orderCandidates(a: Candidate, b: Candidate): number {
  return b.alignment.similarity - a.alignment.similarity
    || b.alignment.queryCoverage - a.alignment.queryCoverage
    || b.alignment.objective - a.alignment.objective
    || compareId(a.referenceId, b.referenceId);
}

function emptyDecision(reference: Reference, outcome: ItemOutcome): Decision {
  return {
    referenceId: reference.referenceId,
    segment: reference.segment,
    outcome,
    seed: null,
    seedComparisons: 0,
    alignmentCells: 0,
    rejection: null,
    evidence: null,
  };
}

export function screen(
  input: ScreenInput,
  revision: number,
  query: Timeline,
  catalog: Catalog,
): Report {
  const scan = scanCatalog(query, catalog, input.segments, input.budget);
  const used: ScreenBudget = {
    seedComparisons: scan.counters.comparisons,
    alignmentCells: 0,
    refinements: 0,
  };
  const items = new Map<string, Decision>();
  for (const reference of catalog.references) {
    const result = scan.decisions.get(reference.referenceId);
    if (!result) continue;
    const decision = emptyDecision(reference, result.status === "seeded" ? "alignment-budget" : result.status);
    decision.seedComparisons = result.comparisons;
    if ("seed" in result) decision.seed = result.seed;
    items.set(reference.referenceId, decision);
  }

  const candidates: Candidate[] = [];
  for (const { reference, seed } of scan.proposals) {
    const decision = items.get(reference.referenceId)!;
    if (used.refinements >= input.budget.refinements) {
      decision.outcome = "refinement-limit";
      continue;
    }
    const cells = query.length * reference.timeline.length;
    if (cells > input.budget.alignmentCells - used.alignmentCells) {
      continue;
    }
    const alignment = align(query, reference.timeline, catalog.profile);
    used.alignmentCells += cells;
    used.refinements += 1;
    decision.alignmentCells = cells;
    decision.evidence = summarize(alignment);
    const rejection = applyEvidencePolicy(alignment, catalog.profile, input.similarity);
    decision.rejection = rejection;
    if (rejection || !alignment) {
      decision.outcome = "refined-rejected";
    } else {
      decision.outcome = "qualified";
      candidates.push({
        referenceId: reference.referenceId,
        segment: reference.segment,
        seed,
        alignment,
      });
    }
  }

  candidates.sort(orderCandidates);
  const decisions = Array.from(items.values());
  const seedRejected = decisions.filter((item) => item.outcome === "seed-rejected").length;
  const refinedRejected = decisions.filter((item) => item.outcome === "refined-rejected").length;
  const unexamined = decisions.length - seedRejected - refinedRejected - candidates.length;
  const complete = unexamined === 0;
  return {
    requestId: input.requestId,
    revision,
    operator,
    status: candidates.length ? "candidates" : (complete ? "no-candidate" : "inconclusive"),
    complete,
    query: {
      frames: query.length,
      usableFrames: query.usable,
      blocks: query.blocks.length,
      model: input.query.model,
    },
    segments: input.segments,
    similarityFloor: input.similarity,
    budget: input.budget,
    used,
    seedKernel: scan.counters,
    totals: {
      scoped: decisions.length,
      seedRejected,
      refinedRejected,
      qualified: candidates.length,
      unexamined,
      omittedByTop: Math.max(0, candidates.length - input.top),
    },
    decisions,
    candidates: candidates.slice(0, input.top),
  };
}
