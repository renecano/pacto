def score(user_id: str, orders: list[dict]) -> float:
    total = sum(o["qty"] * o["price_cents"] for o in orders)
    return total / 100.0


def bucket(value: float) -> str:
    return "alto" if value > 1000 else "normal"
