"""ISO 4217 numeric currency codes, as card networks report them, to alpha codes."""

# The currencies a card purchase is likely to be made in. A code missing here
# reads as unknown, so its purchase simply carries no original currency.
_NUMERIC_TO_ALPHA = {
    "032": "ARS",
    "036": "AUD",
    "068": "BOB",
    "124": "CAD",
    "152": "CLP",
    "156": "CNY",
    "170": "COP",
    "188": "CRC",
    "203": "CZK",
    "208": "DKK",
    "214": "DOP",
    "320": "GTQ",
    "344": "HKD",
    "348": "HUF",
    "356": "INR",
    "360": "IDR",
    "376": "ILS",
    "392": "JPY",
    "410": "KRW",
    "458": "MYR",
    "484": "MXN",
    "554": "NZD",
    "578": "NOK",
    "590": "PAB",
    "600": "PYG",
    "604": "PEN",
    "608": "PHP",
    "634": "QAR",
    "643": "RUB",
    "682": "SAR",
    "702": "SGD",
    "710": "ZAR",
    "752": "SEK",
    "756": "CHF",
    "764": "THB",
    "784": "AED",
    "818": "EGP",
    "826": "GBP",
    "840": "USD",
    "858": "UYU",
    "901": "TWD",
    "928": "VES",
    "937": "VEF",
    "949": "TRY",
    "978": "EUR",
    "985": "PLN",
    "986": "BRL",
}


def currency_from_numeric(code) -> str | None:
    """The alpha code of an ISO 4217 numeric code (int or digit string), or None."""
    if isinstance(code, bool):
        return None
    if isinstance(code, int):
        text = str(code)
    elif isinstance(code, str):
        text = code.strip()
    else:
        return None
    if not text.isdigit() or len(text) > 3:
        return None
    return _NUMERIC_TO_ALPHA.get(text.zfill(3))
