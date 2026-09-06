import { randomUUID } from "node:crypto";

export interface WebSocketMessage<P = any> {
  id: string;
  type: string;
  payload: P;
  ts: number;
  session_id: string | null;
}

/**
 * Creates a standard envelope for WebSocket communication with Feedple platform.
 * Mirrors PHP's makeMessage and Python's _make_message.
 */
export function makeMessage<P = any>(
  type: string,
  payload: P,
  sessionId: string | null = null
): WebSocketMessage<P> {
  return {
    id: randomUUID(),
    type,
    payload,
    ts: Date.now(),
    session_id: sessionId,
  };
}
