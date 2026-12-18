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
