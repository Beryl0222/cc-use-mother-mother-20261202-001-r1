export const stride = 8;

export function tailNorms(vector: Float64Array, stride: number): Float64Array {
  const groups = Math.ceil(vector.length / stride);
  const tail = new Float64Array(groups + 1);
  let squared = 0;
  for (let group = groups - 1; group >= 0; group -= 1) {
    const boundary = Math.min((group + 1) * stride, vector.length);
    for (let i = group * stride; i < boundary; i += 1) {
      squared += vector[i] * vector[i];
    }
    tail[group] = Math.sqrt(squared);
  }
  return tail;
}

