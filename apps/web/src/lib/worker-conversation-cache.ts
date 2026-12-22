import { RedisCache } from "@autoforge/cache/redis";
import { createClient } from "redis";
import {
  awaitRedisReply,
  redisReconnectDelay,
  redisRuntimeCommandOptions,
} from "./resilient-connections";

export function createWorkerConversationCache(url: string) {
  const redis = createClient({
    url,
    ...redisRuntimeCommandOptions,
    socket: { connectTimeout: 1_000, reconnectStrategy: redisReconnectDelay },
  });
  let connectionError: unknown;
  let closed = false;
  redis.on("error", (error) => {
    connectionError = error;
  });
  redis.on("ready", () => {
    connectionError = undefined;
  });

  function connect() {
    if (!closed && !redis.isOpen)
      void redis.connect().catch((error: unknown) => {
        connectionError = error;
      });
  }

  function ready() {
    connect();
    if (!redis.isReady)
      throw new Error("AI Agent conversation Redis is unavailable.", { cause: connectionError });
    return redis;
  }

  connect();
  return {
    cache: new RedisCache({
      get: (key) => awaitRedisReply(ready().get(key)),
      set: (key, value, options) => awaitRedisReply(ready().set(key, value, options)),
      del: (key) => awaitRedisReply(ready().del(key)),
    }),
    close: () => {
      closed = true;
      if (redis.isOpen) redis.destroy();
    },
  };
}
