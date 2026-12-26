import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ShipQueue",
  description: "Open-source autonomous development harness and delivery queue"
};

const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem('sq_theme');if(t==='dark'){document.documentElement.dataset.theme='dark';document.documentElement.style.colorScheme='dark';}}catch(e){}})();`;

export default function RootLayout({
  children
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ru" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
