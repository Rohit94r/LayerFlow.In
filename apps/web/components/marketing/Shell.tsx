import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import ScrollReveal from "@/components/ScrollReveal";

/**
 * Shared shell for every public page.
 *
 * These routes used to mount a second, unrelated chrome (marketing/Navbar +
 * landing/footer) that rendered in the dark dashboard theme, so they looked
 * nothing like the homepage. They now mount the exact navbar and footer the
 * landing page uses, wrapped in `.landing` — the class that carries the cream
 * marketing palette and the Satoshi/Fraunces type stack.
 */
export default function MarketingShell({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="landing flex min-h-full flex-col">
      <ScrollReveal />
      <Navbar />
      <main className="flex flex-1 flex-col">{children}</main>
      <Footer />
    </div>
  );
}