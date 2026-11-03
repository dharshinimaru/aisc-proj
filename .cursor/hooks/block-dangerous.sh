#!/usr/bin/env bash
# beforeShellExecution: deny destructive commands; allow everything else.
# Verify the output shape against Cursor's current hooks docs before relying on it unattended.
input="$(cat)"
cmd="$(printf '%s' "$input" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).command??"")}catch{}})')"
if printf '%s' "$cmd" | grep -Eq 'rm -rf|git push (-f|--force)|git reset --hard|git clean'; then
  echo '{"permission":"deny","user_message":"Blocked a destructive command.","agent_message":"That command is blocked in this repo. Find a non-destructive way, or ask the user."}'
else
  echo '{"permission":"allow"}'
fi
exit 0
