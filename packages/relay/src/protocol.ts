// Keep in sync with packages/nvr-service/src/relay/protocol.ts
/**
 * Relay tunnel protocol (shared by NVR client and relay server; the relay
 * package keeps an identical copy).
 *
 * One WebSocket per NVR, NVR → relay (outbound only, so no inbound port
 * forwarding is needed at the NVR site). HTTP exchanges are multiplexed:
 *
 *   text   {"t":"req","id":n,"method":"GET","path":"/api/..","headers":{..},"ip":"1.2.3.4"}
 *   binary [u32 BE id][body bytes]            request or response body chunk
 *   text   {"t":"end","id":n}                 end of request / response body
 *   text   {"t":"res","id":n,"status":200,"headers":{..}}
 *   text   {"t":"abort","id":n}               client went away / NVR failed
 *   text   {"t":"ping"} / {"t":"pong"}
 */
export type TunnelMsg =
  | { t: 'req'; id: number; method: string; path: string; headers: Record<string, string>; ip: string }
  | { t: 'res'; id: number; status: number; headers: Record<string, string | string[]> }
  | { t: 'end'; id: number }
  | { t: 'abort'; id: number }
  | { t: 'ping' }
  | { t: 'pong' };

export function chunkFrame(id: number, data: Buffer): Buffer {
  const b = Buffer.allocUnsafe(4 + data.length);
  b.writeUInt32BE(id, 0);
  data.copy(b, 4);
  return b;
}

export function parseChunk(b: Buffer): { id: number; data: Buffer } {
  return { id: b.readUInt32BE(0), data: b.subarray(4) };
}

/** Hop-by-hop headers that must not be forwarded. */
export const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host']);
