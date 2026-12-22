import type { Metadata, Viewport } from "next";
import {
  Barlow_Condensed,
  Courier_Prime,
  Fredoka,
  Geist,
  Geist_Mono,
  Lora,
  Oswald,
  Saira_Stencil_One,
} from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// Display faces, one per module skin (modules/skins). Not preloaded: a board
// only downloads the ones its modules use.
const lora = Lora({ variable: "--font-lora", subsets: ["latin"], style: ["normal", "italic"], preload: false });
const oswald = Oswald({ variable: "--font-oswald", subsets: ["latin"], preload: false });
const fredoka = Fredoka({ variable: "--font-fredoka", subsets: ["latin"], preload: false });
const barlow = Barlow_Condensed({
  variable: "--font-barlow",
  subsets: ["latin"],
  weight: ["500", "600", "700"],
  preload: false,
});
const stencil = Saira_Stencil_One({ variable: "--font-stencil", subsets: ["latin"], weight: "400", preload: false });
const courier = Courier_Prime({ variable: "--font-courier", subsets: ["latin"], weight: ["400", "700"], preload: false });

const fonts = [geistSans, geistMono, lora, oswald, fredoka, barlow, stencil, courier].map((f) => f.variable).join(" ");

export const metadata: Metadata = {
  title: "superfeed",
  description: "Modular feed dashboard",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${fonts} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
