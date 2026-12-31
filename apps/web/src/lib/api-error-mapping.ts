import { runtimeDiagnosticContext } from "@autoforge/contracts/runtime-diagnostics";
import { DDT_VALUE_REPLACEMENT_DEFERRED } from "@autoforge/contracts";
import { runtimePriority } from "./runtime-priority";
import { DomainError, isDomainError } from "@autoforge/domain";
import { isJarInspectionError } from "@autoforge/testng-discovery";
import { ZodError } from "zod";

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    requestId: string;
    details?: unknown;
  };
}

export interface MappedApiError {
  status: number;
  body: ApiErrorBody;
}

/**
 * 将应用层异常映射为稳定的 API 错误载荷。框架无关：Route Handler 经
 * apiErrorResponse 包装为 NextResponse，控制面快路径直接写入原始 HTTP 响应，
 * 两者必须产出完全一致的状态码与错误结构。
 */
export function mapApiError(error: unknown, requestId: string): MappedApiError {
  if (isDomainError(error) && error.code === "PLATFORM_LOG_DATABASE_UNAVAILABLE") {
    runtimePriority().report(
      "log_io",
      runtimeDiagnosticContext(error, {
        operation: "log-database.io",
        database: "attempt-logs",
        requestId,
      }),
    );
    return {
      status: 503,
      body: { error: { code: error.code, message: error.message, requestId } },
    };
  }
  if (isDatabaseContention(error)) {
    runtimePriority().report(
      "database_busy",
      runtimeDiagnosticContext(error, { operation: "http.request", requestId }),
    );
    return {
      status: 503,
      body: {
        error: { code: "PLATFORM_BUSY", message: "平台数据库繁忙，请稍后重试。", requestId },
      },
    };
  }

  if (isDomainError(error) || isJarInspectionError(error)) {
    return {
      status: domainErrorStatus(error.code),
      body: {
        error: {
          code: error.code,
          message: error.message,
          requestId,
          ...(isDomainError(error) && error.details !== undefined
            ? { details: error.details }
            : {}),
        },
      },
    };
  }
  if (error instanceof ZodError) {
    return {
      status: 400,
      body: {
        error: {
          code: "VALIDATION_FAILED",
          message: "请求数据校验失败。",
          requestId,
          details: error.issues,
        },
      },
    };
  }
  logServerError(error, requestId);
  return {
    status: 500,
    body: {
      error: {
        code: "INTERNAL_ERROR",
        message: "服务器处理请求失败。",
        requestId,
      },
    },
  };
}

export function logServerError(
  error: unknown,
  requestId: string,
  message = "API request failed",
): void {
  const diagnostic = error instanceof Error ? error.message : "Unknown server error";
  process.stderr.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      message,
      requestId,
      error: redactSecrets(diagnostic),
    })}\n`,
  );
}

function redactSecrets(value: string): string {
  return value
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/gi, "$1***@")
    .replace(/((?:password|token|secret|authorization)=)[^\s&]+/gi, "$1***");
}

function domainErrorStatus(code: string): number {
  if (code === "EXECUTION_ARTIFACTS_RETIRED") return 410;
  if (code === "CASE_SUITE_LOCKED") return 403;
  if (code === "CASE_SUITE_LOCK_REQUIRED") return 409;
  if (code === "CASE_SUITE_ARCHIVED") return 409;
  if (code === "JENKINS_BUILD_CONFLICT") return 409;
  if (code === "JENKINS_STATUS_UNAVAILABLE" || code === "JENKINS_API_UNAVAILABLE") return 502;
  if (code === "LOG_ARCHIVE_OFFLINE") return 410;
  if (code === "LOG_ARCHIVE_UNAVAILABLE" || code === "LOG_ARCHIVE_VIEWER_INVALID") return 503;
  if (code === "LOG_ARCHIVE_DISK_FULL") return 507;
  if (
    [
      "LOG_ARCHIVE_NOT_READY",
      "LOG_ARCHIVE_DOWNLOAD_REQUIRED",
      "LOG_ARCHIVE_DOWNLOAD_CONFLICT",
      "LOG_ARCHIVE_RETRY_CONFLICT",
      "LOG_ARCHIVE_CANCEL_CONFLICT",
      "LOG_ARCHIVE_READ_ONLY",
      "LOG_ARCHIVE_LEASE_LOST",
      "LOG_DAILY_SERVER_REQUIRED",
      "FULL_LOCAL_LOG_WRITE_DISABLED",
      "LOG_DATABASE_PREFIX_IMMUTABLE",
    ].includes(code)
  )
    return 409;
  if (
    [
      "LOG_ARCHIVE_EMPTY",
      "LOG_DATABASE_CREATE_PERMISSION_REQUIRED",
      "LOG_DAILY_DATABASE_REQUIRED",
      "LOG_CHUNK_TIME_INVALID",
    ].includes(code)
  )
    return 422;
  if (
    [
      "VERSION_COPY_BUSY",
      "VERSION_COPY_SOURCE_ACTIVE",
      "VERSION_COPY_TARGET_EXISTS",
      "VERSION_COPY_TARGET_RESERVED",
      "VERSION_COPY_TARGET_NOT_EMPTY",
      "VERSION_COPY_TARGET_INVALID",
      "PROJECT_VERSION_NOT_EMPTY",
      "TEST_STAGE_NOT_EMPTY",
    ].includes(code)
  )
    return 409;
  if (code === "RUN_BATCH_NOT_ACTIVE") return 409;
  if (code === "ADAPTER_RUNTIME_ASSET_MISSING") return 409;
  if (
    code === "PUBLIC_SUITE_EXECUTION_ACTIVE" ||
    code === "PUBLIC_SUITE_ENVIRONMENT_REVISION_CONFLICT" ||
    code === "PUBLIC_SUITE_ALIAS_TAKEN" ||
    code === "PUBLIC_SUITE_ALIAS_MOVE_REQUIRED" ||
    code === "PUBLIC_SUITE_ALIAS_TARGET_CONFLICT" ||
    code === "PUBLIC_SUITE_ALIAS_REVISION_CONFLICT"
  )
    return 409;
  if (code === "CASE_SUITE_EXECUTION_SNAPSHOT_INVALID") return 422;
  if (code === "EXPORT_DATA_INVALID" || code === "DDT_ASSOCIATION_IMPORT_INVALID") return 422;
  if (code === "DDT_ASSOCIATION_IMPORT_INTERRUPTED") return 409;
  if (code === "STORAGE_INVENTORY_SNAPSHOT_EXPIRED") return 409;
  if (
    [
      "PLATFORM_LOG_BUSY",
      "PLATFORM_LOG_TIMEOUT",
      "PLATFORM_LOG_UNAVAILABLE",
      "PLATFORM_LOG_DATABASE_UNAVAILABLE",
      "PLATFORM_CACHE_UNAVAILABLE",
      "PLATFORM_BUSY",
      DDT_VALUE_REPLACEMENT_DEFERRED,
      "FILE_PARSE_MEMORY_LIMIT",
    ].includes(code)
  )
    return 503;
  if (code === "READ_MODEL_PENDING" || code === "READ_MODEL_NODE_UNAVAILABLE") return 503;
  if (code === "READ_MODEL_REQUEST_CANCELLED") return 499;
  if (code === "PLATFORM_LOG_NODE_UNAVAILABLE" || code === "PLATFORM_CLOCK_UNAVAILABLE") return 503;
  if (code === "PLATFORM_NODE_AUTH_REJECTED") return 401;
  if (code === "PLATFORM_LOG_OWNER_MISMATCH" || code === "PLATFORM_CONFIGURATION_MANAGED")
    return 409;
  if (code === "REQUEST_BODY_TOO_LARGE" || code.endsWith("_TOO_LARGE")) return 413;
  if (code === "RATE_LIMITED") return 429;
  if (code === "JENKINS_PLUGIN_UNAVAILABLE") return 503;
  if (code === "RUNNER_AGENT_RESOURCE_UNAVAILABLE") return 503;
  if (code === "RUNTIME_ASSET_STORAGE_FULL") return 507;
  if (code === "ATTEMPT_INPUT_DOWNLOAD_FAILED") return 502;
  if (code === "RUNTIME_ASSET_DELETE_FAILED" || code === "RUNTIME_ASSET_DELETE_INCONSISTENT") {
    return 500;
  }
  if (code === "LDAP_LOGIN_FINALIZATION_FAILED") return 500;
  if (
    code === "RUNNER_HOST_CONNECTION_FAILED" ||
    code === "RUNNER_HOST_AUTHENTICATION_FAILED" ||
    code === "RUNNER_HOST_DNS_FAILED" ||
    code === "RUNNER_HOST_CONNECTION_REFUSED" ||
    code === "RUNNER_HOST_CONNECTION_TIMEOUT" ||
    code === "RUNNER_HOST_HANDSHAKE_FAILED" ||
    code === "RUNNER_INSTALLATION_FAILED" ||
    code === "JENKINS_CONFIGURATION_TEST_FAILED"
  ) {
    return 502;
  }
  if (code === "AUTH_REQUIRED" || code === "AUTHENTICATION_FAILED") return 401;
  if (code === "AUTH_FORBIDDEN" || code === "CSRF_REJECTED") return 403;
  if (code === "AUTH_BOOTSTRAP_REJECTED" || code === "AUTH_REGISTRATION_UNAVAILABLE") return 403;
  if (
    code.endsWith("_CONFLICT") ||
    code === "RUNNER_HOST_KEY_MISMATCH" ||
    code === "ROLE_IN_USE" ||
    code === "LAST_ADMIN_REQUIRED" ||
    code === "CASE_SOURCE_IN_USE" ||
    code === "CASE_SOURCE_SYNC_CANDIDATE_IN_USE" ||
    code === "CASE_SOURCE_AUTHORITATIVE" ||
    code === "CASE_SOURCE_SYNC_STALE" ||
    code === "CASE_SOURCE_NOT_DELETABLE" ||
    code === "RUNNER_NOT_DELETABLE" ||
    code === "PROJECT_NOT_RENAMABLE" ||
    code === "RUNNER_UPDATE_NOT_ALLOWED"
  ) {
    return 409;
  }
  if (code.endsWith("_NOT_FOUND")) return 404;
  if (code === "RUNNER_AUTH_REQUIRED" || code === "RUNNER_AUTH_REJECTED") return 401;
  if (code === "RUNNER_BOOTSTRAP_REJECTED") return 403;
  if (code === "RUNNER_DISABLED") return 403;
  if (code === "LEASE_AUTH_REJECTED") return 401;
  if (code === "LEASE_EXPIRED") return 409;
  if (code === "TERMINAL_AUTH_REJECTED") return 401;
  if (code === "TERMINAL_DISABLED" || code === "RUNNER_TERMINAL_DISABLED") return 403;
  return 400;
}

export function rejectRateLimited(allowed: boolean): void {
  if (!allowed) throw new DomainError("RATE_LIMITED", "请求过于频繁，请稍后重试。");
}

function isDatabaseContention(error: unknown): boolean {
  let candidate = error;
  const visited = new Set<object>();
  while (
    candidate &&
    typeof candidate === "object" &&
    !visited.has(candidate) &&
    visited.size < 16
  ) {
    visited.add(candidate);
    if (
      "code" in candidate &&
      typeof candidate.code === "string" &&
      (/^SQLITE_(BUSY|LOCKED)(_|$)/.test(candidate.code) ||
        ["55P03", "40P01", "40001", "57014"].includes(candidate.code))
    )
      return true;
    candidate = "cause" in candidate ? candidate.cause : undefined;
  }
  return false;
}
