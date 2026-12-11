import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  turbopack: { root: process.cwd() },
  distDir: process.env.WORLDVECTOR_TEST_DIST ?? ".next",
};

export default nextConfig;
