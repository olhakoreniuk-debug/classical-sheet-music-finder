// Downloads and opens MusicXML files (.mxl = zip, or plain .musicxml/.xml) from
// allowed hosts only, then analyzes them (core/music/analyzeMusicXml.js).
// Only hosts whose files may be downloaded are allowed (no arbitrary URLs, so
// the server cannot be used to fetch internal addresses).

import { inflateRawSync } from 'node:zlib';
import { analyzeMusicXml } from '../../core/music/analyzeMusicXml.js';
import { createTtlCache } from '../imslp/imslpSearch.js';

export const ALLOWED_PREFIXES = ['https://raw.githubusercontent.com/OpenScore/Lieder/'];
const MAX_BYTES = 5 * 1024 * 1024;

/** Reads the files of a zip archive (stored or deflated) from its central directory. */
export function readZip(buffer) {
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('Not a zip archive');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('Corrupt zip directory');
    const method = buffer.readUInt16LE(offset + 10);
    const compressed = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const data = buffer.subarray(dataStart, dataStart + compressed);
    if (method === 0) files.set(name, data);
    else if (method === 8) files.set(name, inflateRawSync(data, { maxOutputLength: 50 * 1024 * 1024 }));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

/** The score document inside an .mxl (META-INF/container.xml names it). */
export function scoreFromMxl(buffer) {
  const files = readZip(buffer);
  const container = files.get('META-INF/container.xml')?.toString('utf8');
  const root = container && /full-path="([^"]+)"/.exec(container)?.[1];
  const name = root ?? [...files.keys()].find((n) => !n.startsWith('META-INF/') && /\.(xml|musicxml)$/i.test(n));
  if (!name || !files.has(name)) throw new Error('No score in the .mxl archive');
  return files.get(name).toString('utf8');
}

export function createMusicXmlAnalyzer(options = {}) {
  const fetchFn = options.fetchFn ?? fetch;
  const cache = createTtlCache(options.cacheTtlMs ?? 24 * 60 * 60_000, options.cacheSize ?? 200, options.now ?? Date.now);
  return {
    isAllowed: (url) => ALLOWED_PREFIXES.some((prefix) => String(url).startsWith(prefix)),
    /** @param {{ url: string, signal?: AbortSignal }} request */
    async analyze({ url, signal }) {
      if (!this.isAllowed(url)) throw new Error('This file host is not allowed for analysis.');
      const cached = cache.get(url);
      if (cached) return cached;
      const response = await fetchFn(url, { signal: signal ?? AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`File download returned HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > MAX_BYTES) throw new Error('File too large to analyze');
      const xml = /\.mxl$/i.test(new URL(url).pathname) ? scoreFromMxl(buffer) : buffer.toString('utf8');
      const result = { url, ...analyzeMusicXml(xml) };
      cache.set(url, result);
      return result;
    },
  };
}
