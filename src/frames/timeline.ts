import { stride, tailNorms } from "./projection.js";
import { invalid } from "./contracts.js";
import type { OperatorProfile, RawClip } from "./contracts.js";

export interface TrialBlock {
  readonly first: number;
  readonly end: number;
  readonly eligible: number;
  readonly vector: Float64Array;
  readonly tail: Float64Array;
}

export interface Timeline {
  readonly dimensions: number;
  readonly times: Uint32Array;
  readonly quality: Float64Array;
  readonly eligible: Uint8Array;
  readonly matrix: Float32Array;
  readonly blocks: readonly TrialBlock[];
  readonly length: number;
  readonly usable: number;
}

interface FrameRows {
  dimensions: number;
  times: Uint32Array;
  quality: Float64Array;
  eligible: Uint8Array;
  matrix: Float32Array;
  length: number;
  usable: number;
}

export function clampCosine(value: number): number {
  return Math.max(-1, Math.min(1, value));
}

export function dot(
  left: ArrayLike<number>,
  right: ArrayLike<number>,
  leftStart: number,
  rightStart: number,
  dimensions: number,
): number {
  let result = 0;
  for (let component = 0; component < dimensions; component += 1) {
    result += left[leftStart + component] * right[rightStart + component];
  }
  return clampCosine(result);
}

function writeUnitRow(
  vector: number[],
  target: Float32Array,
  offset: number,
  dimensions: number,
  field: string,
): void {
  if (vector.length !== dimensions) {
    invalid(field, `嵌入维度应为 ${dimensions}`);
  }
  let peak = 0;
  for (const value of vector) {
    peak = Math.max(peak, Math.abs(value));
  }
  if (peak === 0) {
    invalid(field, "零向量不能计算余弦相似度，缺失帧请使用 null");
  }
  let magnitude = 0;
  for (const value of vector) {
    const scaled = value / peak;
    magnitude += scaled * scaled;
  }
  const norm = Math.sqrt(magnitude);
  for (let component = 0; component < dimensions; component += 1) {
    target[offset + component] = (vector[component] / peak) / norm;
  }
}

function writeFrames(clip: RawClip, profile: OperatorProfile, field: string): FrameRows {
  const length = clip.frames.length;
  const dimensions = profile.dimensions;
  const times = new Uint32Array(length);
  const quality = new Float64Array(length);
  const eligible = new Uint8Array(length);
  const matrix = new Float32Array(length * dimensions);
  let usable = 0;
  for (let index = 0; index < length; index += 1) {
    const frame = clip.frames[index];
    const position = `${field}.frames[${index}]`;
    if (index > 0) {
      const interval = frame.timeMs - times[index - 1];
      if (interval < profile.sampleMinMs || interval > profile.sampleMaxMs) {
        invalid(position + ".timeMs", "时间必须递增且相邻采样间隔符合资料版本");
      }
    }
    times[index] = frame.timeMs;
    quality[index] = frame.quality;
    if (frame.vector === null) {
      continue;
    }
    writeUnitRow(frame.vector, matrix, index * dimensions, dimensions, position + ".vector");
    if (frame.quality > 0 && frame.quality >= profile.minQuality) {
      eligible[index] = 1;
      usable += 1;
    }
  }
  return { dimensions, times, quality, eligible, matrix, length, usable };
}

function summarizeBlock(
  rows: FrameRows,
  first: number,
  end: number,
  minimum: number,
): TrialBlock | undefined {
  const vector = new Float64Array(rows.dimensions);
  let eligible = 0;
  for (let row = first; row < end; row += 1) {
    if (!rows.eligible[row]) continue;
    eligible += 1;
    for (let c = 0; c < rows.dimensions; c += 1) {
      vector[c] += rows.matrix[row * rows.dimensions + c] * rows.quality[row];
    }
  }
  if (eligible < minimum) return undefined;
  let squared = 0;
  for (const component of vector) {
    squared += component * component;
  }
  if (squared <= 1e-24) {
    return undefined;
  }
  const norm = Math.sqrt(squared);
  for (let c = 0; c < rows.dimensions; c += 1) {
    vector[c] /= norm;
  }
  return { first, end, eligible, vector, tail: tailNorms(vector, stride) };
}

function makeBlocks(rows: FrameRows, profile: OperatorProfile): TrialBlock[] {
  const blocks: TrialBlock[] = [];
  const step = Math.max(1, Math.floor(profile.blockFrames / 2));
  const lastStart = Math.max(0, rows.length - profile.blockFrames);
  let start = 0;
  for (;;) {
    const end = Math.min(rows.length, start + profile.blockFrames);
    const block = summarizeBlock(rows, start, end, profile.minBlockFrames);
    if (block) {
      blocks.push(block);
    }
    if (start === lastStart) {
      break;
    }
    start = Math.min(lastStart, start + step);
  }
  return blocks;
}

export function prepareTimeline(clip: RawClip, profile: OperatorProfile, field: string): Timeline {
  if (clip.model !== profile.model) {
    invalid(field + ".model", "嵌入模型必须与资料版本相同");
  }
  const rows = writeFrames(clip, profile, field);
  return {
    ...rows,
    blocks: makeBlocks(rows, profile),
  };
}

export function similarityAt(left: Timeline, right: Timeline, i: number, j: number): number {
  return dot(left.matrix, right.matrix, i * left.dimensions, j * right.dimensions, left.dimensions);
}
