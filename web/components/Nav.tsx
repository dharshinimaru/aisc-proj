"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [["/", "Deck"], ["/dial", "Dial"], ["/trust", "Trust"], ["/agents", "Agents"], ["/settings", "Settings"]] as const;

export function Nav() {
  const path = usePathname();
  return (
    <nav className="nav" aria-label="Main">
      {LINKS.map(([href, label]) => (
        <Link key={href} href={href} aria-current={path === href ? "page" : undefined}>{label}</Link>
      ))}
    </nav>
  );
}
