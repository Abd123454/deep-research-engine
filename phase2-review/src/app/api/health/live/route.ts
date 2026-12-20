import { NextResponse } from "next/server";

/** Process liveness only; intentionally does not depend on Redis or storage. */
export function GET() {
  return NextResponse.json(
    {
      status: "alive",
      timestamp: new Date().toISOString(),
      version: process.env.npm_package_version || "unknown",
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
