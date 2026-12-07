"""
Samostojni strežniški proces za komunikacijo prek poimenovane cevi (Windows Named Pipe).

Uporablja vgrajeno Python knjižnico `multiprocessing.connection` (`family='AF_PIPE'`),
ki na sistemu Windows neposredno ustvari sistemsko poimenovano cev (`\\\\.\\pipe\\anti_wolt_matcher`).
Strežnik naloži lokalno bazo slovenskih receptov (`recipe_scraper/data/recipes.json`) in
zalogo hladilnika (`data/zivila.xml`) ter prek dvosmerne poimenovane cevi izračunava
ujemanje sestavin, zero-waste prednost in oceno finančnega prihranka.
"""

import logging
import os
import re
import sys
import time
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta
from multiprocessing.connection import Listener
from typing import Any, Dict, List, Optional, Tuple
import json

# Zagotovitev pravilnega UTF-8 izpisa na Windows konzolah
if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

# Pred branjem ANTI_WOLT_PIPE_NAME naložimo korensko datoteko .env
from food_prices.env_loader import load_project_env
load_project_env()

DEFAULT_PIPE_NAME = os.getenv("ANTI_WOLT_PIPE_NAME", r"\\.\pipe\anti_wolt_matcher")
DEFAULT_AUTHKEY = b"anti-wolt-pipe"

RECIPES_JSON_PATH = os.path.join(PROJECT_ROOT, "recipe_scraper", "data", "recipes.json")
FRIDGE_XML_PATH = os.path.join(PROJECT_ROOT, "data", "zivila.xml")

# Osnovne začimbe/voda, ki jih ima skoraj vsako gospodinjstvo in jih ne štejemo kot manjkajoči nakup
PANTRY_STAPLES = {"sol", "poper", "voda", "sladkor", "olje", "maščob", "mascob"}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("food_prices.pipe_server")


def _normalize_text(text: str) -> str:
    """Poenostavi slovenski niz za zanesljivejše ujemanje korenov besed."""
    cleaned = text.lower().strip()
    replacements = str.maketrans("čšžćđ", "cszcd")
    return cleaned.translate(replacements)


def _extract_tokens(text: str) -> List[str]:
    """Izlušči smiselne besedne korene (dolžine >= 3) iz imena živila."""
    norm = _normalize_text(text)
    words = re.findall(r"[a-z0-9]+", norm)
    # Za enostavno obvladovanje slovenskih sklonov vzamemo celo besedo in koren (prvih 5 znakov)
    tokens: List[str] = []
    for w in words:
        if len(w) >= 3:
            tokens.append(w)
            if len(w) >= 5:
                tokens.append(w[:5])
    return list(dict.fromkeys(tokens))


def _ingredient_matches(recipe_ing_name: str, user_items: List[str]) -> Optional[str]:
    """Vrne ujemajoče se uporabnikovo živilo, če se sestavina recepta ujema z zalogo."""
    recipe_norm = _normalize_text(recipe_ing_name)
    recipe_tokens = _extract_tokens(recipe_ing_name)

    for item in user_items:
        item_norm = _normalize_text(item)
        if not item_norm:
            continue
        item_tokens = _extract_tokens(item)
        # Neposredno ujemanje podniza ali delno ujemanje besednega korena (npr. jajce <-> jajca)
        if item_norm in recipe_norm or recipe_norm in item_norm:
            return item
        for ut in item_tokens:
            for rt in recipe_tokens:
                if ut == rt or (len(ut) >= 4 and len(rt) >= 4 and (rt.startswith(ut) or ut.startswith(rt))):
                    return item
    return None


def load_recipes(path: str = RECIPES_JSON_PATH) -> List[Dict[str, Any]]:
    """Naloži lokalno zbirko receptov iz JSON datoteke."""
    if not os.path.exists(path):
        logger.warning("Datoteka z recepti ne obstaja: %s", path)
        return []
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    return data if isinstance(data, list) else []


def load_fridge_xml(path: str = FRIDGE_XML_PATH) -> List[Dict[str, Any]]:
    """Prebere zalogo živil in roke uporabe iz XML dokumenta `data/zivila.xml`."""
    if not os.path.exists(path):
        logger.warning("XML datoteka s hladilnikom ne obstaja: %s", path)
        return []

    tree = ET.parse(path)
    root = tree.getroot()
    items: List[Dict[str, Any]] = []
    for elem in root.findall("zivilo"):
        name = (elem.findtext("naziv") or "").strip()
        expiry = (elem.findtext("rokUporabe") or "").strip()
        note = (elem.findtext("opomba") or "").strip()
        price_raw = (elem.findtext("ocenjenaCenaEur") or "0").strip()
        try:
            price = float(price_raw)
        except ValueError:
            price = 0.0
        if name:
            items.append({
                "id": elem.attrib.get("id", ""),
                "name": name,
                "expiry": expiry,
                "price_eur": price,
                "note": note,
            })
    return items


def _is_urgent_fridge_item(
    f_item: Dict[str, Any],
    today: Optional[date] = None,
    days_threshold: int = 7,
) -> bool:
    """
    Preveri, ali je živilo iz hladilnika nujno za porabo.

    Živilo je nujno, če opomba vsebuje ključno besedo nujnosti (`hitro`, `nujno`,
    `prioriteta`) ali če je rok uporabe (`YYYY-MM-DD`) že potekel oziroma poteče
    v naslednjih `days_threshold` dneh. Trajna živila z daljšim rokom tako ne
    dobijo lažne prednosti.
    """
    note = (f_item.get("note") or "").lower()
    if any(keyword in note for keyword in ("hitro", "nujno", "prioriteta")):
        return True

    expiry_str = (f_item.get("expiry") or "").strip()
    if not expiry_str:
        return False

    try:
        expiry_date = datetime.strptime(expiry_str, "%Y-%m-%d").date()
    except ValueError:
        return False

    ref_date = today or date.today()
    return expiry_date <= ref_date + timedelta(days=days_threshold)


class RecipeMatcherPipeService:
    """Storitev za iskanje receptov prek poimenovane cevi na podlagi lokalne baze."""

    def __init__(self, recipes_path: str = RECIPES_JSON_PATH, fridge_path: str = FRIDGE_XML_PATH):
        self.recipes = load_recipes(recipes_path)
        self.fridge_items = load_fridge_xml(fridge_path)
        self.pid = os.getpid()

    def handle_request(self, request: Dict[str, Any], pipe_name: str) -> Dict[str, Any]:
        """Obdela strukturiran zahtevek odjemalca in vrne JSON-združljiv odgovor."""
        started = time.perf_counter()
        action = str(request.get("action", "match_recipes")).strip().lower()

        if action == "ping":
            return {
                "status": "ok",
                "server_pid": self.pid,
                "pipe_name": pipe_name,
                "recipes_loaded": len(self.recipes),
                "fridge_items_loaded": len(self.fridge_items),
                "timestamp": datetime.now().strftime("%H:%M:%S"),
            }

        if action == "get_fridge":
            return {
                "status": "ok",
                "server_pid": self.pid,
                "pipe_name": pipe_name,
                "fridge_items": self.fridge_items,
            }

        if action == "match_recipes":
            result = self._match_recipes(request)
            elapsed_ms = round((time.perf_counter() - started) * 1000, 2)
            result.update({
                "status": "ok",
                "server_pid": self.pid,
                "pipe_name": pipe_name,
                "processing_ms": elapsed_ms,
                "timestamp": datetime.now().strftime("%H:%M:%S"),
            })
            return result

        return {
            "status": "error",
            "message": f"Neznano dejanje prek poimenovane cevi: {action}",
            "server_pid": self.pid,
            "pipe_name": pipe_name,
        }

    def _match_recipes(self, request: Dict[str, Any]) -> Dict[str, Any]:
        """Izvede ujemanje vnesenih živil ter zaloge iz XML z bazo receptov."""
        raw_ingredients = request.get("ingredients") or []
        if isinstance(raw_ingredients, str):
            user_ingredients = [x.strip() for x in raw_ingredients.split(",") if x.strip()]
        else:
            user_ingredients = [str(x).strip() for x in raw_ingredients if str(x).strip()]

        include_fridge = bool(request.get("include_fridge", False))
        urgent_items: List[str] = []

        if include_fridge:
            for f_item in self.fridge_items:
                f_name = f_item["name"]
                if f_name not in user_ingredients:
                    user_ingredients.append(f_name)
                # Živila s kratkim/preteklim rokom uporabe (<= 7 dni) ali oznako nujnosti v opombi
                if _is_urgent_fridge_item(f_item):
                    urgent_items.append(f_name)

        if not user_ingredients:
            return {
                "query_ingredients": [],
                "matches": [],
                "total_evaluated": len(self.recipes),
            }

        category_filter = str(request.get("category", "vse")).strip().lower()
        limit = max(1, min(int(request.get("limit", 6)), 20))
        delivery_price_eur = float(request.get("delivery_price_eur", 12.50))

        scored: List[Tuple[float, Dict[str, Any]]] = []

        for recipe in self.recipes:
            rec_cat = str(recipe.get("category", "")).lower()
            if category_filter and category_filter != "vse" and rec_cat != category_filter:
                continue

            ingredients_list = recipe.get("ingredients") or []
            used: List[str] = []
            missed: List[str] = []
            uses_urgent_fridge = False

            for ing in ingredients_list:
                ing_name = str(ing.get("name") or ing.get("raw_text") or "").strip()
                if not ing_name or ing_name.endswith(":"):
                    continue

                norm_ing = _normalize_text(ing_name)
                if any(staple in norm_ing for staple in PANTRY_STAPLES):
                    continue

                matched_user_item = _ingredient_matches(ing_name, user_ingredients)
                if matched_user_item:
                    used.append(ing_name)
                    if matched_user_item in urgent_items:
                        uses_urgent_fridge = True
                else:
                    missed.append(ing_name)

            if not used:
                continue

            total_meaningful = len(used) + len(missed)
            match_pct = round((len(used) / total_meaningful) * 100, 1) if total_meaningful > 0 else 0.0

            # Ocena domačega stroška glede na število manjkajočih sestavin (okvirno 0.75 € / sestavino + osnova)
            est_home_cost = round(1.20 + len(missed) * 0.75, 2)
            savings_eur = round(max(0.0, delivery_price_eur - est_home_cost), 2)

            # Razvrstitveni rezultat: ujemanje + število porabljenih živil + bonus za nujno zalogo
            score = match_pct + (len(used) * 6.0) + (10.0 if uses_urgent_fridge else 0.0)

            scored.append((
                score,
                {
                    "id": recipe.get("id", ""),
                    "title": recipe.get("title", "Neznan recept"),
                    "category": recipe.get("category", ""),
                    "prep_time": recipe.get("prep_time") or "Ni podatka",
                    "rating": recipe.get("rating"),
                    "url": recipe.get("url", ""),
                    "match_percent": match_pct,
                    "used_count": len(used),
                    "missed_count": len(missed),
                    "used_ingredients": used[:8],
                    "missed_ingredients": missed[:8],
                    "uses_fridge_xml": uses_urgent_fridge,
                    "estimated_home_cost_eur": est_home_cost,
                    "delivery_reference_eur": round(delivery_price_eur, 2),
                    "savings_eur": savings_eur,
                },
            ))

        scored.sort(key=lambda pair: pair[0], reverse=True)
        top_matches = [item for _, item in scored[:limit]]

        return {
            "query_ingredients": user_ingredients,
            "category": category_filter,
            "total_evaluated": len(self.recipes),
            "match_count": len(top_matches),
            "matches": top_matches,
        }


def serve_forever(pipe_name: str = DEFAULT_PIPE_NAME, authkey: bytes = DEFAULT_AUTHKEY) -> None:
    """Zažene strežnik poimenovane cevi in v zanki sprejema sporočila odjemalcev."""
    service = RecipeMatcherPipeService()
    logger.info(
        "Zaganjam Named Pipe strežnik na '%s' (PID=%d, recepti=%d, hladilnik=%d)",
        pipe_name,
        service.pid,
        len(service.recipes),
        len(service.fridge_items),
    )

    with Listener(address=pipe_name, family="AF_PIPE", authkey=authkey) as listener:
        logger.info("Strežnik posluša na poimenovani cevi '%s'. Za izhod pritisnite Ctrl+C.", pipe_name)
        while True:
            try:
                conn = listener.accept()
            except (OSError, EOFError) as exc:
                logger.warning("Napaka pri sprejemu povezave na cevi: %s", exc)
                continue

            try:
                with conn:
                    if not conn.poll(5.0):
                        conn.send({"status": "error", "message": "Časovna omejitev branja zahtevka."})
                        continue

                    request = conn.recv()
                    if not isinstance(request, dict):
                        conn.send({"status": "error", "message": "Zahtevek mora biti slovar (JSON objekt)."})
                        continue

                    response = service.handle_request(request, pipe_name=pipe_name)
                    conn.send(response)
            except (EOFError, BrokenPipeError, OSError) as exc:
                logger.warning("Odjemalec prekinil povezavo poimenovane cevi: %s", exc)
            except Exception as exc:
                logger.exception("Nepričakovana napaka pri obdelavi sporočila: %s", exc)


if __name__ == "__main__":
    try:
        serve_forever()
    except KeyboardInterrupt:
        logger.info("Named Pipe strežnik zaustavljen s strani uporabnika.")
