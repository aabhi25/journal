'use strict';

/**
 * A tiny ZIP writer for "Download all". Photos are already compressed (JPEG,
 * WebP...), so entries are stored as they are. Files are added one at a time and
 * written straight to the response, so only one photo is in memory at once.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** DOS date/time fields for a JS Date. */
function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

class ZipWriter {
  /** @param {import('stream').Writable} out */
  constructor(out) {
    this.out = out;
    this.offset = 0;
    this.entries = [];
    this.names = new Set();
  }

  write(buf) {
    this.offset += buf.length;
    return new Promise((resolve, reject) => {
      if (this.out.write(buf)) return resolve();
      const onDrain = () => { this.out.off('error', onError); resolve(); };
      const onError = (err) => { this.out.off('drain', onDrain); reject(err); };
      this.out.once('drain', onDrain);
      this.out.once('error', onError);
    });
  }

  /** A name that is unique within the archive ("photo.jpg", "photo (2).jpg"...). */
  uniqueName(raw) {
    const clean = String(raw || 'photo').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').slice(-120) || 'photo';
    const dot = clean.lastIndexOf('.');
    const base = dot > 0 ? clean.slice(0, dot) : clean;
    const ext = dot > 0 ? clean.slice(dot) : '';
    let name = clean;
    for (let n = 2; this.names.has(name.toLowerCase()); n++) name = `${base} (${n})${ext}`;
    this.names.add(name.toLowerCase());
    return name;
  }

  async add(rawName, data, date = new Date()) {
    const name = Buffer.from(this.uniqueName(rawName), 'utf8');
    const crc = crc32(data);
    const { time, date: day } = dosTime(date);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(0x0800, 6); // UTF-8 names
    header.writeUInt16LE(0, 8); // stored
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(day, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28);
    this.entries.push({ name, crc, size: data.length, time, day, offset: this.offset });
    await this.write(header);
    await this.write(name);
    await this.write(data);
  }

  async finish() {
    const start = this.offset;
    for (const e of this.entries) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0);
      h.writeUInt16LE(20, 4);
      h.writeUInt16LE(20, 6);
      h.writeUInt16LE(0x0800, 8);
      h.writeUInt16LE(0, 10);
      h.writeUInt16LE(e.time, 12);
      h.writeUInt16LE(e.day, 14);
      h.writeUInt32LE(e.crc, 16);
      h.writeUInt32LE(e.size, 20);
      h.writeUInt32LE(e.size, 24);
      h.writeUInt16LE(e.name.length, 28);
      h.writeUInt32LE(e.offset, 42);
      await this.write(h);
      await this.write(e.name);
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.entries.length, 8);
    end.writeUInt16LE(this.entries.length, 10);
    end.writeUInt32LE(this.offset - start, 12);
    end.writeUInt32LE(start, 16);
    await this.write(end);
    this.out.end();
  }
}

module.exports = { ZipWriter, crc32 };
