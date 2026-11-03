#!/usr/bin/env bash
# afterFileEdit: format the edited file with prettier if installed. Never fails.
input="$(cat)"
file="$(printf '%s' "$input" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).file_path??"")}catch{}})')"
case "$file" in
  *.ts|*.tsx|*.js|*.json|*.md) npx --no-install prettier --write "$file" >/dev/null 2>&1 || true ;;
esac
exit 0
