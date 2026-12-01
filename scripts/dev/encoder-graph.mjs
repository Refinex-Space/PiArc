// ONNX external_data lets ORT load tensor weights straight from the pinned upstream file.
// Offsets in this derived graph refer to the original ModelProto, including its field headers.
// Only ModelProto.graph -> GraphProto.initializer -> TensorProto.raw_data is rewritten.

/** @param {Buffer} source @param {number} start @param {number} end */
function readVarint(source, start, end) {
  let value = 0;
  for (let at = start; at < end && at < start + 10; at++) {
    const byte = source.readUInt8(at);
    value += (byte % 128) * 128 ** (at - start);
    if (byte < 128) return { value, next: at + 1 };
  }
  throw new Error('Invalid ONNX protobuf varint');
}

/** @param {Buffer} source @param {number} start @param {number} end */
function* fields(source, start, end) {
  let at = start;
  while (at < end) {
    const header = at;
    const key = readVarint(source, at, end);
    const wire = key.value % 8;
    const number = Math.floor(key.value / 8);
    let data = key.next;
    if (wire === 2) {
      const size = readVarint(source, data, end);
      data = size.next;
      at = data + size.value;
    } else if (wire === 0) at = readVarint(source, data, end).next;
    else if (wire === 1 || wire === 5) at = data + (wire === 1 ? 8 : 4);
    else throw new Error('Unsupported wire type in ONNX encoder');
    if (number < 1 || !Number.isSafeInteger(at) || at > end)
      throw new Error('Truncated ONNX field');
    yield { number, wire, data, end: at, bytes: source.subarray(header, at) };
  }
}

/** @param {number} value */
function encodeVarint(value) {
  const bytes = [];
  while (value >= 128) {
    bytes.push(128 + (value % 128));
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return Buffer.from(bytes);
}

/** @param {number} number @param {Buffer} value */
function delimited(number, value) {
  return Buffer.concat([encodeVarint(number * 8 + 2), encodeVarint(value.length), value]);
}

/** @param {string} key @param {string} value */
function externalEntry(key, value) {
  return delimited(
    13,
    Buffer.concat([delimited(1, Buffer.from(key)), delimited(2, Buffer.from(value))]),
  );
}

/** @param {Buffer} source @param {number} start @param {number} end */
function tensor(source, start, end) {
  const parts = [...fields(source, start, end)];
  const raw = parts.find((p) => p.number === 9 && p.wire === 2);
  if (raw === undefined || raw.end - raw.data < 4096) return source.subarray(start, end);
  if (parts.some((p) => p.number === 13)) throw new Error('Expected a self-contained ONNX encoder');
  return Buffer.concat(
    parts
      .filter((p) => p.number !== 14)
      .flatMap((p) =>
        p === raw
          ? [
              externalEntry('location', 'encoder.int8.onnx'),
              externalEntry('offset', String(raw.data)),
              externalEntry('length', String(raw.end - raw.data)),
              Buffer.from([0x70, 0x01]), // TensorProto.data_location = EXTERNAL
            ]
          : [p.bytes],
      ),
  );
}

/** Builds the small model descriptor. The original encoder is also shipped and hash-verified.
 * @param {Buffer} source */
export function encoderGraph(source) {
  const output = [];
  for (const field of fields(source, 0, source.length)) {
    if (field.number !== 7 || field.wire !== 2) {
      output.push(field.bytes);
      continue;
    }
    const graph = [];
    for (const item of fields(source, field.data, field.end)) {
      graph.push(
        item.number === 5 && item.wire === 2
          ? delimited(5, tensor(source, item.data, item.end))
          : item.bytes,
      );
    }
    output.push(delimited(7, Buffer.concat(graph)));
  }
  return Buffer.concat(output);
}
