import {
  retrySqliteWriteTransaction,
  retrySqliteLockContention,
  runSqliteWriteTransaction,
  type SqliteDatabaseHandle,
} from "./database";
import type {
  AuditListPage,
  CompleteLdapLoginRecord,
  CompleteLocalRegistrationRecord,
  CreateLdapUserRecord,
  CreateLocalUserRecord,
  IdentityAccessRepository,
  IdentityListPage,
  StoredLdapConfiguration,
  StoredUserCredential,
} from "@autoforge/application";
import {
  DomainError,
  countSystemAdministrators,
  assertAdministratorRecoveryPreserved,
  type AuditEvent,
  type AuthenticatedIdentity,
  type BuiltInRoleDefinition,
  type ExternalIdentity,
  type Permission,
  type Project,
  type Role,
  type RoleScope,
  type SystemRoleBindingView,
  type User,
  type UserSession,
  type UserStatus,
} from "@autoforge/domain";
import {
  and,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  like,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

import { mapAuditEvent, mapProject, mapRole, mapUser, parsePermissions } from "./identity-mapper";
import {
  auditEvents,
  authBootstrapUses,
  externalIdentities,
  ldapConfigurations,
  projectRoleBindings,
  projects,
  roles,
  users,
  userSessions,
  userSystemRoles,
} from "./schema";

export class SqliteIdentityAccessRepository implements IdentityAccessRepository {
  constructor(private readonly handle: SqliteDatabaseHandle) {}

  async ensureBuiltInRoles(
    definitions: BuiltInRoleDefinition[],
    recordedAt: string,
  ): Promise<void> {
    if (!definitions.length) return;
    const existing = new Map(
      this.handle.db
        .select({
          id: roles.id,
          name: roles.name,
          description: roles.description,
          scope: roles.scope,
          builtIn: roles.builtIn,
          active: roles.active,
          permissionsJson: roles.permissionsJson,
        })
        .from(roles)
        .where(
          inArray(
            roles.id,
            definitions.map(({ id }) => id),
          ),
        )
        .all()
        .map((role) => [role.id, role]),
    );
    // An unchanged platform role does not need SQLite's writer during startup.
    const changed = definitions.flatMap((definition) => {
      const current = existing.get(definition.id);
      const permissionsJson = JSON.stringify(definition.permissions);
      return current?.name === definition.name &&
        current.description === definition.description &&
        current.scope === definition.scope &&
        current.builtIn &&
        current.active &&
        current.permissionsJson === permissionsJson
        ? []
        : [{ definition, permissionsJson }];
    });
    if (!changed.length) return;
    await retrySqliteWriteTransaction(this.handle, () => {
      for (const { definition, permissionsJson } of changed) {
        this.handle.db
          .insert(roles)
          .values({
            id: definition.id,
            key: definition.key,
            name: definition.name,
            description: definition.description,
            scope: definition.scope,
            builtIn: true,
            active: true,
            permissionsJson,
            createdAt: recordedAt,
            updatedAt: recordedAt,
          })
          .onConflictDoUpdate({
            target: roles.id,
            set: {
              name: definition.name,
              description: definition.description,
              scope: definition.scope,
              builtIn: true,
              active: true,
              permissionsJson,
              updatedAt: recordedAt,
            },
          })
          .run();
      }
    });
  }

  async hasUsers(): Promise<boolean> {
    const row = this.handle.db.select({ value: count() }).from(users).get();
    return (row?.value ?? 0) > 0;
  }

  async bootstrapAdministrator(input: {
    tokenHash: string;
    user: CreateLocalUserRecord;
    systemRoleId: string;
    projectId: string;
    projectRoleId: string;
    recordedAt: string;
  }): Promise<User | null> {
    return await retrySqliteWriteTransaction(this.handle, () => {
      const existing = this.handle.db.select({ value: count() }).from(users).get()?.value ?? 0;
      if (existing > 0) return null;
      const use = this.handle.db
        .insert(authBootstrapUses)
        .values({ tokenHash: input.tokenHash, usedAt: input.recordedAt })
        .onConflictDoNothing()
        .run();
      if (use.changes === 0) return null;
      const user = this.insertLocalUser(input.user);
      this.handle.db
        .insert(userSystemRoles)
        .values({
          userId: user.id,
          roleId: input.systemRoleId,
          source: "manual",
          assignedAt: input.recordedAt,
          assignedBy: user.id,
        })
        .run();
      this.handle.db
        .insert(projectRoleBindings)
        .values({
          userId: user.id,
          projectId: input.projectId,
          roleId: input.projectRoleId,
          source: "manual",
          assignedAt: input.recordedAt,
          assignedBy: user.id,
        })
        .run();
      return mapUser(user);
    });
  }

  async findUserByUsername(normalizedUsername: string): Promise<StoredUserCredential | null> {
    const row = this.handle.db
      .select()
      .from(users)
      .where(eq(users.normalizedUsername, normalizedUsername))
      .get();
    if (!row) return null;
    return {
      user: mapUser(row),
      ...(row.passwordHash ? { passwordHash: row.passwordHash } : {}),
    };
  }

  async findUser(userId: string): Promise<User | null> {
    const row = this.handle.db.select().from(users).where(eq(users.id, userId)).get();
    return row ? mapUser(row) : null;
  }

  async findExternalIdentity(
    providerId: string,
    subject: string,
  ): Promise<ExternalIdentity | null> {
    const row = this.handle.db
      .select()
      .from(externalIdentities)
      .where(
        and(eq(externalIdentities.providerId, providerId), eq(externalIdentities.subject, subject)),
      )
      .get();
    return row
      ? {
          id: row.id,
          userId: row.userId,
          providerId: row.providerId,
          subject: row.subject,
          directoryUsername: row.directoryUsername,
          attributes: stringRecord(row.attributesJson),
          synchronizedAt: row.synchronizedAt,
        }
      : null;
  }

  async upsertLdapUser(input: CreateLdapUserRecord): Promise<User> {
    return await retrySqliteWriteTransaction(
      this.handle,
      () => this.upsertLdapUserInTransaction(input).user,
    );
  }

  async completeLdapLogin(input: CompleteLdapLoginRecord): Promise<User> {
    return retrySqliteLockContention(() =>
      runSqliteWriteTransaction(this.handle, () => {
        const upserted = this.upsertLdapUserInTransaction(input.ldapUser);
        if (upserted.created) {
          this.insertLdapDefaultRole({
            userId: upserted.user.id,
            ...input.defaultRole,
          });
        }
        const authenticatedUser = this.createSessionAfterLoginInTransaction({
          ...input.session,
          userId: upserted.user.id,
        });
        this.insertAudit({ ...input.audit, actorId: upserted.user.id });
        return authenticatedUser;
      }),
    );
  }

  async completeLocalRegistration(input: CompleteLocalRegistrationRecord): Promise<User> {
    return retrySqliteWriteTransaction(this.handle, () => {
      if (!this.handle.db.select({ id: users.id }).from(users).limit(1).get())
        throw new DomainError("AUTH_REGISTRATION_UNAVAILABLE", "请先由管理员完成平台初始化。");
      if (
        this.handle.db
          .select({ enabled: ldapConfigurations.enabled })
          .from(ldapConfigurations)
          .where(eq(ldapConfigurations.id, "default"))
          .get()?.enabled
      )
        throw new DomainError("AUTH_REGISTRATION_UNAVAILABLE", "平台已启用 LDAP，自助注册已关闭。");
      this.insertLocalUser({ ...input.user, forcePasswordChange: false });
      this.handle.db
        .insert(projectRoleBindings)
        .values({
          userId: input.user.id,
          projectId: input.defaultRole.projectId,
          roleId: input.defaultRole.roleId,
          source: "manual",
          assignedBy: null,
          assignedAt: input.defaultRole.recordedAt,
        })
        .run();
      const user = this.createSessionAfterLoginInTransaction({
        ...input.session,
        userId: input.user.id,
      });
      this.insertAudit(input.audit);
      return user;
    });
  }

  private upsertLdapUserInTransaction(input: CreateLdapUserRecord): {
    user: User;
    created: boolean;
  } {
    const normalizedUsername = normalizeUsername(input.identity.username);
    const usernameMatch = this.handle.db
      .select()
      .from(users)
      .where(eq(users.normalizedUsername, normalizedUsername))
      .get();
    const external = this.handle.db
      .select()
      .from(externalIdentities)
      .where(
        and(
          eq(externalIdentities.providerId, input.providerId),
          eq(externalIdentities.subject, input.identity.subject),
        ),
      )
      .get();
    let userRow: typeof users.$inferSelect;
    let created = false;
    if (usernameMatch) {
      if (usernameMatch.source !== "ldap") {
        throw new DomainError(
          "IDENTITY_CONFLICT",
          "LDAP 用户名与已有账号冲突，需要管理员显式处理。",
        );
      }
      const updated = this.handle.db
        .update(users)
        .set({
          username: input.identity.username,
          normalizedUsername,
          displayName: input.identity.displayName,
          email: input.identity.email ?? null,
          ldapGroupsJson: JSON.stringify(input.identity.groupDns),
          status: "active",
          updatedAt: input.synchronizedAt,
          version: sql`${users.version} + 1`,
        })
        .where(eq(users.id, usernameMatch.id))
        .returning()
        .get();
      userRow = updated;
      if (external) {
        // Historical releases used a directory subject as the primary account key. If that
        // subject now points at a different LDAP row, keep the submitted login name authoritative
        // (the same rule as ddt-insight) and repair only the auxiliary identity link.
        this.handle.db
          .update(externalIdentities)
          .set({
            userId: usernameMatch.id,
            directoryUsername: input.identity.username,
            attributesJson: JSON.stringify(input.identity.attributes),
            synchronizedAt: input.synchronizedAt,
          })
          .where(eq(externalIdentities.id, external.id))
          .run();
      } else {
        const linkedIdentity = this.handle.db
          .select()
          .from(externalIdentities)
          .where(
            and(
              eq(externalIdentities.providerId, input.providerId),
              eq(externalIdentities.userId, usernameMatch.id),
            ),
          )
          .get();
        if (linkedIdentity) {
          this.handle.db
            .update(externalIdentities)
            .set({
              subject: input.identity.subject,
              directoryUsername: input.identity.username,
              attributesJson: JSON.stringify(input.identity.attributes),
              synchronizedAt: input.synchronizedAt,
            })
            .where(eq(externalIdentities.id, linkedIdentity.id))
            .run();
        } else {
          this.handle.db
            .insert(externalIdentities)
            .values({
              id: input.externalIdentityId,
              userId: usernameMatch.id,
              providerId: input.providerId,
              subject: input.identity.subject,
              directoryUsername: input.identity.username,
              attributesJson: JSON.stringify(input.identity.attributes),
              synchronizedAt: input.synchronizedAt,
            })
            .run();
        }
      }
    } else if (external) {
      const updated = this.handle.db
        .update(users)
        .set({
          username: input.identity.username,
          normalizedUsername,
          displayName: input.identity.displayName,
          email: input.identity.email ?? null,
          ldapGroupsJson: JSON.stringify(input.identity.groupDns),
          status: "active",
          updatedAt: input.synchronizedAt,
          version: sql`${users.version} + 1`,
        })
        .where(and(eq(users.id, external.userId), eq(users.source, "ldap")))
        .returning()
        .get();
      if (!updated) throw new DomainError("IDENTITY_CONFLICT", "LDAP 身份关联的用户无效。");
      userRow = updated;
      this.handle.db
        .update(externalIdentities)
        .set({
          directoryUsername: input.identity.username,
          attributesJson: JSON.stringify(input.identity.attributes),
          synchronizedAt: input.synchronizedAt,
        })
        .where(eq(externalIdentities.id, external.id))
        .run();
    } else {
      created = true;
      userRow = this.handle.db
        .insert(users)
        .values({
          id: input.userId,
          username: input.identity.username,
          normalizedUsername,
          displayName: input.identity.displayName,
          email: input.identity.email ?? null,
          ldapGroupsJson: JSON.stringify(input.identity.groupDns),
          source: "ldap",
          status: "active",
          passwordHash: null,
          passwordUpdatedAt: null,
          forcePasswordChange: false,
          failedLoginAttempts: 0,
          lockedUntil: null,
          lastLoginAt: null,
          createdAt: input.synchronizedAt,
          updatedAt: input.synchronizedAt,
          version: 1,
        })
        .returning()
        .get();
      this.handle.db
        .insert(externalIdentities)
        .values({
          id: input.externalIdentityId,
          userId: input.userId,
          providerId: input.providerId,
          subject: input.identity.subject,
          directoryUsername: input.identity.username,
          attributesJson: JSON.stringify(input.identity.attributes),
          synchronizedAt: input.synchronizedAt,
        })
        .run();
    }
    return { user: mapUser(userRow), created };
  }

  async recordLoginFailure(
    userId: string,
    failedAttempts: number,
    lockedUntil: string | undefined,
    recordedAt: string,
  ): Promise<void> {
    await retrySqliteLockContention(() =>
      this.handle.db
        .update(users)
        .set({
          failedLoginAttempts: failedAttempts,
          lockedUntil: lockedUntil ?? null,
          updatedAt: recordedAt,
          version: sql`${users.version} + 1`,
        })
        .where(eq(users.id, userId))
        .run(),
    );
  }

  async createSessionAfterLogin(input: {
    id: string;
    userId: string;
    tokenHash: string;
    createdAt: string;
    expiresAt: string;
  }): Promise<User> {
    return await retrySqliteWriteTransaction(this.handle, () =>
      this.createSessionAfterLoginInTransaction(input),
    );
  }

  private createSessionAfterLoginInTransaction(input: {
    id: string;
    userId: string;
    tokenHash: string;
    createdAt: string;
    expiresAt: string;
  }): User {
    const user = this.handle.db
      .update(users)
      .set({
        failedLoginAttempts: 0,
        lockedUntil: null,
        lastLoginAt: input.createdAt,
        updatedAt: input.createdAt,
        version: sql`${users.version} + 1`,
      })
      .where(and(eq(users.id, input.userId), eq(users.status, "active")))
      .returning()
      .get();
    if (!user) throw new DomainError("AUTHENTICATION_FAILED", "用户名或密码无效。");
    this.handle.db
      .insert(userSessions)
      .values({
        id: input.id,
        userId: input.userId,
        tokenHash: input.tokenHash,
        expiresAt: input.expiresAt,
        lastSeenAt: input.createdAt,
        createdAt: input.createdAt,
        revokedAt: null,
      })
      .run();
    return mapUser(user);
  }

  async resolveSession(tokenHash: string, now: string): Promise<AuthenticatedIdentity | null> {
    const session = this.handle.db
      .select()
      .from(userSessions)
      .where(
        and(
          eq(userSessions.tokenHash, tokenHash),
          isNull(userSessions.revokedAt),
          gt(userSessions.expiresAt, now),
        ),
      )
      .get();
    if (!session) return null;
    const user = this.handle.db.select().from(users).where(eq(users.id, session.userId)).get();
    if (!user || user.status !== "active") return null;
    const systemRows = this.handle.db
      .select({ permissionsJson: roles.permissionsJson })
      .from(userSystemRoles)
      .innerJoin(
        roles,
        and(
          eq(roles.id, userSystemRoles.roleId),
          eq(roles.active, true),
          eq(roles.scope, "system"),
        ),
      )
      .where(eq(userSystemRoles.userId, user.id))
      .all();
    const projectRows = this.handle.db
      .select({ projectId: projectRoleBindings.projectId, permissionsJson: roles.permissionsJson })
      .from(projectRoleBindings)
      .innerJoin(
        roles,
        and(
          eq(roles.id, projectRoleBindings.roleId),
          eq(roles.active, true),
          eq(roles.scope, "project"),
        ),
      )
      .where(eq(projectRoleBindings.userId, user.id))
      .all();
    const projectPermissions: Record<string, Permission[]> = {};
    for (const row of projectRows) {
      projectPermissions[row.projectId] = mergePermissions(
        projectPermissions[row.projectId] ?? [],
        parsePermissions(row.permissionsJson),
      );
    }
    // Authentication must stay read-only during bulk writes. The explicit session
    // refresh heartbeat persists activity and expiry without locking every page GET.
    return {
      user: mapUser(user),
      sessionId: session.id,
      systemPermissions: mergePermissions(
        [],
        systemRows.flatMap((row) => parsePermissions(row.permissionsJson)),
      ),
      projectPermissions,
    };
  }

  async renewSession(input: Parameters<IdentityAccessRepository["renewSession"]>[0]) {
    const renewed = await retrySqliteLockContention(() =>
      this.handle.db
        .update(userSessions)
        .set({ lastSeenAt: input.refreshedAt, expiresAt: input.expiresAt })
        .where(
          and(
            eq(userSessions.id, input.sessionId),
            isNull(userSessions.revokedAt),
            gt(userSessions.expiresAt, input.refreshedAt),
          ),
        )
        .run(),
    );
    return renewed.changes === 1;
  }

  async revokeSession(sessionId: string, revokedAt: string): Promise<void> {
    await retrySqliteLockContention(() =>
      this.handle.db
        .update(userSessions)
        .set({ revokedAt })
        .where(and(eq(userSessions.id, sessionId), isNull(userSessions.revokedAt)))
        .run(),
    );
  }

  async revokeUserSessions(userId: string, revokedAt: string): Promise<void> {
    await retrySqliteLockContention(() =>
      this.handle.db
        .update(userSessions)
        .set({ revokedAt })
        .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)))
        .run(),
    );
  }

  async revokeUserSessionsForRole(roleId: string, revokedAt: string): Promise<void> {
    const systemUserIds = this.handle.db
      .select({ userId: userSystemRoles.userId })
      .from(userSystemRoles)
      .where(eq(userSystemRoles.roleId, roleId))
      .all()
      .map((row) => row.userId);
    const projectUserIds = this.handle.db
      .select({ userId: projectRoleBindings.userId })
      .from(projectRoleBindings)
      .where(eq(projectRoleBindings.roleId, roleId))
      .all()
      .map((row) => row.userId);
    const userIds = [...new Set([...systemUserIds, ...projectUserIds])];
    if (userIds.length === 0) return;
    await retrySqliteLockContention(() =>
      this.handle.db
        .update(userSessions)
        .set({ revokedAt })
        .where(and(inArray(userSessions.userId, userIds), isNull(userSessions.revokedAt)))
        .run(),
    );
  }

  async listUserSessions(userId: string, now: string): Promise<UserSession[]> {
    return this.handle.db
      .select()
      .from(userSessions)
      .where(
        and(
          eq(userSessions.userId, userId),
          isNull(userSessions.revokedAt),
          gt(userSessions.expiresAt, now),
        ),
      )
      .orderBy(desc(userSessions.lastSeenAt))
      .all()
      .map(mapUserSession);
  }

  async findSession(sessionId: string): Promise<UserSession | null> {
    const row = this.handle.db
      .select()
      .from(userSessions)
      .where(eq(userSessions.id, sessionId))
      .get();
    return row ? mapUserSession(row) : null;
  }

  async listUsers(input: {
    query?: string;
    analysisProjectId?: string;
    userId?: string;
    source?: "local" | "ldap";
    cursor?: string;
    limit: number;
  }): Promise<IdentityListPage> {
    const conditions: SQL[] = [];
    if (input.userId) conditions.push(eq(users.id, input.userId));
    if (input.analysisProjectId) {
      conditions.push(eq(users.status, "active"));
      for (const permission of ["run.read", "analysis.manage"]) {
        conditions.push(sql`EXISTS (
          SELECT 1 FROM roles role
          WHERE role.active=1
            AND EXISTS (SELECT 1 FROM json_each(role.permissions_json) WHERE value=${permission})
            AND (EXISTS (SELECT 1 FROM user_system_roles binding
                         WHERE binding.user_id=${users.id} AND binding.role_id=role.id)
              OR EXISTS (SELECT 1 FROM project_role_bindings binding
                         WHERE binding.user_id=${users.id} AND binding.role_id=role.id
                           AND binding.project_id=${input.analysisProjectId}))
        )`);
      }
    }
    if (input.query) {
      const pattern = `%${input.query.trim()}%`;
      const search = or(like(users.username, pattern), like(users.displayName, pattern));
      if (search) conditions.push(search);
    }
    if (input.source) conditions.push(eq(users.source, input.source));
    if (input.cursor) conditions.push(lt(users.id, input.cursor));
    const rows = this.handle.db
      .select()
      .from(users)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(users.id))
      .limit(input.limit + 1)
      .all();
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      items: page.map(mapUser),
      ...(rows.length > input.limit && last ? { nextCursor: last.id } : {}),
    };
  }

  async createLocalUser(record: CreateLocalUserRecord): Promise<User> {
    return retrySqliteWriteTransaction(this.handle, () => mapUser(this.insertLocalUser(record)));
  }

  async updateUserStatus(userId: string, status: UserStatus, updatedAt: string): Promise<User> {
    return await retrySqliteWriteTransaction(this.handle, () => {
      const administratorsBefore = this.countRecoveryAdministrators();
      const row = this.handle.db
        .update(users)
        .set({
          status,
          ...(status === "active" ? { failedLoginAttempts: 0, lockedUntil: null } : {}),
          updatedAt,
          version: sql`${users.version} + 1`,
        })
        .where(eq(users.id, userId))
        .returning()
        .get();
      if (!row) throw new DomainError("USER_NOT_FOUND", "指定用户不存在。");
      this.assertRecoveryPreserved(administratorsBefore);
      return mapUser(row);
    });
  }

  async resetPassword(
    userId: string,
    passwordHash: string,
    forcePasswordChange: boolean,
    updatedAt: string,
  ): Promise<User> {
    const row = await retrySqliteLockContention(() =>
      this.handle.db
        .update(users)
        .set({
          passwordHash,
          passwordUpdatedAt: updatedAt,
          forcePasswordChange,
          failedLoginAttempts: 0,
          lockedUntil: null,
          updatedAt,
          version: sql`${users.version} + 1`,
        })
        .where(and(eq(users.id, userId), eq(users.source, "local")))
        .returning()
        .get(),
    );
    if (!row) throw new DomainError("USER_NOT_FOUND", "指定本地用户不存在。");
    return mapUser(row);
  }

  async listRoles(): Promise<Role[]> {
    return this.handle.db.select().from(roles).orderBy(roles.scope, roles.key).all().map(mapRole);
  }

  async findRole(roleId: string): Promise<Role | null> {
    const row = this.handle.db.select().from(roles).where(eq(roles.id, roleId)).get();
    return row ? mapRole(row) : null;
  }

  async createRole(input: {
    id: string;
    key: string;
    name: string;
    description: string;
    scope: RoleScope;
    permissions: Permission[];
    createdAt: string;
  }): Promise<Role> {
    const conflict = this.handle.db
      .select({ id: roles.id })
      .from(roles)
      .where(eq(roles.key, input.key))
      .get();
    if (conflict) throw new DomainError("ROLE_CONFLICT", "角色标识已存在。");
    const row = await retrySqliteLockContention(() =>
      this.handle.db
        .insert(roles)
        .values({
          id: input.id,
          key: input.key,
          name: input.name,
          description: input.description,
          scope: input.scope,
          builtIn: false,
          active: true,
          permissionsJson: JSON.stringify(input.permissions),
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        })
        .returning()
        .get(),
    );
    return mapRole(row);
  }

  async updateRole(input: {
    id: string;
    name?: string;
    description?: string;
    scope?: RoleScope;
    permissions?: Permission[];
    active?: boolean;
    updatedAt: string;
  }): Promise<Role> {
    return retrySqliteWriteTransaction(this.handle, () => {
      const administratorsBefore = this.countRecoveryAdministrators();
      const current = this.handle.db.select().from(roles).where(eq(roles.id, input.id)).get();
      if (current && input.scope && current.scope !== input.scope)
        throw new DomainError("ROLE_SCOPE_INVALID", "已有角色不能切换系统/项目范围。");
      const row = this.handle.db
        .update(roles)
        .set({
          ...(input.name ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.scope ? { scope: input.scope } : {}),
          ...(input.permissions ? { permissionsJson: JSON.stringify(input.permissions) } : {}),
          ...(input.active !== undefined ? { active: input.active } : {}),
          updatedAt: input.updatedAt,
        })
        .where(and(eq(roles.id, input.id), eq(roles.builtIn, false)))
        .returning()
        .get();
      if (!row) throw new DomainError("ROLE_NOT_FOUND", "指定自定义角色不存在。");
      this.assertRecoveryPreserved(administratorsBefore);
      return mapRole(row);
    });
  }

  async deleteRole(roleId: string): Promise<boolean> {
    const referenced =
      (this.handle.db
        .select({ value: count() })
        .from(userSystemRoles)
        .where(eq(userSystemRoles.roleId, roleId))
        .get()?.value ?? 0) +
      (this.handle.db
        .select({ value: count() })
        .from(projectRoleBindings)
        .where(eq(projectRoleBindings.roleId, roleId))
        .get()?.value ?? 0);
    if (referenced > 0) throw new DomainError("ROLE_IN_USE", "仍被分配的角色不能删除。");
    return (
      (
        await retrySqliteLockContention(() =>
          this.handle.db
            .delete(roles)
            .where(and(eq(roles.id, roleId), eq(roles.builtIn, false)))
            .run(),
        )
      ).changes > 0
    );
  }

  async assignSystemRole(
    userId: string,
    roleId: string,
    actorId: string,
    assignedAt: string,
  ): Promise<void> {
    await retrySqliteLockContention(() =>
      this.handle.db
        .insert(userSystemRoles)
        .values({ userId, roleId, source: "manual", assignedAt, assignedBy: actorId })
        .onConflictDoUpdate({
          target: [userSystemRoles.userId, userSystemRoles.roleId],
          set: { source: "manual", assignedAt, assignedBy: actorId },
        })
        .run(),
    );
  }

  async assignProjectRole(input: {
    userId: string;
    projectId: string;
    roleId: string;
    actorId: string;
    assignedAt: string;
  }): Promise<void> {
    await retrySqliteLockContention(() =>
      this.handle.db
        .insert(projectRoleBindings)
        .values({
          userId: input.userId,
          projectId: input.projectId,
          roleId: input.roleId,
          source: "manual",
          assignedAt: input.assignedAt,
          assignedBy: input.actorId,
        })
        .onConflictDoUpdate({
          target: [
            projectRoleBindings.userId,
            projectRoleBindings.projectId,
            projectRoleBindings.roleId,
          ],
          set: { source: "manual", assignedAt: input.assignedAt, assignedBy: input.actorId },
        })
        .run(),
    );
  }

  async removeSystemRole(userId: string, roleId: string): Promise<boolean> {
    return await retrySqliteWriteTransaction(this.handle, () => {
      const administratorsBefore = this.countRecoveryAdministrators();
      const removed =
        this.handle.db
          .delete(userSystemRoles)
          .where(and(eq(userSystemRoles.userId, userId), eq(userSystemRoles.roleId, roleId)))
          .run().changes > 0;
      this.assertRecoveryPreserved(administratorsBefore);
      return removed;
    });
  }

  async removeProjectRole(userId: string, projectId: string, roleId: string): Promise<boolean> {
    return (
      (
        await retrySqliteLockContention(() =>
          this.handle.db
            .delete(projectRoleBindings)
            .where(
              and(
                eq(projectRoleBindings.userId, userId),
                eq(projectRoleBindings.projectId, projectId),
                eq(projectRoleBindings.roleId, roleId),
              ),
            )
            .run(),
        )
      ).changes > 0
    );
  }

  async listProjectMemberships(
    projectId: string,
    page?: { afterUserId?: string; query?: string; limit: number },
  ): Promise<Array<{ user: User; roleIds: string[] }>> {
    const pageUsers = page
      ? this.handle.db
          .selectDistinct({ id: users.id })
          .from(users)
          .innerJoin(projectRoleBindings, eq(projectRoleBindings.userId, users.id))
          .where(
            and(
              eq(projectRoleBindings.projectId, projectId),
              ...(page.afterUserId ? [sql`${users.id} > ${page.afterUserId}`] : []),
              ...(page.query
                ? [
                    sql`instr(lower(${users.displayName} || ' ' || ${users.username}), ${page.query.toLowerCase()}) > 0`,
                  ]
                : []),
            ),
          )
          .orderBy(users.id)
          .limit(Math.max(1, Math.min(page.limit, 201)))
      : undefined;
    const rows = this.handle.db
      .select({ user: users, roleId: projectRoleBindings.roleId })
      .from(projectRoleBindings)
      .innerJoin(users, eq(users.id, projectRoleBindings.userId))
      .where(
        and(
          eq(projectRoleBindings.projectId, projectId),
          ...(pageUsers ? [inArray(users.id, pageUsers)] : []),
        ),
      )
      .orderBy(page ? users.id : users.displayName)
      .all();
    const memberships = new Map<string, { user: User; roleIds: string[] }>();
    for (const row of rows) {
      const membership = memberships.get(row.user.id) ?? { user: mapUser(row.user), roleIds: [] };
      membership.roleIds.push(row.roleId);
      memberships.set(row.user.id, membership);
    }
    return [...memberships.values()];
  }

  async listProjects(projectIds?: readonly string[]): Promise<Project[]> {
    if (projectIds?.length === 0) return [];
    return this.handle.db
      .select()
      .from(projects)
      .where(projectIds ? inArray(projects.id, [...projectIds]) : undefined)
      .orderBy(projects.name)
      .all()
      .map(mapProject);
  }

  async createProject(input: {
    id: string;
    name: string;
    slug: string;
    ownerUserId?: string;
    createdAt: string;
  }): Promise<Project> {
    const row = await retrySqliteLockContention(() =>
      this.handle.db
        .insert(projects)
        .values({
          id: input.id,
          name: input.name,
          slug: input.slug,
          isDefault: false,
          archived: false,
          ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        })
        .returning()
        .get(),
    );
    return mapProject(row);
  }

  async renameProject(input: {
    projectId: string;
    name: string;
    updatedAt: string;
  }): Promise<Project> {
    const row = await retrySqliteLockContention(() =>
      this.handle.db
        .update(projects)
        .set({ name: input.name, updatedAt: input.updatedAt })
        .where(and(eq(projects.id, input.projectId), eq(projects.archived, false)))
        .returning()
        .get(),
    );
    if (!row) throw new DomainError("PROJECT_NOT_RENAMABLE", "项目不存在或已归档，请刷新后重试。");
    return mapProject(row);
  }

  async archiveProject(projectId: string, archivedAt: string): Promise<Project> {
    const row = await retrySqliteLockContention(() =>
      this.handle.db
        .update(projects)
        .set({ archived: true, updatedAt: archivedAt })
        .where(eq(projects.id, projectId))
        .returning()
        .get(),
    );
    if (!row) throw new DomainError("PROJECT_NOT_FOUND", "指定项目不存在。");
    return mapProject(row);
  }

  async transferProjectOwner(input: {
    projectId: string;
    ownerUserId: string;
    updatedAt: string;
  }): Promise<Project> {
    const row = await retrySqliteLockContention(() =>
      this.handle.db
        .update(projects)
        .set({ ownerUserId: input.ownerUserId, updatedAt: input.updatedAt })
        .where(eq(projects.id, input.projectId))
        .returning()
        .get(),
    );
    if (!row) throw new DomainError("PROJECT_NOT_FOUND", "指定项目不存在。");
    return mapProject(row);
  }

  async listSystemRoleBindingsForActiveUsers(): Promise<SystemRoleBindingView[]> {
    return this.activeSystemBindings();
  }

  private activeSystemBindings(): SystemRoleBindingView[] {
    const rows = this.handle.db
      .select({
        userId: userSystemRoles.userId,
        roleId: userSystemRoles.roleId,
        permissionsJson: roles.permissionsJson,
      })
      .from(userSystemRoles)
      .innerJoin(roles, eq(roles.id, userSystemRoles.roleId))
      .innerJoin(users, eq(users.id, userSystemRoles.userId))
      .where(and(eq(users.status, "active"), eq(roles.active, true), eq(roles.scope, "system")))
      .all();
    return rows.map((row) => ({
      userId: row.userId,
      roleId: row.roleId,
      permissions: parsePermissions(row.permissionsJson),
    }));
  }

  async listSystemRoleBindings(
    userIds?: readonly string[],
    page?: { afterUserId?: string; limit: number },
  ): Promise<Array<{ userId: string; roleId: string }>> {
    if (page) {
      const ids = this.handle.client
        .prepare(
          "SELECT DISTINCT user_id AS id FROM user_system_roles WHERE user_id>? ORDER BY user_id LIMIT ?",
        )
        .all(page.afterUserId ?? "", Math.min(201, Math.max(1, page.limit))) as Array<{
        id: string;
      }>;
      return this.listSystemRoleBindings(ids.map((row) => row.id));
    }
    if (userIds?.length === 0) return [];
    return this.handle.db
      .select({ userId: userSystemRoles.userId, roleId: userSystemRoles.roleId })
      .from(userSystemRoles)
      .where(userIds ? inArray(userSystemRoles.userId, [...userIds]) : undefined)
      .orderBy(userSystemRoles.userId, userSystemRoles.roleId)
      .all();
  }

  async listUserProjectRoleBindings(userIds: readonly string[], projectIds?: readonly string[]) {
    if (!userIds.length || projectIds?.length === 0) return [];
    if (userIds.length > 200) throw new Error("User role lookup exceeds page size.");
    return this.handle.db
      .select({
        projectId: projectRoleBindings.projectId,
        userId: projectRoleBindings.userId,
        roleId: projectRoleBindings.roleId,
      })
      .from(projectRoleBindings)
      .where(
        and(
          inArray(projectRoleBindings.userId, [...userIds]),
          ...(projectIds ? [inArray(projectRoleBindings.projectId, [...projectIds])] : []),
        ),
      )
      .all();
  }

  async getLdapConfiguration(): Promise<StoredLdapConfiguration | null> {
    const row = this.handle.db
      .select()
      .from(ldapConfigurations)
      .where(eq(ldapConfigurations.id, "default"))
      .get();
    if (!row) return null;
    try {
      return mapLdapConfiguration(row);
    } catch (error) {
      throw new DomainError(
        "LDAP_CONFIGURATION_INVALID",
        "已保存的 LDAP 配置无法读取，请由管理员重新保存目录配置。",
        { cause: error },
      );
    }
  }

  async saveLdapConfiguration(
    input: Omit<StoredLdapConfiguration, "createdAt" | "updatedAt" | "version"> & {
      updatedAt: string;
    },
  ): Promise<StoredLdapConfiguration> {
    const row = await retrySqliteLockContention(() =>
      this.handle.db
        .insert(ldapConfigurations)
        .values(ldapConfigurationValues(input, input.updatedAt))
        .onConflictDoUpdate({
          target: ldapConfigurations.id,
          set: {
            ...ldapConfigurationValues(input, input.updatedAt),
            version: sql`${ldapConfigurations.version} + 1`,
          },
        })
        .returning()
        .get(),
    );
    return mapLdapConfiguration(row);
  }

  private insertLdapDefaultRole(input: {
    userId: string;
    roleId: string;
    projectId?: string;
    recordedAt: string;
  }): void {
    if (input.projectId) {
      this.handle.db
        .insert(projectRoleBindings)
        .values({
          userId: input.userId,
          projectId: input.projectId,
          roleId: input.roleId,
          source: "ldap",
          assignedAt: input.recordedAt,
          assignedBy: null,
        })
        .onConflictDoNothing()
        .run();
      return;
    }
    this.handle.db
      .insert(userSystemRoles)
      .values({
        userId: input.userId,
        roleId: input.roleId,
        source: "ldap",
        assignedAt: input.recordedAt,
        assignedBy: null,
      })
      .onConflictDoNothing()
      .run();
  }

  async appendAudit(event: AuditEvent, options?: { onDuplicate: "ignore" }): Promise<void> {
    await retrySqliteLockContention(() => this.insertAudit(event, options));
  }

  private insertAudit(event: AuditEvent, options?: { onDuplicate: "ignore" }): void {
    const insert = this.handle.db.insert(auditEvents).values({
      id: event.id,
      actorType: event.actorType,
      actorId: event.actorId ?? null,
      action: event.action,
      resourceType: event.resourceType,
      resourceId: event.resourceId ?? null,
      projectId: event.projectId ?? null,
      result: event.result,
      requestId: event.requestId ?? null,
      detailsJson: JSON.stringify(event.details),
      recordedAt: event.recordedAt,
    });
    if (options?.onDuplicate === "ignore")
      insert.onConflictDoNothing({ target: auditEvents.id }).run();
    else insert.run();
  }

  async listAudit(input: {
    actions?: readonly string[];
    query?: string;
    queryActions?: readonly string[];
    projectIds?: readonly string[];
    includeUnscoped?: boolean;
    actorId?: string;
    action?: string;
    resourceType?: string;
    result?: AuditEvent["result"];
    recordedAfter?: string;
    recordedBefore?: string;
    cursor?: string;
    limit: number;
  }): Promise<AuditListPage> {
    if (input.projectIds?.length === 0 || input.actions?.length === 0) return { items: [] };
    const conditions: SQL[] = [];
    if (input.actions) conditions.push(inArray(auditEvents.action, [...input.actions]));
    if (input.query) {
      const pattern = auditSearchPattern(input.query);
      conditions.push(
        or(
          sql`${auditEvents.detailsJson} LIKE ${pattern} ESCAPE '\\'`,
          sql`${auditEvents.resourceId} LIKE ${pattern} ESCAPE '\\'`,
          sql`${auditEvents.actorId} IN (SELECT id FROM users WHERE display_name LIKE ${pattern} ESCAPE '\\' OR username LIKE ${pattern} ESCAPE '\\')`,
          input.queryActions?.length
            ? inArray(auditEvents.action, [...input.queryActions])
            : sql`0 = 1`,
        )!,
      );
    }
    if (input.projectIds) {
      const scoped = inArray(auditEvents.projectId, [...input.projectIds]);
      conditions.push(input.includeUnscoped ? or(scoped, isNull(auditEvents.projectId))! : scoped);
    }
    if (input.actorId) conditions.push(eq(auditEvents.actorId, input.actorId));
    if (input.action) conditions.push(eq(auditEvents.action, input.action));
    if (input.resourceType) conditions.push(eq(auditEvents.resourceType, input.resourceType));
    if (input.result) conditions.push(eq(auditEvents.result, input.result));
    if (input.recordedAfter) conditions.push(gt(auditEvents.recordedAt, input.recordedAfter));
    if (input.recordedBefore) conditions.push(lt(auditEvents.recordedAt, input.recordedBefore));
    if (input.cursor) conditions.push(lt(auditEvents.id, input.cursor));
    const rows = this.handle.db
      .select()
      .from(auditEvents)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(auditEvents.recordedAt), desc(auditEvents.id))
      .limit(input.limit + 1)
      .all();
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      items: page.map(mapAuditEvent),
      ...(rows.length > input.limit && last ? { nextCursor: last.id } : {}),
    };
  }

  private insertLocalUser(record: CreateLocalUserRecord) {
    const user = this.handle.db
      .insert(users)
      .values({
        id: record.id,
        username: record.username,
        normalizedUsername: record.normalizedUsername,
        displayName: record.displayName,
        email: record.email ?? null,
        source: "local",
        status: "active",
        passwordHash: record.passwordHash,
        passwordUpdatedAt: record.createdAt,
        forcePasswordChange: record.forcePasswordChange,
        failedLoginAttempts: 0,
        lockedUntil: null,
        lastLoginAt: null,
        createdAt: record.createdAt,
        updatedAt: record.createdAt,
        version: 1,
      })
      .onConflictDoNothing({ target: users.normalizedUsername })
      .returning()
      .get();
    if (!user) throw new DomainError("USER_CONFLICT", "用户名已存在。");
    return user;
  }

  private countRecoveryAdministrators(): number {
    return countSystemAdministrators(this.activeSystemBindings());
  }

  private assertRecoveryPreserved(before: number): void {
    assertAdministratorRecoveryPreserved(before, this.countRecoveryAdministrators());
  }
}

function mapUserSession(row: typeof userSessions.$inferSelect): UserSession {
  return {
    id: row.id,
    userId: row.userId,
    expiresAt: row.expiresAt,
    lastSeenAt: row.lastSeenAt,
    createdAt: row.createdAt,
    ...(row.revokedAt ? { revokedAt: row.revokedAt } : {}),
  };
}

function ldapConfigurationValues(
  input: Omit<StoredLdapConfiguration, "createdAt" | "updatedAt" | "version"> & {
    updatedAt: string;
  },
  createdAt: string,
) {
  const transportMode = ldapTransportMode(input.url);
  return {
    id: "default",
    enabled: input.enabled,
    urlsJson: JSON.stringify(input.url ? [input.url] : []),
    tlsMode: transportMode === "ldaps" ? ("ldaps" as const) : ("starttls" as const),
    transportMode,
    verifyTlsCertificate: input.tlsRejectUnauthorized,
    caPem: null,
    connectTimeoutMs: input.connectTimeoutMs,
    operationTimeoutMs: input.connectTimeoutMs,
    pageSize: 500,
    maximumUsers: 5_000,
    synchronizationIntervalMinutes: 0,
    bindDn: input.bindDn,
    bindPasswordEncrypted: input.bindPasswordEncrypted ?? null,
    userBaseDn: input.userBaseDn,
    userFilter: input.userFilter,
    userIdAttribute: "uid",
    usernameAttribute: "uid",
    displayNameAttribute: input.displayNameAttribute,
    emailAttribute: input.mailAttribute,
    groupBaseDn: input.groupSearchBase || null,
    groupFilter: input.groupSearchFilter || null,
    groupMemberAttribute: input.groupAttribute || "memberOf",
    groupAttribute: input.groupAttribute,
    groupNameAttribute: input.groupNameAttribute,
    defaultRole: input.defaultRole,
    createdAt,
    updatedAt: input.updatedAt,
    updatedBy: input.updatedBy,
    version: 1,
  };
}

function mapLdapConfiguration(
  row: typeof ldapConfigurations.$inferSelect,
): StoredLdapConfiguration {
  return {
    // DDT Insight does not support StartTLS. Disable historical StartTLS rows instead of silently
    // downgrading them to plaintext; an administrator must save an explicit ldap:// or ldaps:// URL.
    enabled: row.transportMode === "starttls" ? false : row.enabled,
    url: stringArray(row.urlsJson)[0] ?? "",
    tlsRejectUnauthorized: row.verifyTlsCertificate,
    connectTimeoutMs: row.connectTimeoutMs,
    bindDn: row.bindDn,
    ...(row.bindPasswordEncrypted ? { bindPasswordEncrypted: row.bindPasswordEncrypted } : {}),
    userBaseDn: row.userBaseDn,
    userFilter: row.userFilter,
    displayNameAttribute: row.displayNameAttribute,
    mailAttribute: row.emailAttribute,
    groupAttribute: row.groupAttribute,
    groupSearchBase: row.groupBaseDn ?? "",
    groupSearchFilter: row.groupFilter ?? "(member={{userDn}})",
    groupNameAttribute: row.groupNameAttribute,
    defaultRole: row.defaultRole,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy,
    version: row.version,
  };
}

function ldapTransportMode(url: string): "ldaps" | "plain" {
  return url.toLocaleLowerCase("en-US").startsWith("ldaps://") ? "ldaps" : "plain";
}

function mergePermissions(current: Permission[], incoming: Permission[]): Permission[] {
  return [...new Set([...current, ...incoming])].sort();
}

function stringArray(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed)
    ? parsed.filter((value): value is string => typeof value === "string")
    : [];
}

function stringRecord(json: string): Record<string, string> {
  const parsed: unknown = JSON.parse(json);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

function normalizeUsername(username: string): string {
  return username.trim().normalize("NFKC").toLocaleLowerCase("en-US");
}
import { auditSearchPattern } from "./audit-search";
