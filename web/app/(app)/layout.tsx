import { Nav } from "@/components/Nav";
import { apiMode } from "@/lib/api";
import { requireSession } from "@/lib/auth";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  await requireSession();
  return (
    <main className="shell">
      {apiMode() === "mock" && <p className="tag" role="note">Demo data. The Decision API isn't connected.</p>}
      {children}
      <Nav />
    </main>
  );
}
