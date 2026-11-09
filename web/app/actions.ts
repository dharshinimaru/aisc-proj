"use server";
import { revalidatePath } from "next/cache";
import { api } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { buildOutcome, CHIPS, type Chip, type Swipe } from "@/lib/outcome";
import type { DialLevel, MeDialsResponse } from "@/lib/types";
import { DIAL_LEVELS } from "@/lib/types";

export interface ActionResult { ok: boolean; error?: string }

const fail = (e: unknown): ActionResult => ({ ok: false, error: e instanceof Error ? e.message : "Something went wrong" });

export async function answerAsk(decisionId: string, swipe: Swipe, chip?: Chip, note?: string): Promise<ActionResult> {
  await requireSession();
  if (!/^dec_[\w-]+$/.test(decisionId) || !["yes", "no", "not_like_that"].includes(swipe)) return { ok: false, error: "Bad request" };
  if (chip !== undefined && !CHIPS.includes(chip)) return { ok: false, error: "Bad request" };
  try {
    await api.reportOutcome(buildOutcome(decisionId, swipe, chip, note));
    revalidatePath("/trust");
    return { ok: true };
  } catch (e) { return fail(e); }
}

export async function setDial(domain: string, level: DialLevel): Promise<ActionResult & { dials?: MeDialsResponse["dials"] }> {
  await requireSession();
  if (!DIAL_LEVELS.includes(level) || !domain) return { ok: false, error: "Bad request" };
  try {
    const res = await api.putDial({ domain, level });
    return { ok: true, dials: res.dials };
  } catch (e) { return fail(e); }
}

export async function revokeGrant(agent: string, domains: string[]): Promise<ActionResult> {
  await requireSession();
  try {
    await api.postGrant({ agent, domains, revoke: true });
    revalidatePath("/agents");
    return { ok: true };
  } catch (e) { return fail(e); }
}

export async function deleteEverything(confirmation: string): Promise<ActionResult> {
  await requireSession();
  if (confirmation !== "delete everything") return { ok: false, error: "Type “delete everything” to confirm." };
  try {
    await api.deleteMe();
  } catch (e) { return fail(e); }
  const { cookies } = await import("next/headers");
  (await cookies()).delete("nod_session");
  return { ok: true };
}
