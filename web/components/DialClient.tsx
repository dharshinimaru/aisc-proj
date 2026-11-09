"use client";
import { setDial } from "@/app/actions";
import { Dial } from "./Dial";
import type { MeDialsResponse } from "@/lib/types";

export function DialClient({ initial }: { initial: MeDialsResponse["dials"] }) {
  return <Dial initial={initial} save={setDial} />;
}
