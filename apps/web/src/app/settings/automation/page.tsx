import { redirectWorkspacePage } from "@/lib/request-workspace-location";

import { requirePageAnyPermission } from "@/lib/auth";

export default async function LegacyAutomationPage(): Promise<never> {
  await requirePageAnyPermission(["case_suite.read"]);
  return redirectWorkspacePage("/case-suites");
}
