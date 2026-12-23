import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  transpilePackages: ["@shipqueue/contracts", "@shipqueue/db"]
};

export default nextConfig;
