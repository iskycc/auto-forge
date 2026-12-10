import type { DocumentationArticle } from "./model";

export const taskMaintenanceGuide: DocumentationArticle = {
  topic: "task-maintenance",
  label: "任务维护",
  title: "维护任务成员、用例标识与变更记录",
  group: "用例资产",
  summary: "查找任务增删用例的记录，维护标识1至标识5，并在历史结果中匹配当前标识。",
  keywords: ["成员变更", "任务维护", "批量维护", "用例清单", "任务标识"],
  diagram: {
    title: "从维护用例到核对导出",
    caption: "标识保存在用例所属的任务中。可在这个任务内按用例维护，导出失败结果时再匹配。",
    nodes: [
      { title: "查找成员", detail: "完整类路径或 CaseID" },
      { title: "维护标识", detail: "单条编辑或导入 XLSX" },
      { title: "记录原因", detail: "操作人 · 时间 · 变更范围" },
      { title: "核对导出", detail: "失败结果 · 分析清单" },
    ],
  },
  sections: [
    {
      id: "markers",
      title: "编辑用例任务标识",
      keywords: ["用例任务标识", "任务用例标识", "用例标识", "编辑用例标识", "标识1", "标识5"],
      steps: [
        {
          title: "打开用例标识",
          detail:
            "进入“用例任务 → 任务详情”，点击分区栏的“用例标识”。在浮窗中选择普通用例或 DDT，按完整类路径或 CaseID 搜索。",
        },
        {
          title: "编辑并保存",
          detail:
            "打开目标行的编辑窗口，填写标识1到标识5，每项最多 120 个字符。填入必填的“标识变更原因”后点击“保存标识”，清空某个输入框可移除该标识。",
        },
      ],
      paragraphs: [
        "具有任务查看权限的用户可以查看及导出标识。具有任务管理权限的用户可以在任务锁定时编辑或导入标识，归档任务需先恢复。相同用例加入不同任务后，各任务分别维护自己的标识。",
      ],
      preview: "task-markers",
      links: [
        { label: "批量导入与导出标识", topic: "task-maintenance", section: "marker-workbook" },
      ],
    },
    {
      id: "marker-workbook",
      title: "用 Excel 导入和导出标识",
      keywords: [
        "导入标识",
        "导入用例标识",
        "导出标识",
        "标识导入",
        "标识导出",
        "标识表列范围",
        "标识表模板",
        "标识变更原因",
      ],
      steps: [
        {
          title: "从当前任务导出",
          detail:
            "在“用例标识”浮窗点击“导出标识”。保留工作表和六个表头“用例”“标识1”“标识2”“标识3”“标识4”“标识5”。普通用例用完整类路径，DDT 用例用 CaseID。带前导零的 CaseID 保持为文本。",
        },
        {
          title: "选表并填写原因",
          detail:
            "点击“导入标识”选择编辑后的 XLSX，填写“标识变更原因”并点击“确认导入”。旧表中的“用例类型”和“成员 ID”可以保留或删除，匹配依据是“用例”列。",
        },
        {
          title: "核对结果或修正行号",
          detail:
            "留空的标识单元格取消该位置的标识，表中省略的用例保持原值。用例找不到、匹配出多个或在表内重复时，整份表格先不写入，按提示行号修正再导入。",
        },
      ],
    },
    {
      id: "member-history",
      title: "增删用例与查看变更记录",
      keywords: [
        "加入原因",
        "移除原因",
        "任务备注",
        "用例变更记录",
        "查看用例",
        "从任务中排除",
        "操作人",
      ],
      paragraphs: [
        "从普通用例、DDT 管理、高级筛选或导入结果加入任务时，先核对任务和匹配数量，再在确认弹窗填写原因。移除方式包括任务详情中的已选用例，以及用例管理中的清单匹配排除。增删均需填写原因，最多 500 字。",
        "任务详情底部的“用例变更记录”显示操作人、时间、原因和实际变更数量。点击“查看用例”按页核对明细。普通和 DDT 标识批量修改时按类型记录实际变更，重复加入、移除未加入的用例和保存相同标识不会新增变更记录。",
      ],
      links: [
        { label: "普通用例清单匹配", topic: "testng-cases", section: "selection" },
        { label: "DDT 导入结果加入任务", topic: "ddt-cases", section: "import-to-task" },
        { label: "锁定任务的成员编辑权限", topic: "case-tasks", section: "lock-editors" },
      ],
    },
    {
      id: "marker-results",
      title: "在历史失败清单中查看标识",
      keywords: ["标识列", "失败用例标识", "历史批次标识", "失败分析清单", "标识为空"],
      paragraphs: [
        "导出失败执行结果或失败用例分析清单时，平台从原任务读取当前标识。先结束批次、之后才录入的标识也能匹配到。只要当前导出的某一行填写了标识3，文件中就包含标识3列，对应没有值的行留空。其他标识列按相同规则生成。",
        "任务删除或用例已移出任务时，仍可导出历史执行结果，其中相应用例的任务标识留空。",
      ],
      links: [{ label: "选择失败用例导出范围", topic: "execution-records", section: "export" }],
    },
    {
      id: "copy",
      title: "复制任务时保留用例与标识",
      keywords: ["复制任务标识", "仅复制配置", "复制用例任务", "任务副本"],
      paragraphs: [
        "点击“复制任务”并保留默认复制范围，普通和 DDT 的现有成员及其五个标识一起复制。副本可独立维护。勾选“仅复制配置，不复制用例”时，新任务的成员及标识为空。",
        "从执行结果点击“以未通过用例创建任务”时，新任务范围取该批次的非 Pass 成员。需要完整副本时，使用原任务的“复制任务”。",
      ],
      links: [{ label: "以未通过用例创建任务", topic: "case-tasks", section: "rerun-task" }],
    },
  ],
  related: ["case-tasks", "ddt-cases", "execution-records"],
};
