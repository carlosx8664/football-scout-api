// A stand-in for a Cloudflare D1 binding, backed by a real in-memory SQLite database built from
// the repo's migrations. It mirrors the parts of D1 the API uses: prepare/bind/first/all/run, and
// batch() as one transaction that rolls back entirely on error and returns one result (with
// meta.changes) per statement.
//
// raceNextBatches(n) holds the next n batch() calls until all n have arrived, then runs them one
// after another. That reproduces two requests which both read the ledger before either writes.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const MIGRATIONS = fileURLToPath(new URL("../../migrations/", import.meta.url));

const toSqlite = (value) => {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
};

export function createD1() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
  }

  let race = null;

  class Statement {
    constructor(sql, params = []) {
      this.sql = sql;
      this.params = params;
    }

    bind(...params) {
      return new Statement(this.sql, params.map(toSqlite));
    }

    execute() {
      const statement = sqlite.prepare(this.sql);
      if (statement.columns().length > 0) {
        const results = statement.all(...this.params);
        return { results, success: true, meta: { changes: 0 } };
      }
      const { changes } = statement.run(...this.params);
      return { results: [], success: true, meta: { changes: Number(changes) } };
    }

    async first() {
      return this.execute().results[0] ?? null;
    }

    async all() {
      return this.execute();
    }

    async run() {
      return this.execute();
    }
  }

  async function waitForRace() {
    if (!race) return;
    const current = race;
    current.arrived += 1;
    if (current.arrived === current.size) {
      race = null;
      current.release();
    }
    await current.ready;
  }

  return {
    sqlite,
    prepare: (sql) => new Statement(sql),
    async batch(statements) {
      await waitForRace();
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((statement) => statement.execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    raceNextBatches(size) {
      let release;
      const ready = new Promise((resolve) => {
        release = resolve;
      });
      race = { size, arrived: 0, ready, release };
    },
  };
}
