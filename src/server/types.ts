/**
 * The agent's server, whatever runs it: Bun (the tray app and the command line) or Node
 * (the KahrabaLab desktop app, in Electron). Both serve plain HTTP and WebSockets on 127.0.0.1;
 * only the agent's own window needs Bun's extras (see AgentExtension).
 */

/** One page's WebSocket, as the agent's sessions use it. */
export interface PageSocket {
  /** The page's origin, normalized: what pairing approves. */
  readonly origin: string;
  /** Sends text or bytes; false when the socket backed up, and `drain` follows. */
  send(data: string | Uint8Array): boolean;
  close(code: number, reason: string): void;
}

/** What the agent does with one page's WebSocket once it is open. */
export interface PageHandler {
  message(message: string | Buffer): void;
  /** A backed-up socket can take more. */
  drain(): void;
  close(): void;
}

export interface ServerHooks {
  /** The reply to a plain HTTP request: the agent's name and version. */
  banner(): string;
  open(socket: PageSocket): PageHandler;
}

export interface ServerOptions {
  readonly hostname: string;
  /** 0 picks a free one. */
  readonly port: number;
  readonly hooks: ServerHooks;
}

export interface AgentServer {
  readonly port: number;
  stop(): Promise<void>;
}

/** The largest message a page may send (a sketch's file, a burst of serial bytes). */
export const MAX_PAYLOAD = 16 * 1024 * 1024;

/** Running under Bun (else Node, or Electron's Node). */
export const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
