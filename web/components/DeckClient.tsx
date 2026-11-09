"use client";
import { answerAsk } from "@/app/actions";
import { Deck } from "./Deck";
import type { MeAsk } from "@/lib/types";

export function DeckClient(props: { asks: MeAsk[]; actedToday: number }) {
  return <Deck {...props} answer={answerAsk} />;
}
