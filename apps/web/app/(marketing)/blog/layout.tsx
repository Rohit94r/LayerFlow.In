import Shell from "@/components/marketing/Shell";

export default function BlogLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <Shell>{children}</Shell>;
}