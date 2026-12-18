import type { Migration } from "../migrator.js";
import { migration as m0001 } from "./0001-initial.js";

/** All migrations in order. Never edit a released migration; add a new one instead. */
export const MIGRATIONS: readonly Migration[] = [m0001];
