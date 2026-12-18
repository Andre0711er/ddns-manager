import type { DnsProvider } from "../../application/ports.js";
import type { RecordSet, RecordType } from "../../domain/records.js";
import type { Logger } from "../logging/logger.js";

/**
 * Logs the changes it would make instead of making them, and remembers them in
 * memory so that `list` reflects them. Used for shadow operation and tests.
 */
export class DryRunProvider implements DnsProvider {
  readonly persistent = false;
  readonly #zones = new Map<string, Map<string, RecordSet>>();

  constructor(private readonly logger: Logger) {}

  async list(zone: string): Promise<RecordSet[]> {
    return [...(this.#zones.get(zone)?.values() ?? [])];
  }

  async upsert(zone: string, recordSet: RecordSet): Promise<void> {
    this.logger.info(
      {
        zone,
        name: recordSet.name,
        type: recordSet.type,
        ttl: recordSet.ttl,
        values: recordSet.values,
      },
      "dry run: would write record set",
    );
    let records = this.#zones.get(zone);
    if (records === undefined) {
      records = new Map();
      this.#zones.set(zone, records);
    }
    records.set(`${recordSet.name} ${recordSet.type}`, {
      ...recordSet,
      values: [...recordSet.values],
    });
  }

  async remove(zone: string, name: string, type: RecordType): Promise<void> {
    this.logger.info({ zone, name, type }, "dry run: would delete record set");
    this.#zones.get(zone)?.delete(`${name} ${type}`);
  }
}
