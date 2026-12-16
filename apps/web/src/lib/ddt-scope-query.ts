import type { DdtScope } from "@autoforge/domain";

export function ddtScopeParameters(scope: DdtScope): URLSearchParams {
  const query = new URLSearchParams({
    projectId: scope.projectId,
    projectVersionId: scope.projectVersionId,
    testStageId: scope.testStageId,
  });
  if (scope.caseKind) query.set("caseKind", scope.caseKind);
  return query;
}
