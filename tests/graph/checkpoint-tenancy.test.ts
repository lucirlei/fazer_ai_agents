import { expect, test } from "bun:test";
import { emptyCheckpoint } from "@langchain/langgraph-checkpoint";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { Pool } from "pg";
import config from "@/config";
import {
  enableCheckpointTenancy,
  enterCheckpointMaintenance,
  TenantCheckpointSaver,
} from "@/graph/checkpoint-tenancy";

const connectionString = process.env.TEST_APP_DATABASE_URL;

// Enabling the mode persists policies in the test database. Run this file alone with
// MULTI_TENANT_ENABLED=true and use a dedicated test database for that run.
test.skipIf(!connectionString || !config.multiTenantEnabled)(
  "checkpoint RLS fences runtime reads and writes and permits explicit fleet maintenance",
  async () => {
    const pool = new Pool({ connectionString, max: 1 });
    try {
      await new PostgresSaver(pool, undefined, { schema: "langgraph" }).setup();
      expect(await enableCheckpointTenancy(pool, true)).toBe(true);
      const saver = new TenantCheckpointSaver(pool);
      const a = `101:playground:1:${crypto.randomUUID()}`;
      const b = `102:playground:1:${crypto.randomUUID()}`;
      const aConfig = { configurable: { thread_id: a } };
      const bConfig = { configurable: { thread_id: b } };
      const metadata = { source: "input" as const, step: -1, parents: {} };
      await Promise.all([
        saver.put(aConfig, emptyCheckpoint(), metadata, {}),
        saver.put(bConfig, emptyCheckpoint(), metadata, {}),
      ]);
      expect(
        (await saver.getTuple(aConfig))?.config.configurable?.thread_id,
      ).toBe(a);
      expect(
        (await saver.getTuple(bConfig))?.config.configurable?.thread_id,
      ).toBe(b);
      expect(
        (await pool.query("SELECT thread_id FROM langgraph.checkpoints")).rows,
      ).toEqual([]);

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', '101', true)");
        const { rows } = await client.query(
          "SELECT thread_id FROM langgraph.checkpoints WHERE thread_id IN ($1, $2)",
          [a, b],
        );
        expect(rows).toEqual([{ thread_id: a }]);
        await expect(
          client.query(
            "UPDATE langgraph.checkpoints SET thread_id = $1 WHERE thread_id = $2",
            [b, a],
          ),
        ).rejects.toThrow("row-level security");
        await client.query("ROLLBACK");

        await client.query("BEGIN");
        await enterCheckpointMaintenance(pool, client);
        const result = await client.query(
          "SELECT thread_id FROM langgraph.checkpoints WHERE thread_id IN ($1, $2) ORDER BY thread_id",
          [a, b],
        );
        expect(result.rows).toEqual([{ thread_id: a }, { thread_id: b }]);
        await client.query("COMMIT");
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
      await saver.deleteThread(a);
      expect(await saver.getTuple(aConfig)).toBeUndefined();
      expect(await saver.getTuple(bConfig)).toBeDefined();
      await saver.deleteThread(b);
    } finally {
      await pool.end();
    }
  },
);
