import type { Clock, RecoveryCodeRepository } from "../../../application/ports.js";
import type { Database, SqlRow } from "../database.js";
import { integer, isoNow } from "./rows.js";

export class SqliteRecoveryCodeRepository implements RecoveryCodeRepository {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  replace(userId: number, hashes: readonly string[]): void {
    const now = isoNow(this.clock);
    this.db.transaction(() => {
      this.db.run("DELETE FROM recovery_codes WHERE user_id = :userId", { userId });
      for (const codeHash of hashes) {
        this.db.run(
          "INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES (:userId, :codeHash, :now)",
          { userId, codeHash, now },
        );
      }
    });
  }

  use(userId: number, codeHash: string): boolean {
    return (
      this.db.run(
        `UPDATE recovery_codes SET used_at = :now
         WHERE user_id = :userId AND code_hash = :codeHash AND used_at IS NULL`,
        { userId, codeHash, now: isoNow(this.clock) },
      ).changes > 0
    );
  }

  countUnused(userId: number): number {
    return integer(
      this.db.get(
        "SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = :userId AND used_at IS NULL",
        { userId },
      ) as SqlRow,
      "n",
    );
  }

  deleteByUser(userId: number): void {
    this.db.run("DELETE FROM recovery_codes WHERE user_id = :userId", { userId });
  }
}
