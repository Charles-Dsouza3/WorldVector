import type { Metadata, Viewport } from "next";
import { Analytics } from "@vercel/analytics/next";
import "./globals.css";
import "./workspace.css";
import "leaflet/dist/leaflet.css";

export const metadata: Metadata = {
  title: "WorldVector",
  description: "Explore live aircraft, vessels, satellite orbits and environmental reports on an interactive 3D globe.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#05080f",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        <Analytics />
      </body>
    </html>
  );
}
