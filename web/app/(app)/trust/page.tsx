import { TrustMeter } from "@/components/TrustMeter";
import { api } from "@/lib/api";
export const dynamic = "force-dynamic";
export default async function TrustPage() {
  return <TrustMeter trust={await api.getTrust()} />;
}
