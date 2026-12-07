"""
Odjemalec za dogodkovno vodilo RabbitMQ (AMQP) in skupni bralnik zaloge hladilnika (`data/zivila.xml`).

Ta modul povezuje spletno aplikacijo Flask z dogodkovnim vodilom RabbitMQ prek knjižnice `pika`:
1. Objavlja ukaze uporabnika (`add`, `consume`, `delete`) v izmenjavo `anti_wolt_fridge`
   (vrsta `anti_wolt_fridge_commands`) brez čakanja na obdelavo.
2. V ločeni ozadni niti posluša vrsto `anti_wolt_fridge_notifications` ter prejeta
   obvestila posreduje vsem povezanim SSE odjemalcem v brskalniku (`EventSource`).
3. Zagotavlja skupno branje datotek `data/zivila.xml` in `data/kategorije.xml` ter
   enotno preverjanje nujnosti roka uporabe (Zero-Waste opozorila).
"""

from collections import deque
from datetime import date, datetime, timedelta
import json
import logging
import os
import queue
import threading
import time
from typing import Any, Dict, List, Optional
import xml.etree.ElementTree as ET

try:
    from .env_loader import load_project_env
except ImportError:
    from food_prices.env_loader import load_project_env

# Pred branjem RABBITMQ_* spremenljivk naložimo korensko datoteko .env
load_project_env()

try:
    import pika
except ImportError:
    pika = None  # Omogoči zagon preostanka aplikacije tudi brez nameščene knjižnice pika

logger = logging.getLogger("food_prices.rabbit_client")

# Poti do XML podatkov v korenu projekta (1. vaja: XML in JSON)
PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
FRIDGE_XML_PATH = os.path.join(PROJECT_ROOT, "data", "zivila.xml")
CATEGORIES_XML_PATH = os.path.join(PROJECT_ROOT, "data", "kategorije.xml")

# Nastavitve povezave na RabbitMQ posrednik (Docker kontejner `anti-wolt-rabbitmq`)
RABBITMQ_HOST = os.getenv("RABBITMQ_HOST", "127.0.0.1")
RABBITMQ_PORT = int(os.getenv("RABBITMQ_PORT", "5672"))
RABBITMQ_USER = os.getenv("RABBITMQ_USER", "guest")
RABBITMQ_PASS = os.getenv("RABBITMQ_PASS", "guest")

# Topologija AMQP: 1 direktna izmenjava + 2 trajni vrsti (ukazi -> delavec -> obvestila)
EXCHANGE_NAME = "anti_wolt_fridge"
COMMANDS_QUEUE = "anti_wolt_fridge_commands"
NOTIFICATIONS_QUEUE = "anti_wolt_fridge_notifications"
COMMANDS_ROUTING_KEY = "fridge.command"
NOTIFICATIONS_ROUTING_KEY = "fridge.notification"


class RabbitUnavailableError(RuntimeError):
    """Napaka, ko posrednik RabbitMQ ali knjižnica `pika` trenutno ni na voljo."""


def load_categories_map(path: str = CATEGORIES_XML_PATH) -> Dict[str, str]:
    """Prebere slovar `{kategorija_id: naziv}` iz XML dokumenta `data/kategorije.xml`."""
    if not os.path.exists(path):
        logger.warning("XML datoteka s kategorijami ne obstaja: %s", path)
        return {}

    tree = ET.parse(path)
    root = tree.getroot()
    categories: Dict[str, str] = {}
    for elem in root.findall("kategorija"):
        kat_id = (elem.attrib.get("id") or "").strip()
        naziv = (elem.findtext("naziv") or "").strip()
        if kat_id and naziv:
            categories[kat_id] = naziv
    return categories


def is_item_urgent(
    expiry_str: str,
    note: str = "",
    today: Optional[date] = None,
    days_threshold: int = 7,
) -> bool:
    """
    Preveri, ali živilo zahteva hitro porabo (Zero-Waste opozorilo).

    Vrne True, če opomba vsebuje ključno besedo nujnosti (`hitro`, `nujno`, `prioriteta`)
    ali če je rok uporabe (`YYYY-MM-DD`) že potekel oz. poteče v `days_threshold` dneh.
    """
    note_lower = (note or "").lower()
    if any(keyword in note_lower for keyword in ("hitro", "nujno", "prioriteta")):
        return True

    clean_expiry = (expiry_str or "").strip()
    if not clean_expiry:
        return False

    try:
        expiry_date = datetime.strptime(clean_expiry, "%Y-%m-%d").date()
    except ValueError:
        return False

    ref_date = today or date.today()
    return expiry_date <= ref_date + timedelta(days=days_threshold)


def load_fridge_items(
    fridge_path: str = FRIDGE_XML_PATH,
    categories_path: str = CATEGORIES_XML_PATH,
) -> List[Dict[str, Any]]:
    """Prebere zalogo živil iz `data/zivila.xml` in ji pripne nazive kategorij ter nujnost."""
    if not os.path.exists(fridge_path):
        logger.warning("XML datoteka s hladilnikom ne obstaja: %s", fridge_path)
        return []

    categories_map = load_categories_map(categories_path)
    tree = ET.parse(fridge_path)
    root = tree.getroot()

    items: List[Dict[str, Any]] = []
    for elem in root.findall("zivilo"):
        item_id = (elem.attrib.get("id") or "").strip()
        naziv = (elem.findtext("naziv") or "").strip()
        kat_id = (elem.findtext("kategorijaId") or "").strip()
        enota = (elem.findtext("enota") or "kos").strip()
        rok_uporabe = (elem.findtext("rokUporabe") or "").strip()
        datum_vnosa = (elem.findtext("datumVnosa") or "").strip()
        opomba = (elem.findtext("opomba") or "").strip()

        try:
            kolicina = round(float((elem.findtext("kolicina") or "0").strip()), 2)
        except ValueError:
            kolicina = 0.0

        try:
            cena_eur = round(float((elem.findtext("ocenjenaCenaEur") or "0").strip()), 2)
        except ValueError:
            cena_eur = 0.0

        if naziv:
            items.append({
                "id": item_id,
                "naziv": naziv,
                "kategorija_id": kat_id,
                "kategorija_naziv": categories_map.get(kat_id, "Neznano"),
                "kolicina": kolicina,
                "enota": enota,
                "rok_uporabe": rok_uporabe,
                "cena_eur": cena_eur,
                "datum_vnosa": datum_vnosa,
                "opomba": opomba,
                "urgent": is_item_urgent(rok_uporabe, opomba),
            })

    return items


def build_connection_params(timeout: float = 3.0) -> Any:
    """Sestavi nastavitve za `pika.BlockingConnection` iz okoljskih spremenljivk."""
    if pika is None:
        raise RabbitUnavailableError(
            "Knjižnica 'pika' ni nameščena. Zaženite: pip install -r food_prices/requirements.txt"
        )

    credentials = pika.PlainCredentials(RABBITMQ_USER, RABBITMQ_PASS)
    return pika.ConnectionParameters(
        host=RABBITMQ_HOST,
        port=RABBITMQ_PORT,
        credentials=credentials,
        socket_timeout=timeout,
        blocked_connection_timeout=timeout,
    )


def declare_topology(channel: Any) -> None:
    """
    Idempotentno ustvari izmenjavo (Exchange) in obe trajni vrsti (Queue) ter ju poveže.

    Ker jo pokličeta tako pošiljatelj kot delavec, vrstni red zagona komponent ni pomemben.
    """
    channel.exchange_declare(exchange=EXCHANGE_NAME, exchange_type="direct", durable=True)

    channel.queue_declare(queue=COMMANDS_QUEUE, durable=True)
    channel.queue_bind(
        queue=COMMANDS_QUEUE,
        exchange=EXCHANGE_NAME,
        routing_key=COMMANDS_ROUTING_KEY,
    )

    channel.queue_declare(queue=NOTIFICATIONS_QUEUE, durable=True)
    channel.queue_bind(
        queue=NOTIFICATIONS_QUEUE,
        exchange=EXCHANGE_NAME,
        routing_key=NOTIFICATIONS_ROUTING_KEY,
    )


class RabbitFridgeClient:
    """
    Nitno-varen odjemalec za pošiljanje ukazov v RabbitMQ in poslušanje obvestil za SSE.

    Vsak HTTP zahtevek odpre svojo kratkoživo povezavo za objavo ukaza, saj `pika.BlockingConnection`
    ni nitno varen. Za branje obvestil pa v ozadju teče ena sama nit poslušalca, ki sporočila
    razpošilja vsem povezanim brskalnikom prek lokalnih vrst `queue.Queue`.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._subscribers: List[queue.Queue] = []
        self._recent_events: deque = deque(maxlen=15)
        self._consumer_started = False

    def get_status(self) -> Dict[str, Any]:
        """Preveri, ali je RabbitMQ posrednik dosegljiv in vrne število čakajočih ukazov."""
        if pika is None:
            return {
                "connected": False,
                "host": RABBITMQ_HOST,
                "port": RABBITMQ_PORT,
                "message": "Knjižnica 'pika' ni nameščena.",
            }

        connection = None
        try:
            connection = pika.BlockingConnection(build_connection_params(timeout=1.0))
            channel = connection.channel()
            declare_topology(channel)
            queue_state = channel.queue_declare(queue=COMMANDS_QUEUE, durable=True, passive=True)
            pending = queue_state.method.message_count
            return {
                "connected": True,
                "host": RABBITMQ_HOST,
                "port": RABBITMQ_PORT,
                "commands_pending": pending,
                "exchange": EXCHANGE_NAME,
            }
        except Exception as exc:
            return {
                "connected": False,
                "host": RABBITMQ_HOST,
                "port": RABBITMQ_PORT,
                "message": f"RabbitMQ ({RABBITMQ_HOST}:{RABBITMQ_PORT}) ni dosegljiv: {exc}",
            }
        finally:
            if connection and connection.is_open:
                try:
                    connection.close()
                except Exception:
                    pass

    def publish_command(self, command: Dict[str, Any]) -> None:
        """
        Pošlje ukaz (`add`, `consume`, `delete`) v vrsto RabbitMQ brez čakanja na delavca.
        """
        if pika is None:
            raise RabbitUnavailableError(
                "Knjižnica 'pika' ni nameščena. Namestite jo z: pip install -r food_prices/requirements.txt"
            )

        connection = None
        try:
            connection = pika.BlockingConnection(build_connection_params(timeout=3.0))
            channel = connection.channel()
            declare_topology(channel)

            body = json.dumps(command, ensure_ascii=False).encode("utf-8")
            channel.basic_publish(
                exchange=EXCHANGE_NAME,
                routing_key=COMMANDS_ROUTING_KEY,
                body=body,
                properties=pika.BasicProperties(
                    delivery_mode=2,  # Trajno sporočilo na disku posrednika
                    content_type="application/json",
                ),
            )
            logger.info("Poslan ukaz v RabbitMQ (%s): %s", COMMANDS_QUEUE, command.get("action"))
        except RabbitUnavailableError:
            raise
        except Exception as exc:
            raise RabbitUnavailableError(
                f"Posrednik RabbitMQ ({RABBITMQ_HOST}:{RABBITMQ_PORT}) ni dosegljiv. "
                "Preverite Docker kontejner: docker start anti-wolt-rabbitmq"
            ) from exc
        finally:
            if connection and connection.is_open:
                try:
                    connection.close()
                except Exception:
                    pass

    def ensure_notification_listener(self) -> None:
        """Leno zažene eno ozadno nit za poslušanje vrste obvestil (en krat na proces)."""
        if pika is None:
            return
        with self._lock:
            if self._consumer_started:
                return
            self._consumer_started = True
            worker_thread = threading.Thread(
                target=self._notification_loop,
                name="RabbitNotificationListener",
                daemon=True,
            )
            worker_thread.start()

    def _broadcast_event(self, payload: Dict[str, Any]) -> None:
        """Shrani dogodek v zgodovino in ga pošlje vsem aktivnim SSE odjemalcem."""
        with self._lock:
            self._recent_events.appendleft(payload)
            subscribers_snapshot = list(self._subscribers)

        for sub_q in subscribers_snapshot:
            if sub_q.full():
                # Če je posamezen odjemalec počasen, zavržemo najstarejše obvestilo v njegovi vrsti
                try:
                    sub_q.get_nowait()
                except queue.Empty:
                    pass
            try:
                sub_q.put_nowait(payload)
            except queue.Full:
                pass

    def _notification_loop(self) -> None:
        """Neskončna zanka ozadne niti, ki bere obdelana obvestila iz `anti_wolt_fridge_notifications`."""
        while True:
            connection = None
            try:
                connection = pika.BlockingConnection(build_connection_params(timeout=5.0))
                channel = connection.channel()
                declare_topology(channel)
                channel.basic_qos(prefetch_count=1)

                def _on_notification(ch, method, properties, body):
                    try:
                        payload = json.loads(body.decode("utf-8"))
                        self._broadcast_event(payload)
                    except Exception as parse_exc:
                        logger.warning("Neveljavno obvestilo iz RabbitMQ: %s", parse_exc)
                    finally:
                        ch.basic_ack(delivery_tag=method.delivery_tag)

                channel.basic_consume(
                    queue=NOTIFICATIONS_QUEUE,
                    on_message_callback=_on_notification,
                    auto_ack=False,
                )
                logger.info("Ozadni poslušalec povezan na vrsto '%s'.", NOTIFICATIONS_QUEUE)
                channel.start_consuming()
            except Exception as exc:
                logger.warning("Povezava poslušalca obvestil RabbitMQ prekinjena (%s); ponovni poskus čez 3 s.", exc)
                time.sleep(3.0)
            finally:
                if connection and connection.is_open:
                    try:
                        connection.close()
                    except Exception:
                        pass

    def subscribe(self) -> queue.Queue:
        """Prijavi nov brskalniški SSE tok na prejemanje obvestil v živo."""
        self.ensure_notification_listener()
        sub_q: queue.Queue = queue.Queue(maxsize=50)
        with self._lock:
            self._subscribers.append(sub_q)
        return sub_q

    def unsubscribe(self, sub_q: queue.Queue) -> None:
        """Odstrani odjemalca ob zaprtju SSE povezave v brskalniku."""
        with self._lock:
            if sub_q in self._subscribers:
                self._subscribers.remove(sub_q)

    def get_recent_events(self) -> List[Dict[str, Any]]:
        """Vrne zadnjih nekaj dogodkov za začetni izris ob odprtju strani."""
        with self._lock:
            return list(self._recent_events)
