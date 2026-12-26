/* A minimal ZIP writer (files stored, not compressed): enough to hand several documents over as one download. */

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function zipFiles(files: ReadonlyArray<{ name: string; data: Uint8Array }>): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  const record = (size: number, fill: (d: DataView) => void): Uint8Array => {
    const out = new Uint8Array(size);
    fill(new DataView(out.buffer));
    return out;
  };
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    // Flag 0x0800: the name is UTF-8. Time and date are fixed (1 January 1980).
    const common = (d: DataView, at: number): void => {
      d.setUint16(at, 20, true);
      d.setUint16(at + 2, 0x0800, true);
      d.setUint16(at + 4, 0, true);
      d.setUint16(at + 6, 0, true);
      d.setUint16(at + 8, 0x21, true);
      d.setUint32(at + 10, crc, true);
      d.setUint32(at + 14, f.data.length, true);
      d.setUint32(at + 18, f.data.length, true);
      d.setUint16(at + 22, name.length, true);
    };
    const local = record(30, (d) => {
      d.setUint32(0, 0x04034b50, true);
      common(d, 4);
    });
    const central = record(46, (d) => {
      d.setUint32(0, 0x02014b50, true);
      d.setUint16(4, 20, true);
      common(d, 6);
      d.setUint32(42, offset, true);
    });
    parts.push(local, name, f.data);
    directory.push(central, name);
    offset += local.length + name.length + f.data.length;
  }
  const size = directory.reduce((a, p) => a + p.length, 0);
  const end = record(22, (d) => {
    d.setUint32(0, 0x06054b50, true);
    d.setUint16(8, files.length, true);
    d.setUint16(10, files.length, true);
    d.setUint32(12, size, true);
    d.setUint32(16, offset, true);
  });
  const all = [...parts, ...directory, end];
  const out = new Uint8Array(all.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of all) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
