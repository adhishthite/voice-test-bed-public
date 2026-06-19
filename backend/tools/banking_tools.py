"""
Mock banking back-end + Gemini function declarations.

In production you'd replace `_FAKE_ACCOUNTS` with calls to your real core
banking system. The function *declarations* (what the model sees) live here
too, so changes here propagate into both live sessions and replays.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from google.genai import types

# ---------- Mock data ----------

_FAKE_ACCOUNTS: dict[str, dict[str, Any]] = {
    "ACCT-1001": {
        "holder": "Alex Rivera",
        "type": "checking",
        "balance_usd": 2_345.18,
        "transactions": [
            {"date_offset_days": 0, "amount": -42.10, "desc": "Whole Foods Market"},
            {"date_offset_days": 1, "amount": -18.75, "desc": "Uber"},
            {"date_offset_days": 2, "amount": 3_200.00, "desc": "Payroll deposit"},
            {
                "date_offset_days": 3,
                "amount": -1_200.00,
                "desc": "Rent — Oak St Properties",
            },
            {"date_offset_days": 5, "amount": -89.99, "desc": "Amazon"},
            {"date_offset_days": 6, "amount": -55.40, "desc": "Shell gas station"},
            {"date_offset_days": 7, "amount": -22.30, "desc": "Spotify"},
        ],
    },
    "ACCT-1002": {
        "holder": "Priya Shah",
        "type": "savings",
        "balance_usd": 18_902.55,
        "transactions": [
            {"date_offset_days": 1, "amount": 500.00, "desc": "Transfer from checking"},
            {"date_offset_days": 10, "amount": 12.43, "desc": "Interest"},
            {
                "date_offset_days": 30,
                "amount": 500.00,
                "desc": "Transfer from checking",
            },
        ],
    },
}


# ---------- Tool implementations ----------


def _now_utc() -> datetime:
    return datetime.now(UTC)


def get_account_balance(account_id: str) -> dict[str, Any]:
    acct = _FAKE_ACCOUNTS.get(account_id.upper())
    if not acct:
        return {"error": "not_found", "account_id": account_id}
    return {
        "account_id": account_id.upper(),
        "type": acct["type"],
        "balance_usd": acct["balance_usd"],
        "as_of": _now_utc().isoformat(),
    }


def get_recent_transactions(account_id: str, limit: int = 5) -> dict[str, Any]:
    acct = _FAKE_ACCOUNTS.get(account_id.upper())
    if not acct:
        return {"error": "not_found", "account_id": account_id}
    limit = max(1, min(int(limit or 5), 20))
    now = _now_utc()
    txns = []
    for t in acct["transactions"][:limit]:
        txns.append(
            {
                "date": (now - timedelta(days=t["date_offset_days"]))
                .date()
                .isoformat(),
                "amount_usd": t["amount"],
                "description": t["desc"],
            }
        )
    return {
        "account_id": account_id.upper(),
        "transactions": txns,
        "as_of": now.isoformat(),
    }


# ---------- Dispatch ----------

TOOL_DISPATCH = {
    "get_account_balance": get_account_balance,
    "get_recent_transactions": get_recent_transactions,
}


def call_tool(name: str, args: dict[str, Any]) -> dict[str, Any]:
    """Invoke a tool by name with the kwargs the model supplied."""
    fn = TOOL_DISPATCH.get(name)
    if fn is None:
        return {"error": "unknown_tool", "name": name}
    try:
        return fn(**(args or {}))
    except TypeError as e:
        return {"error": "bad_arguments", "detail": str(e)}
    except Exception as e:  # pragma: no cover — last-ditch safety net
        return {"error": "tool_exception", "detail": repr(e)}


# ---------- Gemini function declarations ----------

FUNCTION_DECLARATIONS: list[types.FunctionDeclaration] = [
    types.FunctionDeclaration(
        name="get_account_balance",
        description=(
            "Return the current balance for a Northwind Bank account. "
            "Use this whenever the caller asks 'what's my balance' or similar."
        ),
        parameters=types.Schema(
            type=types.Type.OBJECT,
            properties={
                "account_id": types.Schema(
                    type=types.Type.STRING,
                    description="Account identifier, e.g. 'ACCT-1001'.",
                ),
            },
            required=["account_id"],
        ),
    ),
    types.FunctionDeclaration(
        name="get_recent_transactions",
        description=(
            "Return up to `limit` most recent transactions for a Northwind "
            "Bank account, newest first. Default limit is 5."
        ),
        parameters=types.Schema(
            type=types.Type.OBJECT,
            properties={
                "account_id": types.Schema(
                    type=types.Type.STRING,
                    description="Account identifier, e.g. 'ACCT-1001'.",
                ),
                "limit": types.Schema(
                    type=types.Type.INTEGER,
                    description="Max number of transactions to return (1-20).",
                ),
            },
            required=["account_id"],
        ),
    ),
]


def tools_for_live_config() -> list[types.Tool]:
    return [types.Tool(function_declarations=FUNCTION_DECLARATIONS)]


def tools_as_dict() -> list[dict[str, Any]]:
    """Snapshot of the tool defs, for storage."""
    out = []
    for fd in FUNCTION_DECLARATIONS:
        out.append(
            {
                "name": fd.name,
                "description": fd.description,
                "parameters": fd.parameters.model_dump() if fd.parameters else None,
            }
        )
    return out
