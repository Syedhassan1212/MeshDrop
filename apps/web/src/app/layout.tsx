import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "MeshDrop v2.0 — LAN Peer-to-Peer Room Sharing",
  description: "Share files directly device-to-device over local Wi-Fi using WebRTC.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
