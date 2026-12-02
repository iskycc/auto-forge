import { describe, expect, it, vi } from "vitest";

import { DomainError, defaultCaseSuiteExecutionPolicy } from "@autoforge/domain";

import { CaseSuiteService } from "../src/manage-case-suites";
import type {
  CaseCatalogRepository,
  CaseSuiteRepository,
  DdtRepository,
  ProjectStructureRepository,
  SecretCipherPort,
} from "../src/ports";

const timestamp = "2026-08-09T00:00:00.000Z";

describe("case suite marker workbook import", () => {
  it.each([
    { duplicateInWorkbook: true, message: "第 4 行的用例与第 2 行重复" },
    { duplicateInWorkbook: false, message: "第 2 行匹配到当前任务的多个用例" },
  ])("rejects ambiguous marker targets before writing ($message)", async (scenario) => {
    const caseLabel = "example.PaymentTest";
    const listMarkerMembers = vi
      .fn<CaseSuiteRepository["listMarkerMembers"]>()
      .mockResolvedValueOnce({
        items: [{ memberId: "standard-1", kind: "standard", caseLabel, markers: [] }],
      })
      .mockResolvedValueOnce({ items: [], nextCursor: "ddt-cursor" })
      .mockResolvedValueOnce({
        items: [{ memberId: "ddt-1", kind: "ddt", caseLabel, markers: [] }],
      });
    const updateMemberMarkers = vi.fn<CaseSuiteRepository["updateMemberMarkers"]>();
    const service = new CaseSuiteService(
      { ...suiteRepositoryFake(), listMarkerMembers, updateMemberMarkers },
      {} as CaseCatalogRepository,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => "marker-version" },
    );
    const rows = [{ rowNumber: 2, caseLabel, markers: ["待回归"] }];
    if (scenario.duplicateInWorkbook) rows.push({ rowNumber: 4, caseLabel, markers: ["跳过"] });
    await expect(
      service.importMemberMarkers("suite-1", rows, {
        expectedRevision: 2,
        actorId: "operator",
        remark: "验证标识批量导入",
      }),
    ).rejects.toThrow(scenario.message);
    expect(updateMemberMarkers).not.toHaveBeenCalled();
  });
});

describe("case suite update and copy", () => {
  it.each(["addCases", "addDdtCases", "removeCases", "removeDdtCases"] as const)(
    "rejects %s for archived tasks before reading cases or writing members",
    async (operation) => {
      const suites = suiteRepositoryFake();
      suites.getSummary.mockResolvedValue({
        ...(await suites.getSummary("suite-1")),
        status: "archived",
      });
      const service = new CaseSuiteService(
        suites,
        {} as CaseCatalogRepository,
        projectStructuresFake(),
        { now: () => new Date(timestamp) },
        { next: () => "unused" },
      );
      const result =
        operation === "addDdtCases"
          ? service.addDdtCases("suite-1", "stage-1", ["Case-1"])
          : service[operation]("suite-1", ["case-1"]);
      await expect(result).rejects.toMatchObject({ code: "CASE_SUITE_ARCHIVED" });
      expect(suites[operation]).not.toHaveBeenCalled();
    },
  );

  it("requires a separate restore before changing archived task configuration", async () => {
    const suites = suiteRepositoryFake();
    suites.getSummary.mockResolvedValue({
      ...(await suites.getSummary("suite-1")),
      status: "archived",
    });
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => "version-id" },
    );
    for (const changes of [
      { name: "changed" },
      { enabled: true },
      { archived: false, name: "changed" },
    ]) {
      await expect(
        service.update("suite-1", { expectedRevision: 2, ...changes }),
      ).rejects.toMatchObject({ code: "CASE_SUITE_ARCHIVED" });
    }
    expect(suites.updateSuite).not.toHaveBeenCalled();
    await service.update("suite-1", { expectedRevision: 2, archived: false });
    expect(suites.updateSuite).toHaveBeenCalledWith(expect.objectContaining({ archived: false }));
  });
  it("deletes only an authorized task at the reviewed revision without loading its members", async () => {
    const suites = suiteRepositoryFake();
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => "unused" },
    );
    expect(await service.delete("suite-1", { expectedRevision: 2 }, ["project-1"])).toMatchObject({
      id: "suite-1",
      projectId: "project-1",
    });
    expect(suites.getSummary).toHaveBeenCalledWith("suite-1", ["project-1"]);
    expect(suites.deleteSuite).toHaveBeenCalledWith({ suiteId: "suite-1", expectedRevision: 2 });
    expect(suites.get).not.toHaveBeenCalled();
    expect(suites.removeCases).not.toHaveBeenCalled();
  });

  it("rejects inaccessible tasks and stale deletion confirmations before persistence", async () => {
    const suites = suiteRepositoryFake();
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => "unused" },
    );
    await expect(service.delete("suite-1", { expectedRevision: 1 })).rejects.toMatchObject({
      code: "CASE_SUITE_REVISION_CONFLICT",
    });
    suites.getSummary.mockResolvedValue(null);
    await expect(
      service.delete("suite-1", { expectedRevision: 2 }, ["other-project"]),
    ).rejects.toMatchObject({ code: "CASE_SUITE_NOT_FOUND" });
    expect(suites.deleteSuite).not.toHaveBeenCalled();
  });
  it("creates a version-bound suite with round retries disabled until a retry limit is set", async () => {
    const suites = suiteRepositoryFake();
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(["version-1", "version-2"]),
      { now: () => new Date(timestamp) },
      { next: () => "suite-new" },
    );

    await service.create(
      {
        projectId: "project-1",
        projectVersionId: "version-2",
        name: "Version smoke",
      },
      "user-1",
    );

    expect(suites.create).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "suite-new",
        projectId: "project-1",
        actorId: "user-1",
        policy: expect.objectContaining({
          projectVersionId: "version-2",
          retryMode: "round",
          retryLimit: 0,
        }),
      }),
    );
  });

  it("merges partial policy input over the stored policy before persisting", async () => {
    const suites = suiteRepositoryFake();
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => "generated-id" },
    );

    await service.update("suite-1", {
      policy: { concurrency: 8 },
      enabled: false,
      expectedRevision: 2,
    });

    expect(suites.updateSuite).toHaveBeenCalledWith(
      expect.objectContaining({
        suiteId: "suite-1",
        expectedRevision: 2,
        enabled: false,
        changeReason: "suite.update:policy+disable",
        policy: {
          ...defaultCaseSuiteExecutionPolicy,
          retryMode: "immediate",
          projectVersionId: "version-1",
          runnerIds: ["runner-1"],
          runnerLabels: ["gpu"],
          concurrency: 8,
        },
      }),
    );
  });

  it("encrypts Jenkins credentials outside the public task policy", async () => {
    const suites = suiteRepositoryFake();
    const cipher = {
      available: true,
      encrypt: vi.fn().mockReturnValue("encrypted-api-key"),
      decrypt: vi.fn(),
    } as SecretCipherPort;
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => "generated-id" },
      cipher,
    );

    await service.update("suite-1", {
      policy: {
        retryMode: "round",
        retryLimit: 2,
        unlimitedRetries: true,
        retryStopRules: [
          {
            id: "finish-ten",
            afterRound: 10,
            metric: "remainingRuns",
            operator: "gt",
            value: 1000,
          },
        ],
        roundRecoveryRules: [
          {
            id: "recovery-1",
            afterRound: 7,
            afterRounds: [7, 10, 13],
            jenkinsJobUrl: "https://jenkins.internal/job/reset",
            waitMinutes: 5,
            apiKey: "jenkins-user:api-token",
          },
        ],
      },
      expectedRevision: 2,
    });

    expect(cipher.encrypt).toHaveBeenCalledWith(
      "jenkins-user:api-token",
      "case-suite-round-recovery:suite-1:recovery-1",
    );
    expect(suites.updateSuite).toHaveBeenCalledWith(
      expect.objectContaining({
        policy: expect.objectContaining({
          roundRecoveryRules: [
            expect.objectContaining({
              id: "recovery-1",
              apiKeyConfigured: true,
              afterRounds: [7, 10, 13],
              jenkinsJobUrl: "https://jenkins.internal/job/reset/",
            }),
          ],
        }),
        roundRecoveryCredentialUpserts: { "recovery-1": "encrypted-api-key" },
      }),
    );
    expect(JSON.stringify(suites.updateSuite.mock.calls)).not.toContain("api-token");
  });

  it("rejects stale revisions before touching the repository", async () => {
    const suites = suiteRepositoryFake();
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => "generated-id" },
    );

    await expect(service.update("suite-1", { name: "new", expectedRevision: 1 })).rejects.toThrow(
      DomainError,
    );
    await expect(
      service.update("suite-1", { name: "new", expectedRevision: 1 }),
    ).rejects.toMatchObject({ code: "CASE_SUITE_REVISION_CONFLICT" });
    expect(suites.updateSuite).not.toHaveBeenCalled();
  });

  it("copies the source suite with fresh ids, inherited policy, and the source marker revision", async () => {
    const suites = suiteRepositoryFake();
    let generated = 0;
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => `id-${++generated}` },
    );

    await service.copy("suite-1", { name: "Smoke 副本" }, "user-1");

    expect(suites.copySuite).toHaveBeenCalledWith({
      id: "id-1",
      projectId: "project-1",
      name: "Smoke 副本",
      description: "smoke suite",
      markerSource: { suiteId: "suite-1", revision: 2 },
      policy: {
        ...defaultCaseSuiteExecutionPolicy,
        retryMode: "immediate",
        projectVersionId: "version-1",
        runnerIds: ["runner-1"],
        runnerLabels: ["gpu"],
      },
      items: [{ id: "id-2", caseDefinitionId: "case-1" }],
      versionId: "id-3",
      actorId: "user-1",
      createdAt: timestamp,
    });
  });

  it("copies configuration without reading or copying ordinary or DDT members", async () => {
    const suites = suiteRepositoryFake();
    const source = await suites.getSummary("suite-1");
    suites.getSummary.mockResolvedValue({
      ...source,
      caseCount: 2,
      ddtItems: [{ id: "ddt-member", ddtCase: { id: "ddt-1" } }],
    });
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => "copy-id" },
    );
    await service.copy("suite-1", { name: "Configuration only", includeCases: false }, "user-1", [
      "project-1",
    ]);
    expect(suites.get).not.toHaveBeenCalled();
    expect(suites.getSummary).toHaveBeenLastCalledWith("suite-1", ["project-1"]);
    expect(suites.copySuite).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Configuration only",
        description: source!.description,
        policy: source!.policy,
        items: [],
      }),
    );
    expect(suites.copySuite.mock.calls[0]![0].ddtItems ?? []).toEqual([]);
    expect(suites.copySuite.mock.calls[0]![0]).not.toHaveProperty("markerSource");
  });

  it("removes a unique case selection in one repository operation", async () => {
    const suites = suiteRepositoryFake();
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => "version-3" },
    );

    await service.removeCases(
      "suite-1",
      ["case-1", "case-1", "case-2"],
      "user-1",
      undefined,
      "  调整回归范围  ",
    );

    expect(suites.removeCases).toHaveBeenCalledOnce();
    expect(suites.removeCases).toHaveBeenCalledWith({
      suiteId: "suite-1",
      caseDefinitionIds: ["case-1", "case-2"],
      remark: "调整回归范围",
      versionId: "version-3",
      actorId: "user-1",
      updatedAt: timestamp,
    });
  });

  it("adds DDT CaseIDs only from the task version and selected test stage", async () => {
    const suites = suiteRepositoryFake();
    const ddt = {
      getCases: vi.fn().mockResolvedValue([
        {
          id: "ddt-row-1",
          projectId: "project-1",
          projectVersionId: "version-1",
          testStageId: "stage-1",
          caseId: "ORDER-1",
        },
      ]),
    } as unknown as DdtRepository;
    let generated = 0;
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => `ddt-id-${++generated}` },
      undefined,
      ddt,
    );

    await service.addDdtCases(
      "suite-1",
      "stage-1",
      ["ORDER-1", "ORDER-1"],
      "user-1",
      undefined,
      "补充订单用例",
    );

    expect(ddt.getCases).toHaveBeenCalledWith(
      {
        projectId: "project-1",
        projectVersionId: "version-1",
        testStageId: "stage-1",
      },
      ["ORDER-1"],
    );
    expect(suites.addDdtCases).toHaveBeenCalledWith({
      suiteId: "suite-1",
      items: [{ id: "ddt-id-1", ddtCaseId: "ddt-row-1" }],
      remark: "补充订单用例",
      versionId: "ddt-id-2",
      actorId: "user-1",
      updatedAt: timestamp,
    });
  });

  it("rejects DDT CaseIDs outside the task version or selected test stage", async () => {
    const suites = suiteRepositoryFake();
    const ddt = { getCases: vi.fn().mockResolvedValue([]) } as unknown as DdtRepository;
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => "unused" },
      undefined,
      ddt,
    );

    await expect(
      service.addDdtCases("suite-1", "wrong-stage", ["ORDER-OTHER"]),
    ).rejects.toMatchObject({ code: "DDT_CASE_VERSION_MISMATCH" });
    expect(suites.addDdtCases).not.toHaveBeenCalled();
  });

  it("does not impose the retired 500-case task capacity", async () => {
    const suites = suiteRepositoryFake();
    const existingItems = Array.from({ length: 500 }, (_, index) => ({
      id: `item-${index}`,
      suiteId: "suite-1",
      addedAt: timestamp,
      caseDefinition: { id: `case-${index}` },
    }));
    suites.getSummary.mockResolvedValueOnce({
      ...(await suites.getSummary("suite-1")),
      caseCount: existingItems.length,
    });
    const catalog = {
      findExistingCaseIds: vi.fn().mockResolvedValue(["case-500"]),
    } as unknown as CaseCatalogRepository;
    const service = new CaseSuiteService(
      suites,
      catalog,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => "generated-id" },
    );

    await service.addCases("suite-1", ["case-500"], "user-1", undefined, "补充验证用例");

    expect(suites.addCases).toHaveBeenCalledWith(
      expect.objectContaining({
        suiteId: "suite-1",
        items: [{ id: "generated-id", caseDefinitionId: "case-500" }],
      }),
    );
    expect(catalog.findExistingCaseIds).toHaveBeenCalledWith(
      ["case-500"],
      "project-1",
      "version-1",
    );
  });

  it("rejects an omitted version when a project has multiple active versions", async () => {
    const suites = suiteRepositoryFake();
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(["version-1", "version-2"]),
      { now: () => new Date(timestamp) },
      { next: () => "generated-id" },
    );

    await expect(
      service.create({ projectId: "project-1", name: "Ambiguous" }),
    ).rejects.toMatchObject({ code: "CASE_SUITE_VERSION_REQUIRED" });
    expect(suites.create).not.toHaveBeenCalled();
  });

  it("rejects adding cases from another project version", async () => {
    const suites = suiteRepositoryFake();
    const catalog = {
      findExistingCaseIds: vi.fn().mockResolvedValue([]),
    } as unknown as CaseCatalogRepository;
    const service = new CaseSuiteService(
      suites,
      catalog,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => "generated-id" },
    );

    await expect(service.addCases("suite-1", ["case-from-version-2"])).rejects.toMatchObject({
      code: "CASE_DEFINITION_VERSION_MISMATCH",
    });
    expect(catalog.findExistingCaseIds).toHaveBeenCalledWith(
      ["case-from-version-2"],
      "project-1",
      "version-1",
    );
    expect(suites.addCases).not.toHaveBeenCalled();
  });

  it("returns only candidates that are not already members of the selected suite", async () => {
    const suites = suiteRepositoryFake();
    suites.findMemberCaseDefinitionIds.mockResolvedValue(["case-2"]);
    const catalog = {
      findExistingCaseIds: vi.fn().mockResolvedValue(["case-1", "case-2", "case-3"]),
    } as unknown as CaseCatalogRepository;
    const service = new CaseSuiteService(
      suites,
      catalog,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => "generated-id" },
    );

    await expect(
      service.missingCaseIds("suite-1", ["case-1", "case-2", "case-2", "case-3"]),
    ).resolves.toEqual(["case-1", "case-3"]);
    expect(suites.findMemberCaseDefinitionIds).toHaveBeenCalledWith("suite-1", [
      "case-1",
      "case-2",
      "case-3",
    ]);
  });

  it("streams task export rows through bounded standard and DDT pages", async () => {
    const suites = suiteRepositoryFake();
    const firstPage = Array.from({ length: 1_000 }, (_, index) => ({
      memberId: `member-${index.toString().padStart(4, "0")}`,
      casePath: `com.example.Case${index}`,
      displayName: `Case ${index}`,
    }));
    suites.listExportRowsPage.mockImplementation(
      (input: { memberType: "standard" | "ddt"; afterMemberId?: string }) => {
        if (input.memberType === "standard" && !input.afterMemberId) {
          return Promise.resolve(firstPage);
        }
        if (input.memberType === "standard") {
          return Promise.resolve([
            {
              memberId: "member-final",
              casePath: "com.example.FinalCase",
              displayName: "FinalCase",
            },
          ]);
        }
        return Promise.resolve([
          {
            memberId: "ddt-member",
            casePath: "com.example.OrderDdtTest",
            displayName: "ORDER-1",
          },
        ]);
      },
    );
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(),
      { now: () => new Date(timestamp) },
      { next: () => "unused" },
    );

    const prepared = await service.prepareCaseExport("suite-1", ["project-1"]);
    const rows = [];
    for await (const row of prepared.rows) rows.push(row);

    expect(prepared.suite.id).toBe("suite-1");
    expect(rows).toHaveLength(1_002);
    expect(rows.at(-1)).toMatchObject({
      casePath: "com.example.OrderDdtTest",
      displayName: "ORDER-1",
    });
    expect(suites.listExportRowsPage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        memberType: "standard",
        afterMemberId: "member-0999",
        limit: 1_000,
      }),
    );
    expect(suites.listExportRowsPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ memberType: "ddt", limit: 1_000, projectIds: ["project-1"] }),
    );
  });

  it("rejects moving a suite while it contains cases from the original version", async () => {
    const suites = suiteRepositoryFake();
    const service = new CaseSuiteService(
      suites,
      {} as CaseCatalogRepository,
      projectStructuresFake(["version-1", "version-2"]),
      { now: () => new Date(timestamp) },
      { next: () => "generated-id" },
    );

    await expect(
      service.update("suite-1", {
        policy: { projectVersionId: "version-2" },
        expectedRevision: 2,
      }),
    ).rejects.toMatchObject({ code: "CASE_SUITE_VERSION_MISMATCH" });
    expect(suites.updateSuite).not.toHaveBeenCalled();
  });
});

function suiteRepositoryFake() {
  const suite = {
    id: "suite-1",
    projectId: "project-1",
    name: "Smoke",
    description: "smoke suite",
    version: 2,
    revision: 2,
    status: "active",
    enabled: true,
    policy: {
      ...defaultCaseSuiteExecutionPolicy,
      retryMode: "immediate",
      projectVersionId: "version-1",
      runnerIds: ["runner-1"],
      runnerLabels: ["gpu"],
    },
    caseCount: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
    items: [
      {
        id: "item-1",
        suiteId: "suite-1",
        addedAt: timestamp,
        caseDefinition: { id: "case-1", projectVersionId: "version-1" },
      },
    ],
    ddtItems: [],
  };
  return {
    create: vi.fn().mockResolvedValue(suite),
    get: vi.fn().mockResolvedValue(suite),
    getSummary: vi.fn().mockResolvedValue(suite),
    updateSuite: vi.fn().mockResolvedValue(suite),
    deleteSuite: vi.fn().mockResolvedValue(undefined),
    copySuite: vi.fn().mockResolvedValue(suite),
    addCases: vi.fn().mockResolvedValue(suite),
    removeCases: vi.fn().mockResolvedValue(suite),
    addDdtCases: vi.fn().mockResolvedValue(suite),
    removeDdtCases: vi.fn().mockResolvedValue(suite),
    listExportRowsPage: vi.fn().mockResolvedValue([]),
    findMemberCaseDefinitionIds: vi.fn().mockResolvedValue([]),
    findMemberDdtCaseIds: vi.fn().mockResolvedValue([]),
    getRoundRecoveryCredentials: vi.fn().mockResolvedValue({}),
  } as unknown as CaseSuiteRepository & {
    create: ReturnType<typeof vi.fn>;
    getSummary: ReturnType<typeof vi.fn>;
    updateSuite: ReturnType<typeof vi.fn>;
    deleteSuite: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    copySuite: ReturnType<typeof vi.fn>;
    addCases: ReturnType<typeof vi.fn>;
    removeCases: ReturnType<typeof vi.fn>;
    addDdtCases: ReturnType<typeof vi.fn>;
    removeDdtCases: ReturnType<typeof vi.fn>;
    findMemberCaseDefinitionIds: ReturnType<typeof vi.fn>;
    listExportRowsPage: ReturnType<typeof vi.fn>;
  };
}

function projectStructuresFake(versionIds = ["version-1"]): ProjectStructureRepository {
  return {
    list: vi.fn().mockResolvedValue({
      versions: versionIds.map((id) => ({
        id,
        projectId: "project-1",
        name: id,
        status: "active" as const,
        revision: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
        stages: [],
        adapterConfiguration: {
          projectId: "project-1",
          projectVersionId: id,
          revision: 1,
          updatedAt: timestamp,
        },
      })),
      adapterConfiguration: {
        projectId: "project-1",
        revision: 1,
        updatedAt: timestamp,
      },
    }),
  } as unknown as ProjectStructureRepository;
}
