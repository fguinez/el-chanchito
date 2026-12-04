"""Typed narrowing helpers for tests.

`ScrapedProduct.metrics` and `.attributes` are unions over every product kind
(or None), and many parsers return an Optional; reading a field off either
needs narrowing first. These assert the expected shape and return it typed.
"""

from product_model import BaseAttributes, BaseMetrics, ScrapedProduct


def present[T](value: T | None) -> T:
    """`value`, asserted not to be None."""
    assert value is not None
    return value


def metrics_as[M: BaseMetrics](product: ScrapedProduct, cls: type[M]) -> M:
    """The product's metrics, asserted to be an instance of `cls`."""
    metrics = product.metrics
    assert isinstance(metrics, cls), f"expected {cls.__name__}, got {type(metrics).__name__}"
    return metrics


def attributes_as[A: BaseAttributes](product: ScrapedProduct, cls: type[A]) -> A:
    """The product's attributes, asserted to be an instance of `cls`."""
    attributes = product.attributes
    assert isinstance(attributes, cls), f"expected {cls.__name__}, got {type(attributes).__name__}"
    return attributes
