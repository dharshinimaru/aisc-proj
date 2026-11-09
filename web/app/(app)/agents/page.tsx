import { AgentsClient } from "@/components/AgentsClient";
import { api } from "@/lib/api";
export const dynamic = "force-dynamic";
export default async function AgentsPage() {
  return <AgentsClient grants={(await api.getGrants()).grants} />;
}
