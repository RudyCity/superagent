import { createRequire } from "module";
import fs from "fs";
import path from "path";
import { getGlobalConfigDir } from "../config/paths.js";
import { logE2E } from "../utils/unifiedLogger.js";
import { initDatabaseSchema } from "./historySchema.js";

const require = createRequire(import.meta.url);

let dbInstance: any = (globalThis as any).__superagent_db_instance || null;

export function getHistoryDbPath(): string {
  const configDir = getGlobalConfigDir();
  return path.join(configDir, "history.db");
}

export function createSqliteDb(dbPath: string): any {
  const isBun = typeof process !== "undefined" && (process.versions as any)?.bun;
  if (isBun) {
    try {
      const { Database } = require("bun:sqlite");
      return new Database(dbPath);
    } catch {}
  }
  try {
    const { DatabaseSync } = require("node:sqlite");
    return new DatabaseSync(dbPath);
  } catch (e) {
    try {
      const { Database } = require("bun:sqlite");
      return new Database(dbPath);
    } catch {
      throw new Error("Neither node:sqlite nor bun:sqlite could be loaded.");
    }
  }
}

const MAX_STMT_CACHE_SIZE = 500;

function wrapDbWithStatementCache(db: any): any {
  if (!db || db.__stmtCacheWrapped || typeof db.prepare !== "function") return db;
  const originalPrepare = db.prepare.bind(db);
  const cache = new Map<string, any>();

  db.prepare = function (sql: string) {
    let stmt = cache.get(sql);
    if (!stmt) {
      if (cache.size >= MAX_STMT_CACHE_SIZE) {
        cache.clear();
      }
      stmt = originalPrepare(sql);
      cache.set(sql, stmt);
    }
    return stmt;
  };
  db.__stmtCacheWrapped = true;
  db.__clearStmtCache = () => {
    cache.clear();
  };
  return db;
}

export function getHistoryDb(): any {
  // Check global again in case another module instance initialized it
  if (!dbInstance && (globalThis as any).__superagent_db_instance) {
    dbInstance = wrapDbWithStatementCache((globalThis as any).__superagent_db_instance);
  }
  if (!dbInstance) {
    const dbPath = getHistoryDbPath();
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    dbInstance = wrapDbWithStatementCache(createSqliteDb(dbPath));
    (globalThis as any).__superagent_db_instance = dbInstance;
    initDatabaseSchema(dbInstance);
  }
  return dbInstance;
}

export function vacuumDatabase(): void {
  try {
    const db = getHistoryDb();
    // incremental_vacuum only reclaims pages when auto_vacuum=INCREMENTAL.
    // Databases created before that pragma was set report auto_vacuum=0, where
    // incremental_vacuum is a silent no-op. Fall back to a full VACUUM so space
    // is actually returned to the filesystem.
    const mode = db.prepare("PRAGMA auto_vacuum").get() as any;
    const autoVacuum = Number(mode?.auto_vacuum ?? mode?.autoVacuum ?? 0);
    if (autoVacuum === 2) {
      db.exec("PRAGMA incremental_vacuum(1000);");
    } else {
      db.exec("VACUUM;");
    }
  } catch (err) {
    logE2E("SQL", "vacuumDatabase failed", { error: String(err) });
  }
}

export function checkpointWalForBackup(): void {
  try {
    getHistoryDb().exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // A failed checkpoint must not block the backup attempt itself.
  }
}

export function closeHistoryDb(): void {
  const activeDb = dbInstance || (globalThis as any).__superagent_db_instance;
  if (activeDb) {
    if (typeof activeDb.__clearStmtCache === "function") {
      try {
        activeDb.__clearStmtCache();
      } catch {}
    }
    if (typeof activeDb.close === "function") {
      try {
        activeDb.close();
      } catch (err) {}
    }
    dbInstance = null;
    delete (globalThis as any).__superagent_db_instance;
  }
}
