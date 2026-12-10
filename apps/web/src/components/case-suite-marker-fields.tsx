"use client";

import { Form, Input } from "antd";
import {
  CASE_SUITE_MARKER_HEADERS,
  CASE_SUITE_MARKER_TEXT_LIMIT,
  CASE_SUITE_MEMBER_REMARK_LIMIT,
} from "@autoforge/contracts";

export function CaseSuiteMarkerFields() {
  return (
    <>
      <div className="grid grid-cols-2 gap-x-4">
        {CASE_SUITE_MARKER_HEADERS.map((label, index) => (
          <Form.Item
            key={label}
            name={["markers", index]}
            label={label}
            rules={[{ max: CASE_SUITE_MARKER_TEXT_LIMIT }]}
          >
            <Input maxLength={CASE_SUITE_MARKER_TEXT_LIMIT} allowClear />
          </Form.Item>
        ))}
      </div>
      <MarkerChangeReason />
    </>
  );
}

export function MarkerChangeReason() {
  return (
    <Form.Item
      name="remark"
      label="标识变更原因"
      rules={[{ required: true, whitespace: true, message: "请填写标识变更原因。" }]}
    >
      <Input.TextArea
        rows={2}
        maxLength={CASE_SUITE_MEMBER_REMARK_LIMIT}
        placeholder="填写原因，将记录在用例变更记录中"
      />
    </Form.Item>
  );
}
