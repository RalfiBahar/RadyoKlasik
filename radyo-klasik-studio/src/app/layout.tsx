import type { Metadata } from "next";
import { Questrial } from "next/font/google";
import "./globals.css";
import { AuthProvider } from "@/lib/auth";
import { BASE_PATH } from "@/lib/basePath";

// Same typeface as the listener website.
const questrial = Questrial({ subsets: ["latin", "latin-ext"], weight: "400" });

export const metadata: Metadata = {
  title: process.env.NEXT_PUBLIC_REHEARSAL === "true" ? "Rehearsal · Radyo Klasik Panel" : "Radyo Klasik Panel",
  description: "Self-hosted DJ host dashboard & Virtual Studio",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body
        className={questrial.className}
        style={{ backgroundImage: `url('${BASE_PATH}/background.svg')` }}
      >
        {process.env.NEXT_PUBLIC_REHEARSAL === "true" && (
          <div className="pointer-events-none fixed bottom-1 right-2 z-[100] rounded bg-amber-300 px-3 py-1 text-xs font-bold text-black">
            PRIVATE REHEARSAL
          </div>
        )}
        <AuthProvider>{children}</AuthProvider>
      </body>
    </html>
  );
}
