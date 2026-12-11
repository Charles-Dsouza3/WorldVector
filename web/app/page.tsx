"use client";

import dynamic from "next/dynamic";

// WebGL needs the browser, so the globe is client-only.
const WorldVector = dynamic(() => import("@/components/WorldVector"), {
  ssr: false,
  loading: () => <div className="ge-boot">Initialising globe…</div>,
});

export default function Page() {
  return <WorldVector />;
}
