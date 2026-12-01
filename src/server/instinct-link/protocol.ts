export const requestKinds = ['ASK', 'TEXT', 'READ', 'EDIT', 'RUN', 'RESULT', 'DENIED'] as const;
export type FrameKind = (typeof requestKinds)[number];

export interface Frame {
  id: string;
  kind: FrameKind;
  payload: string;
}

const frame = /^NOD#([a-f0-9]{8,32}) (ASK|TEXT|READ|EDIT|RUN|RESULT|DENIED)(?: ([\s\S]*))?$/;
export const maxFrameBytes = 3500;

export function parseFrame(line: string): Frame | undefined {
  const match = frame.exec(line.trim());
  if (!match) return undefined;
  return { id: match[1]!, kind: match[2] as FrameKind, payload: match[3] ?? '' };
}

export function formatFrame(id: string, kind: FrameKind, payload: string) {
  const line = `NOD#${id} ${kind} ${payload}`.trimEnd();
  if (Buffer.byteLength(line) > maxFrameBytes)
    throw new Error(
      `A ${kind} frame is ${Buffer.byteLength(line)} bytes; the limit is ${maxFrameBytes}.`,
    );
  return line;
}
