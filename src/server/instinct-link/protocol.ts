export const requestKinds = [
  'ASK',
  'TEXT',
  'READ',
  'EDIT',
  'RUN',
  'RESULT',
  'DENIED',
  'MORE',
] as const;
export type FrameKind = (typeof requestKinds)[number];

export interface Frame {
  id: string;
  kind: FrameKind;
  payload: string;
}

const frame = /^NOD#([a-f0-9]{8,32}) (ASK|TEXT|READ|EDIT|RUN|RESULT|DENIED|MORE)(?: ([\s\S]*))?$/;
export const maxFrameBytes = 3500;
export const maxMessageBytes = 1024 * 1024;

export function parseFrame(line: string): Frame | undefined {
  const match = frame.exec(line.replace(/[\r\n]+$/, ''));
  if (!match) return undefined;
  return { id: match[1]!, kind: match[2] as FrameKind, payload: match[3] ?? '' };
}

export function formatFrame(id: string, kind: FrameKind, payload: string) {
  const line = `NOD#${id} ${kind} ${payload}`;
  if (Buffer.byteLength(line) > maxFrameBytes)
    throw new Error(
      `A ${kind} frame is ${Buffer.byteLength(line)} bytes; the limit is ${maxFrameBytes}.`,
    );
  return line;
}

export function splitPayload(id: string, kind: FrameKind, payload: string) {
  const room = maxFrameBytes - Buffer.byteLength(`NOD#${id} ${kind === 'ASK' ? 'DENIED' : kind} `);
  const parts: string[] = [];
  let rest = payload;
  while (Buffer.byteLength(rest) > room) {
    let end = 0;
    let bytes = 0;
    let lastSolid = 0;
    for (const char of rest) {
      bytes += Buffer.byteLength(char);
      if (bytes > room) break;
      end += char.length;
      if (!/\s/.test(char)) lastSolid = end;
    }
    const cut = lastSolid > 0 ? lastSolid : end;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  parts.push(rest);
  return parts;
}

export function chunkFrames(id: string, kind: FrameKind, payload: string) {
  if (Buffer.byteLength(payload) > maxMessageBytes)
    throw new Error(`A ${kind} message is over ${maxMessageBytes} bytes.`);
  const parts = splitPayload(id, 'ASK', payload);
  const last = parts.length - 1;
  return parts.map((part, index) =>
    formatFrame(id, index === last ? kind : 'MORE', part).replace(/[ \t]+$/, (trail) =>
      index === last ? '' : trail,
    ),
  );
}
