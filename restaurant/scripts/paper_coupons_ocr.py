#!/usr/bin/env python3
"""Read photos of Classic Pages paper coupons with a local Ollama vision model and write a CSV
for the "Paper coupons" tab (Coupon No, Date, Name, Mobile, Address, Amount, WhatsApp OK?, Status, Photo, Check).

Usage:   python paper_coupons_ocr.py <photo folder> [output.csv]
Needs:   Ollama running, and:  ollama pull qwen2.5vl:7b
Only Python's standard library is used. Nothing leaves your computer.
"""
import base64, csv, json, os, re, sys, urllib.request

MODEL = os.environ.get("OCR_MODEL", "qwen2.5vl:7b")
URL = "http://localhost:11434/api/generate"
PROMPT = """This photo shows a handwritten "CLASSIC PAGES" coupon (often two copies of the same coupon side by side).
Read ONE coupon and reply with JSON only:
{"coupon":"A followed by the red printed number, e.g. A128","date":"DD/MM/YY as written","name":"customer name",
 "mobile":"10 digit mobile number, digits only","address":"address","amount":"number printed after Rs., e.g. 450",
 "unsure":"comma-separated list of fields you could not read clearly, or empty"}
Use an empty string for anything missing. Do not guess digits: if a digit is unclear, put "mobile" in unsure."""


def read(path):
    with open(path, "rb") as f:
        img = base64.b64encode(f.read()).decode()
    body = json.dumps({"model": MODEL, "prompt": PROMPT, "images": [img], "format": "json", "stream": False,
                       "options": {"temperature": 0}}).encode()
    req = urllib.request.Request(URL, body, {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=600) as r:
        return json.loads(json.loads(r.read())["response"])


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    folder, out = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else "paper_coupons.csv")
    photos = sorted(f for f in os.listdir(folder) if f.lower().endswith((".jpg", ".jpeg", ".png", ".webp")))
    if not photos:
        sys.exit("No photos found in " + folder)
    rows, seen = [], {}
    for i, name in enumerate(photos, 1):
        print(f"[{i}/{len(photos)}] {name}", flush=True)
        try:
            d = read(os.path.join(folder, name))
        except Exception as e:  # keep going; the row is flagged for a manual check
            d = {"unsure": "could not read: " + str(e)[:80]}
        coupon = re.sub(r"\s+", "", str(d.get("coupon", ""))).upper()
        mobile = re.sub(r"\D", "", str(d.get("mobile", "")))[-10:]
        amount = re.sub(r"[^\d]", "", str(d.get("amount", "")))
        check = [x.strip() for x in str(d.get("unsure", "")).split(",") if x.strip()]
        if not re.fullmatch(r"A\d+", coupon): check.append("coupon")
        if not re.fullmatch(r"[6-9]\d{9}", mobile): check.append("mobile")
        if coupon in seen: check.append(f"duplicate of {seen[coupon]}")
        seen.setdefault(coupon, name)
        rows.append([coupon, d.get("date", ""), d.get("name", ""), mobile, d.get("address", ""), amount,
                     "", "", name, "CHECK: " + ", ".join(dict.fromkeys(check)) if check else ""])
    rows.sort(key=lambda r: int(r[0][1:]) if re.fullmatch(r"A\d+", r[0]) else 10**9)
    with open(out, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["Coupon No", "Date (DD/MM/YY)", "Name", "Mobile (10 digits)", "Address", "Amount (Rs)",
                    "WhatsApp OK?", "Status (leave empty)", "Photo", "Check"])
        w.writerows(rows)
    flagged = sum(1 for r in rows if r[-1])
    print(f"\nDone: {len(rows)} coupons -> {out}   ({flagged} marked CHECK: look at those photos)")


if __name__ == "__main__":
    main()
