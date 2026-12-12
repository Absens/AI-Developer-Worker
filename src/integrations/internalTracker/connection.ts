import { Client } from "pg";
import type { PostgresPoolLike, PostgresQueryable } from "./postgresTaskTracker.js";

type TransactionClient = PostgresQueryable & { release?: () => void };

export const acquireConnection = async (db: PostgresQueryable): Promise<TransactionClient> => {
  // A connected pg.Client also has connect(). Its lifetime belongs to the caller.
  if (db instanceof Client) {
    return { query: db.query.bind(db) };
  }
  if (typeof (db as Partial<PostgresPoolLike>).connect === "function") {
    return (db as PostgresPoolLike).connect();
  }
  return db;
};
