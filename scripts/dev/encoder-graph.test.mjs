import { expect, it } from 'vitest';
import { encoderGraph } from './encoder-graph.mjs';

it('points a large initializer at its exact verified upstream bytes and preserves a small tensor', () => {
  const weights = Buffer.alloc(4096, 0xa5);
  const small = Buffer.from([0x2a, 0x03, 0x4a, 0x01, 0xab]);
  // Model.graph (7), Graph.initializer (5), Tensor.raw_data (9), Tensor.data_location (14).
  const source = Buffer.concat([
    Buffer.from([0x3a, 0x8d, 0x20, 0x2a, 0x85, 0x20, 0x4a, 0x80, 0x20]),
    weights,
    Buffer.from([0x70, 0x00]),
    small,
  ]);
  const result = encoderGraph(source);
  expect(source.indexOf(weights)).toBe(9);
  /** @param {string} key @param {string} value */
  const entry = (key, value) => {
    const k = Buffer.from(key),
      v = Buffer.from(value);
    return Buffer.concat([
      Buffer.from([0x6a, k.length + v.length + 4, 0x0a, k.length]),
      k,
      Buffer.from([0x12, v.length]),
      v,
    ]);
  };
  const external = Buffer.concat([
    entry('location', 'encoder.int8.onnx'),
    entry('offset', '9'),
    entry('length', '4096'),
    Buffer.from([0x70, 0x01]),
  ]);
  expect(result).toEqual(
    Buffer.concat([
      Buffer.from([0x3a, 2 + external.length + small.length, 0x2a, external.length]),
      external,
      small,
    ]),
  );
});

it('rejects a truncated graph before generating a descriptor', () => {
  expect(() => encoderGraph(Buffer.from([0x3a, 0x08, 0x2a]))).toThrow();
});
