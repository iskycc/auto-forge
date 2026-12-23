import {
  updateVersionRuntimeEditorsSchema,
  type VersionRuntimeEditorAccount,
} from "@autoforge/contracts";
import {
  DomainError,
  AuthorizationDeniedError,
  hasPermission,
  projectIdsForContext,
  type AuthenticatedIdentity,
  type User,
} from "@autoforge/domain";
import type {
  IdentityAccessRepository,
  ProjectStructureRepository,
  VersionRuntimeTarget,
} from "./ports";

function isApiToken(actor: AuthenticatedIdentity) {
  return actor.sessionId.startsWith("api-token:");
}

/** Keep resource viewing within the projects that the user can enter from the workspace. */
export function requireProjectRuntimeRead(actor: AuthenticatedIdentity, projectId: string) {
  const allowed = isApiToken(actor)
    ? hasPermission(actor, "project.read", projectId) ||
      hasPermission(actor, "project.manage", projectId)
    : (projectIdsForContext(actor)?.includes(projectId) ?? true);
  if (!allowed) throw new DomainError("AUTH_FORBIDDEN", "当前账号无权查看此项目的执行资源。");
}

export class VersionRuntimeAccessService {
  constructor(
    private readonly structures: Pick<
      ProjectStructureRepository,
      "readVersionRuntimeEditors" | "listEditableRuntimeVersionIds" | "saveVersionRuntimeEditors"
    >,
    private readonly identities: Pick<IdentityAccessRepository, "findUser" | "listUsers">,
  ) {}

  async delegatedVersions(actor: AuthenticatedIdentity, projectId: string) {
    requireProjectRuntimeRead(actor, projectId);
    return isApiToken(actor)
      ? []
      : this.structures.listEditableRuntimeVersionIds(projectId, actor.user.id);
  }

  async permissions(actor: AuthenticatedIdentity, target: VersionRuntimeTarget) {
    requireProjectRuntimeRead(actor, target.projectId);
    const version = await this.version(target);
    const canManage = hasPermission(actor, "project.manage", target.projectId);
    const delegated = !canManage && !isApiToken(actor) && version.userIds.includes(actor.user.id);
    return {
      canManage,
      delegated,
      writable: version.status === "active" && (canManage || delegated),
      status: version.status,
    };
  }

  async authorizeUpdate(actor: AuthenticatedIdentity, target: VersionRuntimeTarget) {
    const access = await this.permissions(actor, target);
    if (access.status === "archived")
      throw new DomainError("PROJECT_VERSION_ARCHIVED", "已归档的版本不能更新执行资源或触发构建。");
    if (!access.writable)
      throw new DomainError("AUTH_FORBIDDEN", "需要项目管理权限或进入此版本的执行资源白名单。");
    return access.delegated ? { delegatedUserId: actor.user.id } : {};
  }

  async listEditors(actor: AuthenticatedIdentity, target: VersionRuntimeTarget) {
    requireResourceManager(actor, target.projectId);
    const { revision, userIds } = await this.version(target);
    const accounts = await Promise.all(userIds.map((id) => this.identities.findUser(id)));
    return { revision, items: accounts.flatMap((user) => (user ? [editorAccount(user)] : [])) };
  }

  async searchEditors(actor: AuthenticatedIdentity, target: VersionRuntimeTarget, query: string) {
    requireResourceManager(actor, target.projectId);
    await this.version(target);
    const { items } = await this.identities.listUsers({ query, limit: 20 });
    return { items: items.filter(({ status }) => status === "active").map(editorAccount) };
  }

  async saveEditors(actor: AuthenticatedIdentity, target: VersionRuntimeTarget, input: unknown) {
    requireResourceManager(actor, target.projectId);
    const draft = updateVersionRuntimeEditorsSchema.parse(input);
    const version = await this.version(target);
    if (version.status === "archived")
      throw new DomainError("PROJECT_VERSION_ARCHIVED", "已归档的版本不能修改白名单。");
    if (version.revision !== draft.expectedRevision) throw editorsRevisionConflict();
    const alreadyAllowed = new Set(version.userIds);
    const accounts = await Promise.all(draft.userIds.map((id) => this.identities.findUser(id)));
    if (
      accounts.some((user) => !user || (user.status !== "active" && !alreadyAllowed.has(user.id)))
    )
      throw new DomainError("VALIDATION_FAILED", "请选择仍可使用的现有账号。");
    const revision = await this.structures.saveVersionRuntimeEditors({ ...target, ...draft });
    if (revision === null) throw editorsRevisionConflict();
    return { revision, items: accounts.flatMap((user) => (user ? [editorAccount(user)] : [])) };
  }

  private async version(target: VersionRuntimeTarget) {
    const version = await this.structures.readVersionRuntimeEditors(target);
    if (!version) throw new DomainError("PROJECT_VERSION_NOT_FOUND", "指定的项目版本不存在。");
    return version;
  }
}

function requireResourceManager(actor: AuthenticatedIdentity, projectId: string) {
  if (!hasPermission(actor, "project.manage", projectId))
    throw new AuthorizationDeniedError(actor, "project.manage", projectId);
}

function editorAccount({ id, username, displayName, status }: User): VersionRuntimeEditorAccount {
  return { id, username, displayName, status };
}

function editorsRevisionConflict() {
  return new DomainError(
    "PROJECT_VERSION_RUNTIME_EDITORS_REVISION_CONFLICT",
    "当前版本的白名单已更新，请刷新后重试。",
  );
}
