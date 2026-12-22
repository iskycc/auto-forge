import type { AiSqlStatement } from "./ai-analysis-repository";
import { SqlAiAgentRepository } from "./ai-agent-repository";
import {
  retrySqliteLockContention,
  runSqliteWriteTransaction,
  type SqliteDatabaseHandle,
} from "./database";

export class SqliteAiAgentRepository extends SqlAiAgentRepository {
  constructor(handle: SqliteDatabaseHandle) {
    const execute = (statement: AiSqlStatement) => {
      const prepared = handle.client.prepare(statement.text);
      if (prepared.reader) return prepared.all(...statement.values) as Record<string, unknown>[];
      prepared.run(...statement.values);
      return [];
    };
    super(
      (statement) => retrySqliteLockContention(() => execute(statement)),
      (statements) =>
        retrySqliteLockContention(() =>
          runSqliteWriteTransaction(handle, () => statements.map(execute)),
        ),
      "sqlite",
    );
  }
}
