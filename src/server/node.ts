/** The agent's server under Node (the KahrabaLab desktop app): node:http and ws. */
import { createServer, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { normalizeOrigin } from '../config.js';
import { MAX_PAYLOAD, type AgentServer, type ServerOptions } from './types.js';

/**
 * Bytes queued on one page's socket before sends report backpressure, as Bun's do past its
 * limit; below half of it again, the page drains.
 */
const BACKPRESSURE_BYTES = 1024 * 1024;

export async function startNodeServer(options: ServerOptions): Promise<AgentServer> {
  const { hooks } = options;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
  const http = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end(hooks.banner());
  });

  http.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (request.headers.upgrade?.toLowerCase() !== 'websocket') return refuse(socket, 426, 'Expected a WebSocket.');
    // Browsers always send Origin with a WebSocket and pages cannot forge it: it is what
    // pairing approves.
    const origin = normalizeOrigin(request.headers.origin ?? '');
    if (!origin) return refuse(socket, 403, 'Only web pages can connect (no Origin header).');
    sockets.handleUpgrade(request, socket, head, (ws) => page(ws, origin));
  });

  function page(ws: WebSocket, origin: string): void {
    let queued = 0;
    let backedUp = false;
    let open = true;
    const handler = hooks.open({
      origin,
      send(data) {
        if (ws.readyState !== ws.OPEN) return true;
        const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
        queued += size;
        ws.send(data, { binary: typeof data !== 'string' }, () => {
          queued -= size;
          if (backedUp && open && queued <= BACKPRESSURE_BYTES / 2) {
            backedUp = false;
            handler.drain();
          }
        });
        if (queued > BACKPRESSURE_BYTES) backedUp = true;
        return !backedUp;
      },
      close: (code, reason) => ws.close(code, reason),
    });
    ws.on('message', (data: RawData, binary: boolean) => handler.message(binary ? toBuffer(data) : toBuffer(data).toString('utf8')));
    ws.on('close', () => {
      if (!open) return;
      open = false;
      handler.close();
    });
    // A socket error ends in 'close' as well; without a listener it would throw.
    ws.on('error', () => {});
  }

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.port, options.hostname, () => {
      http.off('error', reject);
      resolve();
    });
  });

  return {
    get port() {
      const address = http.address();
      return typeof address === 'object' && address ? address.port : 0;
    },
    async stop() {
      for (const ws of sockets.clients) ws.terminate();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      sockets.close();
    },
  };
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** Answers an upgrade with an HTTP error and hangs up. */
function refuse(socket: Duplex, status: number, message: string): void {
  const reason = status === 403 ? 'Forbidden' : 'Upgrade Required';
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\nConnection: close\r\n\r\n${message}`,
  );
}
