import { randomUUID } from "node:crypto";

import { DomainError, isAuthorizationDeniedError } from "@autoforge/domain";
import {
  AI_SKILL_ZIP_BYTES,
  CASE_SUITE_MARKER_FILE_BYTES,
  caseSuiteMemberRemarkSchema,
  DDT_IMPORT_FILE_BYTES,
  DDT_IMPORT_FILE_LIMIT,
  SR_TAG_IMPORT_MAXIMUM_BYTES,
  DDT_ASSOCIATION_IMPORT_MAXIMUM_BYTES,
  DDT_IMPORT_TOTAL_BYTES,
} from "@autoforge/contracts";
import { NextResponse } from "next/server";

import { mapApiError } from "./api-error-mapping";
export { logServerError, rejectRateLimited } from "./api-error-mapping";

export type JarUpload = {
  fileName: string;
  content: Uint8Array;
};

export type DdtUpload = JarUpload & { mediaType: string };

type UploadPolicy = {
  missingCode: string;
  missingMessage: string;
  emptyCode: string;
  emptyMessage: string;
  tooLarge(maximumBytes: number): DomainError;
};

const MULTIPART_ENCODING_ALLOWANCE_BYTES = 64 * 1_024;

export function readAiSkillUpload(request: Request): Promise<JarUpload> {
  return readBoundedUpload(request, AI_SKILL_ZIP_BYTES, {
    missingCode: "FILE_REQUIRED",
    missingMessage: "请选择技能 ZIP 压缩包。",
    emptyCode: "AI_SKILL_ARCHIVE_INVALID",
    emptyMessage: "技能压缩包为空。",
    tooLarge: () => new DomainError("REQUEST_BODY_TOO_LARGE", "技能 ZIP 不可超过 16 MiB。"),
  });
}

export async function readJarUpload(request: Request, maxJarBytes: number): Promise<JarUpload> {
  return readBoundedUpload(request, maxJarBytes, {
    missingCode: "FILE_REQUIRED",
    missingMessage: "请选择要上传的 JAR 文件。",
    emptyCode: "EMPTY_JAR",
    emptyMessage: "JAR 文件为空。",
    tooLarge: jarTooLargeError,
  });
}

export async function readDdtUploads(
  request: Request,
  maximumFiles = DDT_IMPORT_FILE_LIMIT,
): Promise<DdtUpload[]> {
  const tooLarge = () =>
    new DomainError("DDT_UPLOAD_TOO_LARGE", "DDT 上传总大小不能超过 512 MiB。");
  rejectOversizedUpload(request, DDT_IMPORT_TOTAL_BYTES, tooLarge);
  const formData = await parseMultipartFormData(request, DDT_IMPORT_TOTAL_BYTES, tooLarge);
  const files = [...formData.getAll("files"), ...formData.getAll("file")].filter(
    (entry): entry is File => entry instanceof File,
  );
  if (files.length === 0) throw new DomainError("DDT_FILE_REQUIRED", "请选择 DDT 表格或 ZIP。");
  if (files.length > maximumFiles)
    throw new DomainError("DDT_FILE_LIMIT_EXCEEDED", `一次最多上传 ${maximumFiles} 个表格或 ZIP。`);
  let totalBytes = 0;
  const uploads: DdtUpload[] = [];
  for (const file of files) {
    if (file.size === 0) throw new DomainError("DDT_FILE_EMPTY", `文件“${file.name}”为空。`);
    if (file.size > DDT_IMPORT_FILE_BYTES)
      throw new DomainError("DDT_FILE_TOO_LARGE", `文件“${file.name}”超过 128 MiB。`);
    totalBytes += file.size;
    if (totalBytes > DDT_IMPORT_TOTAL_BYTES) throw tooLarge();
    uploads.push({
      fileName: file.name,
      mediaType: file.type || "application/octet-stream",
      content: new Uint8Array(await file.arrayBuffer()),
    });
  }
  return uploads;
}

export async function readCaseSuiteMarkerUpload(
  request: Request,
): Promise<JarUpload & { remark: string }> {
  const policy: UploadPolicy = {
    missingCode: "CASE_SUITE_MARKER_FILE_REQUIRED",
    missingMessage: "请选择任务用例标识 XLSX 文件。",
    emptyCode: "CASE_SUITE_MARKER_FILE_EMPTY",
    emptyMessage: "标识表为空。",
    tooLarge: () => new DomainError("CASE_SUITE_MARKER_FILE_TOO_LARGE", "标识表不能超过 16 MiB。"),
  };
  const maximumBytes = CASE_SUITE_MARKER_FILE_BYTES;
  const formData = await readBoundedUploadForm(request, maximumBytes, policy);
  const remark = caseSuiteMemberRemarkSchema.parse(formData.get("remark"));
  return { ...(await readUploadFile(formData, maximumBytes, policy)), remark };
}

export function readSrTagUpload(request: Request): Promise<JarUpload> {
  return readBoundedUpload(request, SR_TAG_IMPORT_MAXIMUM_BYTES, {
    missingCode: "SR_TAG_FILE_REQUIRED",
    missingMessage: "请选择 SR 标签表格。",
    emptyCode: "SR_TAG_FILE_EMPTY",
    emptyMessage: "SR 标签表格为空。",
    tooLarge: () => new DomainError("SR_TAG_FILE_TOO_LARGE", "SR 标签表格不能超过 16 MiB。"),
  });
}

export function readDdtAssociationUpload(request: Request): Promise<JarUpload> {
  return readBoundedUpload(request, DDT_ASSOCIATION_IMPORT_MAXIMUM_BYTES, {
    missingCode: "DDT_ASSOCIATION_FILE_REQUIRED",
    missingMessage: "请选择 SR 测试类关联配置 XLSX 文件。",
    emptyCode: "DDT_ASSOCIATION_FILE_EMPTY",
    emptyMessage: "SR 关联配置表格为空。",
    tooLarge: () =>
      new DomainError("DDT_ASSOCIATION_FILE_TOO_LARGE", "SR 关联配置表格不能超过 16 MiB。"),
  });
}

async function readBoundedUpload(
  request: Request,
  maximumBytes: number,
  policy: UploadPolicy,
): Promise<JarUpload> {
  return readUploadFile(
    await readBoundedUploadForm(request, maximumBytes, policy),
    maximumBytes,
    policy,
  );
}

function readBoundedUploadForm(request: Request, maximumBytes: number, policy: UploadPolicy) {
  rejectOversizedUpload(request, maximumBytes, policy.tooLarge);
  return parseMultipartFormData(request, maximumBytes, policy.tooLarge);
}

async function readUploadFile(
  formData: FormData,
  maximumBytes: number,
  policy: UploadPolicy,
): Promise<JarUpload> {
  const file = formData.get("file");
  if (!(file instanceof File)) {
    throw new DomainError(policy.missingCode, policy.missingMessage);
  }
  if (file.size === 0) {
    throw new DomainError(policy.emptyCode, policy.emptyMessage);
  }
  if (file.size > maximumBytes) {
    throw policy.tooLarge(maximumBytes);
  }
  return {
    fileName: file.name,
    content: new Uint8Array(await file.arrayBuffer()),
  };
}

function rejectOversizedUpload(
  request: Request,
  maximumBytes: number,
  tooLarge: (maximumBytes: number) => DomainError,
): void {
  const contentLength = Number(request.headers.get("content-length"));
  if (
    Number.isFinite(contentLength) &&
    contentLength > maximumBytes + MULTIPART_ENCODING_ALLOWANCE_BYTES
  ) {
    throw tooLarge(maximumBytes);
  }
}

export async function parseMultipartFormData(
  request: Request,
  maximumBytes: number,
  tooLarge: (maximumBytes: number) => DomainError,
): Promise<FormData> {
  const contentType = request.headers.get("content-type");
  if (!contentType?.toLowerCase().startsWith("multipart/form-data")) {
    throw new DomainError("INVALID_MULTIPART", "上传请求必须使用 multipart/form-data。");
  }
  const body = await readBoundedBody(
    request,
    maximumBytes + MULTIPART_ENCODING_ALLOWANCE_BYTES,
    maximumBytes,
    tooLarge,
  );
  try {
    return await new Response(body, { headers: { "content-type": contentType } }).formData();
  } catch (error) {
    throw new DomainError("INVALID_MULTIPART", "上传请求不是有效的 multipart/form-data。", {
      cause: error,
    });
  }
}

async function readBoundedBody(
  request: Request,
  maximumRequestBytes: number,
  maximumBytes: number,
  tooLarge: (maximumBytes: number) => DomainError,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!request.body) {
    throw new DomainError("INVALID_MULTIPART", "上传请求缺少 multipart 请求体。");
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maximumRequestBytes) {
      await reader.cancel();
      throw tooLarge(maximumBytes);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function jarTooLargeError(maxJarBytes: number): DomainError {
  return new DomainError(
    "JAR_TOO_LARGE",
    `JAR 超过 ${Math.floor(maxJarBytes / 1_048_576)} MiB 的导入限制。`,
  );
}

export async function apiErrorResponse(
  error: unknown,
  requestId: string = randomUUID(),
): Promise<NextResponse> {
  if (isAuthorizationDeniedError(error)) {
    try {
      const { getPlatformServices } = await import("./services");
      await (
        await getPlatformServices()
      ).identityAccess.recordAccessDenial(error.authorization, requestId);
    } catch (cause) {
      const mapped = mapApiError(new Error("无法保存访问拒绝审计记录。", { cause }), requestId);
      return NextResponse.json(mapped.body, { status: mapped.status });
    }
  }
  const mapped = mapApiError(error, requestId);
  return NextResponse.json(mapped.body, { status: mapped.status });
}

export function readJsonBody(request: Request, maximumBytes: number): Promise<unknown> {
  return readRequestJsonBody(request, maximumBytes, "reject");
}

export function readOptionalJsonBody(request: Request, maximumBytes: number): Promise<unknown> {
  return readRequestJsonBody(request, maximumBytes, "empty-object");
}

async function readRequestJsonBody(
  request: Request,
  maximumBytes: number,
  emptyBody: "reject" | "empty-object",
): Promise<unknown> {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maximumBytes) {
    throw new DomainError("REQUEST_BODY_TOO_LARGE", "请求体超过允许的大小。");
  }
  if (!request.body) {
    if (emptyBody === "empty-object") return {};
    throw new DomainError("INVALID_JSON", "请求体必须是 JSON。");
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maximumBytes) {
      await reader.cancel();
      throw new DomainError("REQUEST_BODY_TOO_LARGE", "请求体超过允许的大小。");
    }
    chunks.push(value);
  }

  // Node's HTTP bridge may supply a readable stream even for a zero-byte POST.
  if (totalBytes === 0 && emptyBody === "empty-object") return {};
  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch (error) {
    throw new DomainError("INVALID_JSON", "请求体必须是有效的 UTF-8 JSON。", { cause: error });
  }
}

export function bearerToken(request: Request): string {
  const authorization = request.headers.get("authorization") ?? "";
  return authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
}
