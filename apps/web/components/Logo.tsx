import Image from "next/image";

export default function Logo({ size = 24 }: { size?: number }) {
  return (
    <span className="flex items-center gap-2">
      <Image src="/logo.png" alt="LayerFlow logo" width={size} height={size} className="rounded-md" />
      <span className="text-[15px] font-semibold tracking-tight text-ink">LayerFlow</span>
    </span>
  );
}
