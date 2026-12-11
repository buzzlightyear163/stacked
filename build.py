import json, re, pathlib
root = pathlib.Path(__file__).parent
REPO = "buzzlightyear163/stacked"
src = (root / "src/index.src.html").read_text()
snap_path = root / "data/snapshot.json"
snap = json.loads(snap_path.read_text()) if snap_path.exists() else None
out = src.replace("__REPO__", REPO)
out = re.sub(r"/\*SNAP\*/.*?/\*END\*/", lambda m: "/*SNAP*/" + json.dumps(snap, separators=(",", ":")) + "/*END*/", out, flags=re.S)
(root / "site/index.html").write_text(out)
print("built", len(out), "snapshot" if snap else "no snapshot")
