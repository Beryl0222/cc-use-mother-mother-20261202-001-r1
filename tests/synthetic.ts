import type { Probe, TrialInput } from "../src/calibration/probes.js";
import type { OperatorProfile, RawClip, ReleaseInput, ScreenInput } from "../src/frames/contracts.js";

export const profile: OperatorProfile = {
  model: "clip-mono",
  dimensions: 4,
  minQuality: 0.4,
  sampleMinMs: 40,
  sampleMaxMs: 250,
  blockFrames: 2,
  minBlockFrames: 2,
  seedFloor: 0.55,
  hitFloor: 0.8,
  gapOpen: 0.25,
  gapExtend: 0.1,
  minHits: 3,
  minCoverage: 0.5,
  minSpanMs: 100,
};

export function axis(code: number, dimensions = 4): number[] {
  const vector = Array<number>(dimensions).fill(0);
  vector[Math.abs(code) - 1] = Math.sign(code);
  return vector;
}

export function clip(codes: (number | null)[], start = 0, step = 100, model = profile.model): RawClip {
  return {
    model,
    frames: codes.map((code, index) => ({
      timeMs: start + index * step,
      quality: code === null ? 0 : 1,
      vector: code === null ? null : axis(code),
    })),
  };
}

export function draft(revision = 0, offset = 1000): ReleaseInput {
  return {
    expectedRevision: revision,
    releaseId: "release-" + (revision + 1),
    trialId: "trial-" + (revision + 1),
    profile: { ...profile },
    references: [
      { referenceId: "match", segment: "animation", clip: clip([1, 2, 3, 4], offset) },
      { referenceId: "negative", segment: "animation", clip: clip([-1, -2, -3, -4], 800) },
    ],
  };
}

export function probe(offset = 1000): Probe {
  return {
    probeId: "excerpt-with-insert",
    segment: "animation",
    budget: { seedComparisons: 200, alignmentCells: 1000, refinements: 10 },
    query: clip([1, 2, null, 3, 4]),
    expectations: [
      {
        kind: "candidate",
        referenceId: "match",
        minHits: 4,
        queryStartMs: [0, 0],
        queryEndMs: [400, 400],
        referenceStartMs: [offset, offset],
        referenceEndMs: [offset + 300, offset + 300],
      },
      { kind: "excluded", referenceId: "negative" },
    ],
  };
}

export function suite(revision = 0, offset = 1000): TrialInput {
  return { release: draft(revision, offset), probes: [probe(offset)] };
}

export function request(id = "screen-1"): ScreenInput {
  return {
    requestId: id,
    segments: null,
    revision: null,
    budget: { seedComparisons: 200, alignmentCells: 200, refinements: 8 },
    top: 8,
    similarity: 0.85,
    query: clip([1, 2, null, 3, 4]),
  };
}
