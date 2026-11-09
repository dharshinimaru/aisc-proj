/** Best-effort scrubber applied to any text before it leaves the process for a lesson-extraction call. */
const RULES: [RegExp, string][] = [
  [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]"],
  [/\bhttps?:\/\/\S+/gi, "[url]"],
  [/\b(sk|pk|ghp|gho|xox[abp]|AKIA)[-_A-Za-z0-9]{8,}\b/g, "[secret]"],
  [/\b[A-Fa-f0-9]{32,}\b/g, "[secret]"],
  [/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, "[secret]"],
  [/\b\d{1,3}(\.\d{1,3}){3}\b/g, "[ip]"],
  [/\+?\d[\d\s().-]{8,}\d/g, "[number]"],
  [/\b\d{6,}\b/g, "[number]"],
];

export function redact(text: string, maxLen = 500): string {
  let out = text;
  for (const [re, rep] of RULES) out = out.replace(re, rep);
  return out.length > maxLen ? `${out.slice(0, maxLen)}…` : out;
}
