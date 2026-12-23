import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ShipQueue",
  description: "Open-source autonomous development harness and delivery queue"
};

export default function RootLayout({
  children
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
