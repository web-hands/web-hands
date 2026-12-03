// Chrome native messaging framing: a 4-byte length in native byte order, then UTF-8 JSON.
// Little-endian is correct on every Mac (arm64 and x64).

export function frame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  return Buffer.concat([head, body]);
}

/** Returns a chunk handler that calls `onMessage` once per complete message. */
export function unframer(onMessage: (message: unknown) => void): (chunk: Buffer) => void {
  let buf: Buffer = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const length = buf.readUInt32LE(0);
      if (buf.length < 4 + length) return;
      const body = buf.subarray(4, 4 + length).toString();
      buf = buf.subarray(4 + length);
      onMessage(JSON.parse(body));
    }
  };
}
