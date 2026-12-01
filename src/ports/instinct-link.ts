export interface InstinctTransport {
  send(line: string): Promise<void>;
  onLine(listener: (line: string) => void): () => void;
  close(): Promise<void>;
}

export interface ApprovalRequest {
  kind: 'edit' | 'run';
  summary: string;
}

export type Approver = (request: ApprovalRequest, signal: AbortSignal) => Promise<boolean>;
