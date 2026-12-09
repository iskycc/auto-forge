import {
  caseSuiteLockEditorsStorageSchema,
  type CaseSuiteLockEditorAccount,
} from "@autoforge/contracts";
import { DomainError } from "@autoforge/domain";
import { sql } from "drizzle-orm";

export function serializeCaseSuiteLockEditors(userIds: readonly string[]): string {
  return JSON.stringify(
    caseSuiteLockEditorsStorageSchema.parse({ schemaVersion: 1, userIds: [...userIds].sort() }),
  );
}

export const EMPTY_CASE_SUITE_LOCK_EDITORS = serializeCaseSuiteLockEditors([]);

export function readCaseSuiteLockEditors(lockedBy: string | null, json: string) {
  return lockedBy && json !== EMPTY_CASE_SUITE_LOCK_EDITORS
    ? { lockEditorIds: caseSuiteLockEditorsStorageSchema.parse(JSON.parse(json)).userIds }
    : {};
}

export type StoredCaseSuiteWriteState = {
  status: "active" | "archived";
  locked_by: string | null;
  lock_editors_json: string;
};

export function caseSuiteWriteState(row: StoredCaseSuiteWriteState | undefined) {
  return (
    row && {
      status: row.status,
      lockedBy: row.locked_by,
      ...readCaseSuiteLockEditors(row.locked_by, row.lock_editors_json),
    }
  );
}

const lockEditorAccounts = sql`SELECT id, username, display_name AS "displayName", status FROM users`;

export function caseSuiteLockEditorAccountsById(userIds: readonly string[]) {
  return sql`${lockEditorAccounts} WHERE id IN (${sql.join(
    userIds.map((id) => sql`${id}`),
    sql`, `,
  )})
    ORDER BY username, id`;
}

export function searchCaseSuiteLockEditorAccounts(ownerId: string, query: string, limit: number) {
  const pattern = `%${query.toLocaleLowerCase("en-US").replace(/[!%_]/gu, "!$&")}%`;
  return sql`${lockEditorAccounts}
    WHERE status='active' AND id<>${ownerId}
      AND (lower(username) LIKE ${pattern} ESCAPE '!' OR lower(display_name) LIKE ${pattern} ESCAPE '!')
    ORDER BY username, id LIMIT ${limit}`;
}

export function validateCaseSuiteLockEditorAccounts(
  userIds: readonly string[],
  accounts: readonly CaseSuiteLockEditorAccount[],
  ownerId: string,
  existing: readonly string[],
): void {
  const byId = new Map(accounts.map((account) => [account.id, account]));
  for (const id of userIds) {
    const account = byId.get(id);
    if (id === ownerId || !account || (account.status !== "active" && !existing.includes(id)))
      throw new DomainError("VALIDATION_FAILED", "请从搜索结果选择已启用的用户，锁定人无需添加。");
  }
}
