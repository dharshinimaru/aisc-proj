"use client";
import { answerAsk } from "@/app/actions";
import { Deck } from "./Deck";
import type { AskItem } from "@/lib/types";

export function DeckClient(props: { asks: AskItem[]; actedToday: number }) {
  return <Deck {...props} answer={answerAsk} />;
}
