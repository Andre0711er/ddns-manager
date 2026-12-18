import type { SettingsRepository } from "../../../application/ports.js";
import type { Database } from "../database.js";

export class SqliteSettingsRepository implements SettingsRepository {
  constructor(private readonly db: Database) {}

  get(key: string): string | null {
    const row = this.db.get("SELECT value FROM settings WHERE key = :key", { key });
    return row === undefined ? null : (row["value"] as string);
  }

  set(key: string, value: string): void {
    this.db.run(
      "INSERT INTO settings (key, value) VALUES (:key, :value) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      { key, value },
    );
  }
}
