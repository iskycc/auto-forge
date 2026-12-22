import type { AiAgentHttpReply, AiAgentRepository } from "./ai-agent-ports";

const pollIntervalMs = 350;
const readBatchSize = 100;
type ReplyListener = (reply: AiAgentHttpReply | null) => void;

export class AiAgentHttpReplies {
  private readonly listeners = new Map<string, Set<ReplyListener>>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reading = false;
  private readFailed = false;

  constructor(
    private readonly requests: Pick<AiAgentRepository, "readyHttpReplies">,
    private readonly reportFailure: (error: unknown) => void,
  ) {}

  wait(id: string, signal: AbortSignal): Promise<AiAgentHttpReply | null> {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const listeners = this.listeners.get(id) ?? new Set<ReplyListener>();
      const finish: ReplyListener = (reply) => {
        signal.removeEventListener("abort", abort);
        listeners.delete(finish);
        if (!listeners.size) this.listeners.delete(id);
        resolve(reply);
      };
      const abort = () => finish(null);
      listeners.add(finish);
      this.listeners.set(id, listeners);
      signal.addEventListener("abort", abort, { once: true });
      this.schedule();
    });
  }

  private schedule() {
    if (this.timer || this.reading || !this.listeners.size) return;
    this.timer = setTimeout(() => void this.read(), pollIntervalMs);
  }

  private async read() {
    this.timer = undefined;
    this.reading = true;
    try {
      const ids = [...this.listeners.keys()];
      for (let start = 0; start < ids.length; start += readBatchSize) {
        const active = ids
          .slice(start, start + readBatchSize)
          .filter((id) => this.listeners.has(id));
        const replies = await this.requests.readyHttpReplies(active);
        for (const reply of replies) {
          for (const finish of this.listeners.get(reply.id) ?? []) finish(reply);
        }
      }
      this.readFailed = false;
    } catch (error) {
      if (!this.readFailed) this.reportFailure(error);
      this.readFailed = true;
    } finally {
      this.reading = false;
      this.schedule();
    }
  }
}

export async function readBeforeAbort<Result>(
  read: () => Promise<Result>,
  signal: AbortSignal,
): Promise<Result | null> {
  if (signal.aborted) return null;
  let abort: () => void = () => undefined;
  const interrupted = new Promise<null>((resolve) => {
    abort = () => resolve(null);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([read(), interrupted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
