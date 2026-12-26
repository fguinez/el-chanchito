import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Finanzas Personales",
  description: "Dashboard de finanzas personales",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    // The scroll padding is the height of the small-screen top bar: Next reads it
    // to tell whether a new page's top is hidden and must be scrolled to.
    <html
      lang="es"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased max-md:scroll-pt-14`}
    >
      <body className="h-full">{children}</body>
    </html>
  );
}
