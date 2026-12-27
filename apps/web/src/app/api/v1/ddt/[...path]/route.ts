import { hasPermissionInAnyScope } from "@autoforge/domain";
import { readReadyModel } from "@/lib/read-ready-model";
import {
  createSingleCaseRunInputSchema,
  DDT_CELL_MAX_TEXT_LENGTH,
  bulkDdtCaseIdsInputSchema,
  bulkUpdateDdtCasesInputSchema,
  confirmDdtImportInputSchema,
  ddtCaseListInputSchema,
  ddtValueSearchInputSchema,
  ddtValueSearchPageSchema,
  ddtValueReplacementInputSchema,
  ddtValueReplacementPreviewSchema,
  ddtValueReplacementResultSchema,
  ddtValueReplacementScopeSchema,
  ddtImportFilesQuerySchema,
  ddtImportCaseIdsSchema,
  ddtCategoryIdsSchema,
  inheritDdtCasesInputSchema,
  ddtInheritancePageSchema,
  resolveDdtImportColumnsInputSchema,
  setDdtSrExecutionClassInputSchema,
  setDdtSrCategoryInputSchema,
  saveDdtRequirementCategoryInputSchema,
  deleteDdtRequirementCategoryInputSchema,
  changeDdtExecutionClassRangeInputSchema,
  ddtExecutionMappingListInputSchema,
  failureAnalysisHistoryPageSchema,
  updateDdtCaseInputSchema,
  upsertDdtTemplateInputSchema,
  ddtRecycleGroupsInputSchema,
  ddtRecycleGroupPageSchema,
  ddtRecycleCasesInputSchema,
  ddtRecyclePurgeInputSchema,
  ddtRecyclePurgePageSchema,
  ddtScopeClearInputSchema,
  ddtScopeClearPreviewSchema,
  ddtScopeClearPageSchema,
} from "@autoforge/contracts";
import type { AuthenticatedIdentity, DdtScope, Permission } from "@autoforge/domain";
import { loadDdtCaseDetail } from "@/lib/load-ddt-case-detail";
import { DomainError } from "@autoforge/domain";
import { prepareDdtExportFile } from "@/lib/ddt-export-file";
import { readRunBatchExportFile } from "@/lib/run-batch-export-file";
import { ddtExportSelectionSchema as exportSchema } from "@/lib/ddt-case-reads";
import { prepareDdtJourneyExport } from "@/lib/ddt-journey-export";
import { ddtExportFilename, exportContentDisposition } from "@/lib/export-filename";
import { Readable } from "node:stream";
import { join } from "node:path";
import { NextResponse } from "next/server";
import { z } from "zod";

import { apiErrorResponse, readDdtUploads, readJsonBody } from "@/lib/api-response";
import {
  authenticateRequest,
  authorizedProjectScope,
  requestId,
  requireSameOrigin,
} from "@/lib/auth";
import { authorizeDdtScope, ddtScopeQuery } from "@/lib/ddt-api";
import { workDispatcher } from "@/lib/work-runtime";

export const runtime = "nodejs";

type Context = { params: Promise<{ path: string[] }> };

const restoreHistorySchema = z.object({
  snapshot: z.enum(["before", "after"]).default("after"),
});

export async function GET(request: Request, context: Context): Promise<NextResponse> {
  const currentRequestId = requestId(request);
  try {
    const identity = await authenticateRequest(request);
    const url = new URL(request.url);
    const { scope, services, labels } = await authorizeDdtScope(identity, "case.read", url);
    const path = await pathSegments(context);

    if (matches(path, "clear")) {
      authorizedProjectScope(identity, "case.manage", scope.projectId);
      authorizedProjectScope(identity, "case_suite.manage", scope.projectId);
      const dispatcher = workDispatcher();
      if (!dispatcher?.clearDdtScope)
        throw new DomainError("PLATFORM_BUSY", "清空用例服务暂时不可用，请稍后重试。");
      return NextResponse.json(
        ddtScopeClearPreviewSchema.parse(
          await dispatcher.clearDdtScope({ operation: "preview", scope }, request.signal),
        ),
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }

    if (matches(path, "value-search")) {
      const keywords = url.searchParams.getAll("keyword");
      const input = ddtValueSearchInputSchema.parse({
        ...scope,
        ...(keywords.length > 1 ? { keywords } : { keyword: keywords[0] ?? "" }),
        cursor: url.searchParams.get("cursor") ?? undefined,
        limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
        indexOffset: url.searchParams.has("indexOffset")
          ? Number(url.searchParams.get("indexOffset"))
          : undefined,
      });
      const dispatcher = workDispatcher();
      if (!dispatcher?.searchDdtValues)
        throw new DomainError("PLATFORM_BUSY", "检索服务暂时不可用，请稍后重试。");
      return NextResponse.json(
        ddtValueSearchPageSchema.parse(await dispatcher.searchDdtValues(input, request.signal)),
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }

    if (matches(path, "dashboard"))
      return NextResponse.json(
        await readReadyModel(
          services.readModels,
          { kind: "ddt_dashboard", ...scope, statisticsVersion: 2 },
          request.signal,
        ),
      );
    if (matches(path, "groups")) {
      return NextResponse.json({
        items: await services.ddtCases.groups(
          scope,
          url.searchParams.get("query") ?? undefined,
          boundedLimit(url, 100, 500),
        ),
      });
    }
    if (matches(path, "sr-mappings") || matches(path, "execution-range")) {
      const query = ddtExecutionMappingListInputSchema.parse({
        onlyUnlinked: url.searchParams.get("onlyUnlinked") ?? undefined,
        query: url.searchParams.get("query") ?? "",
        cursor: url.searchParams.get("cursor") ?? undefined,
        limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
      });
      return NextResponse.json(
        matches(path, "sr-mappings")
          ? await services.ddtCases.srExecutionMappings(scope, {
              onlyUnlinked: query.onlyUnlinked,
              query: query.query,
              limit: query.limit,
              ...(query.cursor ? { cursor: query.cursor } : {}),
            })
          : await services.ddtCases.executionClassRange(scope, {
              query: query.query,
              limit: query.limit,
              ...(query.cursor ? { cursor: query.cursor } : {}),
            }),
      );
    }
    if (matches(path, "requirement-categories")) {
      const categoryIds = url.searchParams.has("categoryId")
        ? ddtCategoryIdsSchema.parse(url.searchParams.getAll("categoryId"))
        : undefined;
      const query = ddtExecutionMappingListInputSchema.parse({
        query: url.searchParams.get("query") ?? "",
        cursor: url.searchParams.get("cursor") ?? undefined,
        limit: boundedLimit(url, 60, 100),
      });
      return NextResponse.json(
        await services.ddtCases.requirementCategories(scope, {
          ...(categoryIds ? { categoryIds } : {}),
          query: query.query,
          limit: query.limit,
          ...(query.cursor ? { cursor: query.cursor } : {}),
        }),
      );
    }
    if (matches(path, "execution-classes")) {
      return NextResponse.json({
        items: await services.ddtCases.executionClasses(
          scope,
          url.searchParams.get("query") ?? undefined,
          boundedLimit(url, 50, 100),
        ),
      });
    }
    if (matches(path, "cases")) {
      const input = ddtCaseListInputSchema.parse({
        ...(url.searchParams.has("categoryId")
          ? { categoryIds: url.searchParams.getAll("categoryId") }
          : {}),
        ...scope,
        query: url.searchParams.get("query") ?? undefined,
        queryMatch: url.searchParams.get("queryMatch") ?? undefined,
        srNum: url.searchParams.get("srNum") ?? undefined,
        sourceName: url.searchParams.get("sourceName") ?? undefined,
        cursor: url.searchParams.get("cursor") ?? undefined,
        limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
        filters: parseFilters(url.searchParams.get("filters")),
      });
      return NextResponse.json(await services.ddtCases.list(input));
    }
    if (path[0] === "cases" && path[1] && path.length === 2) {
      return NextResponse.json(await services.ddtCases.get(scope, path[1]));
    }
    if (isCaseAction(path, "workspace")) {
      return NextResponse.json(await loadDdtCaseDetail(services, identity, scope, path[1]!), {
        headers: { "Cache-Control": "private, no-store" },
      });
    }
    if (isCaseAction(path, "summary")) {
      return NextResponse.json(await services.ddtCases.getSummary(scope, path[1]!), {
        headers: { "Cache-Control": "private, no-store" },
      });
    }
    if (isCaseAction(path, "executions") || isCaseAction(path, "failure-analyses")) {
      const query = z
        .object({
          cursor: z.string().min(1).max(1_024).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(20),
        })
        .parse(Object.fromEntries(url.searchParams));
      const item = await services.ddtCases.getSummary(scope, path[1]!);
      const result =
        path[2] === "executions"
          ? await services.ddtCases.listExecutionHistory(scope, item.caseId, {
              limit: query.limit,
              ...(query.cursor ? { cursor: query.cursor } : {}),
              includeRunnerNames: hasPermissionInAnyScope(identity, "runner.read"),
            })
          : failureAnalysisHistoryPageSchema.parse(
              await services.failureAnalysis.listCaseHistory({
                projectId: scope.projectId,
                caseDefinitionId: item.id,
                limit: query.limit,
                ...(query.cursor ? { cursor: query.cursor } : {}),
              }),
            );
      return NextResponse.json(result, { headers: { "Cache-Control": "private, no-store" } });
    }
    if (path[0] === "cases" && path[1] && path[2] === "history" && path.length === 3) {
      return NextResponse.json(
        await services.ddtCases.history(
          scope,
          path[1],
          url.searchParams.get("cursor") ?? undefined,
          boundedLimit(url, 30, 100),
        ),
      );
    }
    if (matches(path, "templates")) {
      return NextResponse.json({ items: await services.ddtCases.templates(scope) });
    }
    if (matches(path, "recycle", "groups")) {
      const input = ddtRecycleGroupsInputSchema.parse({
        ...scope,
        cursor: url.searchParams.get("cursor") ?? undefined,
        limit: boundedLimit(url, 30, 100),
      });
      return NextResponse.json(
        ddtRecycleGroupPageSchema.parse(await services.ddtCases.deletedGroups(input)),
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    if (matches(path, "recycle")) {
      const input = ddtRecycleCasesInputSchema.parse({
        ...scope,
        srNum: url.searchParams.get("srNum") ?? undefined,
        query: url.searchParams.get("query") ?? undefined,
        cursor: url.searchParams.get("cursor") ?? undefined,
        limit: boundedLimit(url, 60, 100),
      });
      return NextResponse.json(
        await services.ddtCases.listDeleted(
          scope,
          input.query,
          input.cursor,
          input.limit,
          input.srNum,
        ),
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    if (matches(path, "imports")) {
      return NextResponse.json(
        await services.ddtImports[
          url.searchParams.get("view") === "summary" ? "listSummaries" : "list"
        ](scope, url.searchParams.get("cursor") ?? undefined, boundedLimit(url, 50, 100)),
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    if (path[0] === "imports" && path[1] && path[2] === "files" && path.length === 3) {
      const query = ddtImportFilesQuerySchema.parse({
        cursor: url.searchParams.get("cursor") ?? undefined,
        limit: url.searchParams.get("limit") ?? undefined,
      });
      return NextResponse.json(
        await services.ddtImports.files(scope, path[1], {
          limit: query.limit,
          ...(query.cursor ? { cursor: query.cursor } : {}),
        }),
        {
          headers: { "Cache-Control": "private, no-store" },
        },
      );
    }
    if (path[0] === "imports" && path[1] && path.length <= 3) {
      const job = await services.ddtImports.get(path[1], [scope.projectId]);
      assertJobScope(job, scope);
      if (path[2] === "case-ids") {
        return NextResponse.json(
          ddtImportCaseIdsSchema.parse({
            items: await services.ddtImports.caseIds(path[1], [scope.projectId]),
          }),
          { headers: { "Cache-Control": "private, no-store" } },
        );
      }
      if (path.length === 2) return NextResponse.json(job);
    }
    if (matches(path, "export")) {
      const selection = exportSchema.parse({
        ...(url.searchParams.has("categoryId")
          ? { categoryIds: url.searchParams.getAll("categoryId") }
          : {}),
        caseIds: url.searchParams.getAll("caseId"),
        srNum: url.searchParams.get("srNum") ?? undefined,
      });
      return await exportResponse(
        services.ddtCases.exportPages(scope, exportSelection(selection), request.signal),
        request.signal,
        join(services.configurationStore.paths.dataDirectory, "tmp", "exports"),
        ddtExportFilename({
          caseKind: scope.caseKind,
          versionName: labels.version,
          stageName: labels.stage,
          selection,
          exportedAt: services.clock.now(),
          timeZone: services.configurationStore.read().web.timeZone,
        }),
      );
    }
    throw routeNotFound();
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}

export async function HEAD(request: Request, context: Context): Promise<NextResponse> {
  const response = await GET(request, context);
  await response.body?.cancel();
  return new NextResponse(null, { status: response.status, headers: response.headers });
}

export async function POST(request: Request, context: Context): Promise<NextResponse> {
  const requestedPath = await pathSegments(context);
  const permission = isCaseAction(requestedPath, "execute")
    ? "run.create"
    : matches(requestedPath, "cases", "search") || matches(requestedPath, "export")
      ? "case.read"
      : "case.manage";
  return mutate(
    request,
    context,
    permission,
    async ({ identity, scope, services, labels, path, currentRequestId }) => {
      if (matches(path, "value-replacement")) {
        const replacementScope = ddtValueReplacementScopeSchema.parse(scope);
        // A JSON escape may use six bytes per UTF-16 code unit.
        const input = ddtValueReplacementInputSchema.parse(
          await readJsonBody(request, 12 * DDT_CELL_MAX_TEXT_LENGTH + 64 * 1_024),
        );
        const dispatcher = workDispatcher();
        if (!dispatcher?.replaceDdtValues)
          throw new DomainError("PLATFORM_BUSY", "字段值替换服务暂时不可用，请稍后重试。");
        const payload = await dispatcher.replaceDdtValues(
          { scope: replacementScope, input, actorId: ddtActorId(identity) },
          request.signal,
        );
        const headers = { "Cache-Control": "private, no-store" };
        if (input.operation === "preview")
          return NextResponse.json(ddtValueReplacementPreviewSchema.parse(payload), { headers });
        const result = ddtValueReplacementResultSchema.parse(payload);
        await audit(identity, services, scope, currentRequestId, "ddt_case.replace_values", {
          caseKind: replacementScope.caseKind,
          ...result,
        });
        return NextResponse.json(result, { headers });
      }
      if (matches(path, "cases", "inherit")) {
        const input = inheritDdtCasesInputSchema.parse(await readJsonBody(request, 8 * 1_024));
        const source = {
          projectId: scope.projectId,
          projectVersionId: input.sourceProjectVersionId,
          testStageId: input.sourceTestStageId,
        };
        const { labels } = await authorizeDdtScope(
          identity,
          "case.read",
          new URL(`?${ddtScopeQuery(source)}`, request.url),
        );
        const dispatcher = workDispatcher();
        if (!dispatcher?.inheritDdtCases)
          throw new DomainError("PLATFORM_BUSY", "继承服务暂时不可用，请稍后重试。");
        const result = ddtInheritancePageSchema.parse(
          await dispatcher.inheritDdtCases(
            {
              scope,
              input,
              sourceName: `继承自 ${labels.version} / ${labels.stage}`,
              ...(ddtActorId(identity) ? { actorId: ddtActorId(identity) } : {}),
            },
            request.signal,
          ),
        );
        if (result.inheritedCount > 0) await services.readModels.invalidate(scope.projectId);
        await audit(identity, services, scope, currentRequestId, "ddt_case.inherit_version", {
          sourceProjectVersionId: input.sourceProjectVersionId,
          sourceTestStageId: input.sourceTestStageId,
          inheritedCount: result.inheritedCount,
          skippedCount: result.skippedCount,
        });
        return NextResponse.json(result);
      }
      if (isCaseAction(path, "execute")) {
        const input = createSingleCaseRunInputSchema.parse(await readJsonBody(request, 64 * 1_024));
        const batch = await services.runBatches.createSingleDdtCase(scope, path[1]!, input, {
          username: identity.user.username,
          source: identity.user.source,
        });
        await services.identityAccess.recordAuthorizedOperation(identity, {
          action: "execution.single_ddt_case_create",
          resourceType: "run_batch",
          resourceId: batch.id,
          projectId: scope.projectId,
          requestId: currentRequestId,
          details: {
            caseId: path[1]!,
            projectVersionId: scope.projectVersionId,
            testStageId: scope.testStageId,
            delaySeconds: input.delaySeconds,
          },
        });
        return NextResponse.json(batch, { status: 201 });
      }
      if (matches(path, "cases", "search")) {
        const body = z
          .object({
            caseIds: ddtCaseListInputSchema.shape.caseIds,
            query: z.string().trim().max(512).optional(),
            srNum: z.string().trim().max(512).optional(),
            sourceName: z.string().trim().max(512).optional(),
            cursor: z.string().max(1_024).optional(),
            limit: z.number().int().min(1).max(200).default(60),
            filters: ddtCaseListInputSchema.shape.filters,
          })
          .parse(await readJsonBody(request, 512 * 1_024));
        return NextResponse.json(
          await services.ddtCases.list(ddtCaseListInputSchema.parse({ ...scope, ...body })),
        );
      }
      if (matches(path, "cases", "bulk-update")) {
        const input = bulkUpdateDdtCasesInputSchema.parse(
          await readJsonBody(request, 4 * 1_024 * 1_024),
        );
        const result = await services.ddtCases.bulkUpdate(
          scope,
          input.caseIds,
          input.field,
          input.value,
          input.stepName,
          ddtActorId(identity),
        );
        await audit(identity, services, scope, currentRequestId, "ddt_case.bulk_update", result);
        return NextResponse.json(result);
      }
      if (matches(path, "cases", "execution-class")) {
        throw new DomainError(
          "DDT_SR_MAPPING_REQUIRED",
          "逐条用例关联已停用，请在 SR 测试类关联页面按 SR 设置执行类。",
        );
      }
      if (matches(path, "requirement-categories")) {
        const input = saveDdtRequirementCategoryInputSchema.parse(
          await readJsonBody(request, 8 * 1_024),
        );
        const saved = await services.ddtCases.saveRequirementCategory(scope, {
          name: input.name,
          className: input.className,
          expectedRevision: input.expectedRevision,
          ...(input.id ? { id: input.id } : {}),
        });
        await audit(identity, services, scope, currentRequestId, "ddt_category.save", {
          ...input,
          ...saved,
        });
        return NextResponse.json(saved);
      }
      if (matches(path, "requirement-categories", "delete")) {
        const input = deleteDdtRequirementCategoryInputSchema.parse(
          await readJsonBody(request, 8 * 1_024),
        );
        await services.ddtCases.deleteRequirementCategory(scope, input);
        await audit(identity, services, scope, currentRequestId, "ddt_category.delete", input);
        return NextResponse.json({ saved: true });
      }
      if (matches(path, "sr-categories")) {
        const input = setDdtSrCategoryInputSchema.parse(await readJsonBody(request, 8 * 1_024));
        await services.ddtCases.setSrCategory(scope, input);
        await audit(identity, services, scope, currentRequestId, "ddt_sr.category", input);
        return NextResponse.json({ saved: true });
      }
      if (matches(path, "sr-mappings")) {
        const input = setDdtSrExecutionClassInputSchema.parse(
          await readJsonBody(request, 8 * 1_024),
        );
        await services.ddtCases.setSrExecutionClass(scope, input);
        await audit(identity, services, scope, currentRequestId, "ddt_sr.execution_class", input);
        return NextResponse.json({ saved: true });
      }
      if (matches(path, "execution-range")) {
        const input = changeDdtExecutionClassRangeInputSchema.parse(
          await readJsonBody(request, 8 * 1_024),
        );
        await services.ddtCases.changeExecutionClassRange(scope, input);
        await audit(
          identity,
          services,
          scope,
          currentRequestId,
          "ddt_execution_range.update",
          input,
        );
        return NextResponse.json({ saved: true });
      }
      if (matches(path, "cases", "bulk-delete")) {
        const input = bulkDdtCaseIdsInputSchema.parse(
          await readJsonBody(request, 4 * 1_024 * 1_024),
        );
        const deletedCount = await services.ddtCases.trash(
          scope,
          input.caseIds,
          ddtActorId(identity),
        );
        await audit(identity, services, scope, currentRequestId, "ddt_case.trash", {
          deletedCount,
        });
        return NextResponse.json({ deletedCount });
      }
      if (matches(path, "templates")) {
        const input = upsertDdtTemplateInputSchema.parse(await readJsonBody(request, 256 * 1_024));
        const template = await services.ddtCases.writeTemplate(
          scope,
          input,
          undefined,
          ddtActorId(identity),
        );
        await audit(identity, services, scope, currentRequestId, "ddt_template.create", {
          templateId: template.id,
        });
        return NextResponse.json(template, { status: 201 });
      }
      if (matches(path, "imports", "preview")) {
        const maximumFiles = services.configurationStore.read().limits.ddtImportFileLimit;
        const job = await services.ddtImports.preview(
          { ...scope, caseKind: scope.caseKind ?? "standard" },
          await readDdtUploads(request, maximumFiles),
          ddtActorId(identity),
        );
        await audit(identity, services, scope, currentRequestId, "ddt_import.preview", {
          jobId: job.id,
          totalFiles: job.totalFiles,
        });
        return NextResponse.json(job, { status: 201 });
      }
      if (path[0] === "imports" && path[1] && path[2] === "resolve-columns") {
        const input = resolveDdtImportColumnsInputSchema.parse(
          await readJsonBody(request, 2 * 1_024 * 1_024),
        );
        const current = await services.ddtImports.get(path[1], [scope.projectId]);
        assertJobScope(current, scope);
        const job = await services.ddtImports.resolveColumnConflicts(
          path[1],
          input.columnResolutions,
          [scope.projectId],
        );
        await audit(identity, services, scope, currentRequestId, "ddt_import.resolve_columns", {
          jobId: job.id,
          resolvedColumnCount: input.columnResolutions.length,
        });
        return NextResponse.json(job);
      }
      if (path[0] === "imports" && path[1] && path[2] === "confirm") {
        const input = confirmDdtImportInputSchema.parse(await readJsonBody(request, 16 * 1_024));
        const current = await services.ddtImports.get(path[1], [scope.projectId]);
        assertJobScope(current, scope);
        const job = await services.ddtImports.confirm(
          path[1],
          input.conflictStrategy,
          [scope.projectId],
          input.overwriteReason,
          ddtActorId(identity),
        );
        await audit(identity, services, scope, currentRequestId, "ddt_import.confirm", {
          jobId: job.id,
          conflictStrategy: input.conflictStrategy,
        });
        return NextResponse.json(job);
      }
      if (path[0] === "imports" && path[1] && path[2] === "cancel") {
        const current = await services.ddtImports.get(path[1], [scope.projectId]);
        assertJobScope(current, scope);
        const job = await services.ddtImports.cancel(path[1], [scope.projectId]);
        await audit(identity, services, scope, currentRequestId, "ddt_import.cancel", {
          jobId: job.id,
        });
        return NextResponse.json(job);
      }
      if (
        path[0] === "cases" &&
        path[1] &&
        path[2] === "history" &&
        path[3] &&
        path[4] === "restore"
      ) {
        const input = restoreHistorySchema.parse(await readJsonBody(request, 16 * 1_024));
        const item = await services.ddtCases.restoreHistory(
          scope,
          path[1],
          path[3],
          input.snapshot,
          ddtActorId(identity),
        );
        await audit(identity, services, scope, currentRequestId, "ddt_case.history_restore", {
          caseId: item.caseId,
          historyId: path[3],
        });
        return NextResponse.json(item);
      }
      if (path[0] === "recycle" && path[1] && path[2] === "restore") {
        const item = await services.ddtCases.restoreDeleted(scope, path[1], ddtActorId(identity));
        await audit(identity, services, scope, currentRequestId, "ddt_case.recycle_restore", {
          caseId: item.caseId,
        });
        return NextResponse.json(item);
      }
      if (matches(path, "export")) {
        const selection = exportSchema.parse(await readJsonBody(request, 4 * 1_024 * 1_024));
        return await exportResponse(
          services.ddtCases.exportPages(scope, exportSelection(selection), request.signal),
          request.signal,
          join(services.configurationStore.paths.dataDirectory, "tmp", "exports"),
          ddtExportFilename({
            caseKind: scope.caseKind,
            versionName: labels.version,
            stageName: labels.stage,
            selection,
            exportedAt: services.clock.now(),
            timeZone: services.configurationStore.read().web.timeZone,
          }),
        );
      }
      throw routeNotFound();
    },
  );
}

export async function PATCH(request: Request, context: Context): Promise<NextResponse> {
  return mutate(
    request,
    context,
    "case.manage",
    async ({ identity, scope, services, path, currentRequestId }) => {
      if (path[0] === "cases" && path[1] && path.length === 2) {
        const input = updateDdtCaseInputSchema.parse(
          await readJsonBody(request, 8 * 1_024 * 1_024),
        );
        const item = await services.ddtCases.update(
          scope,
          path[1],
          input.expectedRevision,
          input.data,
          ddtActorId(identity),
        );
        await audit(identity, services, scope, currentRequestId, "ddt_case.update", {
          caseId: item.caseId,
        });
        return NextResponse.json(item);
      }
      if (path[0] === "templates" && path[1] && path.length === 2) {
        const input = upsertDdtTemplateInputSchema.parse(await readJsonBody(request, 256 * 1_024));
        const template = await services.ddtCases.writeTemplate(
          scope,
          input,
          path[1],
          ddtActorId(identity),
        );
        await audit(identity, services, scope, currentRequestId, "ddt_template.update", {
          templateId: template.id,
        });
        return NextResponse.json(template);
      }
      throw routeNotFound();
    },
  );
}

export async function DELETE(request: Request, context: Context): Promise<NextResponse> {
  return mutate(
    request,
    context,
    "case.manage",
    async ({ identity, scope, services, path, currentRequestId }) => {
      if (matches(path, "clear")) {
        authorizedProjectScope(identity, "case_suite.manage", scope.projectId);
        const input = ddtScopeClearInputSchema.parse(await readJsonBody(request, 4096));
        const dispatcher = workDispatcher();
        if (!dispatcher?.clearDdtScope)
          throw new DomainError("PLATFORM_BUSY", "清空用例服务暂时不可用，请稍后重试。");
        const userId = ddtActorId(identity);
        return NextResponse.json(
          ddtScopeClearPageSchema.parse(
            await dispatcher.clearDdtScope(
              {
                operation: "clear",
                scope,
                input,
                requestId: currentRequestId,
                actor: { ...(userId ? { userId } : {}), principalId: identity.user.id },
              },
              request.signal,
            ),
          ),
        );
      }
      if (path[0] === "cases" && path[1] && path.length === 2) {
        const deletedCount = await services.ddtCases.trash(scope, [path[1]], ddtActorId(identity));
        await audit(identity, services, scope, currentRequestId, "ddt_case.trash", {
          deletedCount,
        });
        return NextResponse.json({ deletedCount });
      }
      if (path[0] === "templates" && path[1] && path.length === 2) {
        const revision = z.coerce
          .number()
          .int()
          .min(1)
          .parse(new URL(request.url).searchParams.get("revision"));
        await services.ddtCases.deleteTemplate(scope, path[1], revision);
        await audit(identity, services, scope, currentRequestId, "ddt_template.delete", {
          templateId: path[1],
        });
        return new NextResponse(null, { status: 204 });
      }
      if (path[0] === "recycle" && path[1] && path.length === 2) {
        await services.ddtCases.purgeDeleted(scope, path[1]);
        await audit(identity, services, scope, currentRequestId, "ddt_case.recycle_purge", {
          recycleId: path[1],
        });
        return new NextResponse(null, { status: 204 });
      }
      if (matches(path, "recycle")) {
        const input = ddtRecyclePurgeInputSchema.parse(await readJsonBody(request, 2 * 1_024));
        const dispatcher = workDispatcher();
        if (!dispatcher?.purgeDdtRecyclePage)
          throw new DomainError("PLATFORM_BUSY", "清空回收站服务暂时不可用，请稍后重试。");
        const result = ddtRecyclePurgePageSchema.parse(
          await dispatcher.purgeDdtRecyclePage({ scope, input }, request.signal),
        );
        await audit(identity, services, scope, currentRequestId, "ddt_case.recycle_clear", {
          deletedCount: result.deletedCount,
          deletedBefore: result.deletedBefore,
        });
        if (result.deletedCount) await services.readModels.invalidate(scope.projectId);
        return NextResponse.json(result);
      }
      throw routeNotFound();
    },
  );
}

async function mutate(
  request: Request,
  context: Context,
  permission: Permission,
  operation: (input: Awaited<ReturnType<typeof mutationContext>>) => Promise<NextResponse>,
): Promise<NextResponse> {
  const currentRequestId = requestId(request);
  try {
    requireSameOrigin(request);
    return await operation(await mutationContext(request, context, currentRequestId, permission));
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}

async function mutationContext(
  request: Request,
  context: Context,
  currentRequestId: string,
  permission: Permission,
) {
  const identity = await authenticateRequest(request);
  const { scope, services, labels } = await authorizeDdtScope(
    identity,
    permission,
    new URL(request.url),
  );
  return { identity, scope, services, labels, path: await pathSegments(context), currentRequestId };
}

async function pathSegments(context: Context): Promise<string[]> {
  return (await context.params).path;
}

function matches(path: string[], ...expected: string[]): boolean {
  return path.length === expected.length && expected.every((part, index) => path[index] === part);
}

function isCaseAction(path: string[], action: string): boolean {
  return path.length === 3 && path[0] === "cases" && Boolean(path[1]) && path[2] === action;
}

function boundedLimit(url: URL, fallback: number, maximum: number): number {
  const input = Number(url.searchParams.get("limit") ?? fallback);
  return Number.isInteger(input) ? Math.min(Math.max(input, 1), maximum) : fallback;
}

function parseFilters(value: string | null): unknown[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    throw new DomainError("DDT_FILTER_INVALID", "高级筛选条件不是有效的 JSON。", { cause: error });
  }
}

function assertJobScope(
  job: Awaited<ReturnType<import("@autoforge/application").DdtImportService["get"]>>,
  scope: DdtScope,
): asserts job {
  if (
    !job ||
    job.debugOwnerId ||
    job.projectId !== scope.projectId ||
    job.projectVersionId !== scope.projectVersionId ||
    job.testStageId !== scope.testStageId ||
    (scope.caseKind && scope.caseKind !== (job.caseKind ?? "standard"))
  )
    throw new DomainError("DDT_IMPORT_NOT_FOUND", "导入任务不存在。");
}

async function exportResponse(
  pages: AsyncIterable<import("@autoforge/domain").DdtCaseData[]>,
  signal: AbortSignal,
  directory: string,
  filename: string,
): Promise<NextResponse> {
  const journeyExport = filename.endsWith(".zip");
  const prepare = journeyExport ? prepareDdtJourneyExport : prepareDdtExportFile;
  const prepared = await prepare(pages, signal, directory);
  const stream = readRunBatchExportFile(prepared, signal);
  return new NextResponse(Readable.toWeb(stream) as ReadableStream<Uint8Array<ArrayBuffer>>, {
    headers: {
      "content-type": journeyExport
        ? "application/zip"
        : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "content-disposition": exportContentDisposition(filename),
      "content-length": String(prepared.sizeBytes),
      "cache-control": "no-store",
    },
  });
}

function exportSelection(selection: z.infer<typeof exportSchema>): {
  categoryIds?: string[];
  caseIds?: string[];
  srNum?: string;
} {
  return {
    ...(selection.categoryIds !== undefined ? { categoryIds: selection.categoryIds } : {}),
    ...(selection.caseIds?.length ? { caseIds: selection.caseIds } : {}),
    ...(selection.srNum ? { srNum: selection.srNum } : {}),
  };
}

async function audit(
  identity: Parameters<
    import("@autoforge/application").IdentityAccessService["recordAuthorizedOperation"]
  >[0],
  services: Awaited<ReturnType<typeof import("@/lib/services").getPlatformServices>>,
  scope: DdtScope,
  currentRequestId: string,
  action: string,
  details: Record<string, unknown>,
): Promise<void> {
  await services.identityAccess.recordAuthorizedOperation(identity, {
    action,
    resourceType: action.startsWith("ddt_template.")
      ? "ddt_template"
      : action.startsWith("ddt_import.")
        ? "ddt_import"
        : "ddt_case",
    projectId: scope.projectId,
    requestId: currentRequestId,
    details: {
      ...details,
      projectVersionId: scope.projectVersionId,
      testStageId: scope.testStageId,
    },
  });
}

function routeNotFound(): DomainError {
  return new DomainError("DDT_ROUTE_NOT_FOUND", "DDT API 路径不存在。");
}

function ddtActorId(identity: AuthenticatedIdentity): string | undefined {
  return identity.sessionId.startsWith("api-token:") ? undefined : identity.user.id;
}
