"use client";
import { deleteEverything } from "@/app/actions";
import { logout } from "@/app/login/actions";
import { Settings } from "./Settings";

export function SettingsClient() {
  return <Settings onDelete={deleteEverything} onDone={() => void logout()} onSignOut={() => void logout()} />;
}
