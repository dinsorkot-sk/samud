import { ValidationError } from '@samud/engine';

export const MAX_IMAGE_BYTES = 2_500_000;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'sRGB', 'pHYs']);

const unreadable = () => new ValidationError('อ่านรูปนี้ไม่ได้ กรุณาถ่ายใหม่ / This picture cannot be read, take it again');

/** JPEG without its application and comment segments: those carry the camera's own coordinates, time and serial number. */
function cleanJpeg(data: Buffer): Buffer {
  const parts: Buffer[] = [data.subarray(0, 2)];
  let at = 2;
  let sawScan = false;
  while (at + 1 < data.length) {
    if (data[at] !== 0xff) throw unreadable();
    let mark = at + 1;
    while (mark < data.length && data[mark] === 0xff) mark += 1;
    const type = data[mark];
    if (type === undefined || type === 0) throw unreadable();
    if (type === 0xd9) {
      if (!sawScan) throw unreadable();
      parts.push(Buffer.from([0xff, 0xd9]));
      return Buffer.concat(parts); // anything after the end of the picture is dropped
    }
    if (type === 0x01 || (type >= 0xd0 && type <= 0xd8)) throw unreadable();
    if (mark + 3 > data.length) throw unreadable();
    const length = data.readUInt16BE(mark + 1);
    const end = mark + 1 + length;
    if (length < 2 || end > data.length) throw unreadable();
    const dropped = (type >= 0xe1 && type <= 0xef) || type === 0xfe;
    if (!dropped) parts.push(Buffer.from([0xff, type]), data.subarray(mark + 1, end));
    at = end;
    if (type === 0xda) {
      sawScan = true;
      const start = at;
      // picture data: 0xff is followed by 0 or a restart marker, anything else starts the next segment
      while (at + 1 < data.length && !(data[at] === 0xff && data[at + 1] !== 0 && !(data[at + 1]! >= 0xd0 && data[at + 1]! <= 0xd7) && data[at + 1] !== 0xff)) at += 1;
      parts.push(data.subarray(start, at));
    }
  }
  throw unreadable();
}

function cleanPng(data: Buffer): Buffer {
  const parts: Buffer[] = [PNG];
  let at = PNG.length;
  while (at + 12 <= data.length) {
    const end = at + 12 + data.readUInt32BE(at);
    if (end > data.length) throw unreadable();
    const type = data.toString('latin1', at + 4, at + 8);
    if (at === PNG.length && type !== 'IHDR') throw unreadable();
    if (PNG_KEEP.has(type)) parts.push(data.subarray(at, end));
    if (type === 'IEND') return Buffer.concat(parts);
    at = end;
  }
  throw unreadable();
}

/** A picture sent by a driver: JPEG or PNG only (by content, not by name), stripped of hidden data. */
export function cleanImage(base64: string): { data: Buffer; mimetype: 'image/jpeg' | 'image/png'; extension: 'jpg' | 'png' } {
  const data = Buffer.from(base64.replace(/^data:image\/(?:jpeg|png);base64,/, ''), 'base64');
  if (data.length > MAX_IMAGE_BYTES) throw new ValidationError('รูปใหญ่เกินไป / The picture is too large');
  if (data.length > 4 && data[0] === 0xff && data[1] === 0xd8) return { data: cleanJpeg(data), mimetype: 'image/jpeg', extension: 'jpg' };
  if (data.length > 8 && data.subarray(0, 8).equals(PNG)) return { data: cleanPng(data), mimetype: 'image/png', extension: 'png' };
  throw new ValidationError('ใช้ได้เฉพาะรูป JPG หรือ PNG / Only JPG or PNG pictures can be used');
}
