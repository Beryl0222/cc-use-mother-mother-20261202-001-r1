export class ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}

export const limits = {
  items: 120,
  catalogFrames: 12_288,
  clipFrames: 384,
  dimensions: 128,
  segments: 12,
  releaseBytes: 16 * 1024 * 1024,
  screenBytes: 1024 * 1024,
  diagnosticBytes: 1024 * 1024 + 16 * 1024,
  trialBytes: 20 * 1024 * 1024,
  probes: 12,
  seedComparisons: 1_000_000,
  alignmentCells: 2_000_000,
  results: 25,
} as const;

export interface OperatorProfile {
  model: string;
  dimensions: number;
  minQuality: number;
  sampleMinMs: number;
  sampleMaxMs: number;
  blockFrames: number;
  minBlockFrames: number;
  seedFloor: number;
  hitFloor: number;
  gapOpen: number;
  gapExtend: number;
  minHits: number;
  minCoverage: number;
  minSpanMs: number;
}

export interface RawFrame {
  timeMs: number;
  quality: number;
  vector: number[] | null;
}

export interface RawClip {
  model: string;
  frames: RawFrame[];
}

export interface ReferenceInput {
  referenceId: string;
  segment: string;
  clip: RawClip;
}

export interface ReleaseInput {
  expectedRevision: number;
  releaseId: string;
  trialId: string;
  profile: OperatorProfile;
  references: ReferenceInput[];
}

export interface ScreenBudget {
  seedComparisons: number;
  alignmentCells: number;
  refinements: number;
}

export interface ScreenInput {
  requestId: string;
  revision: number | null;
  segments: string[] | null;
  budget: ScreenBudget;
  top: number;
  similarity: number;
  query: RawClip;
}

export function invalid(field: string, message: string): never {
  throw new ServiceError(422, "invalid-field", message, field);
}

type Fields = Record<string, unknown>;

export function record(value: unknown, field: string, keys: readonly string[]): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid(field, "需要 JSON 对象");
  }
  const obj = value as Fields;
  for (const key of Object.keys(obj)) {
    if (!keys.includes(key)) {
      invalid(field + "." + key, "未知字段");
    }
  }
  return obj;
}

export function array(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
): unknown[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) {
    invalid(field, `需要 ${minimum} 到 ${maximum} 个元素`);
  }
  return value;
}

function number(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)
    || value < minimum || value > maximum) {
    invalid(field, `需要 ${minimum} 到 ${maximum} 之间的有限数值`);
  }
  return value === 0 ? 0 : value;
}

export function integer(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
): number {
  const n = number(value, field, minimum, maximum);
  if (!Number.isSafeInteger(n)) {
    invalid(field, "需要整数");
  }
  return n;
}

export function identifier(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value)) {
    invalid(field, "需要 1 到 64 位字母、数字、点、下划线或连字符，且以字母或数字开头");
  }
  return value;
}

export function compareId(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function readProfile(value: unknown): OperatorProfile {
  const field = "profile";
  const p = record(value, field, [
    "model", "dimensions", "minQuality", "sampleMinMs", "sampleMaxMs",
    "blockFrames", "minBlockFrames", "seedFloor", "hitFloor",
    "gapOpen", "gapExtend", "minHits", "minCoverage", "minSpanMs",
  ]);
  const sampleMinMs = integer(p.sampleMinMs, "profile.sampleMinMs", 1, 60_000);
  const blockFrames = integer(p.blockFrames, "profile.blockFrames", 2, 32);
  const gapOpen = number(p.gapOpen, "profile.gapOpen", 0.01, 2);
  return {
    model: identifier(p.model, "profile.model"),
    dimensions: integer(p.dimensions, "profile.dimensions", 2, limits.dimensions),
    minQuality: number(p.minQuality, "profile.minQuality", 0, 1),
    sampleMinMs,
    sampleMaxMs: integer(p.sampleMaxMs, "profile.sampleMaxMs", sampleMinMs, 60_000),
    blockFrames,
    minBlockFrames: integer(p.minBlockFrames, "profile.minBlockFrames", 1, blockFrames),
    seedFloor: number(p.seedFloor, "profile.seedFloor", -1, 1),
    hitFloor: number(p.hitFloor, "profile.hitFloor", 0.05, 0.99),
    gapOpen,
    gapExtend: number(p.gapExtend, "profile.gapExtend", 0.005, gapOpen),
    minHits: integer(p.minHits, "profile.minHits", 2, limits.clipFrames),
    minCoverage: number(p.minCoverage, "profile.minCoverage", 0, 1),
    minSpanMs: integer(p.minSpanMs, "profile.minSpanMs", 0, 86_400_000),
  };
}

function readFrame(value: unknown, field: string): RawFrame {
  const f = record(value, field, ["timeMs", "quality", "vector"]);
  const quality = number(f.quality, field + ".quality", 0, 1);
  if (f.vector === null && quality !== 0) {
    invalid(field + ".quality", "缺失嵌入的质量必须为零");
  }
  const vector = f.vector === null ? null
    : array(f.vector, field + ".vector", 2, limits.dimensions)
      .map((x, i) => number(x, `${field}.vector[${i}]`, -1e30, 1e30));
  return {
    timeMs: integer(f.timeMs, field + ".timeMs", 0, 86_400_000),
    quality,
    vector,
  };
}

export function readClip(value: unknown, field: string): RawClip {
  const clip = record(value, field, ["model", "frames"]);
  return {
    model: identifier(clip.model, field + ".model"),
    frames: array(clip.frames, field + ".frames", 2, limits.clipFrames)
      .map((frame, index) => readFrame(frame, `${field}.frames[${index}]`)),
  };
}

export function readRelease(value: unknown): ReleaseInput {
  const r = record(value, "release", ["expectedRevision", "releaseId", "trialId", "profile", "references"]);
  const profile = readProfile(r.profile);
  const seen = new Set<string>();
  const segments = new Set<string>();
  let total = 0;
  const references = array(r.references, "references", 1, limits.items).map((reference, index) => {
    const field = `references[${index}]`;
    const item = record(reference, field, ["referenceId", "segment", "clip"]);
    const referenceId = identifier(item.referenceId, field + ".referenceId");
    if (seen.has(referenceId)) {
      invalid(field + ".referenceId", "资料集内参考片标识重复");
    }
    seen.add(referenceId);
    const segment = identifier(item.segment, field + ".segment");
    segments.add(segment);
    if (segments.size > limits.segments) {
      invalid(field + ".segment", "资料集分区过多");
    }
    const clip = readClip(item.clip, field + ".clip");
    total += clip.frames.length;
    if (total > limits.catalogFrames) {
      invalid(field + ".clip.frames", "资料集总帧数超过限制");
    }
    return { referenceId, segment, clip };
  });
  return {
    expectedRevision: integer(r.expectedRevision, "expectedRevision", 0, Number.MAX_SAFE_INTEGER),
    releaseId: identifier(r.releaseId, "releaseId"),
    trialId: identifier(r.trialId, "trialId"),
    profile,
    references: references.sort((a, b) => compareId(a.referenceId, b.referenceId)),
  };
}

export function readBudget(value: unknown): ScreenBudget {
  const b = record(value, "budget", ["seedComparisons", "alignmentCells", "refinements"]);
  return {
    seedComparisons: integer(b.seedComparisons, "budget.seedComparisons", 0, limits.seedComparisons),
    alignmentCells: integer(b.alignmentCells, "budget.alignmentCells", 0, limits.alignmentCells),
    refinements: integer(b.refinements, "budget.refinements", 0, limits.items),
  };
}

function readSegments(value: unknown): string[] | null {
  if (value === null) return null;
  const segments = array(value, "segments", 1, limits.segments)
    .map((item, index) => identifier(item, `segments[${index}]`));
  if (new Set(segments).size !== segments.length) {
    invalid("segments", "分区不可重复");
  }
  return segments.sort(compareId);
}

export function readScreen(value: unknown): ScreenInput {
  const s = record(value, "screen", [
    "requestId", "revision", "segments", "budget", "top", "similarity", "query",
  ]);
  return {
    requestId: identifier(s.requestId, "requestId"),
    revision: s.revision === null ? null
      : integer(s.revision, "revision", 1, Number.MAX_SAFE_INTEGER),
    segments: readSegments(s.segments),
    budget: readBudget(s.budget),
    top: integer(s.top, "top", 1, limits.results),
    similarity: number(s.similarity, "similarity", 0, 1),
    query: readClip(s.query, "query"),
  };
}
