import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = { title: "Nod", description: "Decide what your agents may do." };
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#f7f6f3" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
