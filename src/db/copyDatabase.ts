import "dotenv/config";
import { Pool, type PoolClient } from "pg";

const tables = ["users", "refresh_tokens", "webhooks", "notes", "attachments", "links", "access_logs", "webhook_deliveries"];
const BATCH_SIZE = 1000;
const MAX_PARAMS = 30_000;

function identifier(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error("Invalid database identifier");
  return `"${value}"`;
}

async function count(client: PoolClient, schema: string, table: string): Promise<number> {
  return (await client.query(`SELECT count(*)::integer AS count FROM ${identifier(schema)}.${identifier(table)}`)).rows[0].count;
}

async function copyTable(source: PoolClient, target: PoolClient, from: string, to: string, table: string): Promise<number> {
  const src = `${identifier(from)}.${identifier(table)}`;
  const dst = `${identifier(to)}.${identifier(table)}`;
  let copied = 0;
  let cursor: string | null = null;

  for (;;) {
    const page: { id: string; record: string }[] = (
      cursor === null
        ? await source.query(`SELECT id::text AS id, row_to_json(t)::text AS record FROM ${src} t ORDER BY id LIMIT $1`, [BATCH_SIZE])
        : await source.query(`SELECT id::text AS id, row_to_json(t)::text AS record FROM ${src} t WHERE id > $1::uuid ORDER BY id LIMIT $2`, [cursor, BATCH_SIZE])
    ).rows;
    if (page.length === 0) break;

    const rows = page.map(({ record }) => JSON.parse(record) as Record<string, unknown>);
    const keys = Object.keys(rows[0]);
    const fields = keys.map(identifier).join(", ");
    const chunkLimit = Math.max(1, Math.floor(MAX_PARAMS / keys.length));

    for (let offset = 0; offset < rows.length; offset += chunkLimit) {
      const chunk = rows.slice(offset, offset + chunkLimit);
      const values: unknown[] = [];
      const tuples = chunk.map((row, r) => `(${keys.map((k, c) => (values.push(row[k]), `$${r * keys.length + c + 1}`)).join(", ")})`);
      await target.query(`INSERT INTO ${dst} (${fields}) VALUES ${tuples.join(", ")}`, values);
    }

    copied += page.length;
    cursor = page[page.length - 1].id;
  }

  if ((await count(target, to, table)) !== copied) throw new Error(`Row count mismatch for ${table}`);
  return copied;
}

export async function copyDatabase(sourcePool: Pool, targetPool: Pool, from: string, to: string): Promise<Record<string, number> | null> {
  identifier(from);
  identifier(to);
  if (from === "public") throw new Error("Refusing to import the shared public schema");

  const source = await sourcePool.connect();
  const target = await targetPool.connect();
  const history = `${identifier(`${to}_migrations`)}."__database_import"`;
  try {
    await source.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await target.query("BEGIN");
    await target.query(`CREATE TABLE IF NOT EXISTS ${history} (id integer PRIMARY KEY CHECK (id = 1), completed_at timestamptz NOT NULL DEFAULT now())`);
    if ((await target.query(`SELECT id FROM ${history}`)).rowCount) {
      await target.query("COMMIT");
      return null;
    }
    for (const table of tables) {
      if (await count(target, to, table)) throw new Error(`Destination ${table} is not empty; refusing to overwrite data`);
    }
    if (await count(source, from, "attachments")) throw new Error("Source contains files; migrate storage objects before copying the database");
    const counts: Record<string, number> = {};
    for (const table of tables) counts[table] = await copyTable(source, target, from, to, table);
    await target.query(`INSERT INTO ${history} (id) VALUES (1)`);
    await target.query("COMMIT");
    return counts;
  } catch (error) {
    await target.query("ROLLBACK");
    throw error;
  } finally {
    await source.query("ROLLBACK");
    source.release();
    target.release();
  }
}

async function main(): Promise<void> {
  if (!process.env.SOURCE_DATABASE_URL) throw new Error("SOURCE_DATABASE_URL is required");
  if (process.env.SOURCE_DATABASE_URL === process.env.DATABASE_URL) throw new Error("Source and target databases must differ");
  const { pool, databaseSchema } = await import("./index");
  const { runMigrations } = await import("./migrate");
  const source = new Pool({ connectionString: process.env.SOURCE_DATABASE_URL, max: 1, connectionTimeoutMillis: 15000 });
  try {
    await runMigrations();
    const counts = await copyDatabase(source, pool, process.env.SOURCE_DATABASE_SCHEMA || "gatekeep", databaseSchema);
    console.log(counts ? { message: "Database transfer completed", counts } : "Database transfer already completed");
  } finally {
    await source.end();
    await pool.end();
  }
}

if (require.main === module) void main().catch((error) => { console.error("Database transfer failed:", error.message); process.exitCode = 1; });
