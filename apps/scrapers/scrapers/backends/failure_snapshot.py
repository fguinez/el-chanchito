"""Best-effort snapshots of a Playwright tab when a scraper leg fails.

`save_failure_snapshot` writes a screenshot, the page HTML and a small
meta.json into `local/scraper-failures/<institution>-<UTC stamp>-<stage>/`
(gitignored; `SCRAPER_FAILURE_DIR` overrides the parent directory), so an
intermittent failure can be diagnosed after the fact. It never raises and
every Playwright call in it is bounded. Inputs are masked in the screenshot
and their values dropped from the HTML; the meta keeps only host and path.
See `scrapers.errors` for what goes where.
"""

from __future__ import annotations

import datetime
import json
import logging
import os
import re
import shutil
from pathlib import Path

from scrapers.errors import safe_location

logger = logging.getLogger(__name__)

FAILURE_DIR_ENV = "SCRAPER_FAILURE_DIR"
KEEP_PER_INSTITUTION = 20

_SCREENSHOT_TIMEOUT_MS = 10_000
_HTML_TIMEOUT_MS = 5_000

# Cloned so the live page is untouched; typed values never reach the file.
_HTML_JS = """
el => {
  const copy = el.cloneNode(true);
  for (const field of copy.querySelectorAll('input, textarea, select')) {
    field.removeAttribute('value');
    if (field.tagName === 'TEXTAREA') field.textContent = '';
  }
  return {title: document.title || '', html: copy.outerHTML};
}
"""

_UNSAFE_NAME_RE = re.compile(r"[^a-z0-9_]+")


def _find_repo_root() -> Path:
    """The checkout root (the directory holding uv.lock), in a checkout or the image."""
    here = Path(__file__).resolve()
    for parent in here.parents:
        if (parent / "uv.lock").is_file():
            return parent
    return here.parents[4]


def failure_dir() -> Path:
    """Where snapshots go: `$SCRAPER_FAILURE_DIR`, else `<repo>/local/scraper-failures`."""
    override = os.environ.get(FAILURE_DIR_ENV, "").strip()
    if override:
        return Path(override).expanduser()
    return _find_repo_root() / "local" / "scraper-failures"


def page_location(page) -> str:
    """Host and path of the tab, for errors; the query and `;` path params are dropped."""
    try:
        location = safe_location(page.url or "")
    except Exception:
        return "an unknown page"
    return location or "an unknown page"


def _slug(text: str) -> str:
    return _UNSAFE_NAME_RE.sub("_", text.lower()).strip("_") or "unknown"


def _write_private(path: Path, data: bytes) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)


def _make_snapshot_dir(base: Path, name: str) -> Path:
    if not base.exists():
        base.mkdir(parents=True, mode=0o700)
    for attempt in range(1, 100):
        target = base / (name if attempt == 1 else f"{name}-{attempt}")
        try:
            target.mkdir(mode=0o700)
            return target
        except FileExistsError:
            continue
    raise FileExistsError(name)


def _prune(base: Path, institution: str, keep: int) -> None:
    """Remove all but the newest `keep` snapshot dirs of `institution`."""
    pattern = re.compile(rf"^{re.escape(institution)}-\d{{8}}-\d{{6}}-")
    dirs = sorted(entry for entry in base.iterdir() if entry.is_dir() and pattern.match(entry.name))
    for old in dirs[: max(len(dirs) - keep, 0)]:
        shutil.rmtree(old, ignore_errors=True)


def save_failure_snapshot(page, institution: str, stage: str) -> Path | None:
    """Save the tab's screenshot, HTML and location; return the dir, or None.

    Best-effort: logs a WARNING and returns None instead of raising.
    """
    try:
        institution_slug, stage_slug = _slug(institution), _slug(stage)
        now = datetime.datetime.now(datetime.UTC)
        base = failure_dir()
        target = _make_snapshot_dir(base, f"{institution_slug}-{now:%Y%m%d-%H%M%S}-{stage_slug}")
    except Exception as exc:
        logger.warning("%s: failure snapshot not saved (%s)", institution, type(exc).__name__)
        return None

    missing: list[str] = []
    try:
        mask = [page.locator("input, textarea")]
        png = page.screenshot(full_page=True, timeout=_SCREENSHOT_TIMEOUT_MS, mask=mask)
        _write_private(target / "screenshot.png", png)
    except Exception as exc:
        missing.append(f"screenshot ({type(exc).__name__})")
    title = ""
    try:
        dump = page.locator(":root").evaluate(_HTML_JS, timeout=_HTML_TIMEOUT_MS)
        title = str(dump.get("title") or "")
        _write_private(target / "page.html", str(dump.get("html") or "").encode())
    except Exception as exc:
        missing.append(f"html ({type(exc).__name__})")
    meta = {
        "institution": institution,
        "stage": stage,
        "location": page_location(page),
        "title": title,
        "captured_at": now.isoformat(timespec="seconds"),
        "missing": missing,
    }
    try:
        _write_private(target / "meta.json", json.dumps(meta, indent=2).encode())
    except Exception as exc:
        missing.append(f"meta ({type(exc).__name__})")
    try:
        _prune(base, institution_slug, KEEP_PER_INSTITUTION)
    except Exception as exc:
        logger.warning("%s: pruning failure snapshots failed (%s)", institution, type(exc).__name__)

    if missing:
        logger.warning(
            "%s: partial failure snapshot at %s (missing: %s)",
            institution,
            target,
            ", ".join(missing),
        )
    else:
        logger.warning("%s: failure snapshot saved at %s", institution, target)
    return target
