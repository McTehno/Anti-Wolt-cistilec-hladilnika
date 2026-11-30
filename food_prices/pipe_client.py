"""
Odjemalec poimenovane cevi (Named Pipe Client) za spletno aplikacijo Anti-Wolt.

Komunicira s samostojnim strežniškim procesom (`food_prices/pipe_server.py`) prek
sistemske poimenovane cevi (`\\\\.\\pipe\\anti_wolt_matcher`). Vključuje ponovne poskuse
ob začasni zasedenosti cevi (`ERROR_PIPE_BUSY`), nadzorovane časovne omejitve (`poll`)
ter jasno obravnavo primerov, ko strežniški proces ni zagnan.
"""

import os
import time
from multiprocessing.connection import Client
from typing import Any, Dict, List, Optional

from food_prices.pipe_server import DEFAULT_AUTHKEY, DEFAULT_PIPE_NAME

# Windows sistemske kode napak za manjkajočo ali začasno zasedeno cev
WIN_ERROR_FILE_NOT_FOUND = 2
WIN_ERROR_SEM_TIMEOUT = 121
WIN_ERROR_PIPE_BUSY = 231


class PipeUnavailableError(RuntimeError):
    """Izjema, ki označuje, da strežniški proces poimenovane cevi ni dosegljiv."""


class AntiWoltPipeClient:
    """Odjemalec za pošiljanje strukturiranih zahtevkov prek Windows poimenovane cevi."""

    def __init__(
        self,
        pipe_name: Optional[str] = None,
        authkey: bytes = DEFAULT_AUTHKEY,
        timeout_sec: float = 3.0,
    ):
        self.pipe_name = pipe_name or os.getenv("ANTI_WOLT_PIPE_NAME", DEFAULT_PIPE_NAME)
        self.authkey = authkey
        self.timeout_sec = timeout_sec

    def send_request(
        self,
        payload: Dict[str, Any],
        timeout_sec: Optional[float] = None,
        retries: int = 3,
        retry_delay: float = 0.2,
    ) -> Dict[str, Any]:
        """
        Pošlje zahtevek strežniškemu procesu prek poimenovane cevi in počaka na odgovor.
        Ustrezno obvlada zasedenost cevi ali trenutni izpad strežnika brez blokiranja aplikacije.
        """
        effective_timeout = self.timeout_sec if timeout_sec is None else timeout_sec
        last_error: Optional[Exception] = None

        for attempt in range(max(1, retries)):
            try:
                with Client(address=self.pipe_name, family="AF_PIPE", authkey=self.authkey) as conn:
                    conn.send(payload)
                    if not conn.poll(effective_timeout):
                        raise TimeoutError(
                            f"Strežnik poimenovane cevi ({self.pipe_name}) ni odgovoril v {effective_timeout:.1f} s."
                        )
                    response = conn.recv()
                    if not isinstance(response, dict):
                        raise PipeUnavailableError("Prejet neveljaven odgovor iz poimenovane cevi.")
                    return response
            except (FileNotFoundError, ConnectionRefusedError, TimeoutError, EOFError, BrokenPipeError, OSError) as exc:
                last_error = exc
                win_err = getattr(exc, "winerror", None)
                # Če je cev samo začasno zasedena ali se proces ravno zaganja, poskusimo znova
                transient = win_err in (WIN_ERROR_PIPE_BUSY, WIN_ERROR_SEM_TIMEOUT, WIN_ERROR_FILE_NOT_FOUND)
                if attempt < retries - 1 and (transient or isinstance(exc, FileNotFoundError)):
                    time.sleep(retry_delay)
                    continue
                break

        raise PipeUnavailableError(
            f"Strežnik poimenovane cevi ({self.pipe_name}) trenutno ni na voljo. "
            "Zaženite ga v ločenem terminalu z ukazom: python -m food_prices.pipe_server"
        ) from last_error

    def get_status(self) -> Dict[str, Any]:
        """Hitro preveri, ali je strežnik poimenovane cevi dosegljiv (brez dolgega čakanja)."""
        try:
            resp = self.send_request({"action": "ping"}, timeout_sec=0.8, retries=1)
            return {
                "connected": resp.get("status") == "ok",
                "pipe_name": self.pipe_name,
                "server_pid": resp.get("server_pid"),
                "recipes_loaded": resp.get("recipes_loaded", 0),
                "fridge_items_loaded": resp.get("fridge_items_loaded", 0),
            }
        except PipeUnavailableError as exc:
            return {
                "connected": False,
                "pipe_name": self.pipe_name,
                "message": str(exc),
            }

    def match_recipes(
        self,
        ingredients: List[str],
        include_fridge: bool = False,
        category: str = "vse",
        limit: int = 6,
        delivery_price_eur: float = 12.50,
    ) -> Dict[str, Any]:
        """Pošlje poizvedbo za ujemanje receptov prek poimenovane cevi."""
        return self.send_request(
            {
                "action": "match_recipes",
                "ingredients": ingredients,
                "include_fridge": include_fridge,
                "category": category,
                "limit": limit,
                "delivery_price_eur": delivery_price_eur,
            }
        )

    def get_fridge_items(self) -> Dict[str, Any]:
        """Pridobi seznam živil iz XML datoteke hladilnika prek strežnika poimenovane cevi."""
        return self.send_request({"action": "get_fridge"})
