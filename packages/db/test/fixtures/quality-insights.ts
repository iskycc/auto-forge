import { createHash } from "node:crypto";
import { seedLargeExecutionOverview } from "./large-execution-overview";

export const QUALITY_FIXTURE_TIME = "2026-09-22T00:00:00.000Z";

/** A fully scoped set of ordinary cases, each with one success and four failures. */
export async function seedQualityInsights(
  execute: (statement: string) => Promise<unknown>,
  input: {
    dialect: "sqlite" | "postgres";
    projectId: string;
    projectVersionId: string;
    testStageId: string;
    prefix: string;
    caseCount: number;
  },
) {
  const batchId = `${input.prefix}-batch`;
  const suiteId = `${input.prefix}-suite`;
  const sourceId = `${input.prefix}-source`;
  const runnerId = `${input.prefix}-runner`;
  const timestamp = QUALITY_FIXTURE_TIME;
  const failedAttempt = `${batchId}-run-1-4`;
  const excludedAttempt = `${batchId}-run-1-1`;
  const passedAttempt = `${batchId}-run-1-5`;
  const hash = createHash("sha256").update(sourceId).digest("hex");
  const policy = JSON.stringify({ projectVersionId: input.projectVersionId });
  await execute(`INSERT INTO case_suites(id,project_id,name,description,version,status,enabled,revision,policy_json,created_at,updated_at)
    VALUES ('${suiteId}','${input.projectId}','订单回归质量统计','',1,'active',TRUE,1,'${policy}','${timestamp}','${timestamp}')`);
  await seedLargeExecutionOverview(execute, {
    ...input,
    batchId,
    suiteId,
    runnerId,
    roundCount: 5,
    recordedAt: timestamp,
  });
  await execute(`INSERT INTO case_sources(id,project_id,project_version_id,test_stage_id,display_name,original_file_name,object_key,sha256,size_bytes,class_count,method_count,status,warnings_json,inspection_json,created_at,updated_at)
    VALUES ('${sourceId}','${input.projectId}','${input.projectVersionId}','${input.testStageId}','Orders','orders.jar','${sourceId}','${hash}',100,${input.caseCount},${input.caseCount},'ready','[]','{}','${timestamp}','${timestamp}')`);
  await execute(`INSERT INTO case_definitions(id,project_id,project_version_id,test_stage_id,source_id,class_name,package_name,display_name,enabled,groups_json,tags_json,current_version,created_at,updated_at)
    SELECT case_definition_id,'${input.projectId}','${input.projectVersionId}','${input.testStageId}','${sourceId}',class_name,'orders',display_name,TRUE,'[]',
       CASE WHEN case_definition_id IN ('${batchId}-case-1','${batchId}-case-2') THEN '["selected"]' ELSE '[]' END,
       1,'${timestamp}','${timestamp}' FROM execution_runs WHERE batch_id='${batchId}'`);
  await execute(`UPDATE run_attempts SET result_code=CASE WHEN outcome='succeeded' THEN 'TESTNG_SUCCEEDED' ELSE 'TESTNG_ASSERTIONS_FAILED' END,
    result_summary=CASE WHEN outcome='failed' THEN 'Payment status mismatch' ELSE 'passed' END,
    duration_ms=execution_round*100
    WHERE execution_run_id IN (SELECT id FROM execution_runs WHERE batch_id='${batchId}')`);
  await execute(
    `UPDATE run_attempts SET result_code='LEASE_EXPIRED' WHERE id='${excludedAttempt}'`,
  );
  await execute(
    `UPDATE run_attempts SET finished_at='2026-09-22T01:00:00.000Z',result_summary='${"长堆栈".repeat(1_800)}' WHERE id='${failedAttempt}'`,
  );
  await execute(`INSERT INTO analytics_facts(attempt_id,project_id,batch_id,run_id,suite_id,case_definition_id,case_version,runner_id,outcome,result_code,failure_signature,duration_ms,passed,failed,skipped,completed_at,schema_version)
    SELECT a.id,'${input.projectId}','${batchId}',r.id,'${suiteId}',r.case_definition_id,1,a.runner_id,a.outcome,a.result_code,
      CASE WHEN a.outcome='failed' AND a.result_code<>'LEASE_EXPIRED' THEN 'Payment status mismatch' ELSE NULL END,
      a.duration_ms,CASE WHEN a.outcome='succeeded' THEN 1 ELSE 0 END,CASE WHEN a.outcome='failed' THEN 1 ELSE 0 END,0,a.finished_at,4
    FROM run_attempts a JOIN execution_runs r ON r.id=a.execution_run_id WHERE r.batch_id='${batchId}'
    ON CONFLICT(attempt_id) DO UPDATE SET result_code=excluded.result_code,failure_signature=excluded.failure_signature,duration_ms=excluded.duration_ms,passed=excluded.passed,failed=excluded.failed,completed_at=excluded.completed_at`);
  await execute(
    `DELETE FROM analytics_fact_pending WHERE attempt_id IN (SELECT a.id FROM run_attempts a JOIN execution_runs r ON r.id=a.execution_run_id WHERE r.batch_id='${batchId}')`,
  );
  return { batchId, suiteId, passedAttempt, sampleCount: input.caseCount * 5 - 1 };
}
