import type { AiSqlStatement } from "./ai-analysis-repository";
import { SqlAiAgentRepository } from "./ai-agent-repository";
import type { PostgresDatabaseHandle } from "./postgres-database";
import { runPostgresTransaction } from "./postgres-transaction";

export class PostgresAiAgentRepository extends SqlAiAgentRepository {
  constructor(handle: PostgresDatabaseHandle) {
    const bind = (statement: AiSqlStatement) => {
      let parameter = 0;
      return {
        text: statement.text.replaceAll("?", () => `$${++parameter}`),
        values: statement.values,
      };
    };
    super(
      async (statement) => {
        await handle.ready;
        return (await handle.pool.query(bind(statement))).rows;
      },
      async (statements) => {
        await handle.ready;
        return runPostgresTransaction(handle, async (client) => {
          const results: Record<string, unknown>[][] = [];
          for (const statement of statements)
            results.push((await client.query(bind(statement))).rows);
          return results;
        });
      },
      "postgres",
    );
  }
}
