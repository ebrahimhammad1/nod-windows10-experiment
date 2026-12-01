export interface TransportHealth {
  state: 'connected' | 'unreachable';
  detail: string;
  at: number;
}

export interface InstinctTransport {
  send(line: string): Promise<void>;
  onLine(listener: (line: string) => void): () => void;
  close(): Promise<void>;
  /** Present when the transport knows whether its process is alive. */
  state?(): TransportHealth;
}

export interface ApprovalRequest {
  kind: 'edit' | 'run';
  summary: string;
}

export type Approver = (request: ApprovalRequest, signal: AbortSignal) => Promise<boolean>;
