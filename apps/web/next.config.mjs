/** @type {import('next').NextConfig} */
const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-DNS-Prefetch-Control", value: "off" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  // Note: do not put `better-auth` here. Externalizing it makes
  // `better-auth/react` load a separate React copy during SSR, which crashes
  // hooks with "Cannot read properties of null (reading 'useRef')".
  serverExternalPackages: [
    "pg",
    "drizzle-orm",
    "@better-auth/drizzle-adapter",
    "ioredis",
    "bullmq",
    "hono",
    "pino",
    "@sentry/node",
    "@aws-sdk/client-s3",
    "@aws-sdk/s3-request-presigner",
  ],
  compiler: {
    removeConsole: process.env.NODE_ENV === "production",
  },
  images: {
    formats: ["image/avif", "image/webp"],
  },
  // Serve terminal/scripts/install.sh at https://layerflow.dev/install and
  // terminal/scripts/install.ps1 at https://layerflow.dev/install.ps1.
  // Force-include them in the serverless bundle so the routes never 404 on Vercel.
  // Paths are relative to this web app (apps/web), so the scripts sit two
  // levels up in the repo tree.
  outputFileTracingIncludes: {
    "/install": ["../../terminal/scripts/install.sh"],
    "/install.sh": ["../../terminal/scripts/install.sh"],
    "/install.ps1": ["../../terminal/scripts/install.ps1"],
  },
  // `standalone` is opt-in via env rather than hardcoded. It makes `next build`
  // emit a self-contained server (the container needs it), but it also changes
  // the shape of `.next`, which breaks local dev workflows that expect a
  // normal build. Defaulting it OFF keeps `pnpm build` on a laptop behaving the
  // way it always has; the Dockerfile sets NEXT_OUTPUT=standalone.
  ...(process.env.NEXT_OUTPUT === "standalone" ? { output: "standalone" } : {}),
};

export default nextConfig;
