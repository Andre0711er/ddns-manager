/** Errors repositories raise for expected conflicts; services turn them into user-facing messages. */

/** A unique name or key is already taken. */
export class DuplicateError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DuplicateError";
  }
}

/** A referenced entity (e.g. the domain of a new host) does not exist. */
export class MissingReferenceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MissingReferenceError";
  }
}

/** The entity cannot be deleted because others still refer to it. */
export class InUseError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InUseError";
  }
}

/** The entity to change does not exist. */
export class NotFoundError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NotFoundError";
  }
}

/** A DNS provider call failed. */
export class ProviderError extends Error {
  /** HTTP status of the failed response, if there was one. */
  readonly status: number | undefined;
  /** How long the provider asked us to wait before the next request (HTTP 429). */
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    options: ErrorOptions & { readonly status?: number; readonly retryAfterMs?: number } = {},
  ) {
    super(message, options);
    this.name = "ProviderError";
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/** A webhook request got no HTTP response (blocked target, timeout, network error). */
export class WebhookSendError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WebhookSendError";
  }
}

/** The actor may not do this. */
export class ForbiddenError extends Error {
  constructor(message = "you are not allowed to do this", options?: ErrorOptions) {
    super(message, options);
    this.name = "ForbiddenError";
  }
}

/** A value the caller supplied is not acceptable; the message says why. */
export class ValidationError extends Error {
  /** The input field the message belongs to, for forms; `undefined` for the form as a whole. */
  readonly field: string | undefined;

  constructor(message: string, options: ErrorOptions & { readonly field?: string } = {}) {
    super(message, options);
    this.name = "ValidationError";
    this.field = options.field;
  }
}
