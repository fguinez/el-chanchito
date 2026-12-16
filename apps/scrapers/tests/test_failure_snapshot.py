"""Tests for the best-effort Playwright failure snapshots; no browser runs."""

import json
import os
import stat
from unittest.mock import Mock

import pytest

from scrapers.backends import failure_snapshot as snap

PNG = b"\x89PNG synthetic"


def _page(url="https://www.bancofalabella.cl/private?state=synthetic"):
    page = Mock()
    page.url = url
    page.frames = []
    page.screenshot.return_value = PNG
    page.wait_for_function.return_value.json_value.return_value = {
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

    def test_unchanged_for_a_path_without_ids(self):
        page = Mock(url="https://login.portales.bancochile.cl/login?state=synthetic")

        assert snap.page_location(page) == "login.portales.bancochile.cl/login"

    def test_hides_id_segments(self):
        page = Mock(url="https://example.test/cuentas/00000000/detalle")

        assert snap.page_location(page) == "example.test/cuentas/:id/detalle"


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

    @pytest.mark.skipif(os.name == "nt", reason="POSIX permission bits")
    def test_every_file_is_owner_only(self, failure_dir):
        target = snap.save_failure_snapshot(_page(), "banco_falabella", "login")

        assert target is not None
        assert stat.S_IMODE(target.stat().st_mode) == 0o700
        files = sorted(p.name for p in target.iterdir())
        assert files == ["meta.json", "page.html", "screenshot.png"]
        for name in files:
            assert stat.S_IMODE((target / name).stat().st_mode) == 0o600, name

    def test_bounds_playwright_calls_and_masks_editable_fields(self, failure_dir):
        page = _page()

        snap.save_failure_snapshot(page, "banco_falabella", "login")

        assert page.screenshot.call_args.kwargs["timeout"] > 0
        assert page.screenshot.call_args.kwargs["mask"] == [page.locator.return_value]
        page.locator.assert_called_once_with(snap.MASK_SELECTOR)
        html_call = page.wait_for_function.call_args
        assert html_call.args == (snap._HTML_JS,)
        assert html_call.kwargs["timeout"] > 0
        page.wait_for_function.return_value.dispose.assert_called_once()

    def test_masks_every_frame_including_child_iframes(self, failure_dir):
        page = _page()
        main_frame, login_frame = Mock(), Mock()
        page.frames = [main_frame, login_frame]

        snap.save_failure_snapshot(page, "banco_falabella", "login")

        main_frame.locator.assert_called_once_with(snap.MASK_SELECTOR)
        login_frame.locator.assert_called_once_with(snap.MASK_SELECTOR)
        assert page.screenshot.call_args.kwargs["mask"] == [
            main_frame.locator.return_value,
            login_frame.locator.return_value,
        ]

    def test_a_frame_that_fails_is_skipped(self, failure_dir):
        page = _page()
        broken, login_frame = Mock(), Mock()
        broken.locator.side_effect = RuntimeError("synthetic detached")
        page.frames = [broken, login_frame]

        target = snap.save_failure_snapshot(page, "banco_falabella", "login")

        assert target is not None and (target / "screenshot.png").exists()
        assert page.screenshot.call_args.kwargs["mask"] == [login_frame.locator.return_value]

    def test_unreadable_frames_fall_back_to_the_page_mask(self, failure_dir):
        page = _page()
        type(page).frames = property(lambda self: (_ for _ in ()).throw(RuntimeError("x")))

        snap.save_failure_snapshot(page, "banco_falabella", "login")

        assert page.screenshot.call_args.kwargs["mask"] == [page.locator.return_value]

    def test_html_timeout_is_recorded_as_timed_out(self, failure_dir):
        class TimeoutError(Exception):  # Playwright's own class name
            pass

        page = _page()
        page.wait_for_function.side_effect = TimeoutError("synthetic")

        target = snap.save_failure_snapshot(page, "banco_falabella", "login")

        assert target is not None
        meta = json.loads((target / "meta.json").read_text())
        assert meta["missing"] == ["html (timed out)"]

    def test_a_spent_budget_skips_the_remaining_steps(self, failure_dir, monkeypatch):
        clock = iter([0.0, 0.0, 100.0])
        monkeypatch.setattr(snap.time, "monotonic", lambda: next(clock))
        page = _page()

        target = snap.save_failure_snapshot(page, "banco_falabella", "login")

        assert target is not None
        page.wait_for_function.assert_not_called()
        meta = json.loads((target / "meta.json").read_text())
        assert meta["missing"] == ["html (timed out)"]

    def test_the_step_timeouts_never_exceed_the_budget(self, failure_dir, monkeypatch):
        clock = iter([0.0, snap._CAPTURE_BUDGET_S - 1, snap._CAPTURE_BUDGET_S - 0.5])
        monkeypatch.setattr(snap.time, "monotonic", lambda: next(clock))
        page = _page()

        snap.save_failure_snapshot(page, "banco_falabella", "login")

        assert page.screenshot.call_args.kwargs["timeout"] == 1000
        assert page.wait_for_function.call_args.kwargs["timeout"] == 500

    def test_never_raises_when_the_page_calls_throw(self, failure_dir):
        page = _page()
        page.screenshot.side_effect = RuntimeError("synthetic crash")
        page.wait_for_function.side_effect = RuntimeError("synthetic crash")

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


class TestStripping:
    """The stripping script is checked structurally: no browser runs here."""

    def test_mask_covers_every_editable_kind(self):
        parts = {part.strip() for part in snap.MASK_SELECTOR.split(",")}

        assert {"input", "textarea", "select"} <= parts
        assert any(part.startswith("[contenteditable]") for part in parts)

    def test_selector_lists_cover_each_removal(self):
        assert {p.strip() for p in snap._VALUE_FIELDS_SELECTOR.split(",")} == {
            "input",
            "textarea",
            "select",
        }
        assert {p.strip() for p in snap._REMOVED_ELEMENTS_SELECTOR.split(",")} == {
            "script",
            "noscript",
        }
        assert "value" in snap._VALUE_ATTRIBUTES
        assert set(snap._IFRAME_ATTRIBUTES) == {"src", "srcdoc"}
        assert snap._DATA_ATTRIBUTE_PREFIX == "data-"
        assert set(snap._URL_ATTRIBUTES) == {
            "href",
            "src",
            "srcset",
            "action",
            "formaction",
            "poster",
        }

    @pytest.mark.parametrize(
        "needle",
        [
            json.dumps(snap._VALUE_FIELDS_SELECTOR),
            json.dumps(snap._REMOVED_ELEMENTS_SELECTOR),
            json.dumps(snap._EDITABLE_SELECTOR),
            json.dumps(list(snap._IFRAME_ATTRIBUTES)),
            json.dumps(snap._DATA_ATTRIBUTE_PREFIX),
            "cloneNode(true)",
            "querySelectorAll(REMOVED)) node.remove()",
            "querySelectorAll('meta')",
            "hasAttribute('charset')",
            "field.removeAttribute(name)",
            "field.textContent = ''",
            "option.removeAttribute('selected')",
            "querySelectorAll(EDITABLE)) node.textContent = ''",
            "frame.removeAttribute(name)",
            "name.startsWith(DATA_PREFIX)",
            json.dumps(list(snap._URL_ATTRIBUTES)),
            "url.split('#')[0].split('?')[0]",
            "cut.split(';')[0]",
            "cutSrcset(value) : cutUrl(value)",
            "NodeFilter.SHOW_COMMENT",
            "comment.remove()",
            "url(${quote}${cutUrl(url)}${quote})",
        ],
    )
    def test_script_applies_each_removal(self, needle):
        assert needle in snap._HTML_JS

    def test_script_reads_the_clone_not_the_live_page(self):
        assert "html: copy.outerHTML" in snap._HTML_JS


class TestDefaultDir:
    def test_defaults_under_the_repo_local_dir(self, monkeypatch):
        monkeypatch.delenv(snap.FAILURE_DIR_ENV, raising=False)

        path = snap.failure_dir()

        assert path.parts[-2:] == ("local", "scraper-failures")
        assert (path.parent.parent / "uv.lock").is_file()
