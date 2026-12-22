import { z } from "zod";

export const JOB_SCHEMA_VERSION = 1 as const;

export const jobEnvelopeSchema = z.object({
  schemaVersion: z.literal(JOB_SCHEMA_VERSION),
  messageId: z.string().min(1).max(128),
  runId: z.string().min(1).max(128),
  attempt: z.number().int().min(1).max(1_000),
  createdAt: z.iso.datetime({ offset: true }),
  priority: z.number().int().min(-1_000).max(1_000).default(0),
  deduplicationKey: z.string().min(1).max(256),
  kind: z.enum([
    "dispatch-run",
    // Parsed only so upgrades can dead-letter persisted jobs from versions that exposed full
    // directory synchronization. No producer or worker handler creates LDAP sync work anymore.
    "ldap-sync",
    "analytics-rollup",
    "retention-cleanup",
    "object-cleanup",
    "jar-import",
    "analytics-export",
    "ddt-import",
    "ddt-debug-import",
    "project-version-copy",
    "ai-analysis-wakeup",
    "ai-agent-wakeup",
  ]),
  payload: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
});

export type JobEnvelope = z.infer<typeof jobEnvelopeSchema>;
