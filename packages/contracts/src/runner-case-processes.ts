import { z } from "zod";

const identifier = z.string().min(1).max(128);
const processIdentity = z.object({
  attemptId: identifier,
  processId: z.number().int().positive().max(2_147_483_647),
});

export const runnerCaseProcessSchema = z.discriminatedUnion("state", [
  processIdentity.extend({
    state: z.literal("waiting"),
    processId: processIdentity.shape.processId.optional(),
  }),
  processIdentity.extend({
    state: z.literal("unavailable"),
    processId: processIdentity.shape.processId.optional(),
  }),
  processIdentity.extend({
    state: z.literal("sampled"),
    sampleCount: z.number().int().positive(),
    averageCpuPercent: z.number().nonnegative().max(409_600),
    averageResidentBytes: z.number().int().nonnegative(),
    sampledAt: z.iso.datetime(),
  }),
]);

export const runnerCaseProcessReportSchema = z
  .array(runnerCaseProcessSchema)
  .max(64)
  .refine(
    (processes) => new Set(processes.map(({ attemptId }) => attemptId)).size === processes.length,
    {
      message: "Case process attempt IDs must be unique.",
    },
  );

export const runnerCaseProcessSnapshotSchema = z.object({
  observedAt: z.iso.datetime(),
  processes: runnerCaseProcessReportSchema,
});

const caseContextSchema = z.object({
  batchId: identifier,
  batchName: z.string(),
  caseName: z.string(),
  className: z.string(),
  caseType: z.enum(["testng", "ddt"]),
  round: z.number().int().positive(),
});

export const runnerCaseProcessesViewSchema = z.object({
  state: z.enum(["ready", "awaiting-report", "offline"]),
  observedAt: z.iso.datetime().optional(),
  processes: z.array(z.intersection(runnerCaseProcessSchema, caseContextSchema)).max(64),
});

export type RunnerCaseProcess = z.infer<typeof runnerCaseProcessSchema>;
export type RunnerCaseProcessSnapshot = z.infer<typeof runnerCaseProcessSnapshotSchema>;
export type RunnerCaseProcessesView = z.infer<typeof runnerCaseProcessesViewSchema>;
export type RunnerCaseProcessContext = z.infer<typeof caseContextSchema> & {
  attemptId: string;
  projectId: string | null;
};
