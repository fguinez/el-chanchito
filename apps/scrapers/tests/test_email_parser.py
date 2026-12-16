"""Tests for the agnostic email backend + per-institution pattern matching.

Never opens a real IMAP connection: whole emails come from the synthetic
corpus in `tests/fixtures/emails/` (every sender address is an institution's
notification domain; every recipient, counterparty, merchant, amount and
Message-ID is fabricated, see its README), and the IMAP round trips run
against an in-memory `FakeMail`.
"""

import asyncio
import dataclasses
import email
import email.message
import hashlib
import imaplib
import logging
import os
import ssl
import subprocess
import sys
import threading
from datetime import UTC, date, datetime
from email.message import EmailMessage
from pathlib import Path
from typing import cast

import pytest

from scrapers.backends import email as email_mod
from scrapers.backends.email import (
    EmailConfigError,
    EmailPattern,
    ImapConnectionError,
    ImapSession,
    _decode_header_value,
    _domain_matches,
    _match_pattern,
    _parse_amount,
    _parse_merchant,
    _quote_mailbox,
    _sender_domain,
    _strip_html,
    _to_clp,
    anchored,
    fetch_latest_code,
    fetch_transactions_for_pattern,
    parse_transaction,
)
from scrapers.base import ScrapedTransaction
from scrapers.errors import LoginError, UpstreamError
from scrapers.institutions.mach import PATTERN as MACH_PATTERN
from scrapers.institutions.tenpo import PATTERN as TENPO_PATTERN

APP_DIR = Path(__file__).resolve().parents[1]
FIXTURES = Path(__file__).parent / "fixtures" / "emails"


def load(name: str) -> email.message.Message:
    return email.message_from_bytes((FIXTURES / name).read_bytes())


def build(from_addr: str, subject: str, body: str, **headers: str) -> email.message.Message:
    """A synthetic email, round-tripped through bytes like a fetched one."""
    msg = EmailMessage()
    msg["From"] = from_addr
    msg["Subject"] = subject
    msg["Date"] = headers.get("date", "Sun, 20 Sep 2026 12:00:00 -0300")
    msg["Message-ID"] = headers.get("message_id", "<synthetic-inline@example.com>")
    msg.set_content(body)
    return email.message_from_bytes(msg.as_bytes())


def parsed(
    msg: email.message.Message, pattern: EmailPattern, internal_date: datetime | None = None
) -> ScrapedTransaction:
    """`parse_transaction` for a mail that must yield a transaction."""
    tx = parse_transaction(msg, pattern, internal_date)
    assert tx is not None
    return tx


class TestToClp:
    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            ("999.999", 999_999),
            ("2.500.000", 2_500_000),
            ("1000000", 1_000_000),
            ("1.234,56", 1_235),
            ("1.234,5", 1_235),
            ("999.999.", 999_999),
            ("abc", None),
        ],
    )
    def test_chilean_formats(self, raw, expected):
        """Dots group thousands, a comma marks decimals that round half up."""
        assert _to_clp(raw) == expected


class TestParseAmount:
    def test_anchor_beats_an_earlier_promo_figure(self):
        """A banner figure before the anchored one is ignored."""
        text = "Gana hasta $ 1.000.000 invitando amigos.\nPagaste $ 999.999 a COMERCIO"

        assert _parse_amount(text, [anchored("pagaste")]) == (999_999, False)

    def test_no_anchor_no_amount(self):
        """A figure no anchor claims is not a transaction."""
        text = "Obten hasta $ 1.000.000 en descuentos."

        assert _parse_amount(text, TENPO_PATTERN.amount_rules) is None

    def test_earliest_anchor_wins_across_rules(self):
        """A refund that restates the purchase is still a refund of its own figure."""
        text = "Te devolvimos $ 999.999 de tu compra de $ 1.000.000."

        assert _parse_amount(text, MACH_PATTERN.amount_rules) == (999_999, True)

    def test_label_and_value_in_separate_lines(self):
        """HTML tables put the label and the figure in different cells."""
        assert _parse_amount("Monto\n$ 999.999", TENPO_PATTERN.amount_rules) == (999_999, False)

    def test_anchor_too_far_from_the_figure(self):
        """The anchor only claims a figure within 60 characters."""
        text = "Pagaste " + "x" * 61 + " $ 999.999"

        assert _parse_amount(text, [anchored("pagaste")]) is None

    @pytest.mark.parametrize(
        ("text", "pattern", "expected"),
        [
            (
                "Tu compra fue aprobada.\n\nInvita a un amigo y gana $ 1.000.000\n\nMonto: $ 999.999",
                MACH_PATTERN,
                (999_999, False),
            ),
            (
                "¡Ganaste cashback en tu compra! Realizaste una compra por $ 999.999 en COMERCIO",
                TENPO_PATTERN,
                (999_999, False),
            ),
            ("Compraste en COMERCIO SINTETICO S.A. por $ 999.999.", MACH_PATTERN, (999_999, False)),
        ],
        ids=["promo-after-purchase", "cashback-headline", "dotted-merchant"],
    )
    def test_anchor_stops_at_a_sentence_end(self, text, pattern, expected):
        """An anchor never claims a figure from the next sentence."""
        assert _parse_amount(text, pattern.amount_rules) == expected

    def test_foreign_currency_is_not_clp(self):
        assert _parse_amount("Total US$ 1.234,56", MACH_PATTERN.amount_rules) is None


class TestParseMerchant:
    def test_bare_preposition_does_not_anchor(self):
        """A transfer's recipient needs the verb, not any "a" in the body."""
        text = "Hola a todos. Transferiste $ 999.999 a Persona Sintetica. Gracias"

        assert _parse_merchant(text, MACH_PATTERN.merchant_patterns) == "Persona Sintetica"

    def test_merchant_without_amount(self):
        assert (
            _parse_merchant(
                "Compraste en COMERCIO SINTETICO.\nOtro texto", MACH_PATTERN.merchant_patterns
            )
            == "COMERCIO SINTETICO"
        )

    def test_runaway_capture_is_rejected(self):
        """A capture longer than any merchant name is not one."""
        assert (
            _parse_merchant("comercio: " + "A" * 200 + ".", MACH_PATTERN.merchant_patterns) is None
        )

    def test_no_match(self):
        assert _parse_merchant("Notificacion de seguridad", MACH_PATTERN.merchant_patterns) is None


class TestStripHtml:
    def test_entities_decoded_and_cells_split(self):
        """&#36;/&nbsp; decode before any regex runs, and cells don't run together."""
        html_body = "<table><tr><td>Monto</td><td>&#36;&nbsp;999.999</td></tr></table>"

        assert _strip_html(html_body) == "Monto\n$ 999.999"

    def test_style_and_script_dropped(self):
        html_body = "<style>.a{color:red}</style><script>var x=1;</script><p>Hola</p>"

        assert _strip_html(html_body) == "Hola"


class TestDomainMatches:
    @pytest.mark.parametrize(
        ("domain", "wanted", "expected"),
        [
            ("somosmach.com", "somosmach", True),
            ("mail.somosmach.com", "somosmach", True),
            ("notsomosmach.com", "somosmach", False),
            ("bci.cl", "somosmach", False),
            ("tenpo.cl", "tenpo.cl", True),
            ("tenpo.com", "tenpo.cl", False),
            ("", "tenpo", False),
        ],
    )
    def test_whole_labels_only(self, domain, wanted, expected):
        assert _domain_matches(domain, wanted) is expected


class TestSenderDomain:
    @pytest.mark.parametrize(
        ("from_header", "expected"),
        [
            ("MACH <notificaciones@somosmach.com>", "somosmach.com"),
            ("Tenpo, Notificaciones  <notificaciones@TENPO.cl>", "tenpo.cl"),
            ("info@tenpo.cl", "tenpo.cl"),
            ("Sin direccion", ""),
        ],
    )
    def test_domain_of_the_address(self, from_header, expected):
        """A decoded display name with a comma still yields the address."""
        assert _sender_domain(from_header) == expected


class TestMatchPattern:
    """Each institution's PATTERN should match its own senders, not others."""

    @pytest.mark.parametrize(
        ("from_addr", "subject", "pattern", "expected"),
        [
            ("notificaciones@somosmach.com", "Compra aprobada", MACH_PATTERN, True),
            ("info@tenpo.cl", "Transacción exitosa", TENPO_PATTERN, True),
            ("Notificaciones@SomosMach.COM", "COMPRA APROBADA", MACH_PATTERN, True),
            ("notificaciones@somosmach.com", "Actualiza tu perfil", MACH_PATTERN, False),
            ("Banco Bci <notificaciones@bci.cl>", "Compra aprobada", MACH_PATTERN, False),
            ("MACH <alertas@bci.cl>", "Compra aprobada", MACH_PATTERN, False),
            ("machuca@example.com", "Compra aprobada", MACH_PATTERN, False),
            ("noreply@other.com", "Compra aprobada", TENPO_PATTERN, False),
        ],
        ids=lambda v: v.institution if hasattr(v, "institution") else None,
    )
    def test_sender_and_subject(self, from_addr, subject, pattern, expected):
        """Senders match on their domain only; subjects ignore case and accents."""
        assert _match_pattern(from_addr, subject, pattern) is expected


class TestParseTransaction:
    """Table-driven over the fixture corpus: (amount, description, date)."""

    @pytest.mark.parametrize(
        ("fixture", "pattern", "amount", "merchant", "tx_date"),
        [
            ("mach_purchase.eml", MACH_PATTERN, -999_999, "COMERCIO SINTETICO", date(2026, 9, 20)),
            (
                "mach_transfer_in.eml",
                MACH_PATTERN,
                1_000_000,
                "Persona Sintetica",
                date(2026, 9, 20),
            ),
            (
                "mach_transfer_out.eml",
                MACH_PATTERN,
                -2_500_000,
                "Persona Sintetica",
                date(2026, 9, 19),
            ),
            (
                "tenpo_purchase.eml",
                TENPO_PATTERN,
                -999_999,
                "COMERCIO SINTETICO",
                date(2026, 9, 20),
            ),
            (
                "tenpo_purchase_html.eml",
                TENPO_PATTERN,
                -999_999,
                "COMERCIO SINTETICO",
                date(2026, 9, 20),
            ),
            ("tenpo_refund.eml", TENPO_PATTERN, 999_999, "COMERCIO SINTETICO", date(2026, 9, 20)),
            (
                "tenpo_transfer_in.eml",
                TENPO_PATTERN,
                1_000_000,
                "Persona Sintetica",
                date(2026, 9, 20),
            ),
            ("tenpo_cashback.eml", TENPO_PATTERN, 999_999, "Recibiste cashback", date(2026, 9, 20)),
            (
                "tenpo_cashback_purchase.eml",
                TENPO_PATTERN,
                -999_999,
                "COMERCIO SINTETICO",
                date(2026, 9, 20),
            ),
        ],
        ids=lambda v: v if isinstance(v, str) and v.endswith(".eml") else None,
    )
    def test_fixture(self, fixture, pattern, amount, merchant, tx_date):
        """Income and refunds come out positive, purchases and transfers out negative."""
        tx = parsed(load(fixture), pattern)

        assert (tx.amount, tx.description, tx.transaction_date) == (
            amount,
            f"{pattern.institution.upper()} - {merchant}",
            tx_date,
        )

    @pytest.mark.parametrize(
        ("fixture", "pattern"),
        [
            ("bci_bank_purchase.eml", MACH_PATTERN),
            ("tenpo_promo.eml", TENPO_PATTERN),
            ("tenpo_zero_amount.eml", TENPO_PATTERN),
        ],
    )
    def test_not_a_transaction(self, fixture, pattern):
        """A Banco Bci email, a promo, and a zero amount yield nothing."""
        assert parse_transaction(load(fixture), pattern) is None

    def test_html_only_mail_reads_the_anchored_figure_not_the_hidden_one(self):
        """A single-part text/html mail: the style block and the hidden
        preheader's decoy figure are ignored, and entities decode first."""
        msg = load("tenpo_purchase_html.eml")

        tx = parsed(msg, TENPO_PATTERN)

        assert not msg.is_multipart()
        assert msg.get_content_type() == "text/html"
        assert "&#36;&nbsp;1.000.000" in msg.get_payload()
        assert (tx.amount, tx.description) == (-999_999, "TENPO - COMERCIO SINTETICO")

    def test_a_promo_that_passes_the_subject_filter_is_skipped_visibly(self, caplog):
        """Its figure is anchored by no rule: no transaction, and a log line."""
        caplog.set_level(logging.INFO, logger=email_mod.__name__)
        msg = load("tenpo_promo.eml")

        assert _match_pattern(msg["From"], msg["Subject"], TENPO_PATTERN) is True
        assert parse_transaction(msg, TENPO_PATTERN) is None
        assert "no amount rule anchors" in caplog.text

    def test_zero_amount_is_logged(self, caplog):
        """A zero amount is skipped with a debug line naming the subject."""
        caplog.set_level(logging.DEBUG, logger=email_mod.__name__)

        parse_transaction(load("tenpo_zero_amount.eml"), TENPO_PATTERN)

        assert "Zero amount in 'Compra aprobada'" in caplog.text

    def test_unanchored_figure_is_logged(self, caplog):
        """An email with a figure no rule anchors is skipped, visibly."""
        caplog.set_level(logging.INFO, logger=email_mod.__name__)
        msg = build(
            "MACH <notificaciones@somosmach.com>",
            "Compra aprobada",
            "Se hizo un cargo de $ 999.999",
        )

        tx = parse_transaction(msg, MACH_PATTERN)

        assert tx is None
        assert "no amount rule anchors" in caplog.text

    def test_subject_decides_a_context_free_figure(self):
        """A bare "Monto:" is income when the subject says money came in."""
        msg = build(
            "MACH <notificaciones@somosmach.com>",
            "Recibiste una transferencia",
            "Monto: $ 1.000.000",
        )

        assert parsed(msg, MACH_PATTERN).amount == 1_000_000

    def test_merchant_falls_back_to_the_subject(self):
        """Without a recognisable merchant, the subject beats "Desconocido"."""
        msg = build("Tenpo <notificaciones@tenpo.cl>", "Compra aprobada", "Monto: $ 999.999")

        assert parsed(msg, TENPO_PATTERN).description == "TENPO - Compra aprobada"


class TestTransactionDate:
    @pytest.mark.parametrize(
        "header",
        [b"not a date", b"Sun, 20 Sep 99999999999 12:00:00 -0300"],
        ids=["garbage", "overflow"],
    )
    def test_bad_date_header_uses_internaldate(self, header):
        """The IMAP arrival time dates the email, in Chile's calendar."""
        raw = (FIXTURES / "mach_bad_date.eml").read_bytes().replace(b"not a date", header)
        arrival = datetime(2026, 9, 19, 2, 30, tzinfo=UTC)

        tx = parsed(email.message_from_bytes(raw), MACH_PATTERN, arrival)

        assert tx.transaction_date == date(2026, 9, 18)

    def test_eight_bit_date_header(self):
        """A raw 8-bit byte in the header (a Header object) doesn't crash."""
        raw = (
            (FIXTURES / "mach_bad_date.eml")
            .read_bytes()
            .replace(b"not a date", b"Sun, 20 Sep 2026 12:00:00 -0300 (Hora de Chile \xe9)")
        )

        tx = parsed(email.message_from_bytes(raw), MACH_PATTERN)

        assert tx.transaction_date == date(2026, 9, 20)

    def test_today_fallback_warns(self, monkeypatch, caplog):
        """With neither date available the email is dated today, loudly."""
        monkeypatch.setattr(email_mod, "_today", lambda: date(2026, 9, 1))

        tx = parsed(load("mach_bad_date.eml"), MACH_PATTERN)

        assert tx.transaction_date == date(2026, 9, 1)
        assert "dating it today" in caplog.text


class TestExternalId:
    def test_message_id_key_is_unchanged(self):
        """Rows stored before this change keep deduplicating."""
        digest = hashlib.sha1(b"<synthetic-mach-purchase@example.com>").hexdigest()[:8]

        tx = parsed(load("mach_purchase.eml"), MACH_PATTERN)

        assert tx.external_id == f"email_mach_{digest}"

    def test_missing_message_id_keys_on_content(self):
        """Emails without a Message-ID no longer all share the digest of ""."""
        first = load("tenpo_no_message_id.eml")
        second = load("tenpo_no_message_id.eml")
        second.replace_header("Date", "Sun, 20 Sep 2026 12:31:00 -0300")
        empty = f"email_tenpo_{hashlib.sha1(b'').hexdigest()[:8]}"

        keys = {
            parsed(first, TENPO_PATTERN).external_id,
            parsed(second, TENPO_PATTERN).external_id,
        }

        assert len(keys) == 2 and empty not in keys

    @pytest.mark.parametrize("seed", ["1", "2"])
    def test_same_key_in_another_process(self, seed):
        """hash() is salted per process; the keys must not be (issue #2)."""
        script = (
            "import email, pathlib\n"
            "from scrapers.backends.email import parse_transaction\n"
            "from scrapers.institutions.mach import PATTERN as MACH\n"
            "from scrapers.institutions.tenpo import PATTERN as TENPO\n"
            f"root = pathlib.Path({str(FIXTURES)!r})\n"
            "for name, pattern in (('mach_purchase.eml', MACH), ('tenpo_no_message_id.eml', TENPO)):\n"
            "    msg = email.message_from_bytes((root / name).read_bytes())\n"
            "    print(parse_transaction(msg, pattern).external_id)\n"
        )
        expected = [
            parsed(load("mach_purchase.eml"), MACH_PATTERN).external_id,
            parsed(load("tenpo_no_message_id.eml"), TENPO_PATTERN).external_id,
        ]

        result = subprocess.run(
            [sys.executable, "-c", script],
            cwd=APP_DIR,
            env={**os.environ, "PYTHONHASHSEED": seed},
            capture_output=True,
            text=True,
            check=True,
        )

        assert result.stdout.split() == expected


class FakeMail:
    """In-memory stand-in for imaplib.IMAP4_SSL over fixture emails.

    Message numbers follow list order (oldest first); SEARCH FROM is a
    case-insensitive substring match on the From header, like IMAP's.
    """

    def __init__(self, names: list[str], internal_date: str = "20-Sep-2026 12:00:00 -0300"):
        self.messages = {n: (FIXTURES / name).read_bytes() for n, name in enumerate(names, 1)}
        self.internal_date = internal_date
        self.selected: list[tuple[str, bool]] = []
        self.fetched: list[str] = []
        self.threads: set[threading.Thread] = set()

    def noop(self):
        return "OK", [b""]

    def select(self, mailbox, readonly=False):
        self.selected.append((mailbox, readonly))
        return "OK", [str(len(self.messages)).encode()]

    def search(self, charset, criteria):
        self.threads.add(threading.current_thread())
        sender = criteria.split('FROM "', 1)[1].split('"', 1)[0].lower()
        hits = [
            str(n)
            for n, raw in self.messages.items()
            if sender in email.message_from_bytes(raw)["From"].lower()
        ]
        return "OK", [" ".join(hits).encode()]

    def fetch(self, msg_id, parts):
        self.fetched.append(str(msg_id))
        raw = self.messages[int(msg_id)]
        envelope = f'{msg_id} (INTERNALDATE "{self.internal_date}" BODY[] {{{len(raw)}}}'
        return "OK", [(envelope.encode(), raw), b")"]


@pytest.fixture
def imap(monkeypatch):
    """Install a FakeMail as the shared session's live connection."""
    monkeypatch.delenv("EMAIL_MAX_MESSAGES", raising=False)
    monkeypatch.delenv("EMAIL_IMAP_MAILBOX", raising=False)

    def install(names: list[str], **kwargs) -> FakeMail:
        mail = FakeMail(names, **kwargs)
        session = ImapSession("imap.example.com", "usuario@example.com", "not-a-secret")
        session._mail = cast(imaplib.IMAP4_SSL, mail)
        monkeypatch.setattr(email_mod, "_SESSION", session)
        return mail

    return install


def run(pattern, lookback_days=7):
    return asyncio.run(fetch_transactions_for_pattern(pattern, lookback_days))


class TestFetchTransactions:
    def test_each_email_fetched_once(self, imap):
        """Two sender searches hitting the same email fetch it once; Bci is ignored."""
        mail = imap(["mach_purchase.eml", "bci_bank_purchase.eml", "mach_transfer_in.eml"])

        txs = run(MACH_PATTERN)

        assert sorted(mail.fetched) == ["1", "3"]
        assert [tx.amount for tx in txs] == [-999_999, 1_000_000]

    def test_cap_keeps_the_newest_and_warns(self, imap, monkeypatch, caplog):
        """A truncated window says so instead of silently dropping mail."""
        monkeypatch.setenv("EMAIL_MAX_MESSAGES", "1")
        mail = imap(["mach_purchase.eml", "mach_transfer_in.eml"])

        run(MACH_PATTERN)

        assert mail.fetched == ["2"]
        assert "EMAIL_MAX_MESSAGES" in caplog.text

    @pytest.mark.parametrize("value", ["0", "-5", "many"])
    def test_invalid_cap_fails_the_run(self, imap, monkeypatch, value):
        monkeypatch.setenv("EMAIL_MAX_MESSAGES", value)
        imap(["mach_purchase.eml"])

        with pytest.raises(ValueError):
            run(MACH_PATTERN)

    @pytest.mark.parametrize(
        ("env", "override", "expected"),
        [
            (None, None, '"INBOX"'),
            ("[Gmail]/All Mail", None, '"[Gmail]/All Mail"'),
            ("[Gmail]/All Mail", "Finanzas", '"Finanzas"'),
        ],
    )
    def test_mailbox_is_configurable_and_read_only(
        self, imap, monkeypatch, env, override, expected
    ):
        """EMAIL_IMAP_MAILBOX, else INBOX; a pattern's own mailbox wins."""
        if env:
            monkeypatch.setenv("EMAIL_IMAP_MAILBOX", env)
        mail = imap(["mach_purchase.eml"])

        run(dataclasses.replace(MACH_PATTERN, mailbox=override))

        assert mail.selected == [(expected, True)]

    def test_internaldate_comes_from_the_fetch(self, imap):
        mail = imap(["mach_bad_date.eml"], internal_date="19-Sep-2026 02:30:00 +0000")

        txs = run(MACH_PATTERN)

        assert mail.fetched == ["1"]
        assert txs[0].transaction_date == date(2026, 9, 18)

    def test_one_broken_email_does_not_sink_the_run(self, imap, monkeypatch, caplog):
        """A parser crash on one email is logged; the others still land."""
        real_parse = email_mod.parse_transaction

        def flaky(msg, pattern, internal_date=None):
            if "transfer-in" in msg["Message-ID"]:
                raise RuntimeError("synthetic parser failure")
            return real_parse(msg, pattern, internal_date)

        monkeypatch.setattr(email_mod, "parse_transaction", flaky)
        imap(["mach_purchase.eml", "mach_transfer_in.eml"])

        txs = run(MACH_PATTERN)

        assert [tx.amount for tx in txs] == [-999_999]
        assert "Could not parse email 2; skipped" in caplog.text
        subject = email.message_from_bytes(FakeMail(["mach_transfer_in.eml"]).messages[1])
        assert str(subject["Subject"]) not in caplog.text

    def test_an_unopenable_mailbox_keeps_the_server_reply_out(self, imap):
        mail = imap(["mach_purchase.eml"])
        mail.select = lambda mailbox, readonly=False: ("NO", [b"synthetic server reply"])

        with pytest.raises(UpstreamError) as excinfo:
            run(MACH_PATTERN)

        assert str(excinfo.value) == "IMAP mailbox 'INBOX' could not be opened (NO)"

    def test_an_unexpected_imap_failure_is_reduced_to_its_type(self, imap, caplog):
        """imaplib's text can quote the server; the run gets the type, the
        local log the traceback."""
        mail = imap(["mach_purchase.eml"])

        def abort(charset, criteria):
            raise imaplib.IMAP4.abort("synthetic reply quoting usuario@example.com")

        mail.search = abort

        with (
            caplog.at_level(logging.WARNING, logger=email_mod.__name__),
            pytest.raises(UpstreamError) as excinfo,
        ):
            run(MACH_PATTERN)

        assert str(excinfo.value) == "IMAP mailbox scan failed (abort) (stage: imap scan)"
        assert excinfo.value.__cause__ is None
        [record] = [r for r in caplog.records if r.exc_info]
        assert record.levelno == logging.WARNING

    def test_code_search_failures_are_reduced_too(self, imap):
        mail = imap(["fintual_code.eml"])

        def abort(charset, criteria):
            raise imaplib.IMAP4.abort("synthetic reply")

        mail.search = abort

        with pytest.raises(UpstreamError, match=r"^IMAP mailbox scan failed \(abort\)"):
            asyncio.run(fetch_latest_code(sender_contains=["fintual"], subject_contains=[]))

    def test_imap_runs_off_the_event_loop(self, imap):
        """Blocking imaplib calls run in a worker thread, not on the loop."""
        mail = imap(["mach_purchase.eml"])

        run(MACH_PATTERN)

        assert mail.threads and threading.main_thread() not in mail.threads


class TestFetchLatestCode:
    def test_reads_the_code_from_the_inbox(self, imap, monkeypatch):
        """2FA codes are read from INBOX whatever EMAIL_IMAP_MAILBOX says."""
        mail = imap(["mach_purchase.eml", "fintual_code.eml"])
        monkeypatch.setenv("EMAIL_IMAP_MAILBOX", "[Gmail]/All Mail")

        code = asyncio.run(
            fetch_latest_code(
                sender_contains=["hola@fintual.com"], subject_contains=["código para entrar"]
            )
        )

        assert code == "000000"
        assert mail.selected == [('"INBOX"', True)]

    def test_a_code_received_before_the_cutoff_is_ignored(self, imap):
        """A code e-mailed for a previous login is spent: skip it, even though
        its Date header (12:00 -0300) claims it is fresh, and stop scanning
        there, since every older message is staler still."""
        mail = imap(
            ["fintual_code.eml", "fintual_code.eml"],
            internal_date="20-Sep-2026 11:50:00 -0300",
        )
        cutoff = datetime(2026, 9, 20, 14, 55, tzinfo=UTC)  # 11:55 -0300

        code = asyncio.run(
            fetch_latest_code(
                sender_contains=["hola@fintual.com"],
                subject_contains=["código para entrar"],
                received_after=cutoff,
            )
        )

        assert code is None
        assert mail.fetched == ["2"]

    def test_a_code_received_after_the_cutoff_is_returned(self, imap):
        """The server's receipt time (INTERNALDATE) decides, not the Date
        header (12:00 -0300), which here falls before the cutoff."""
        imap(["fintual_code.eml"], internal_date="20-Sep-2026 12:10:00 -0300")
        cutoff = datetime(2026, 9, 20, 15, 5, tzinfo=UTC)  # 12:05 -0300

        code = asyncio.run(
            fetch_latest_code(
                sender_contains=["hola@fintual.com"],
                subject_contains=["código para entrar"],
                received_after=cutoff,
            )
        )

        assert code == "000000"

    def test_the_date_header_stands_in_for_a_missing_internaldate(self, imap):
        """Without a usable INTERNALDATE, the Date header (12:00 -0300) decides."""
        imap(["fintual_code.eml"], internal_date="not a date")
        cutoff = datetime(2026, 9, 20, 14, 55)  # naive, so UTC: 11:55 -0300

        code = asyncio.run(
            fetch_latest_code(
                sender_contains=["hola@fintual.com"],
                subject_contains=["código para entrar"],
                received_after=cutoff,
            )
        )

        assert code == "000000"

    def test_an_email_without_any_receipt_time_is_not_fresh(self):
        """No INTERNALDATE and no Date header: it can't be proven fresh."""
        msg = build("Fintual <hola@fintual.com>", "Tu código para entrar a Fintual", "000000")
        del msg["Date"]

        assert email_mod._received_at(msg, None) is None


class TestQuoteMailbox:
    @pytest.mark.parametrize(
        ("name", "expected"),
        [
            ("INBOX", '"INBOX"'),
            ("[Gmail]/All Mail", '"[Gmail]/All Mail"'),
            ('"Already quoted"', '"Already quoted"'),
            ('Say "hi"', '"Say \\"hi\\""'),
        ],
    )
    def test_quoting(self, name, expected):
        assert _quote_mailbox(name) == expected


class TestDecodeHeader:
    def test_plain_ascii(self):
        assert _decode_header_value("Hello World") == "Hello World"

    def test_utf8_encoded(self):
        result = _decode_header_value("=?utf-8?q?Pago_exitoso?=")
        assert "Pago exitoso" in result

    def test_empty(self):
        assert _decode_header_value("") == ""


class TestImapTls:
    """The IMAP login verifies the server before the password goes out."""

    def _session(self, monkeypatch, connect):
        calls = []

        def fake_imap4_ssl(host, *args, **kwargs):
            calls.append((host, kwargs))
            return connect()

        monkeypatch.setattr(email_mod.imaplib, "IMAP4_SSL", fake_imap4_ssl)
        session = ImapSession("imap.example.com", "usuario@example.com", "not-a-secret")
        return session, calls

    def test_the_context_verifies_certificates_and_hostnames(self, monkeypatch):
        logins = []

        class Mail:
            def login(self, user, password):
                logins.append(user)

        session, calls = self._session(monkeypatch, Mail)
        session._reconnect()

        [(host, kwargs)] = calls
        context = kwargs["ssl_context"]
        assert host == "imap.example.com"
        assert context.verify_mode == ssl.CERT_REQUIRED
        assert context.check_hostname is True
        assert logins == ["usuario@example.com"]

    def test_a_failed_verification_surfaces_and_skips_the_login(self, monkeypatch):
        def refuse():
            raise ssl.SSLCertVerificationError(1, "certificate verify failed")

        session, _ = self._session(monkeypatch, refuse)

        with pytest.raises(ConnectionError, match=r"imap\.example\.com .*certificate verification"):
            session._reconnect()
        assert session._mail is None

    def test_a_failed_verification_is_an_upstream_error(self, monkeypatch):
        def refuse():
            raise ssl.SSLCertVerificationError(1, "certificate verify failed")

        session, _ = self._session(monkeypatch, refuse)

        with pytest.raises(UpstreamError) as excinfo:
            session._reconnect()
        assert excinfo.value.stage == "imap connect"
        assert excinfo.value.__cause__ is None

    def test_an_unreachable_server_names_the_host_and_the_type(self, monkeypatch):
        def refuse():
            raise TimeoutError("synthetic timeout")

        session, _ = self._session(monkeypatch, refuse)

        with pytest.raises(UpstreamError) as excinfo:
            session._reconnect()
        assert str(excinfo.value) == (
            "IMAP server imap.example.com unreachable (TimeoutError) (stage: imap connect)"
        )

    def test_a_rejected_login_is_a_login_error_without_the_reply(self, monkeypatch, caplog):
        """The server's reply can echo the user, and the password was just
        sent: neither the reply nor a traceback goes anywhere."""
        logged_out = []

        class Mail:
            def login(self, user, password):
                raise imaplib.IMAP4.error(f"[AUTHENTICATIONFAILED] synthetic for {user}")

            def logout(self):
                logged_out.append(True)

        session, _ = self._session(monkeypatch, Mail)

        with (
            caplog.at_level(logging.DEBUG, logger=email_mod.__name__),
            pytest.raises(LoginError) as excinfo,
        ):
            session._reconnect()

        message = str(excinfo.value)
        assert message.startswith("IMAP login to imap.example.com was rejected (error)")
        assert "EMAIL_IMAP_PASSWORD" in message
        assert "AUTHENTICATIONFAILED" not in message
        assert excinfo.value.__cause__ is None
        assert not any(r.exc_info for r in caplog.records)
        assert "AUTHENTICATIONFAILED" not in caplog.text
        assert logged_out == [True]
        assert session._mail is None

    @pytest.mark.parametrize(
        "failure",
        [
            TimeoutError("synthetic timeout"),
            OSError("synthetic socket error"),
            imaplib.IMAP4.abort("synthetic abort for usuario@example.com"),
        ],
        ids=["timeout", "oserror", "abort"],
    )
    def test_a_transport_failure_mid_login_is_not_a_rejection(self, monkeypatch, failure):
        """Only an IMAP `NO`/`BAD` reply means the credentials are wrong; a
        dropped connection is an ImapConnectionError naming its type only."""

        class Mail:
            def login(self, user, password):
                raise failure

            def logout(self):
                pass

        session, _ = self._session(monkeypatch, Mail)

        with pytest.raises(ImapConnectionError) as excinfo:
            session._reconnect()

        assert not isinstance(excinfo.value, LoginError)
        assert str(excinfo.value) == (
            "IMAP server imap.example.com dropped the connection during login "
            f"({type(failure).__name__}) (stage: imap login)"
        )
        assert excinfo.value.__cause__ is None
        assert session._mail is None


class TestImapConfig:
    def test_a_missing_setting_is_a_config_error_naming_it(self, monkeypatch):
        monkeypatch.setattr(email_mod, "_SESSION", None)
        monkeypatch.setenv("EMAIL_IMAP_HOST", "imap.example.com")
        monkeypatch.setenv("EMAIL_IMAP_USER", "usuario@example.com")
        monkeypatch.delenv("EMAIL_IMAP_PASSWORD", raising=False)

        with pytest.raises(EmailConfigError) as excinfo:
            run(TENPO_PATTERN)

        assert str(excinfo.value) == "EMAIL_IMAP_PASSWORD not set (stage: imap config)"
        assert email_mod._SESSION is None


class TestImapScanFailure:
    def test_a_socket_error_mid_scan_is_a_connection_error(self, imap):
        mail = imap([])

        def drop(*args, **kwargs):
            raise TimeoutError("synthetic timeout")

        mail.select = drop

        with pytest.raises(ImapConnectionError) as excinfo:
            run(TENPO_PATTERN)

        assert str(excinfo.value) == "IMAP mailbox scan failed (TimeoutError) (stage: imap scan)"
