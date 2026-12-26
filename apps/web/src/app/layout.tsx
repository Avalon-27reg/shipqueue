import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ShipQueue",
  description: "Open-source autonomous development harness and delivery queue"
};

const THEME_INIT_SCRIPT = `(function(){try{var s=window.localStorage;if(s&&s.getItem('sq_theme')==='dark'){document.documentElement.dataset.theme='dark';document.documentElement.style.colorScheme='dark';}}catch(err){document.documentElement.dataset.theme='light';}})();`;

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
