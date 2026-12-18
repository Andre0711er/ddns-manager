/**
 * Interfaces the application services depend on. The SQLite implementations
 * live in src/infrastructure/db; tests use them with an in-memory database.
 * Repository calls are synchronous and can be combined in one transaction.
 */
import type {
  AuditEntry,
  Cname,
  DeliveryStatus,
  DnsProviderName,
  Host,
  ManagedDomain,
  Session,
  SyncState,
  SyncStatus,
  UpdateLogEntry,
  UpdateLogResult,
  User,
  Webhook,
  WebhookDelivery,
} from "../domain/entities.js";
import type { AnyDomainEvent } from "../domain/events.js";
import type { IpAddress } from "../domain/ip.js";
import type { RecordSet, RecordType } from "../domain/records.js";
import type { Role } from "../domain/users.js";

export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** The part of the logger the services use (pino's logger fits). */
export interface ServiceLogger {
  info(details: object, message: string): void;
  warn(details: object, message: string): void;
}

/** Runs `fn` atomically: all repository changes inside commit together or not at all. */
export interface TransactionRunner {
  transaction<T>(fn: () => T): T;
}

// --- users, sessions, audit ----------------------------------------------------

export interface NewUser {
  readonly username: string;
  readonly email: string | null;
  readonly passwordHash: string;
  readonly role: Role;
  readonly mustChangePassword: boolean;
}

export interface UserChanges {
  readonly email?: string | null;
  readonly passwordHash?: string;
  readonly role?: Role;
  readonly mustChangePassword?: boolean;
  readonly disabledAt?: string | null;
  readonly lastLoginAt?: string;
  readonly totpSecretEnc?: string | null;
  readonly totpEnabledAt?: string | null;
  readonly totpLastStep?: number | null;
}

/** One-time passwords for two-factor sign-in (TOTP). */
export interface TotpAlgorithm {
  /** A new random secret in base32. */
  generateSecret(): string;
  /**
   * The time step a code is valid for (a small window around `nowMs`), or `null`.
   * Steps up to `afterStep` are not accepted, so a code works only once.
   */
  verify(secret: string, code: string, nowMs: number, afterStep: number | null): number | null;
  /** The `otpauth://` URI for authenticator apps (and the QR code). */
  uri(options: {
    readonly issuer: string;
    readonly account: string;
    readonly secret: string;
  }): string;
  /** A new random recovery code, e.g. `abcde-fgh23`. */
  generateRecoveryCode(): string;
}

/** Recovery codes for two-factor sign-in, stored as hashes; each works once. */
export interface RecoveryCodeRepository {
  /** Replaces all codes of the user. */
  replace(userId: number, hashes: readonly string[]): void;
  /** Marks an unused code as used; false if there is none with this hash. */
  use(userId: number, codeHash: string): boolean;
  countUnused(userId: number): number;
  deleteByUser(userId: number): void;
}

export interface UserRepository {
  /** @throws DuplicateError if the username or email is taken. */
  create(user: NewUser): User;
  findById(id: number): User | null;
  /** By username or email, case-insensitive. */
  findByLogin(login: string): User | null;
  list(): User[];
  count(): number;
  /** Active (not disabled) administrators. */
  countActiveAdmins(): number;
  /** @throws NotFoundError, DuplicateError */
  update(id: number, changes: UserChanges): User;
  /** Deletes the user and their sessions; their hosts lose the owner. */
  delete(id: number): boolean;
}

export interface NewSession {
  readonly idHash: string;
  readonly userId: number;
  readonly csrfToken: string;
  readonly expiresAt: string;
  readonly ip: string | null;
  readonly userAgent: string | null;
}

export interface SessionRepository {
  create(session: NewSession): Session;
  findByIdHash(idHash: string): Session | null;
  listByUser(userId: number): Session[];
  touch(idHash: string): void;
  delete(idHash: string): boolean;
  /** Ends all sessions of a user, optionally except one; returns how many ended. */
  deleteByUser(userId: number, exceptIdHash?: string): number;
  /** Removes sessions past their absolute end or idle since before `idleCutoff` (ISO). */
  deleteExpired(idleCutoff: string): number;
}

export type NewAuditEntry = Omit<AuditEntry, "id" | "at">;

export interface AuditLogRepository {
  append(entry: NewAuditEntry): AuditEntry;
  /** Newest first. */
  list(options: { readonly limit: number; readonly offset?: number }): AuditEntry[];
  /** The newest entry with one of `actions` for this entity; `null` if there is none. */
  latest(entity: string, entityId: string, actions: readonly string[]): AuditEntry | null;
}

// --- domains -------------------------------------------------------------------

export interface NewDomain {
  readonly fqdn: string;
  readonly provider: DnsProviderName;
  readonly zone: string;
  readonly defaultTtl: number;
  readonly allowWildcard: boolean;
}

export interface DomainChanges {
  readonly provider?: DnsProviderName;
  readonly defaultTtl?: number;
  readonly allowWildcard?: boolean;
}

export interface DomainRepository {
  /** @throws DuplicateError if the FQDN exists. */
  create(domain: NewDomain): ManagedDomain;
  findById(id: number): ManagedDomain | null;
  findByFqdn(fqdn: string): ManagedDomain | null;
  list(): ManagedDomain[];
  /** The zone and FQDN never change; records would be orphaned. @throws NotFoundError */
  update(id: number, changes: DomainChanges): ManagedDomain;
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
  /** Encrypted copy of the update secret (SecretBox, context `update-secret`). */
  readonly updateSecretEnc?: string | null;
  readonly ipv4?: IpAddress | null;
  readonly ipv6?: IpAddress | null;
  readonly ipv4Enabled?: boolean;
  readonly ipv6Enabled?: boolean;
  readonly allowPrivateIps?: boolean;
  readonly ownerUserId?: number | null;
  readonly description?: string;
  readonly enabled?: boolean;
  /** When the given addresses were set (ISO); defaults to now. */
  readonly addressesUpdatedAt?: string;
}

/** Fields an administrator may change; addresses change through `setAddresses`. */
export interface HostChanges {
  readonly ttl?: number;
  readonly updateUsername?: string;
  readonly updateSecretHash?: string;
  readonly updateSecretEnc?: string | null;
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
  /** Sets addresses and their timestamps (`at`, ISO, defaults to now). @throws NotFoundError */
  setAddresses(id: number, changes: AddressChanges, at?: string): Host;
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
  findByFqdn(fqdn: string): Cname | null;
  list(): Cname[];
  listByTarget(hostId: number): Cname[];
  delete(id: number): boolean;
}

// --- update log ----------------------------------------------------------------

export type NewUpdateLogEntry = Omit<UpdateLogEntry, "id" | "at">;

export interface UpdateLogQuery {
  readonly hostId?: number;
  /** Only entries of these hosts (an empty list gives none). */
  readonly hostIds?: readonly number[];
  readonly result?: UpdateLogResult;
  /** Only entries older than this one (paging). */
  readonly beforeId?: number;
  readonly limit: number;
}

export interface UpdateLogRepository {
  /** `at` (ISO) defaults to now; it is given for imported entries. */
  append(entry: NewUpdateLogEntry, at?: string): UpdateLogEntry;
  /** Newest first. */
  listRecent(query: UpdateLogQuery): UpdateLogEntry[];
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
  /** A stored event, processed or not; `null` if unknown (or removed by retention). */
  findEvent(eventId: string): AnyDomainEvent | null;
  markProcessed(eventId: string): void;
  markFailed(eventId: string, error: string, nextAttemptAt: string): void;
  /** Stops retrying: marks the event processed and keeps the reason in `last_error`. */
  markGivenUp(eventId: string, error: string): void;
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
   * Records what the provider should have in `zone`. Only a changed value resets
   * the status (and clears a previous error); setting the same value again changes nothing.
   */
  setDesired(key: RecordKey, zone: string, desiredValue: string | null): void;
  markSynced(key: RecordKey, syncedValue: string | null): void;
  markFailed(key: RecordKey, error: string): void;
  /**
   * Stops tracking a name at a provider (all record types), without touching
   * the records there; returns how many rows were removed.
   */
  untrack(provider: DnsProviderName, recordName: string): number;
  /** Deletes the row once the record set is neither wanted nor present; returns whether it did. */
  forget(key: RecordKey): boolean;
  find(key: RecordKey): SyncState | null;
  listByStatus(status: SyncStatus): SyncState[];
  /** All providers' rows for one record name. */
  listByName(recordName: string): SyncState[];
  listByZone(provider: DnsProviderName, zone: string): SyncState[];
  /** Zones that have rows for `provider`. */
  listZones(provider: DnsProviderName): string[];
}

// --- webhooks ------------------------------------------------------------------

export interface NewWebhook {
  readonly name: string;
  readonly url: string;
  readonly eventTypes: readonly string[];
  readonly active: boolean;
  readonly secretEnc: string;
}

export interface WebhookChanges {
  readonly name?: string;
  readonly url?: string;
  readonly eventTypes?: readonly string[];
  readonly active?: boolean;
  readonly secretEnc?: string;
}

export interface WebhookRepository {
  create(webhook: NewWebhook): Webhook;
  findById(id: number): Webhook | null;
  list(): Webhook[];
  /** @throws NotFoundError */
  update(id: number, changes: WebhookChanges): Webhook;
  /** Deletes the webhook with its delivery log; false if it did not exist. */
  delete(id: number): boolean;
}

export interface NewWebhookDelivery {
  readonly webhookId: number;
  readonly eventId: string;
  readonly status: DeliveryStatus;
  readonly httpStatus: number | null;
  readonly durationMs: number | null;
  readonly responseExcerpt: string | null;
  readonly error: string | null;
}

export interface WebhookDeliveryRepository {
  /** Stores an attempt; its number is one more than the last attempt for the same webhook and event. */
  append(delivery: NewWebhookDelivery): WebhookDelivery;
  /** Newest first. */
  listByWebhook(webhookId: number, limit: number): WebhookDelivery[];
}

export type WebhookQueueState = "pending" | "delivered" | "given_up";

export interface WebhookQueueItem {
  readonly webhookId: number;
  readonly eventId: string;
  readonly state: WebhookQueueState;
  /** Failed attempts so far. */
  readonly attempts: number;
  readonly nextAttemptAt: string;
  readonly lastError: string | null;
}

/** Which events still have to reach which endpoint; one row per endpoint and event. */
export interface WebhookQueueRepository {
  /** Queues the event for the endpoint; does nothing if it was queued before. Returns whether it was new. */
  enqueue(webhookId: number, eventId: string): boolean;
  /** Pending items whose next attempt is due, oldest first. */
  findDue(limit: number): WebhookQueueItem[];
  find(webhookId: number, eventId: string): WebhookQueueItem | null;
  markDelivered(webhookId: number, eventId: string, attempts: number): void;
  markFailed(
    webhookId: number,
    eventId: string,
    attempts: number,
    error: string,
    nextAttemptAt: string,
  ): void;
  markGivenUp(webhookId: number, eventId: string, attempts: number, error: string): void;
}

/** Encrypts secrets for storage. `context` binds a ciphertext to its purpose. */
export interface SecretBox {
  seal(plaintext: string, context?: string): string;
  /** @throws Error for a wrong key, tampered data or an unknown format. */
  open(sealed: string, context?: string): string;
}

export interface WebhookRequest {
  readonly url: string;
  /** `webhook-id`: the same for every attempt of one message. */
  readonly messageId: string;
  readonly body: string;
  /** Signing secret (`whsec_…`). */
  readonly secret: string;
}

export interface WebhookResponse {
  readonly status: number;
  readonly durationMs: number;
  /** Start of the response body. */
  readonly excerpt: string;
  /** For 429 and 503: how long the receiver asked us to wait. */
  readonly retryAfterMs?: number | undefined;
}

export interface WebhookSender {
  /** Why the URL can never be used (syntax, scheme, a literal address that is not allowed), or `null`. */
  checkUrl(url: string): string | null;
  /** POSTs the signed request. @throws WebhookSendError if no response arrives. */
  send(request: WebhookRequest, signal?: AbortSignal): Promise<WebhookResponse>;
}

// --- event handling ------------------------------------------------------------

/** Something that reacts to outbox events, e.g. DNS sync or webhook delivery. */
export interface EventHandler {
  /** Short name for logs and error messages. */
  readonly name: string;
  /** Must be idempotent: a failed event is handled again, by every handler. */
  handle(event: AnyDomainEvent, signal: AbortSignal): Promise<void>;
  /** Events to record when the dispatcher gives up on `event` after this handler kept failing. */
  giveUp?(event: AnyDomainEvent, error: unknown, attempts: number): AnyDomainEvent[];
}

// --- DNS providers -------------------------------------------------------------

/**
 * A DNS hosting API. Names are FQDNs without a trailing dot; the provider
 * translates them into its own notation. Implementations throw `ProviderError`.
 */
export interface DnsProvider {
  /**
   * `false` if `list` only knows what this process wrote (dry run). The
   * reconciler still brings such a provider in line but reports no drift,
   * because after a restart everything would look missing. Default `true`.
   */
  readonly persistent?: boolean;
  /** The A, AAAA and CNAME record sets in `zone`. */
  list(zone: string, signal?: AbortSignal): Promise<RecordSet[]>;
  /** Creates the record set or replaces its values and TTL. */
  upsert(zone: string, recordSet: RecordSet, signal?: AbortSignal): Promise<void>;
  /** Deletes the record set; succeeds if it does not exist. */
  remove(zone: string, name: string, type: RecordType, signal?: AbortSignal): Promise<void>;
}

// --- settings ------------------------------------------------------------------

export interface SettingsRepository {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

// --- tokens --------------------------------------------------------------------

/** Session tokens: random values and the hash that is stored instead of them. */
export interface TokenService {
  generate(): string;
  hash(token: string): string;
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
