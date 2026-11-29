import { inflateSync } from 'node:zlib';

export function pdfText(bytes: Buffer): string {
  const source = bytes.toString('latin1');
  const streams: string[] = [];
  const headers = /<<(?:(?!>>)[\s\S])*?\/Length\s+(\d+)\b(?:(?!>>)[\s\S])*?>>\s*stream\r?\n/g;
  let header: RegExpExecArray | null;
  while ((header = headers.exec(source))) {
    const start = header.index + header[0].length;
    const end = start + Number(header[1]);
    if (end > bytes.length || !/^\r?\nendstream\b/.test(source.slice(end))) throw new Error('Invalid PDF stream length');
    const raw = bytes.subarray(start, end);
    try { streams.push(inflateSync(raw).toString('latin1')); }
    catch { streams.push(raw.toString('latin1')); }
    headers.lastIndex = end;
  }
  const mapping = new Map<string, string>();
  for (const stream of streams.filter(value => value.includes('beginbfchar'))) {
    for (const match of stream.matchAll(/<([a-f0-9]{4})>\s*<([a-f0-9]{4})>/gi)) {
      mapping.set(match[1]!.toLowerCase(), String.fromCharCode(Number.parseInt(match[2]!, 16)));
    }
  }
  return streams.filter(stream => stream.includes('BT')).map(stream => [...stream.matchAll(/<([a-f0-9]+)>\s*Tj/gi)]
    .map(match => match[1]!.match(/.{4}/g)!.map(code => mapping.get(code.toLowerCase()) ?? '').join('')).join('\n')).join('\n');
}
