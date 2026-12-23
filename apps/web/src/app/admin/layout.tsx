import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "ShipQueue - Доска владельца",
  description: "Управление очередью разработки, квотами провайдеров и выкатами",
  robots: {
    index: false,
    follow: false
  }
};

export default function AdminLayout({
  children
}: Readonly<{
  children: React.ReactNode;
}>) {
  return <div className="min-h-screen bg-[#FAF9F7] text-[#1A1918]">{children}</div>;
}
