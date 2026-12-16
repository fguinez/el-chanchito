"""Tests for the best-effort Playwright failure snapshots; no browser runs."""

import json
from unittest.mock import Mock

import pytest

from scrapers.backends import failure_snapshot as snap

PNG = b"\x89PNG synthetic"


def _page(url="https://www.bancofalabella.cl/private?state=synthetic"):
    page = Mock()
    page.url = url
    page.screenshot.return_value = PNG
    page.locator.return_value.evaluate.return_value = {
        "title": "Synthetic title",
        "html": "<html><body>synthetic</body></html>",
    }
    return page


@pytest.fixture
def failure_dir(tmp_path, monkeypatch):
    target = tmp_path / "failures"
    monkeypatch.setenv(snap.FAILURE_DIR_ENV, str(target))
    return target


class TestPageLocation:
    def test_drops_query_and_path_params(self):
        page = Mock(url="https://example.test/persona/;jsessionid=synthetic?x=1")

        assert snap.page_location(page) == "example.test/persona/"

    def test_unknown_when_the_url_is_unreadable(self):
        page = Mock(url=None)

        assert snap.page_location(page) == "an unknown page"


class TestSaveFailureSnapshot:
    def test_writes_the_three_files(self, failure_dir):
        target = snap.save_failure_snapshot(_page(), "banco_falabella", "login")

        assert target is not None and target.parent == failure_dir
        assert target.name.startswith("banco_falabella-") and target.name.endswith("-login")
        assert (target / "screenshot.png").read_bytes() == PNG
        assert "synthetic" in (target / "page.html").read_text()
        meta = json.loads((target / "meta.json").read_text())
        assert meta["location"] == "www.bancofalabella.cl/private"
        assert meta["title"] == "Synthetic title"
        assert meta["stage"] == "login" and meta["missing"] == []
        assert "state=" not in (target / "meta.json").read_text()
        assert target.stat().st_mode & 0o777 == 0o700

    def test_bounds_playwright_calls_and_masks_inputs(self, failure_dir):
        page = _page()

        snap.save_failure_snapshot(page, "banco_falabella", "login")

        assert page.screenshot.call_args.kwargs["timeout"] > 0
        assert page.screenshot.call_args.kwargs["mask"]
        assert page.locator.return_value.evaluate.call_args.kwargs["timeout"] > 0

    def test_never_raises_when_the_page_calls_throw(self, failure_dir):
        page = _page()
        page.screenshot.side_effect = RuntimeError("synthetic crash")
        page.locator.side_effect = RuntimeError("synthetic crash")

        target = snap.save_failure_snapshot(page, "banco_falabella", "session")

        assert target is not None
        assert not (target / "screenshot.png").exists()
        meta = json.loads((target / "meta.json").read_text())
        assert meta["missing"] == ["screenshot (RuntimeError)", "html (RuntimeError)"]

    def test_never_raises_when_the_dir_cannot_be_made(self, tmp_path, monkeypatch, caplog):
        blocker = tmp_path / "file"
        blocker.write_text("synthetic")
        monkeypatch.setenv(snap.FAILURE_DIR_ENV, str(blocker / "sub"))

        assert snap.save_failure_snapshot(_page(), "banco_falabella", "login") is None
        assert "failure snapshot not saved" in caplog.text

    def test_two_snapshots_in_one_second_do_not_collide(self, failure_dir):
        first = snap.save_failure_snapshot(_page(), "banco_falabella", "login")
        second = snap.save_failure_snapshot(_page(), "banco_falabella", "login")

        assert first is not None and second is not None and first != second

    def test_prunes_the_oldest_dirs_of_that_institution_only(self, failure_dir, monkeypatch):
        monkeypatch.setattr(snap, "KEEP_PER_INSTITUTION", 3)
        failure_dir.mkdir()
        for day in range(1, 6):
            (failure_dir / f"banco_falabella-2026010{day}-000000-login").mkdir()
        (failure_dir / "banchile-20260101-000000-login").mkdir()

        target = snap.save_failure_snapshot(_page(), "banco_falabella", "login")

        kept = sorted(p.name for p in failure_dir.iterdir())
        assert target is not None and target.name in kept
        assert kept == [
            "banchile-20260101-000000-login",
            "banco_falabella-20260104-000000-login",
            "banco_falabella-20260105-000000-login",
            target.name,
        ]


class TestDefaultDir:
    def test_defaults_under_the_repo_local_dir(self, monkeypatch):
        monkeypatch.delenv(snap.FAILURE_DIR_ENV, raising=False)

        path = snap.failure_dir()

        assert path.parts[-2:] == ("local", "scraper-failures")
        assert (path.parent.parent / "uv.lock").is_file()
