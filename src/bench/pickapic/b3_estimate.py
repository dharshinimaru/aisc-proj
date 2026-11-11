"""bench3 cache-aware dry-run cost estimate (PREREG section 6). Pure arithmetic: no API call, no key read.
Upper-bound assumptions until thumbnails exist: image = 256x256 -> 87 tokens; caption 30 tokens; 60 tokens overhead per judgment; system 200; output 40."""
import sys
IMG, CAP, OVH, SYS, OUT = 87, 30, 60, 200, 40
P_IN, P_W, P_R, P_OUT = 2.00, 2.50, 0.10, 10.00          # $/MTok, Sonnet 5.5 (PREREG section 5)
users = int(sys.argv[1]) if len(sys.argv) > 1 else 60
item = 2 * IMG + CAP + OVH; T = 50
tot = 0.0
for n in (0, 10, 50):
    hist = SYS + n * item
    if n == 0:
        per_user = T * ((hist + item) * P_IN + OUT * P_OUT) / 1e6
    else:
        first = (hist * P_W + item * P_IN + OUT * P_OUT) / 1e6
        rest = (T - 1) * (hist * P_R + item * P_IN + OUT * P_OUT) / 1e6
        per_user = first + rest
    print(f"n={n:>2}: history {hist:>6} tok, ${per_user:.4f}/user, ${per_user*users:.2f} for {users} users, {T*users} calls")
    tot += per_user * users
print(f"TOTAL (upper-bound tokens) ${tot:.2f}; x1.25 safety margin ${tot*1.25:.2f}; cap $40.00")
