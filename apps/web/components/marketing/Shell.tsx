import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";

/**
 * Chrome for every public page: navbar, main, footer, wrapped in
 * `.marketing` (see app/(marketing)/marketing.css), which pins the light
 * marketing palette regardless of the dashboard theme.
 */
export default function MarketingShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="marketing flex min-h-screen flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded-md focus:bg-ink focus:px-3 focus:py-2 focus:text-sm focus:text-white"
      >
        Skip to content
      </a>
      <Navbar />
      <main id="main" className="flex flex-1 flex-col">
        {children}
      </main>
      <Footer />
    </div>
  );
}
