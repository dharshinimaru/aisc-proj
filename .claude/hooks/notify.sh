#!/usr/bin/env bash
# Notification: desktop ping when an agent needs you. Never fails.
input="$(cat)"
msg="$(printf '%s' "$input" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write((JSON.parse(s).message??"Agent needs you").replace(/"/g,"\x27"))}catch{process.stdout.write("Agent needs you")}})')"
if command -v osascript >/dev/null 2>&1; then
  osascript -e "display notification \"$msg\" with title \"Claude Code\"" >/dev/null 2>&1
elif command -v notify-send >/dev/null 2>&1; then
  notify-send "Claude Code" "$msg" >/dev/null 2>&1
fi
exit 0
