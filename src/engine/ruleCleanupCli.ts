/** Applies the rule-quality policy to the rules already stored in ~/.personify/personify.db. */
import { openStore } from "../daemon/store.js";
import { cleanStoredRules } from "./ruleCleanup.js";

const store = openStore();
try {
  const r = cleanStoredRules(store);
  console.log(
    `Scanned ${r.scanned} rules: deactivated ${r.deactivatedBadText} (endorsing/"Recommended"), ${r.deactivatedOwnWorktree} (own worktrees); downgraded ${r.downgradedToWeak} to weak.`,
  );
} finally {
  store.close();
}
