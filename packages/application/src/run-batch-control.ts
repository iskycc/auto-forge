import type { RunBatch } from "@autoforge/domain";
import type {
  Clock,
  ExecutionControlRepository,
  IdGenerator,
  RunBatchSchedulingPort,
} from "./ports";

export class RunBatchControlService {
  constructor(
    private readonly executions: Pick<
      ExecutionControlRepository,
      "changeBatchScheduling" | "terminateBatch"
    >,
    private readonly scheduling: Pick<RunBatchSchedulingPort, "schedule">,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  async changeBatchScheduling(
    actorId: string,
    batchId: string,
    action: "pause" | "resume",
    commandId?: string,
  ) {
    const changed = await this.executions.changeBatchScheduling({
      batchId,
      action,
      actorId,
      eventId: this.ids.next(),
      requestedAt: this.clock.now().toISOString(),
      ...(commandId ? { commandId } : {}),
    });
    if (action === "resume") await this.scheduling.schedule(batchId);
    return changed;
  }

  terminateBatch(
    actorId: string,
    batchId: string,
    reason: string,
    actor?: RunBatch["terminatedBy"],
    commandId?: string,
  ): Promise<number> {
    return this.executions.terminateBatch({
      batchId,
      actorId,
      ...(actor ? { actor } : {}),
      reason,
      eventId: this.ids.next(),
      requestedAt: this.clock.now().toISOString(),
      ...(commandId ? { commandId } : {}),
    });
  }
}
