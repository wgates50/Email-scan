import { NextRequest, NextResponse } from "next/server";
import { refineProfile } from "@/lib/profile";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const result = await refineProfile();
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    console.error("Profile refine failed:", err);
    return NextResponse.json({ ok: false, error: String(err) }, { status: 500 });
  }
}
