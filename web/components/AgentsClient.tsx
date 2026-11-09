"use client";
import { revokeGrant } from "@/app/actions";
import { Agents } from "./Agents";
import type { MeGrant } from "@/lib/types";

export function AgentsClient({ grants }: { grants: MeGrant[] }) {
  return <Agents grants={grants} revoke={revokeGrant} />;
}
