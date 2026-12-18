/** Persisted entities as the application sees them. Timestamps are ISO 8601 UTC strings. */
import type { IpAddress } from "./ip.js";
import type { RecordType } from "./records.js";

export type DnsProviderName = "hetzner" | "dry-run";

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
