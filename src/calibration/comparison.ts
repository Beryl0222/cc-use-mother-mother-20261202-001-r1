import type { OperatorProfile, ScreenBudget } from "../frames/contracts.js";
import { compareId } from "../frames/contracts.js";
import { prepareTimeline } from "../frames/timeline.js";
import { screen } from "../matching/report.js";
import type { Decision, ItemOutcome, Report } from "../matching/report.js";
import type { Catalog } from "../matching/shortlist.js";
import type { Probe } from "./probes.js";

export interface Baseline {
  revision: number;
  catalog: Catalog;
}

type Compatibility =
  | "first-release"
  | "segment-unavailable"
  | "model-changed"
  | "dimensions-changed"
  | "sampling-incompatible";

type ComparableStatus = "candidate" | "rejected" | "unexamined" | "absent";

type Change =
  | "unchanged"
  | "introduced"
  | "removed"
  | "became-candidate"
  | "lost-candidate"
  | "coverage-changed"
  | "evidence-changed";

interface BeforeAfter {
  status: ComparableStatus;
  outcome: ItemOutcome | null;
  hits: number | null;
  coverage: number | null;
}

interface TimeShift {
  queryFirstMs: number;
  queryLastMs: number;
  referenceFirstMs: number;
  referenceLastMs: number;
}

export interface ProbeDifference {
  referenceId: string;
  before: BeforeAfter;
  after: BeforeAfter;
  change: Change;
  timeShift: TimeShift | null;
}

type Totals = Record<Change, number>;

export type BaselineComparison =
  | { status: Compatibility; revision: number | null }
  | {
    status: "compared";
    revision: number;
    baselineComplete: boolean;
    baselineUsed: ScreenBudget;
    totals: Totals;
    differences: ProbeDifference[];
  };

function compatible(probe: Probe, profile: OperatorProfile): Compatibility | null {
  if (probe.query.model !== profile.model) return "model-changed";
  for (let i = 0; i < probe.query.frames.length; i += 1) {
    const frame = probe.query.frames[i];
    if (frame.vector !== null && frame.vector.length !== profile.dimensions) {
      return "dimensions-changed";
    }
    if (i === 0) continue;
    const interval = frame.timeMs - probe.query.frames[i - 1].timeMs;
    if (interval < profile.sampleMinMs || interval > profile.sampleMaxMs) {
      return "sampling-incompatible";
    }
  }
  return null;
}

function state(decision: Decision | undefined): BeforeAfter {
  if (!decision) return { status: "absent", outcome: null, hits: null, coverage: null };
  let status: ComparableStatus;
  switch (decision.outcome) {
    case "qualified":
      status = "candidate";
      break;
    case "seed-rejected":
    case "refined-rejected":
      status = "rejected";
      break;
    default:
      status = "unexamined";
  }
  return {
    status,
    outcome: decision.outcome,
    hits: decision.evidence?.hits ?? null,
    coverage: decision.evidence?.queryCoverage ?? null,
  };
}

function shift(before: Decision | undefined, after: Decision | undefined): TimeShift | null {
  if (before?.outcome !== "qualified" || after?.outcome !== "qualified") return null;
  if (!before.evidence || !after.evidence) return null;
  return {
    queryFirstMs: after.evidence.queryInterval.firstMs - before.evidence.queryInterval.firstMs,
    queryLastMs: after.evidence.queryInterval.lastMs - before.evidence.queryInterval.lastMs,
    referenceFirstMs: after.evidence.referenceInterval.firstMs - before.evidence.referenceInterval.firstMs,
    referenceLastMs: after.evidence.referenceInterval.lastMs - before.evidence.referenceInterval.lastMs,
  };
}

function classify(
  before: BeforeAfter,
  after: BeforeAfter,
  offset: TimeShift | null,
  similarityChanged: boolean,
): Change {
  if (before.status === "absent") return "introduced";
  if (after.status === "absent") return "removed";
  if (before.status === "unexamined" || after.status === "unexamined") {
    return before.outcome === after.outcome ? "unchanged" : "coverage-changed";
  }
  if (before.status !== "candidate" && after.status === "candidate") return "became-candidate";
  if (before.status === "candidate" && after.status !== "candidate") return "lost-candidate";
  if (before.status === "candidate" && (
    before.hits !== after.hits || before.coverage !== after.coverage || similarityChanged
    || (offset !== null && Object.values(offset).some((value) => value !== 0))
  )) {
    return "evidence-changed";
  }
  return "unchanged";
}

function profileDifference(before: Report, after: Report): { totals: Totals; differences: ProbeDifference[] } {
  const original = new Map(before.decisions.map((decision) => [decision.referenceId, decision]));
  const proposed = new Map(after.decisions.map((decision) => [decision.referenceId, decision]));
  const ids = Array.from(new Set([...original.keys(), ...proposed.keys()])).sort(compareId);
  const differences: ProbeDifference[] = [];
  const totals: Totals = {
    unchanged: 0,
    introduced: 0,
    removed: 0,
    "became-candidate": 0,
    "lost-candidate": 0,
    "coverage-changed": 0,
    "evidence-changed": 0,
  };
  for (const referenceId of ids) {
    const previous = original.get(referenceId);
    const next = proposed.get(referenceId);
    const beforeState = state(previous);
    const afterState = state(next);
    const timeShift = shift(previous, next);
    const similarityChanged = previous?.evidence?.similarity !== next?.evidence?.similarity;
    const change = classify(beforeState, afterState, timeShift, similarityChanged);
    totals[change] += 1;
    if (change !== "unchanged") {
      differences.push({ referenceId, before: beforeState, after: afterState, change, timeShift });
    }
  }
  return { totals, differences };
}

export function compareBaseline(probe: Probe, baseline: Baseline | null, proposed: Report): BaselineComparison {
  if (!baseline) return { status: "first-release", revision: null };
  const { revision, catalog } = baseline;
  if (!catalog.segments.has(probe.segment)) {
    return { status: "segment-unavailable", revision };
  }
  const incompatible = compatible(probe, catalog.profile);
  if (incompatible) {
    return { status: incompatible, revision };
  }
  const query = prepareTimeline(probe.query, catalog.profile, `probes.${probe.probeId}.query`);
  const result = screen({
    requestId: probe.probeId,
    revision,
    segments: [probe.segment],
    budget: probe.budget,
    top: 1,
    similarity: 0,
    query: probe.query,
  }, revision, query, catalog);
  return {
    status: "compared",
    revision,
    baselineComplete: result.complete,
    baselineUsed: result.used,
    ...profileDifference(result, proposed),
  };
}
