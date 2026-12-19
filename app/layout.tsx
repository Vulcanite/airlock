import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Airlock",
  description: "An AI agent works on a disposable copy of the shop. Only checked changes reach the real one.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="h-full">
      <body className="min-h-full">{children}</body>
    </html>
  );
}
