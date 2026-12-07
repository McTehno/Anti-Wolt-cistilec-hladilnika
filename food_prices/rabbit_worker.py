"""
Samostojni delavec (Consumer) za dogodkovno vodilo RabbitMQ (`anti_wolt_fridge_commands`).

Ta proces deluje popolnoma neodvisno od spletnega strežnika Flask:
1. Poveže se na posrednik RabbitMQ (`127.0.0.1:5672`) in posluša vrsto `anti_wolt_fridge_commands`.
2. Z nastavitvijo `basic_qos(prefetch_count=1)` omogoča uravnoteženje obremenitve (load balancing),
   če zaženemo več delavcev hkrati v različnih terminalih.
3. Ob prejemu ukaza (`add`, `consume`, `delete`) varno in atomično posodobi datoteko
   `data/zivila.xml` (povezava z 1. vajo: XML in JSON), preveri nujnost roka uporabe
   (Zero-Waste opozorilo) ter rezultat pošlje v vrsto `anti_wolt_fridge_notifications`.
4. Po uspešni obdelavi sporočilo potrdi z ročnim `basic_ack`.
"""

from datetime import date, datetime
import json
import logging
import os
import re
import sys
import uuid
import xml.etree.ElementTree as ET
from typing import Any, Dict, Optional
import time

# Zagotovitev pravilnega UTF-8 izpisa na Windows konzolah
if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from food_prices.env_loader import load_project_env

load_project_env()

from food_prices.rabbit_client import (
    COMMANDS_QUEUE,
    EXCHANGE_NAME,
    FRIDGE_XML_PATH,
    NOTIFICATIONS_QUEUE,
    NOTIFICATIONS_ROUTING_KEY,
    RABBITMQ_HOST,
    RABBITMQ_PORT,
    build_connection_params,
    declare_topology,
    is_item_urgent,
    load_fridge_items,
    pika,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("food_prices.rabbit_worker")


def _ensure_fridge_xml_exists(xml_path: str = FRIDGE_XML_PATH) -> None:
    """Če `data/zivila.xml` slučajno še ne obstaja, ustvari prazen korenski dokument `<zivila/>`."""
    if os.path.exists(xml_path):
        return
    os.makedirs(os.path.dirname(xml_path), exist_ok=True)
    root = ET.Element("zivila")
    tree = ET.ElementTree(root)
    ET.indent(tree, space="    ")
    tree.write(xml_path, encoding="utf-8", xml_declaration=True)


def _write_xml_atomic(tree: ET.ElementTree, xml_path: str = FRIDGE_XML_PATH) -> None:
    """Atomično zapiše XML drevo prek začasne datoteke, da se izognemo poškodbi med branjem."""
    ET.indent(tree, space="    ")
    tmp_path = f"{xml_path}.tmp"
    tree.write(tmp_path, encoding="utf-8", xml_declaration=True)
    os.replace(tmp_path, xml_path)


def _next_item_id(root: ET.Element) -> str:
    """Poišče najvišji obstoječi `ziv-XX` ID in vrne naslednjega zaporednega."""
    max_num = 0
    for elem in root.findall("zivilo"):
        match = re.search(r"(\d+)$", elem.attrib.get("id", ""))
        if match:
            max_num = max(max_num, int(match.group(1)))
    return f"ziv-{max_num + 1:02d}"


def _find_item_element(root: ET.Element, item_id: str) -> Optional[ET.Element]:
    """Poišče XML element `<zivilo>` po njegovem atributu `id`."""
    for elem in root.findall("zivilo"):
        if (elem.attrib.get("id") or "").strip() == item_id:
            return elem
    return None


def apply_fridge_command(command: Dict[str, Any], xml_path: str = FRIDGE_XML_PATH) -> Dict[str, Any]:
    """
    Izvede ukaz (`add`, `consume`, `delete`) nad datoteko `data/zivila.xml`
    in pripravi strukturirano obvestilo za vrsto `anti_wolt_fridge_notifications`.
    """
    _ensure_fridge_xml_exists(xml_path)
    tree = ET.parse(xml_path)
    root = tree.getroot()

    action = str(command.get("action") or "").strip().lower()
    item_id = str(command.get("id") or "").strip()
    item_name = str(command.get("naziv") or "").strip()
    alert_text: Optional[str] = None
    message = ""

    if action == "add":
        item_id = _next_item_id(root)
        kategorija_id = str(command.get("kategorija_id") or "kat-01").strip()
        kolicina = round(max(0.01, float(command.get("kolicina") or 1.0)), 2)
        enota = str(command.get("enota") or "kos").strip() or "kos"
        rok_uporabe = str(command.get("rok_uporabe") or "").strip()
        cena_eur = round(max(0.0, float(command.get("cena_eur") or 0.0)), 2)
        opomba = str(command.get("opomba") or "").strip()
        datum_vnosa = date.today().strftime("%Y-%m-%d")

        el_zivilo = ET.SubElement(root, "zivilo", id=item_id)
        ET.SubElement(el_zivilo, "naziv").text = item_name
        ET.SubElement(el_zivilo, "kategorijaId").text = kategorija_id
        ET.SubElement(el_zivilo, "kolicina").text = f"{kolicina:g}"
        ET.SubElement(el_zivilo, "enota").text = enota
        ET.SubElement(el_zivilo, "rokUporabe").text = rok_uporabe
        ET.SubElement(el_zivilo, "ocenjenaCenaEur").text = f"{cena_eur:.2f}"
        ET.SubElement(el_zivilo, "datumVnosa").text = datum_vnosa
        ET.SubElement(el_zivilo, "opomba").text = opomba

        _write_xml_atomic(tree, xml_path)
        message = f"Dodano živilo '{item_name}' ({kolicina:g} {enota}) v zivila.xml."

        # Zero-Waste preverjanje takoj ob vnosu
        if is_item_urgent(rok_uporabe, opomba):
            alert_text = f"Zero-Waste opozorilo: '{item_name}' ima kratek rok uporabe ({rok_uporabe or 'nujna opomba'})!"

    elif action == "consume":
        elem = _find_item_element(root, item_id)
        if elem is None:
            message = f"Živilo '{item_id}' ni bilo najdeno (morda že porabljeno)."
        else:
            item_name = (elem.findtext("naziv") or item_id).strip()
            enota = (elem.findtext("enota") or "kos").strip()
            try:
                current_qty = float((elem.findtext("kolicina") or "1").strip())
            except ValueError:
                current_qty = 1.0

            # Če je zaloga manjša od 1.0 (npr. 0.5 kg), porabimo 0.5, sicer 1.0 enoto
            step = 0.5 if current_qty < 1.0 else 1.0
            remaining = round(current_qty - step, 2)

            if remaining <= 0.001:
                root.remove(elem)
                message = f"'{item_name}' porabljeno do konca in odstranjeno iz hladilnika."
            else:
                qty_el = elem.find("kolicina")
                if qty_el is not None:
                    qty_el.text = f"{remaining:g}"
                message = f"Porabljeno '{item_name}' (ostane {remaining:g} {enota})."

            _write_xml_atomic(tree, xml_path)

    elif action == "delete":
        elem = _find_item_element(root, item_id)
        if elem is None:
            message = f"Živilo '{item_id}' je bilo že odstranjeno."
        else:
            item_name = (elem.findtext("naziv") or item_id).strip()
            root.remove(elem)
            _write_xml_atomic(tree, xml_path)
            message = f"Živilo '{item_name}' izbrisano iz zivila.xml."

    else:
        raise ValueError(f"Neznan ukaz hladilnika: '{action}'")

    fresh_items = load_fridge_items(xml_path)
    urgent_count = sum(1 for item in fresh_items if item["urgent"])

    return {
        "event_id": uuid.uuid4().hex[:8],
        "action": action,
        "item_id": item_id,
        "item_name": item_name,
        "message": message,
        "alert": alert_text,
        "urgent_count": urgent_count,
        "total_count": len(fresh_items),
        "items": fresh_items,
        "worker_pid": os.getpid(),
        "timestamp": datetime.now().strftime("%H:%M:%S"),
    }


def serve_forever() -> None:
    """Zažene RabbitMQ delavca, ki posluša vrsto ukazov in oddaja obdelana obvestila."""
    if pika is None:
        raise RuntimeError(
            "Knjižnica 'pika' ni nameščena. Namestite jo z: pip install -r food_prices/requirements.txt"
        )

    pid = os.getpid()
    print("\n=======================================================")
    print("  ANTI-WOLT RABBITMQ DELAVEC (Pametni hladilnik)       ")
    print(f"  PID: {pid} | Posrednik: {RABBITMQ_HOST}:{RABBITMQ_PORT}")
    print(f"  Vhodna vrsta:  {COMMANDS_QUEUE}")
    print(f"  Izhodna vrsta: {NOTIFICATIONS_QUEUE}")
    print("=======================================================\n")

    while True:
        connection = None
        try:
            connection = pika.BlockingConnection(build_connection_params(timeout=5.0))
            channel = connection.channel()
            declare_topology(channel)

            # Fair dispatch: delavec prejme novo sporočilo šele, ko prejšnjega potrdi z basic_ack
            channel.basic_qos(prefetch_count=1)

            def _on_command(ch, method, properties, body):
                try:
                    command = json.loads(body.decode("utf-8"))
                    notification = apply_fridge_command(command)

                    ch.basic_publish(
                        exchange=EXCHANGE_NAME,
                        routing_key=NOTIFICATIONS_ROUTING_KEY,
                        body=json.dumps(notification, ensure_ascii=False).encode("utf-8"),
                        properties=pika.BasicProperties(
                            delivery_mode=2,
                            content_type="application/json",
                        ),
                    )
                    logger.info(
                        "[PID %s] Obdelano (%s): %s | Nujnih živil: %d",
                        pid,
                        notification["action"],
                        notification["message"],
                        notification["urgent_count"],
                    )
                    ch.basic_ack(delivery_tag=method.delivery_tag)
                except Exception as exc:
                    logger.exception("[PID %s] Napaka pri obdelavi ukaza: %s", pid, exc)
                    # Poškodovanega sporočila ne vračamo v neskončno zanko
                    ch.basic_nack(delivery_tag=method.delivery_tag, requeue=False)

            channel.basic_consume(
                queue=COMMANDS_QUEUE,
                on_message_callback=_on_command,
                auto_ack=False,
            )
            logger.info("Delavec čaka na sporočila v vrsti '%s'. Za izhod pritisnite Ctrl+C.", COMMANDS_QUEUE)
            channel.start_consuming()
        except KeyboardInterrupt:
            logger.info("RabbitMQ delavec zaustavljen s strani uporabnika.")
            break
        except Exception as exc:
            logger.warning("Povezava z RabbitMQ prekinjena (%s). Ponovni poskus čez 3 s...", exc)
            time.sleep(3.0)
        finally:
            if connection and connection.is_open:
                try:
                    connection.close()
                except Exception:
                    pass


if __name__ == "__main__":
    serve_forever()
