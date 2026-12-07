#!/usr/bin/env python3
"""Set <lastmod> in site/static/sitemap.xml from the git history of each page.

The date is that of the newest commit that changed the page's own content.
Changes only to the shared parts of a page (header nav, footer, <script> and
<link> tags, ?v= cache busting, whitespace) are ignored, so a footer link added
to every page does not mark every page as modified. Uncommitted content changes
count as today.

URLs whose page is not in this repo (e.g. /web-wallet/) are left as they are.

Usage (from the repo root):
  python3 tools/update-sitemap.py          # update the file, print changes
  python3 tools/update-sitemap.py --check  # only report; exit 1 if stale
"""
import datetime
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITEMAP = ROOT / "site" / "static" / "sitemap.xml"
BASE = "https://sha256coin.eu/"


def page_for(url):
    """Map a sitemap URL to the page file in site/, or None."""
    rel = url[len(BASE):] if url.startswith(BASE) else None
    if rel is None:
        return None
    if rel == "":
        rel = "index.html"
    elif "." not in rel and not rel.endswith("/"):
        rel += ".html"  # clean URLs: /privacy -> privacy.html
    path = ROOT / "site" / rel
    return path if path.is_file() else None


SHARED = [
    re.compile(r"<footer\b.*?</footer>", re.S | re.I),
    re.compile(r"<nav\b.*?</nav>", re.S | re.I),
    re.compile(r"<script\b.*?</script>", re.S | re.I),
    re.compile(r"<link\b[^>]*>", re.I),
    re.compile(r"\?v=[0-9A-Za-z]+"),
]


def normalize(text):
    for rx in SHARED:
        text = rx.sub("", text)
    return re.sub(r"\s+", " ", text).strip()


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, check=True,
                          capture_output=True, text=True).stdout


def content_date(path):
    """Date (YYYY-MM-DD) of the newest commit that changed the page content."""
    rel = path.relative_to(ROOT).as_posix()
    # newest first; --follow tracks the move from the repo root into site/
    log = git("log", "--follow", "--format=@%H %cs", "--name-only", "--", rel)
    commits = []  # (hash, date, path at that commit)
    for block in log.split("@")[1:]:
        lines = [l for l in block.strip().splitlines() if l.strip()]
        h, d = lines[0].split()
        commits.append((h, d, lines[-1] if len(lines) > 1 else rel))

    def at(i):
        h, _, p = commits[i]
        return normalize(git("show", f"{h}:{p}"))

    today = datetime.date.today().isoformat()
    if commits and normalize(path.read_text(encoding="utf-8")) != at(0):
        return today  # uncommitted content change
    for i in range(len(commits)):
        if i + 1 == len(commits) or at(i) != at(i + 1):
            return commits[i][1]
    return today  # untracked new page


def main():
    check = "--check" in sys.argv[1:]
    raw = SITEMAP.read_bytes().decode("utf-8")
    entry = re.compile(r"(<loc>([^<]+)</loc>\s*<lastmod>)([^<]+)(</lastmod>)")
    changes = []

    def fix(m):
        url, old = m.group(2).strip(), m.group(3).strip()
        page = page_for(url)
        if page is None:
            return m.group(0)
        new = content_date(page)
        if new != old:
            changes.append((url, old, new))
        return m.group(1) + new + m.group(4)

    out = entry.sub(fix, raw)
    for url, old, new in changes:
        print(f"{url}: {old} -> {new}")
    if not changes:
        print("sitemap.xml lastmod dates are up to date")
    if check:
        return 1 if changes else 0
    if changes:
        SITEMAP.write_bytes(out.encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
