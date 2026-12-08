import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import type { Pool, PoolClient } from "pg";
import { parseDbId } from "@/lib/db-id";
import { ENTER_FLEET_ROLE_SQL } from "@/lib/tenancy/fleet-role";

const protectedPools = new WeakSet<Pool>();

async function verifyCheckpointScope(db: Pick<Pool | PoolClient, "query">) {
  const { rows } = await db.query<{ safe: boolean }>(`
    SELECT row_security_active('langgraph.checkpoints')
       AND row_security_active('langgraph.checkpoint_blobs')
       AND row_security_active('langgraph.checkpoint_writes')
       AND NOT pg_has_role(current_user, public.fazerai_fleet_role(), 'USAGE') AS safe
  `);
  if (!rows[0]?.safe) {
    throw new Error(
      "The checkpoint database role must be subject to tenant row-level security",
    );
  }
}

export async function enableCheckpointTenancy(pool: Pool, enable: boolean) {
  if (!enable) {
    const { rows } = await pool.query<{ protected: boolean }>(
      "SELECT relforcerowsecurity AS protected FROM pg_class WHERE oid = 'langgraph.checkpoints'::regclass",
    );
    if (!rows[0]?.protected) return false;
    await verifyCheckpointScope(pool);
    protectedPools.add(pool);
    return true;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(374591601)");
    await client.query(`
      DO $policies$
      DECLARE
        table_name text;
        fleet name := public.fazerai_fleet_role();
      BEGIN
        EXECUTE format('GRANT USAGE ON SCHEMA langgraph TO %I', fleet);
        FOREACH table_name IN ARRAY ARRAY['checkpoints', 'checkpoint_blobs', 'checkpoint_writes']
        LOOP
          EXECUTE format('GRANT SELECT, DELETE ON langgraph.%I TO %I', table_name, fleet);
          EXECUTE format('DROP POLICY IF EXISTS checkpoint_tenant ON langgraph.%I', table_name);
          EXECUTE format('DROP POLICY IF EXISTS checkpoint_maintenance ON langgraph.%I', table_name);
          EXECUTE format(
            'CREATE POLICY checkpoint_tenant ON langgraph.%I USING (
              split_part(thread_id, '':'', 1) = nullif(current_setting(''app.tenant_id'', true), '''')
            )', table_name
          );
          EXECUTE format(
            'CREATE POLICY checkpoint_maintenance ON langgraph.%I TO %I USING (true)',
            table_name, fleet
          );
          EXECUTE format('ALTER TABLE langgraph.%I ENABLE ROW LEVEL SECURITY', table_name);
          EXECUTE format('ALTER TABLE langgraph.%I FORCE ROW LEVEL SECURITY', table_name);
        END LOOP;
      END
      $policies$;
    `);
    await verifyCheckpointScope(client);
    await client.query("COMMIT");
    protectedPools.add(pool);
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function enterCheckpointMaintenance(
  pool: Pick<Pool, "connect">,
  client: PoolClient,
): Promise<void> {
  if (protectedPools.has(pool as Pool))
    await client.query(ENTER_FLEET_ROLE_SQL);
}

type SaverMethod = "getTuple" | "list" | "put" | "putWrites";
type Args<M extends SaverMethod> = Parameters<PostgresSaver[M]>;

// The stock saver owns transactions for writes and uses pool.query for reads.
// Both paths borrow the same connection, scoped by this adapter for the full operation.
function saverOn(client: PoolClient): PostgresSaver {
  const query = (sql: string, values?: unknown[]) => client.query(sql, values);
  const pool = {
    query,
    connect: async () => ({
      query: (sql: string, values?: unknown[]) => {
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return;
        return query(sql, values);
      },
      release: () => {},
    }),
  };
  return new PostgresSaver(pool as unknown as Pool, undefined, {
    schema: "langgraph",
  });
}

function configThread(config: Args<"getTuple">[0] | undefined): unknown {
  return config?.configurable?.thread_id;
}

export class TenantCheckpointSaver extends PostgresSaver {
  constructor(private readonly sourcePool: Pool) {
    super(sourcePool, undefined, { schema: "langgraph" });
  }

  private async scoped<T>(
    threadId: unknown,
    fn: (saver: PostgresSaver) => Promise<T>,
  ): Promise<T> {
    const prefix =
      typeof threadId === "string" ? threadId.split(":", 1)[0] : "";
    const tenantId = parseDbId(prefix);
    if (
      tenantId === null ||
      String(tenantId) !== prefix ||
      !String(threadId).includes(":")
    ) {
      throw new Error(
        "A tenant-scoped checkpoint requires a tenant-qualified thread ID",
      );
    }
    const client = await this.sourcePool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        prefix,
      ]);
      const result = await fn(saverOn(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  override getTuple(...args: Args<"getTuple">) {
    return this.scoped(configThread(args[0]), (saver) =>
      saver.getTuple(...args),
    );
  }

  override async *list(...args: Args<"list">) {
    const rows = await this.scoped(configThread(args[0]), async (saver) => {
      const checkpoints = [];
      for await (const row of saver.list(...args)) checkpoints.push(row);
      return checkpoints;
    });
    yield* rows;
  }

  override put(...args: Args<"put">) {
    return this.scoped(configThread(args[0]), (saver) => saver.put(...args));
  }

  override putWrites(...args: Args<"putWrites">) {
    return this.scoped(configThread(args[0]), (saver) =>
      saver.putWrites(...args),
    );
  }

  override deleteThread(threadId: string) {
    return this.scoped(threadId, (saver) => saver.deleteThread(threadId));
  }
}
