import type { Metadata } from "next";
import { IntelligenceDashboard } from "./intelligence-dashboard";

export const metadata: Metadata = {
  title: "Gravity | Software Intelligence",
  description: "Cross-repository pull request intelligence for engineering teams.",
};

export default function Home() {
  return <IntelligenceDashboard />;
}
