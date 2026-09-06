/**
 * Base exception class for all Feedple SDK errors.
 * Mirrors PHP's \Feedple\Sdk\Core\Exceptions\FeedpleException and Python's exceptions.
 */
export class FeedpleError extends Error {
  public readonly code?: string;

  constructor(message: string, options?: { cause?: unknown; code?: string }) {
    super(message, options ? { cause: options.cause } : undefined);
    this.name = this.constructor.name;
    this.code = options?.code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Raised when WebSocket authentication handshake fails.
 * Mirrors PHP's AuthException and Python's AuthException.
 */
export class AuthError extends FeedpleError {}

/**
 * Raised when an IR execution request fails at the database layer or invalid IR payload is received.
 * Mirrors PHP's IrExecutionException and Python's IrExecutionException.
 */
export class IrExecutionError extends FeedpleError {}

/**
 * Raised when schema synchronization to the Feedple API fails.
 * Mirrors PHP's SchemaSyncException and Python's SchemaSyncException.
 */
export class SchemaSyncError extends FeedpleError {}
