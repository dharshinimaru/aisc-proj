import { DialClient } from "@/components/DialClient";
import { api } from "@/lib/api";
export const dynamic = "force-dynamic";
export default async function DialPage() {
  return <DialClient initial={(await api.getDials()).dials} />;
}
