import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Gravity | Software Intelligence NEW VERSION",
  description: "Cross-repository pull request intelligence for engineering teams.",
  icons: {
    icon: "/favicon.svg",
    shortcut: "/favicon.svg",
  },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
