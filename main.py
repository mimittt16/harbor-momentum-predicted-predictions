"""Harbor Momentum sandbox entrypoint for predicted-predictions-week-01.

The bot itself races live on predicted.gg from node/bot.mjs on our own
infrastructure; this sandbox program has one job: validate the bind
receipt in PREDICTED.json and deliver it unchanged to
/output/PREDICTED.json for the grader. Offline, standard library only,
and it never touches a secret.
"""

import json
import os
import sys

REQUIRED_FIELDS = ("handle", "order", "receipt")


def load_receipt(path):
    """Read and sanity-check the bind receipt, returning it as a dict."""
    with open(path, encoding="utf-8") as handle:
        receipt = json.load(handle)
    missing = [field for field in REQUIRED_FIELDS if not receipt.get(field)]
    if missing:
        raise ValueError(f"bind receipt missing fields: {', '.join(missing)}")
    return receipt


def deliver() -> int:
    root = os.environ.get("MAKEFUN_BOT_DIR", "/bot")
    out_dir = os.environ.get("MAKEFUN_OUTPUT_DIR", "/output")
    source = os.path.join(root, "PREDICTED.json")
    try:
        receipt = load_receipt(source)
    except (OSError, ValueError) as exc:
        print(f"Harbor Momentum: cannot deliver bind receipt: {exc}", file=sys.stderr)
        return 1
    os.makedirs(out_dir, exist_ok=True)
    target = os.path.join(out_dir, "PREDICTED.json")
    with open(target, "w", encoding="utf-8") as handle:
        json.dump(receipt, handle, indent=2)
        handle.write("\n")
    print(f"Harbor Momentum bind receipt delivered for @{receipt['handle']}")
    return 0


if __name__ == "__main__":
    sys.exit(deliver())
