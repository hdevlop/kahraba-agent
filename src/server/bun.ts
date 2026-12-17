/** The agent's server under Bun: Bun.serve, with the tray app's window on the same port. */
import type { Server, ServerWebSocket } from 'bun';
import { normalizeOrigin } from '../config.js';
import { MAX_PAYLOAD, type AgentServer, type PageHandler, type ServerOptions } from './types.js';

/**
 * More on the agent's server: the desktop app's window and its control socket. fetch() sees
 * each request first (undefined passes it on); `upgrade` turns it into a WebSocket whose
 * events go to open/message/close.
 */
export interface AgentExtension {
  readonly routes?: Record<string, unknown>;
  fetch?(request: Request, upgrade: (data: unknown) => boolean): Response | undefined | Promise<Response | undefined>;
  open?(ws: ServerWebSocket<ExtensionData>): void;
  message?(ws: ServerWebSocket<ExtensionData>, message: string | Buffer): void;
  close?(ws: ServerWebSocket<ExtensionData>): void;
}

export interface ExtensionData {
  readonly extension: true;
  readonly data: unknown;
}

interface PageData {
  readonly extension?: false;
  readonly origin: string;
  handler?: PageHandler;
}

type SocketData = PageData | ExtensionData;

export function startBunServer(options: ServerOptions & { readonly extension?: AgentExtension | undefined }): AgentServer {
  const { hooks, extension } = options;
  const server: Server<SocketData> = Bun.serve<SocketData>({
    hostname: options.hostname,
    port: options.port,
    // No live reloading or error overlays in the window's page.
    development: false,
    ...(extension?.routes ? { routes: extension.routes as never } : {}),
    fetch: async (request, server) => {
      if (extension?.fetch) {
        let upgraded = false;
        const answer = await extension.fetch(request, (data) => (upgraded = server.upgrade(request, { data: { extension: true, data } })));
        if (upgraded) return undefined;
        if (answer !== undefined) return answer;
      }
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return new Response(hooks.banner(), { headers: { 'content-type': 'text/plain' } });
      }
      // Browsers always send Origin with a WebSocket and pages cannot forge it: it is what
      // pairing approves.
      const origin = normalizeOrigin(request.headers.get('origin') ?? '');
      if (!origin) return new Response('Only web pages can connect (no Origin header).', { status: 403 });
      if (server.upgrade(request, { data: { origin } })) return undefined;
      return new Response('Expected a WebSocket.', { status: 426 });
    },
    websocket: {
      data: {} as SocketData,
      maxPayloadLength: MAX_PAYLOAD,
      open: (ws) => {
        if (ws.data.extension) return extension?.open?.(ws as ServerWebSocket<ExtensionData>);
        const page = ws as ServerWebSocket<PageData>;
        page.data.handler = hooks.open({
          origin: page.data.origin,
          // -1: queued behind backpressure (0 is a closed socket, which has nothing to drain).
          send: (data) => page.send(data) !== -1,
          close: (code, reason) => page.close(code, reason),
        });
      },
      message: (ws, message) => {
        if (ws.data.extension) return extension?.message?.(ws as ServerWebSocket<ExtensionData>, message);
        ws.data.handler?.message(message);
      },
      drain: (ws) => {
        if (!ws.data.extension) ws.data.handler?.drain();
      },
      close: (ws) => {
        if (ws.data.extension) return extension?.close?.(ws as ServerWebSocket<ExtensionData>);
        ws.data.handler?.close();
      },
    },
  });
  return {
    get port() {
      return server.port ?? 0;
    },
    stop: () => server.stop(true),
  };
}
