import type { Migration } from "../migrator.js";
import { migration as m0001 } from "./0001-initial.js";
import { migration as m0002 } from "./0002-sync-state-zone.js";
import { migration as m0003 } from "./0003-webhook-queue.js";
import { migration as m0004 } from "./0004-audit-username.js";
import { migration as m0005 } from "./0005-two-factor.js";
import { migration as m0006 } from "./0006-update-secret-copy.js";

/** All migrations in order. Never edit a released migration; add a new one instead. */
export const MIGRATIONS: readonly Migration[] = [m0001, m0002, m0003, m0004, m0005, m0006];
