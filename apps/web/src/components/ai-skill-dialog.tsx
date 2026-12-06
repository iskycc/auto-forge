"use client";

import { CloudUploadOutlined, FolderOpenOutlined } from "@ant-design/icons";
import { Alert, Button, Checkbox, Modal, Space, Table, Tag, Typography, Upload } from "antd";
import { useState } from "react";
import { AI_SKILL_ZIP_BYTES, type AiSkillDetail, type AiSkillSummary } from "@autoforge/contracts";
import { readApiErrorMessage } from "@/lib/client-api";
import { useConfirm } from "./ui-feedback";

const API = "/api/v1/ai-analysis/skills";

export function AiSkillDialog({ canManage, ready }: { canManage: boolean; ready: boolean }) {
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  const [skills, setSkills] = useState<AiSkillSummary[]>([]);
  const [selected, setSelected] = useState<AiSkillDetail | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function request(url: string, options?: RequestInit) {
    const response = await fetch(url, { cache: "no-store", ...options });
    if (!response.ok) {
      throw new Error((await readApiErrorMessage(response, "技能操作失败。")) ?? "技能操作失败。");
    }
    return response;
  }

  async function perform(key: string, action: () => Promise<void>) {
    setPending(key);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "技能操作失败。");
    } finally {
      setPending(null);
    }
  }

  async function refresh() {
    setSkills(await (await request(API)).json());
  }

  return (
    <>
      <Button
        disabled={!ready}
        aria-label="技能管理"
        icon={<FolderOpenOutlined />}
        onClick={() => {
          setSelected(null);
          setOpen(true);
          void perform("list", refresh);
        }}
      >
        技能管理
      </Button>
      <Modal
        open={open}
        title={selected ? selected.name + " · 文件清单" : "AI 分析技能"}
        width={860}
        footer={
          <Button onClick={() => (selected ? setSelected(null) : setOpen(false))}>
            {selected ? "返回技能列表" : "关闭"}
          </Button>
        }
        onCancel={() => setOpen(false)}
      >
        <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
          {error && <Alert showIcon type="error" title={error} />}
          {selected ? (
            <Table
              size="small"
              rowKey="path"
              dataSource={selected.files}
              pagination={{ defaultPageSize: 8, showSizeChanger: false, hideOnSinglePage: true }}
              columns={[
                { title: "文件路径", dataIndex: "path", ellipsis: true },
                {
                  title: "用途",
                  width: 120,
                  render: (_, item) => <Tag>{item.text ? "可供模型读取" : "附件"}</Tag>,
                },
                {
                  title: "下载",
                  width: 84,
                  render: (_, item) => (
                    <Button
                      type="link"
                      size="small"
                      href={API + "/" + selected.id + "?path=" + encodeURIComponent(item.path)}
                    >
                      下载
                    </Button>
                  ),
                },
              ]}
            />
          ) : (
            <>
              <Space wrap>
                <Upload
                  accept=".zip,application/zip"
                  showUploadList={false}
                  disabled={!canManage || pending !== null}
                  beforeUpload={(file) => {
                    if (file.size > AI_SKILL_ZIP_BYTES) {
                      setError("技能 ZIP 不可超过 16 MiB。");
                      return Upload.LIST_IGNORE;
                    }
                    void perform("upload", async () => {
                      const form = new FormData();
                      form.append("file", file);
                      await request(API, { method: "POST", body: form });
                      await refresh();
                    });
                    return Upload.LIST_IGNORE;
                  }}
                >
                  <Button
                    icon={<CloudUploadOutlined />}
                    loading={pending === "upload"}
                    disabled={!canManage || pending !== null}
                  >
                    上传技能 ZIP
                  </Button>
                </Upload>
                <Typography.Text type="secondary">
                  在根目录或一级技能目录放置 SKILL.md
                </Typography.Text>
              </Space>
              <Table
                size="small"
                rowKey="id"
                dataSource={skills}
                loading={pending === "list"}
                locale={{ emptyText: "暂无已上传技能" }}
                pagination={{ defaultPageSize: 6, showSizeChanger: false, hideOnSinglePage: true }}
                columns={[
                  {
                    title: "加载",
                    width: 74,
                    render: (_, skill) => (
                      <Checkbox
                        aria-label={"加载 " + skill.name}
                        checked={skill.enabled}
                        disabled={!canManage || pending !== null}
                        onChange={(event) => {
                          const enabled = event.target.checked;
                          void perform(skill.id, async () => {
                            await request(API + "/" + skill.id, {
                              method: "PATCH",
                              headers: { "content-type": "application/json" },
                              body: JSON.stringify({ enabled }),
                            });
                            await refresh();
                          });
                        }}
                      />
                    ),
                  },
                  {
                    title: "技能",
                    dataIndex: "name",
                    render: (name: string, skill) => (
                      <div className="min-w-0">
                        <Typography.Text strong className="block" ellipsis={{ tooltip: name }}>
                          {name}
                        </Typography.Text>
                        {skill.description && (
                          <Typography.Text
                            type="secondary"
                            className="block"
                            ellipsis={{ tooltip: skill.description }}
                          >
                            {skill.description}
                          </Typography.Text>
                        )}
                      </div>
                    ),
                  },
                  { title: "文件", dataIndex: "fileCount", width: 68 },
                  {
                    title: "操作",
                    width: 150,
                    render: (_, skill) => (
                      <Space size="small">
                        <Button
                          size="small"
                          type="link"
                          disabled={pending !== null}
                          onClick={() =>
                            void perform(skill.id, async () => {
                              setSelected(await (await request(API + "/" + skill.id)).json());
                            })
                          }
                        >
                          查看文件
                        </Button>
                        {canManage && (
                          <Button
                            size="small"
                            type="link"
                            danger
                            disabled={pending !== null}
                            onClick={async () => {
                              const accepted = await confirm({
                                title: "删除技能",
                                description: "将停止加载「" + skill.name + "」并清理它的文件。",
                                confirmLabel: "删除",
                                tone: "danger",
                              });
                              if (accepted) {
                                await perform(skill.id, async () => {
                                  await request(API + "/" + skill.id, { method: "DELETE" });
                                  await refresh();
                                });
                              }
                            }}
                          >
                            删除
                          </Button>
                        )}
                      </Space>
                    ),
                  },
                ]}
              />
            </>
          )}
        </Space>
      </Modal>
    </>
  );
}
