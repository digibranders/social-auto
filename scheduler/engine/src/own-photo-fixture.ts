/** Small whole JPEGs for tests: the parts are real, the picture data is not. */
export const segment = (marker: number, body: Buffer): Buffer => { const head = Buffer.alloc(4); head.writeUInt16BE(0xff00 | marker, 0); head.writeUInt16BE(body.length + 2, 2); return Buffer.concat([head, body]); };
export const jpeg = (width: number, height: number, extra: Buffer[] = [], tail = Buffer.alloc(0)): Buffer => {
  const size = Buffer.from([8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xe0, Buffer.from('JFIF\0')), ...extra, segment(0xc0, size), segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([1, 2, 0xff, 0x00, 3, 0xff, 0xd0, 4]), Buffer.from([0xff, 0xd9]), tail]);
};
export const photoJpeg = (width: number, height: number, exif?: string): Buffer => jpeg(width, height, exif === undefined ? [] : [segment(0xe1, Buffer.from(exif))]);
