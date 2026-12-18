/**
 * Interfaces the application services depend on. The SQLite implementations
 * live in src/infrastructure/db; tests use them with an in-memory database.
 * Repository calls are synchronous and can be combined in one transaction.
 */
import type {
  Cname,
  DnsProviderName,
  Host,
  ManagedDomain,
  SyncState,
  SyncStatus,
  UpdateLogEntry,
} from "../domain/entities.js";
import type { AnyDomainEvent } from "../domain/events.js";
import type { IpAddress } from "../domain/ip.js";
import type { RecordType } from "../domain/records.js";

export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** Runs `fn` atomically: all repository changes inside commit together or not at all. */
export interface TransactionRunner {
  transaction<T>(fn: () => T): T;
}

// --- domains -------------------------------------------------------------------

export interface NewDomain {
  readonly fqdn: string;
  readonly provider: DnsProviderName;
  readonly zone: string;
  readonly defaultTtl: number;
  readonly allowWildcard: boolean;
}

export interface DomainRepository {
  /** @throws DuplicateError if the FQDN exists. */
  create(domain: NewDomain): ManagedDomain;
  findById(id: number): ManagedDomain | null;
  findByFqdn(fqdn: string): ManagedDomain | null;
  list(): ManagedDomain[];
  /** @throws InUseError if hosts or CNAMEs still belong to the domain. */
  delete(id: number): boolean;
}

// --- hosts ---------------------------------------------------------------------

export interface NewHost {
  readonly domainId: number;
  readonly hostname: string;
  readonly ttl: number;
  readonly updateUsername: string;
  readonly updateSecretHash: string;
  readonly ipv4?: IpAddress | null;
  readonly ipv6?: IpAddress | null;
  readonly ipv4Enabled?: boolean;
  readonly ipv6Enabled?: boolean;
  readonly allowPrivateIps?: boolean;
  readonly ownerUserId?: number | null;
  readonly description?: string;
  readonly enabled?: boolean;
}

/** Fields an administrator may change; addresses change through `setAddresses`. */
export interface HostChanges {
  readonly ttl?: number;
  readonly updateUsername?: string;
  readonly updateSecretHash?: string;
  readonly ipv4Enabled?: boolean;
  readonly ipv6Enabled?: boolean;
  readonly allowPrivateIps?: boolean;
  readonly ownerUserId?: number | null;
  readonly description?: string;
  readonly enabled?: boolean;
}

/** Address changes: a family that is not given stays as it is, `null` clears it. */
export interface AddressChanges {
  readonly ipv4?: IpAddress | null;
  readonly ipv6?: IpAddress | null;
}

export interface HostRepository {
  /** @throws DuplicateError for a taken name or update username, MissingReferenceError for an unknown domain or owner. */
  create(host: NewHost): Host;
  findById(id: number): Host | null;
  findByFqdn(fqdn: string): Host | null;
  findByUpdateUsername(username: string): Host | null;
  list(): Host[];
  /** @throws NotFoundError, DuplicateError, MissingReferenceError */
  update(id: number, changes: HostChanges): Host;
  /** Sets addresses and their timestamps. @throws NotFoundError */
  setAddresses(id: number, changes: AddressChanges): Host;
  /** Deletes the host together with its CNAMEs and update log; false if it did not exist. */
  delete(id: number): boolean;
}

// --- CNAMEs --------------------------------------------------------------------

export interface NewCname {
  readonly domainId: number;
  readonly hostname: string;
  readonly targetHostId: number;
  readonly ttl: number;
}

export interface CnameRepository {
  /** @throws DuplicateError for a taken name, MissingReferenceError for an unknown domain or target. */
  create(cname: NewCname): Cname;
  findById(id: number): Cname | null;
  list(): Cname[];
  listByTarget(hostId: number): Cname[];
  delete(id: number): boolean;
}

// --- update log ----------------------------------------------------------------

export type NewUpdateLogEntry = Omit<UpdateLogEntry, "id" | "at">;

export interface UpdateLogRepository {
  append(entry: NewUpdateLogEntry): UpdateLogEntry;
  /** Newest first. */
  listRecent(options: { readonly hostId?: number; readonly limit: number }): UpdateLogEntry[];
  /** Deletes entries older than `cutoff` (ISO); returns the number deleted. */
  deleteBefore(cutoff: string): number;
}

// --- outbox --------------------------------------------------------------------

export interface OutboxEntry {
  readonly seq: number;
  readonly event: AnyDomainEvent;
  readonly attempts: number;
  readonly nextAttemptAt: string;
  readonly lastError: string | null;
}

export interface OutboxRepository {
  /** Stores an event; call it in the same transaction as the change it describes. */
  append(event: AnyDomainEvent): void;
  /** Unprocessed events whose next attempt is due, in the order they were appended. */
  findDue(limit: number): OutboxEntry[];
  markProcessed(eventId: string): void;
  markFailed(eventId: string, error: string, nextAttemptAt: string): void;
  /** Deletes processed events older than `cutoff` (ISO); returns the number deleted. */
  deleteProcessedBefore(cutoff: string): number;
}

// --- sync state ----------------------------------------------------------------

export interface RecordKey {
  readonly provider: DnsProviderName;
  readonly recordName: string;
  readonly recordType: RecordType;
}

export interface SyncStateRepository {
  /**
   * Records what the provider should have. Only a changed value resets the
   * status (and clears a previous error); setting the same value again changes nothing.
   */
  setDesired(key: RecordKey, desiredValue: string | null): void;
  markSynced(key: RecordKey, syncedValue: string | null): void;
  markFailed(key: RecordKey, error: string): void;
  find(key: RecordKey): SyncState | null;
  listByStatus(status: SyncStatus): SyncState[];
}

// --- settings ------------------------------------------------------------------

export interface SettingsRepository {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

// --- credentials ---------------------------------------------------------------

export interface PasswordHasher {
  /** Returns a self-describing hash string (PHC format). */
  hash(secret: string): Promise<string>;
  /** False for a wrong secret or a malformed hash; never throws for bad input. */
  verify(hash: string, secret: string): Promise<boolean>;
  /** Does the same work as `verify` against a dummy hash, so unknown users take as long as known ones. */
  verifyDummy(secret: string): Promise<void>;
}
