import { DuplicateError, InUseError, MissingReferenceError } from "../../../application/errors.js";
import type { Clock } from "../../../application/ports.js";
import { type IpAddress, parseIp } from "../../../domain/ip.js";
import { ConstraintError, type SqlRow } from "../database.js";

export const text = (row: SqlRow, column: string): string => row[column] as string;
export const nullableText = (row: SqlRow, column: string): string | null =>
  row[column] as string | null;
export const integer = (row: SqlRow, column: string): number => row[column] as number;
export const nullableInteger = (row: SqlRow, column: string): number | null =>
  row[column] as number | null;
export const bool = (row: SqlRow, column: string): boolean => row[column] === 1;
export const flag = (value: boolean): 0 | 1 => (value ? 1 : 0);
export const isoNow = (clock: Clock): string => new Date(clock.now()).toISOString();

/** Reads a stored address; stored values are canonical, so a parse failure means corrupt data. */
export function storedIp(row: SqlRow, column: string): IpAddress | null {
  const value = nullableText(row, column);
  if (value === null) {
    return null;
  }
  const ip = parseIp(value);
  if (ip === null) {
    throw new Error(`corrupt data: column ${column} holds "${value}", which is not an IP address`);
  }
  return ip;
}

export interface ConstraintMessages {
  readonly duplicate?: string;
  readonly missingReference?: string;
  readonly inUse?: string;
}

/** Runs `fn` and turns constraint violations into the application's error types. */
export function translateConstraints<T>(messages: ConstraintMessages, fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ConstraintError) {
      const isUniqueness = error.kind === "unique" || error.kind === "trigger";
      if (isUniqueness && messages.duplicate !== undefined) {
        throw new DuplicateError(messages.duplicate, { cause: error });
      }
      if (error.kind === "foreign_key" && messages.missingReference !== undefined) {
        throw new MissingReferenceError(messages.missingReference, { cause: error });
      }
      if (error.kind === "foreign_key" && messages.inUse !== undefined) {
        throw new InUseError(messages.inUse, { cause: error });
      }
    }
    throw error;
  }
}
