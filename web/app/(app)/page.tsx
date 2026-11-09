import { DeckClient } from "@/components/DeckClient";
import { api } from "@/lib/api";

export const dynamic = "force-dynamic";

export default async function Home() {
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const { asks, handled_count } = await api.getAsks(since);
  return <DeckClient asks={asks} actedToday={handled_count} />;
}
