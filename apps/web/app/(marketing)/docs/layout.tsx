import Shell from "@/components/marketing/Shell";

export default function DocsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <Shell>{children}</Shell>;
}