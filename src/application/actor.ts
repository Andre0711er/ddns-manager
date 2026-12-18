/** Who performs an action: a signed-in user or the system itself (CLI, startup). */
import type { EventData } from "../domain/events.js";
import type { Role } from "../domain/users.js";
import { ForbiddenError } from "./errors.js";
import type { AuditLogRepository } from "./ports.js";

export interface UserActor {
  readonly kind: "user";
  readonly userId: number;
  readonly username: string;
  readonly role: Role;
  /** The client address, for the audit log. */
  readonly ip: string | null;
}

export interface SystemActor {
  readonly kind: "system";
}

export type Actor = UserActor | SystemActor;

/** For actions of the application itself; allowed everything. Never derive it from a request. */
export const SYSTEM: SystemActor = { kind: "system" };

export function isAdmin(actor: Actor): boolean {
  return actor.kind === "system" || actor.role === "admin";
}

/** @throws ForbiddenError unless the actor is an administrator (or the system). */
export function requireAdmin(actor: Actor): void {
  if (!isAdmin(actor)) {
    throw new ForbiddenError();
  }
}

export type Diff = Record<string, { readonly old: unknown; readonly new: unknown }>;

/** The fields of `after` that differ from `before`, as `{ field: { old, new } }`; `null` if none. */
export function diffFields<T extends object>(
  before: T,
  after: T,
  fields: readonly (keyof T)[],
): Diff | null {
  const diff: Diff = {};
  for (const field of fields) {
    if (before[field] !== after[field]) {
      diff[field as string] = { old: before[field] ?? null, new: after[field] ?? null };
    }
  }
  return Object.keys(diff).length === 0 ? null : diff;
}

/** Records an action in the audit log; call it in the transaction of the change. */
export function audit(
  log: AuditLogRepository,
  actor: Actor,
  action: string,
  entity: string,
  entityId: string | number | null,
  diff: Readonly<Record<string, unknown>> | null = null,
): void {
  log.append({
    userId: actor.kind === "user" ? actor.userId : null,
    username: actor.kind === "user" ? actor.username : null,
    action,
    entity,
    entityId: entityId === null ? null : String(entityId),
    diff,
    ip: actor.kind === "user" ? actor.ip : null,
  });
}

/** The actor as it appears in domain events. */
export function eventActor(actor: Actor): EventData<"host.deleted">["actor"] {
  return actor.kind === "user"
    ? { type: "user", id: actor.userId, username: actor.username }
    : { type: "system" };
}
