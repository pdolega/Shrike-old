export type Eol = "\n" | "\r\n" | "\r";
export interface FileFormat {
  bom: boolean;
  eol: Eol;
  mixed: boolean;
}

export const DEFAULT_FORMAT: FileFormat = { bom: false, eol: "\n", mixed: false };

export const BOM = "\uFEFF";
const BREAK = /\r\n|\r|\n/g;

export function decode(raw: string): { text: string; format: FileFormat } {
  const bom = raw.startsWith(BOM);
  const body = bom ? raw.slice(1) : raw;
  if (!body.includes("\r")) return { text: body, format: { bom, eol: "\n", mixed: false } };

  const counts = new Map<Eol, number>([["\n", 0], ["\r\n", 0], ["\r", 0]]);
  for (const m of body.matchAll(BREAK)) counts.set(m[0] as Eol, counts.get(m[0] as Eol)! + 1);
  let eol: Eol = "\n";
  for (const [kind, n] of counts) if (n > counts.get(eol)!) eol = kind; // ties keep earlier: LF > CRLF > CR
  const mixed = [...counts.values()].filter((n) => n > 0).length > 1;
  return { text: body.replace(BREAK, "\n"), format: { bom, eol, mixed } };
}

export function encode(text: string, format: FileFormat): string {
  const body = format.eol === "\n" ? text : text.replace(/\n/g, format.eol);
  return (format.bom ? BOM : "") + body;
}
