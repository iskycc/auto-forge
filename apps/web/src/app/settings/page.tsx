import { redirectWorkspacePage } from "@/lib/request-workspace-location";

import { requirePagePermission } from "@/lib/auth";

export default async function ManagementPage(): Promise<never> {
  await requirePagePermission("settings.read", undefined);
  return redirectWorkspacePage("/settings/platform?section=configuration");
}
