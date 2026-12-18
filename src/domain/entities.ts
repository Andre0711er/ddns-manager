/** Persisted entities as the application sees them. Timestamps are ISO 8601 UTC strings. */
import type { IpAddress } from "./ip.js";
import type { RecordType } from "./records.js";
import type { Role } from "./users.js";

export interface User {
  readonly id: number;
  /** Lower case, unique. */
  readonly username: string;
  readonly email: string | null;
  readonly passwordHash: string;
  readonly role: Role;
  /** Set for a new account or after a reset; the user must choose a password first. */
  readonly mustChangePassword: boolean;
  readonly disabledAt: string | null;
  readonly lastLoginAt: string | null;
  /** The TOTP secret, encrypted with the app secret; set during setup and while enabled. */
  readonly totpSecretEnc: string | null;
  /** When two-factor sign-in was turned on; `null` while off (or during setup). */
  readonly totpEnabledAt: string | null;
  /** The last TOTP time step used to sign in, so a code works only once. */
  readonly totpLastStep: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface Session {
  /** SHA-256 of the session token; the token itself is only in the cookie. */
  readonly idHash: string;
  readonly userId: number;
  readonly csrfToken: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  /** Absolute end of the session. */
  readonly expiresAt: string;
  readonly ip: string | null;
  readonly userAgent: string | null;
}

export interface AuditEntry {
  readonly id: number;
  /** `null` for system actions or a deleted user. */
  readonly userId: number | null;
  /** The acting user's name, kept after the user is deleted; `null` for system actions. */
  readonly username: string | null;
  /** e.g. `user.created`, `auth.login` */
  readonly action: string;
  /** e.g. `user`, `webhook` */
  readonly entity: string;
  readonly entityId: string | null;
  /** Changed fields as `{ field: { old, new } }`, never secrets. */
  readonly diff: Readonly<Record<string, unknown>> | null;
  readonly at: string;
  readonly ip: string | null;
}

export type DnsProviderName = "hetzner" | "dry-run";
export const DNS_PROVIDER_NAMES: readonly DnsProviderName[] = ["hetzner", "dry-run"];

export interface ManagedDomain {
  readonly id: number;
  /** e.g. `dyndns.ma-it.net` */
  readonly fqdn: string;
  readonly provider: DnsProviderName;
  /** Zone at the provider, e.g. `ma-it.net`; equal to or a parent of `fqdn`. */
  readonly zone: string;
  readonly defaultTtl: number;
  readonly allowWildcard: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface Host {
  readonly id: number;
  readonly domainId: number;
  /** Single label, e.g. `home`. */
  readonly hostname: string;
  /** `hostname` + `.` + domain FQDN. */
  readonly fqdn: string;
  readonly ipv4: IpAddress | null;
  readonly ipv4UpdatedAt: string | null;
  readonly ipv6: IpAddress | null;
  readonly ipv6UpdatedAt: string | null;
  readonly ipv4Enabled: boolean;
  readonly ipv6Enabled: boolean;
  readonly allowPrivateIps: boolean;
  readonly ttl: number;
  readonly updateUsername: string;
  readonly updateSecretHash: string;
  /** The update secret encrypted with the app secret; `null` if no copy is stored. */
  readonly updateSecretEnc: string | null;
  readonly ownerUserId: number | null;
  readonly description: string;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface Cname {
  readonly id: number;
  readonly domainId: number;
  readonly hostname: string;
  readonly fqdn: string;
  readonly targetHostId: number;
  readonly ttl: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Outcome of an update request as stored in the update log. */
export type UpdateLogResult =
  "good" | "nochg" | "badauth" | "notfqdn" | "nohost" | "numhost" | "abuse" | "badrequest" | "911";

export interface UpdateLogEntry {
  readonly id: number;
  /** `null` when the request could not be attributed to a host (e.g. bad credentials). */
  readonly hostId: number | null;
  readonly at: string;
  readonly result: UpdateLogResult;
  readonly message: string;
  readonly sentIpv4: string | null;
  readonly sentIpv6: string | null;
  readonly callerIp: string | null;
  readonly userAgent: string | null;
}

export type SyncStatus = "pending" | "synced" | "failed";

/** An event type a webhook subscribes to, or `*` for all of them. */
export type WebhookEventFilter = string;

export interface Webhook {
  readonly id: number;
  readonly name: string;
  readonly url: string;
  /** Event types delivered to this endpoint; `["*"]` means all. */
  readonly eventTypes: readonly WebhookEventFilter[];
  readonly active: boolean;
  /** The signing secret, encrypted with the app secret. */
  readonly secretEnc: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type DeliveryStatus = "delivered" | "failed";

export interface WebhookDelivery {
  readonly id: number;
  readonly webhookId: number;
  readonly eventId: string;
  /** 1 for the first try of this event at this endpoint, then counting up. */
  readonly attempt: number;
  readonly status: DeliveryStatus;
  /** `null` if no response arrived. */
  readonly httpStatus: number | null;
  readonly durationMs: number | null;
  /** Start of the response body. */
  readonly responseExcerpt: string | null;
  /** Why no response arrived (timeout, blocked target, …). */
  readonly error: string | null;
  readonly at: string;
}

export interface SyncState {
  readonly provider: DnsProviderName;
  readonly recordName: string;
  readonly recordType: RecordType;
  /** Zone at the provider; `null` only for rows written before the zone was recorded. */
  readonly zone: string | null;
  /** Content as given by `describeRecordSet`; `null` means the record set should not exist. */
  readonly desiredValue: string | null;
  readonly syncedValue: string | null;
  readonly status: SyncStatus;
  readonly lastError: string | null;
  readonly syncedAt: string | null;
  readonly updatedAt: string;
}
