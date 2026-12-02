import { identifier, integer, limits, readScreen, record, ServiceError } from "../frames/contracts.js";
import type { OperatorProfile, ScreenInput } from "../frames/contracts.js";
import { similarityAt } from "../frames/timeline.js";
import type { Timeline } from "../frames/timeline.js";
import { align, applyEvidencePolicy } from "../matching/alignment.js";
import type { Alignment, Rejection } from "../matching/alignment.js";
import { operator } from "../matching/report.js";
import type { Decision } from "../matching/report.js";
import type { Reference } from "../matching/shortlist.js";

export interface DiagnosticInput {
  diagnosticId: string;
  original: ScreenInput;
  cellLimit: number;
  alternatives: number;
}

export interface Peak {
  queryFrame: number;
  referenceFrame: number;
  queryMs: number;
  referenceMs: number;
  cosine: number;
}

export interface DiagnosticReport {
  diagnosticId: string;
  requestId: string;
  referenceId: string;
  revision: number;
  operator: string;
  original: Decision;
  diagnosis: "qualified-off-path" | "qualified" | "evidence-rejected";
  rejection: Rejection | null;
  alignment: Alignment | null;
  comparisons: {
    exactEligiblePairs: number;
    aboveHitFloor: number;
    rowsWithHit: number;
    alignmentCells: number;
  };
  peaks: Peak[];
}

export function readDiagnostic(value: unknown): DiagnosticInput {
  const d = record(value, "diagnostic", ["diagnosticId", "original", "cellLimit", "alternatives"]);
  return {
    diagnosticId: identifier(d.diagnosticId, "diagnosticId"),
    original: readScreen(d.original),
    cellLimit: integer(d.cellLimit, "cellLimit", 1, limits.clipFrames ** 2),
    alternatives: integer(d.alternatives, "alternatives", 0, 20),
  };
}

function betterPeak(a: Peak, b: Peak): number {
  return b.cosine - a.cosine
    || a.queryFrame - b.queryFrame
    || a.referenceFrame - b.referenceFrame;
}

function findPeaks(query: Timeline, reference: Timeline, maxPeaks: number, hitFloor: number): {
  peaks: Peak[];
  compared: number;
  aboveFloor: number;
  rowsWithHit: number;
} {
  const peaks: Peak[] = [];
  let compared = 0;
  let aboveFloor = 0;
  let rowsWithHit = 0;
  for (let i = 0; i < query.length; i += 1) {
    if (!query.eligible[i]) continue;
    let best: Peak | undefined;
    for (let j = 0; j < reference.length; j += 1) {
      if (!reference.eligible[j]) continue;
      const cosine = similarityAt(query, reference, i, j);
      compared += 1;
      if (cosine < hitFloor) continue;
      aboveFloor += 1;
      if (!best || cosine > best.cosine) {
        best = {
          queryFrame: i,
          referenceFrame: j,
          queryMs: query.times[i],
          referenceMs: reference.times[j],
          cosine,
        };
      }
    }
    if (!best) continue;
    rowsWithHit += 1;
    if (maxPeaks === 0) continue;
    const position = peaks.findIndex((previous) => betterPeak(best, previous) < 0);
    if (position >= 0) {
      peaks.splice(position, 0, best);
      if (peaks.length > maxPeaks) peaks.pop();
    } else if (peaks.length < maxPeaks) {
      peaks.push(best);
    }
  }
  return { peaks, compared, aboveFloor, rowsWithHit };
}

export function diagnose(
  input: DiagnosticInput,
  revision: number,
  priorOperator: string,
  original: Decision,
  query: Timeline,
  reference: Reference,
  profile: OperatorProfile,
): DiagnosticReport {
  if (priorOperator !== operator) {
    throw new ServiceError(409, "operator-unavailable", "当前算子不能按原报告版本复算");
  }
  const cells = query.length * reference.timeline.length;
  if (cells > input.cellLimit) {
    throw new ServiceError(422, "diagnostic-limit", `复核至少需要 ${cells} 个精排单元格`, "cellLimit");
  }
  const alignment = align(query, reference.timeline, profile);
  const rejection = applyEvidencePolicy(alignment, profile, input.original.similarity);
  const raster = findPeaks(query, reference.timeline, input.alternatives, profile.hitFloor);
  const diagnosis = rejection
    ? "evidence-rejected"
    : original.outcome === "qualified" ? "qualified" : "qualified-off-path";
  return {
    diagnosticId: input.diagnosticId,
    requestId: input.original.requestId,
    referenceId: reference.referenceId,
    revision,
    operator,
    original,
    diagnosis,
    rejection,
    alignment,
    comparisons: {
      exactEligiblePairs: raster.compared,
      aboveHitFloor: raster.aboveFloor,
      rowsWithHit: raster.rowsWithHit,
      alignmentCells: cells,
    },
    peaks: raster.peaks,
  };
}
