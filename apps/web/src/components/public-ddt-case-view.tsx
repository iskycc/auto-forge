"use client";

import { CodeOutlined, SearchOutlined } from "@ant-design/icons";
import {
  Button,
  Card,
  Descriptions,
  Empty,
  Flex,
  Input,
  Result,
  Table,
  Tabs,
  Tag,
  Typography,
} from "antd";
import Link from "next/link";
import { useMemo, useState, type ReactNode } from "react";
import {
  ddtCaseCell,
  ddtCommonFields,
  ddtJourneySteps,
  ddtStepNames,
  type DdtCaseData,
} from "@autoforge/domain";
import { BrandMark } from "./brand-mark";
import { ColorModeToggle } from "./color-mode-toggle";
import { DdtCellValuePreview } from "./ddt-cell-value-preview";
import { DocumentationLink } from "./documentation-link";

const sharedFieldsKey = "shared";
const fieldColumns = [
  {
    title: "字段名",
    dataIndex: "name",
    width: "32%",
    render: (name: string) => (
      <Typography.Text strong className="[overflow-wrap:anywhere]">
        {name}
      </Typography.Text>
    ),
  },
  {
    title: "字段值",
    dataIndex: "value",
    render: (value: DdtCaseData[string], record: { name: string }) => (
      <div className="min-w-0 [&_pre]:m-0 [&_pre]:max-h-64 [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap [&_pre]:text-sm [&_pre]:[overflow-wrap:anywhere]">
        <DdtCellValuePreview key={record.name} value={value} previewCharacters={360} />
      </div>
    ),
  },
];

function PublicDdtViewLayout({ children, jsonUrl }: { children: ReactNode; jsonUrl?: string }) {
  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-solid border-border bg-card">
        <Flex
          align="center"
          justify="space-between"
          gap="middle"
          className="mx-auto w-full max-w-6xl px-6 py-3"
        >
          <Link
            href="/"
            className="flex items-center gap-2 text-base font-semibold text-foreground"
          >
            <BrandMark />
            AutoForge
          </Link>
          <Flex align="center" gap="small">
            {jsonUrl ? (
              <Button
                href={jsonUrl}
                target="_blank"
                rel="noopener noreferrer"
                icon={<CodeOutlined />}
              >
                原始 JSON
              </Button>
            ) : null}
            <DocumentationLink topic="ddt-cases" section="open-api-view" />
            <ColorModeToggle />
          </Flex>
        </Flex>
      </header>
      <main className="mx-auto grid w-full max-w-6xl gap-5 px-6 py-7">{children}</main>
    </div>
  );
}

export function PublicDdtCaseUnavailable() {
  return (
    <PublicDdtViewLayout>
      <Card className="mx-auto w-full max-w-xl">
        <Result
          status="404"
          title={<h1 className="m-0 text-xl">找不到 DDT 用例</h1>}
          subTitle="请核对地址中的 CaseID，以及用例所属项目、版本和测试阶段。"
        />
      </Card>
    </PublicDdtViewLayout>
  );
}

export function PublicDdtCaseView({
  data,
  caseId,
  jsonUrl,
}: {
  data: DdtCaseData;
  caseId: string;
  jsonUrl: string;
}) {
  const displayId = String(ddtCaseCell(data, "CaseID") ?? caseId);
  const caseName = String(ddtCaseCell(data, "CaseName") ?? "").trim();
  const sr = ddtCaseCell(data, "srNum") ?? ddtCaseCell(data, "SRID");
  const journey = ddtJourneySteps(data) !== null;
  return (
    <PublicDdtViewLayout jsonUrl={jsonUrl}>
      <Card>
        <Flex vertical gap="small" align="start">
          <Tag color="blue">{journey ? "DDT 用户旅程用例" : "DDT 用例"}</Tag>
          <Typography.Title
            level={1}
            title={caseName || displayId}
            className="m-0! line-clamp-2 w-full [overflow-wrap:anywhere]"
          >
            {caseName || displayId}
          </Typography.Title>
          <Descriptions
            size="small"
            column={2}
            className="w-full max-w-xl [overflow-wrap:anywhere]"
            items={[
              { key: "case-id", label: "CaseID", children: displayId },
              ...(sr ? [{ key: "sr", label: "SR", children: String(sr) }] : []),
            ]}
          />
        </Flex>
      </Card>
      <PublicDdtCaseFields data={data} />
    </PublicDdtViewLayout>
  );
}

function PublicDdtCaseFields({ data }: { data: DdtCaseData }) {
  const stepNames = useMemo(() => ddtStepNames(data), [data]);
  const [step, setStep] = useState(stepNames[0] ?? sharedFieldsKey);
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(1);
  const rows = useMemo(() => {
    const steps = ddtJourneySteps(data);
    const fields = steps ? (steps[step] ?? ddtCommonFields(data)) : data;
    const search = filter.trim().toLocaleLowerCase();
    return Object.entries(fields)
      .filter(([name]) => name.toLocaleLowerCase().includes(search))
      .map(([name, value]) => ({ name, value }));
  }, [data, filter, step]);

  return (
    <section className="min-w-0" aria-label="用例字段">
      <Card
        title="用例字段"
        extra={
          <Input
            aria-label="搜索字段名"
            placeholder="搜索字段名"
            prefix={<SearchOutlined />}
            className="w-60"
            allowClear
            value={filter}
            onChange={(event) => {
              setFilter(event.target.value);
              setPage(1);
            }}
          />
        }
      >
        {stepNames.length ? (
          <Tabs
            activeKey={step}
            onChange={(key) => {
              setStep(key);
              setPage(1);
            }}
            items={[
              ...stepNames.map((key) => ({ key, label: key.toUpperCase() })),
              { key: sharedFieldsKey, label: "共享字段" },
            ]}
          />
        ) : null}
        <Table
          columns={fieldColumns}
          dataSource={rows}
          rowKey="name"
          size="middle"
          tableLayout="fixed"
          className="[&_.ant-table-tbody_>_tr_>_td]:align-top"
          pagination={{
            current: page,
            pageSize: 25,
            hideOnSinglePage: true,
            showSizeChanger: false,
            onChange: setPage,
          }}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={filter.trim() ? "没有匹配的字段" : "暂无字段"}
              />
            ),
          }}
        />
      </Card>
    </section>
  );
}
