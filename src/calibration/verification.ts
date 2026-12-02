import { ServiceError } from "../frames/contracts.js";
import type { ScreenBudget } from "../frames/contracts.js";
import { prepareTimeline } from "../frames/timeline.js";
import { operator, screen } from "../matching/report.js";
import type { Decision, EvidenceSummary, ItemOutcome } from "../matching/report.js";
import type { Catalog } from "../matching/shortlist.js";
import type { Expectation, PositiveExpectation, Probe, TrialInput } from "./probes.js";
import { compareBaseline } from "./comparison.js";
import type { Baseline, BaselineComparison } from "./comparison.js";

type Finding =
  | "unexamined"
  | "missing-candidate"
  | "unexpected-candidate"
  | "weak-support"
  | "query-start"
  | "query-end"
  | "reference-start"
  | "reference-end";

interface ProbeFinding {
  referenceId: string;
  expected: Expectation["kind"];
  actual: ItemOutcome;
  evidence: EvidenceSummary | null;
  failures: Finding[];
}

export interface ProbeResult {
  probeId: string;
  segment: string;
  complete: boolean;
  passed: boolean;
  used: ScreenBudget;
  findings: ProbeFinding[];
  comparison: BaselineComparison;
}

export interface TrialReport {
  trialId: string;
  expectedRevision: number;
  releaseId: string;
  manifestDigest: string;
  operator: string;
  passed: boolean;
  submittedAt: string;
  results: ProbeResult[];
}

const judged: ReadonlySet<ItemOutcome> = new Set(["qualified", "seed-rejected", "refined-rejected"]);

function includes(value: number, [lower, upper]: [number, number]): boolean {
  return lower <= value && value <= upper;
}

function testBounds(e: EvidenceSummary, expected: PositiveExpectation): Finding[] {
  const errors: Finding[] = [];
  if (e.hits < expected.minHits) {
    errors.push("weak-support");
  }
  if (!includes(e.queryInterval.firstMs, expected.queryStartMs)) {
    errors.push("query-start");
  }
  if (!includes(e.queryInterval.lastMs, expected.queryEndMs)) {
    errors.push("query-end");
  }
  if (!includes(e.referenceInterval.firstMs, expected.referenceStartMs)) {
    errors.push("reference-start");
  }
  if (!includes(e.referenceInterval.lastMs, expected.referenceEndMs)) {
    errors.push("reference-end");
  }
  return errors;
}

function assess(decision: Decision, expected: Expectation): ProbeFinding {
  let failures: Finding[] = [];
  if (!judged.has(decision.outcome)) {
    failures = ["unexamined"];
  } else if (expected.kind === "excluded") {
    if (decision.outcome === "qualified") failures = ["unexpected-candidate"];
  } else if (decision.outcome !== "qualified" || decision.evidence === null) {
    failures = ["missing-candidate"];
  } else {
    failures = testBounds(decision.evidence, expected);
  }
  return {
    referenceId: expected.referenceId,
    expected: expected.kind,
    actual: decision.outcome,
    evidence: decision.evidence,
    failures,
  };
}

function executeProbe(probe: Probe, revision: number, catalog: Catalog, baseline: Baseline | null): ProbeResult {
  const query = prepareTimeline(probe.query, catalog.profile, `probes.${probe.probeId}.query`);
  const simulated = screen({
    requestId: probe.probeId,
    query: probe.query,
    revision,
    segments: [probe.segment],
    budget: probe.budget,
    top: 1,
    similarity: 0,
  }, revision, query, catalog);
  const byReference = new Map(simulated.decisions.map((decision) => [decision.referenceId, decision]));
  const findings = probe.expectations.map((expected) => {
    const decision = byReference.get(expected.referenceId);
    if (!decision) {
      throw new ServiceError(500, "trial-out-of-scope", "试算期望与分区范围无法对齐");
    }
    return assess(decision, expected);
  });
  return {
    probeId: probe.probeId,
    segment: probe.segment,
    complete: simulated.complete,
    passed: simulated.complete && findings.every((finding) => finding.failures.length === 0),
    used: simulated.used,
    findings,
    comparison: compareBaseline(probe, baseline, simulated),
  };
}

export function trial(
  input: TrialInput, manifestDigest: string, catalog: Catalog, baseline: Baseline | null,
): TrialReport {
  const proposedRevision = input.release.expectedRevision + 1;
  const results = input.probes.map((probe) => executeProbe(probe, proposedRevision, catalog, baseline));
  return {
    trialId: input.release.trialId,
    expectedRevision: input.release.expectedRevision,
    releaseId: input.release.releaseId,
    manifestDigest,
    operator,
    passed: results.every((result) => result.passed),
    submittedAt: new Date().toISOString(),
    results,
  };
}
