"""Best-effort snapshots of a Playwright tab when a scraper leg fails.

`save_failure_snapshot` writes a screenshot, the page HTML and a small
meta.json into `local/scraper-failures/<institution>-<UTC stamp>-<stage>/`
(gitignored; `SCRAPER_FAILURE_DIR` overrides the parent directory), so an
intermittent failure can be diagnosed after the fact. It never raises and
its Playwright calls share one wall-clock budget (see `_CAPTURE_BUDGET_S`).

What a snapshot holds, honestly: a snapshot of a post-login stage shows the
account data the page displayed (balances, names, card digits, movements),
in the screenshot and in the HTML. Only what the user could type or what the
page keeps out of sight is stripped: form fields, contenteditable regions
and `<select>`s are masked in the screenshot; in the HTML (a clone, the live
page is untouched) field values, contenteditable content, `<script>`,
`<noscript>`, `<meta>` (but its charset), HTML comments, iframe sources and
every `data-*` attribute are removed, and every URL in an attribute or an
inline style is cut to scheme, host and path. The mask reaches every frame (a login form often sits
in an iframe); the HTML holds the top document only, since `outerHTML` does
not include a frame's DOM. So snapshots live only in that local directory:
gitignored, the dirs 0700 and the files 0600, the newest
`KEEP_PER_INSTITUTION` per institution kept. Never copy one into the repo,
an issue or a commit; redact any excerpt first. The meta keeps the page
title as shown and, for the location, only host and path (`safe_location`).
See `scrapers.errors` for what goes where.
"""

from __future__ import annotations

import datetime
import json
import logging
import os
import re
import shutil
import time
from pathlib import Path

from scrapers.errors import UNKNOWN_LOCATION, safe_location

logger = logging.getLogger(__name__)

FAILURE_DIR_ENV = "SCRAPER_FAILURE_DIR"
KEEP_PER_INSTITUTION = 20

# One wall-clock budget for the whole capture; each step gets at most its own
# cap and whatever is left of the budget, and a step with nothing left is
# skipped and recorded as "timed out".
_CAPTURE_BUDGET_S = 15.0
_SCREENSHOT_TIMEOUT_MS = 10_000
_HTML_TIMEOUT_MS = 5_000
_MIN_STEP_MS = 250

# Masked (painted over) in the screenshot: everything the user types into.
_EDITABLE_SELECTOR = '[contenteditable]:not([contenteditable="false"])'
MASK_SELECTOR = f"input, textarea, select, {_EDITABLE_SELECTOR}"

# Stripped from the cloned DOM before it is serialized.
_VALUE_FIELDS_SELECTOR = "input, textarea, select"
_VALUE_ATTRIBUTES = ("value", "checked", "selected")
_REMOVED_ELEMENTS_SELECTOR = "script, noscript"
_IFRAME_ATTRIBUTES = ("src", "srcdoc")
_DATA_ATTRIBUTE_PREFIX = "data-"
# URL-bearing attributes cut to scheme, host and path (no query, fragment or
# `;` params, which can carry session ids or tokens); so are inline-style
# `url(...)`s. `srcset` is cut per candidate.
_URL_ATTRIBUTES = ("href", "src", "srcset", "action", "formaction", "poster")

# A function expression for `page.wait_for_function`: it returns the dump at
# once (an object is truthy), and Playwright enforces that call's timeout in
# its driver process, so a renderer stuck in this script cannot hang the
# scraper thread (`Locator.evaluate(timeout=)` only bounds finding the node).
_HTML_JS = r"""
() => {
  const VALUE_FIELDS = %(value_fields)s;
  const VALUE_ATTRIBUTES = %(value_attributes)s;
  const REMOVED = %(removed)s;
  const EDITABLE = %(editable)s;
  const IFRAME_ATTRIBUTES = %(iframe_attributes)s;
  const DATA_PREFIX = %(data_prefix)s;
  const URL_ATTRIBUTES = %(url_attributes)s;
  const cutUrl = (url) => {
    const cut = url.split('#')[0].split('?')[0];
    return /^\s*data:/i.test(cut) ? cut : cut.split(';')[0];
  };
  const cutSrcset = (value) => value.split(',').map((candidate) => {
    const [url, ...descriptor] = candidate.trim().split(/\s+/);
    return [cutUrl(url), ...descriptor].join(' ');
  }).join(', ');
  const copy = document.documentElement.cloneNode(true);
  for (const node of copy.querySelectorAll(REMOVED)) node.remove();
  for (const meta of copy.querySelectorAll('meta')) {
    if (!meta.hasAttribute('charset')) { meta.remove(); continue; }
    for (const name of meta.getAttributeNames()) {
      if (name !== 'charset') meta.removeAttribute(name);
    }
  }
  for (const field of copy.querySelectorAll(VALUE_FIELDS)) {
    for (const name of VALUE_ATTRIBUTES) field.removeAttribute(name);
    if (field.tagName === 'TEXTAREA') field.textContent = '';
  }
  for (const option of copy.querySelectorAll('option')) option.removeAttribute('selected');
  for (const node of copy.querySelectorAll(EDITABLE)) node.textContent = '';
  for (const frame of copy.querySelectorAll('iframe')) {
    for (const name of IFRAME_ATTRIBUTES) frame.removeAttribute(name);
  }
  const comments = [];
  const walker = document.createTreeWalker(copy, NodeFilter.SHOW_COMMENT);
  while (walker.nextNode()) comments.push(walker.currentNode);
  for (const comment of comments) comment.remove();
  for (const node of [copy, ...copy.querySelectorAll('*')]) {
    for (const name of node.getAttributeNames()) {
      if (name.startsWith(DATA_PREFIX)) node.removeAttribute(name);
    }
    for (const name of URL_ATTRIBUTES) {
      const value = node.getAttribute(name);
      if (value === null) continue;
      node.setAttribute(name, name === 'srcset' ? cutSrcset(value) : cutUrl(value));
    }
    const style = node.getAttribute('style');
    if (style !== null) {
      node.setAttribute('style', style.replace(
        /url\(\s*(['"]?)(.*?)\1\s*\)/gi,
        (match, quote, url) => `url(${quote}${cutUrl(url)}${quote})`,
      ));
    }
  }
  return {title: document.title || '', html: copy.outerHTML};
}
""" % {
    "value_fields": json.dumps(_VALUE_FIELDS_SELECTOR),
    "value_attributes": json.dumps(list(_VALUE_ATTRIBUTES)),
    "removed": json.dumps(_REMOVED_ELEMENTS_SELECTOR),
    "editable": json.dumps(_EDITABLE_SELECTOR),
    "iframe_attributes": json.dumps(list(_IFRAME_ATTRIBUTES)),
    "data_prefix": json.dumps(_DATA_ATTRIBUTE_PREFIX),
    "url_attributes": json.dumps(list(_URL_ATTRIBUTES)),
}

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
    """Host and path of the tab, for messages (see `safe_location`).

    `UNKNOWN_LOCATION` when the URL is unreadable; `ScraperError` and
    `safe_location` treat that sentinel as no location at all.
    """
    try:
        location = safe_location(page.url or "")
    except Exception:
        return UNKNOWN_LOCATION
    return location or UNKNOWN_LOCATION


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


class _Budget:
    """The wall-clock time left for one capture."""

    def __init__(self, seconds: float) -> None:
        self._deadline = time.monotonic() + seconds

    def step_ms(self, cap_ms: int) -> int | None:
        """The timeout for the next step, or None when too little is left."""
        left_ms = int((self._deadline - time.monotonic()) * 1000)
        if left_ms < _MIN_STEP_MS:
            return None
        return min(cap_ms, left_ms)


def _mask_locators(page) -> list:
    """`MASK_SELECTOR` in every frame of the tab, child iframes included.

    `page.frames` and `locator()` are local and lazy (no round trip), so this
    adds no wait; a frame that cannot give a locator is skipped, and the top
    page's locator is the fallback when none can.
    """
    masks = []
    try:
        frames = list(page.frames)
    except Exception:
        frames = []
    for frame in frames:
        try:
            masks.append(frame.locator(MASK_SELECTOR))
        except Exception:
            continue
    return masks or [page.locator(MASK_SELECTOR)]


def _failure_reason(exc: BaseException) -> str:
    return "timed out" if type(exc).__name__ == "TimeoutError" else type(exc).__name__


def _capture_html(page, timeout_ms: int) -> dict:
    """The stripped dump; `json_value()` is unbounded but runs only after the renderer answered."""
    handle = page.wait_for_function(_HTML_JS, timeout=timeout_ms, polling=100)
    try:
        dump = handle.json_value()
    finally:
        try:
            handle.dispose()
        except Exception:
            pass
    return dump if isinstance(dump, dict) else {}


def save_failure_snapshot(page, institution: str, stage: str) -> Path | None:
    """Save the tab's screenshot, HTML and location; return the dir, or None.

    Best-effort: logs a WARNING and returns None instead of raising. Every
    file is written 0600 in a 0700 dir; see the module docstring for what a
    snapshot still contains.
    """
    budget = _Budget(_CAPTURE_BUDGET_S)
    try:
        institution_slug, stage_slug = _slug(institution), _slug(stage)
        now = datetime.datetime.now(datetime.UTC)
        base = failure_dir()
        target = _make_snapshot_dir(base, f"{institution_slug}-{now:%Y%m%d-%H%M%S}-{stage_slug}")
    except Exception as exc:
        logger.warning("%s: failure snapshot not saved (%s)", institution, type(exc).__name__)
        return None

    missing: list[str] = []
    timeout_ms = budget.step_ms(_SCREENSHOT_TIMEOUT_MS)
    if timeout_ms is None:
        missing.append("screenshot (timed out)")
    else:
        try:
            mask = _mask_locators(page)
            png = page.screenshot(full_page=True, timeout=timeout_ms, mask=mask)
            _write_private(target / "screenshot.png", png)
        except Exception as exc:
            missing.append(f"screenshot ({_failure_reason(exc)})")
    title = ""
    timeout_ms = budget.step_ms(_HTML_TIMEOUT_MS)
    if timeout_ms is None:
        missing.append("html (timed out)")
    else:
        try:
            dump = _capture_html(page, timeout_ms)
            title = str(dump.get("title") or "")
            _write_private(target / "page.html", str(dump.get("html") or "").encode())
        except Exception as exc:
            missing.append(f"html ({_failure_reason(exc)})")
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
