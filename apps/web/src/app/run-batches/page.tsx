import { redirectWorkspacePage } from "@/lib/request-workspace-location";

export default async function RunBatchesPage() {
  await redirectWorkspacePage("/execution-records");
}
