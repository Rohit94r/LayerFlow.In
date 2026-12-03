import type { Metadata } from "next";
import Hero from "@/components/Hero";
import SurfacesSection from "@/components/SurfacesSection";
import HowItWorks from "@/components/HowItWorks";
import PricingSection from "@/components/PricingSection";
import FaqSection, { FAQ } from "@/components/FaqSection";
import CtaSection from "@/components/CtaSection";

const TITLE = "LayerFlow — Think. Build. Automate.";
const DESCRIPTION =
  "A persistent AI development workspace. Plan in chat, build with the lf terminal CLI, and automate with agents — all on one shared project context. Start anywhere. Continue anywhere.";

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  keywords: [
    "AI development workspace",
    "AI coding CLI",
    "terminal coding agent",
    "developer agents",
    "project memory",
    "AI chat for developers",
    "LayerFlow",
  ],
  metadataBase: new URL("https://layerflow.dev"),
  alternates: { canonical: "https://layerflow.dev/" },
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    url: "https://layerflow.dev/",
    siteName: "LayerFlow",
    images: [{ url: "/og.png", width: 1200, height: 630, alt: "LayerFlow" }],
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
    images: ["/og.png"],
  },
  icons: {
    icon: "/favicon.png",
    shortcut: "/favicon.png",
    apple: "/favicon.png",
  },
};

const jsonLd = [
  {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    "@id": "https://layerflow.dev/#app",
    name: "LayerFlow",
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Web, macOS, Linux, Windows",
    description: DESCRIPTION,
    url: "https://layerflow.dev",
    image: "https://layerflow.dev/og.png",
    featureList: [
      "Browser chat tied to a project",
      "lf terminal coding agent with approval before every edit and command",
      "Developer agents that run on demand or on a schedule",
      "Shared project memory across chat, terminal and agents",
      "Managed AI gateway with plan usage limits",
    ],
    publisher: { "@id": "https://layerflow.dev/#org" },
  },
  {
    "@context": "https://schema.org",
    "@type": "Organization",
    "@id": "https://layerflow.dev/#org",
    name: "LayerFlow",
    url: "https://layerflow.dev",
    logo: "https://layerflow.dev/logo.png",
  },
  {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: FAQ.map((item) => ({
      "@type": "Question",
      name: item.q,
      acceptedAnswer: { "@type": "Answer", text: item.a },
    })),
  },
];

export default function Home() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <Hero />
      <SurfacesSection />
      <HowItWorks />
      <PricingSection />
      <FaqSection />
      <CtaSection />
    </>
  );
}
